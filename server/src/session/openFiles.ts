import { getFileContent, NodeInfo, saveFileContent, withTreeLock } from "../db/operation";
import engine from "../engine";
import { TextOperation, baseLength, isValidOperation, normalizeEol, toEdits, transform, transformOffset } from "../ot/textOperation";
import { CursorRange } from "../protocol";
import { isInside } from "../utils/paths";
import { updatePresence } from "./presence";
import { broadcast, broadcastSync, ConnectedUser, getSessionUsers, getUser, nextVersion } from "./sessionManager";

const SAVE_DELAY = 3000;        // ms after the last edit
const EDITING_TIMEOUT = 3000;   // ms after the last edit
const MAX_HISTORY = 2000;       // edits kept so that edits based on an older revision can be merged

/** A file that at least one user has open. Its text lives in the C++ engine. */
export interface OpenFile {
  sessionKey: string;
  fileId: string;
  path: string;
  viewers: Set<string>;                   // clientIds
  editors: Map<string, NodeJS.Timeout>;   // clientId -> timer that removes them again
  rev: number;
  length: number;
  history: TextOperation[];               // the last one produced `rev`
  isDirty: boolean;
  saveTimer: NodeJS.Timeout | null;
  saving: Promise<void>;                  // saves of one file run one after the other
}

const files = new Map<string, OpenFile>(); // by fileId

// Last applied edit per file and client. Kept after closing, so that a client that lost its
// connection can find out whether its last edit arrived.
const lastEditIds = new Map<string, string>();
const MAX_LAST_EDIT_IDS = 100_000;

export function getSessionFiles(sessionKey: string): OpenFile[] {
  return Array.from(files.values()).filter((file) => file.sessionKey === sessionKey);
}

/** The file, if this user has it open. */
export function getFileOf(user: ConnectedUser, fileId: unknown): OpenFile | null {
  const file = typeof fileId === "string" ? files.get(fileId) : undefined;
  return file && file.sessionKey === user.sessionKey && file.viewers.has(user.clientId) ? file : null;
}

export function getViewers(file: OpenFile): ConnectedUser[] {
  return Array.from(file.viewers, (clientId) => getUser(file.sessionKey, clientId))
    .filter((user): user is ConnectedUser => user !== null);
}

export function getText(file: OpenFile): string {
  return engine.getBuffer(file.sessionKey, file.fileId);
}

export function getLastEditId(file: OpenFile, user: ConnectedUser): string | null {
  return lastEditIds.get(`${file.fileId}:${user.clientId}`) ?? null;
}

// -- OPEN AND CLOSE --

export async function openFile(user: ConnectedUser, node: NodeInfo): Promise<OpenFile> {
  let file = files.get(node.id);
  if(!file) {
    // Missing if another user is creating the file right now: wait for that.
    const stored = await getFileContent(node.id) ?? await withTreeLock(user.workspaceId, () => getFileContent(node.id));
    const content = normalizeEol(stored ?? "");
    file = files.get(node.id); // another user may have opened it while we were loading
    if(!file) {
      engine.openFile(user.sessionKey, node.id, node.path, content);
      file = {
        sessionKey: user.sessionKey,
        fileId: node.id,
        path: node.path,
        viewers: new Set(),
        editors: new Map(),
        rev: 0,
        length: content.length,
        history: [],
        isDirty: false,
        saveTimer: null,
        saving: Promise.resolve(),
      };
      files.set(node.id, file);
    }
  }
  file.viewers.add(user.clientId);
  updatePresence(user.sessionKey);
  return file;
}

export async function closeFile(user: ConnectedUser, file: OpenFile): Promise<void> {
  file.viewers.delete(user.clientId);
  stopEditing(file, user.clientId);
  broadcast(getViewers(file), { type: "CURSOR", fileId: file.fileId, userId: user.userId, ranges: [] });
  updatePresence(user.sessionKey);
  await releaseIfUnused(file);
}

/** Saves a file nobody has open anymore and frees its memory. */
async function releaseIfUnused(file: OpenFile): Promise<void> {
  if(file.viewers.size > 0) return;
  await save(file);
  // While saving, somebody may have opened it again. If saving failed it is tried again later.
  if(!file.isDirty && file.viewers.size === 0) discard(file);
}

function discard(file: OpenFile): void {
  if(files.get(file.fileId) !== file) return;
  if(file.saveTimer) clearTimeout(file.saveTimer);
  file.editors.forEach((timer) => clearTimeout(timer));
  files.delete(file.fileId);
  engine.closeFile(file.sessionKey, file.fileId);
}

/** The path was deleted: forget the open files in it without saving them. */
export function discardFilesIn(sessionKey: string, path: string): void {
  for(const file of getSessionFiles(sessionKey)) {
    if(isInside(file.path, path)) discard(file);
  }
  updatePresence(sessionKey);
}

export function renameFilesIn(sessionKey: string, oldPath: string, newPath: string): void {
  for(const file of getSessionFiles(sessionKey)) {
    if(isInside(file.path, oldPath)) file.path = newPath + file.path.slice(oldPath.length);
  }
  updatePresence(sessionKey);
}

// -- EDITING --

/**
 * Applies an edit a client made at revision `baseRev`: it is first adjusted for everything
 * that happened since then. Returns the adjusted edit, or null if it does not fit (the client
 * then has to load the file again).
 *
 * Must stay synchronous: the edits of all users have to pass through here one after the other.
 */
export function applyEdit(
  file: OpenFile,
  clientId: string,
  editId: string,
  baseRev: unknown,
  clientOp: unknown
): TextOperation | null {
  const missed = historySince(file, baseRev);
  if(!missed || !isValidOperation(clientOp)) return null;
  if(baseLength(clientOp) !== (missed.length > 0 ? baseLength(missed[0]) : file.length)) return null;

  let op: TextOperation = clientOp;
  for(const other of missed) [op] = transform(op, other);

  // Back to front, so that earlier offsets stay valid.
  for(const edit of toEdits(op).reverse()) {
    if(edit.length > 0) engine.remove(file.sessionKey, file.fileId, edit.offset, edit.length);
    if(edit.text) engine.insert(file.sessionKey, file.fileId, edit.offset, edit.text);
    file.length += edit.text.length - edit.length;
  }

  file.rev++;
  file.history.push(op);
  if(file.history.length > MAX_HISTORY) file.history.splice(0, MAX_HISTORY / 2);
  rememberEditId(`${file.fileId}:${clientId}`, editId);
  file.isDirty = true;
  scheduleSave(file);
  return op;
}

function rememberEditId(key: string, editId: string): void {
  lastEditIds.delete(key); // moves it to the end, so that the oldest entry is always the first
  lastEditIds.set(key, editId);
  if(lastEditIds.size > MAX_LAST_EDIT_IDS) lastEditIds.delete(lastEditIds.keys().next().value!);
}

/** Moves cursor positions from revision `baseRev` to the current one. */
export function adjustCursors(file: OpenFile, baseRev: unknown, ranges: unknown): CursorRange[] | null {
  const missed = historySince(file, baseRev);
  if(!missed || !Array.isArray(ranges) || ranges.length > 100) return null;
  const adjust = (offset: unknown): number => {
    if(!Number.isSafeInteger(offset)) return 0;
    const moved = missed.reduce((position, op) => transformOffset(op, position), offset as number);
    return Math.max(0, Math.min(moved, file.length));
  };
  return ranges.filter(Array.isArray).map(([anchor, active]) => [adjust(anchor), adjust(active)]);
}

function historySince(file: OpenFile, rev: unknown): TextOperation[] | null {
  if(!Number.isSafeInteger(rev)) return null;
  const behind = file.rev - (rev as number);
  if(behind < 0 || behind > file.history.length) return null;
  return file.history.slice(file.history.length - behind);
}

export function markEditing(file: OpenFile, clientId: string): void {
  const timer = file.editors.get(clientId);
  if(timer) clearTimeout(timer);
  file.editors.set(clientId, setTimeout(() => stopEditing(file, clientId), EDITING_TIMEOUT));
  if(!timer) updatePresence(file.sessionKey);
}

function stopEditing(file: OpenFile, clientId: string): void {
  const timer = file.editors.get(clientId);
  if(!timer) return;
  clearTimeout(timer);
  file.editors.delete(clientId);
  updatePresence(file.sessionKey);
}

// -- SAVING --

function scheduleSave(file: OpenFile): void {
  if(file.saveTimer) clearTimeout(file.saveTimer);
  file.saveTimer = setTimeout(async () => {
    file.saveTimer = null;
    await save(file);
    await releaseIfUnused(file); // only if saving failed when the last viewer left
  }, SAVE_DELAY);
}

/** Saves the file if it has unsaved edits. Resolves once no save of it is running anymore. */
function save(file: OpenFile): Promise<void> {
  file.saving = file.saving.then(async () => {
    if(!file.isDirty || files.get(file.fileId) !== file) return;
    if(file.saveTimer) clearTimeout(file.saveTimer);
    file.saveTimer = null;
    // Cleared before saving, so that edits arriving meanwhile mark the file dirty again.
    file.isDirty = false;
    const content = getText(file);
    try {
      await saveFileContent(file.fileId, content);
    } catch (err: any) {
      console.error(`[Files] Could not save ${file.path}, trying again:`, err.message);
      file.isDirty = true;
      if(!file.saveTimer) scheduleSave(file);
      return;
    }
    // Deleted, or edited again: then the next save sends the content.
    if(files.get(file.fileId) !== file || file.isDirty) return;
    // Everybody else gets the new content on disk.
    const others = getSessionUsers(file.sessionKey).filter((user) => !file.viewers.has(user.clientId));
    broadcastSync(others, { type: "FILE_CONTENT", path: file.path, content, version: nextVersion() });
  });
  return file.saving;
}

/** Used on shutdown. */
export async function saveAll(): Promise<void> {
  await Promise.all(Array.from(files.values(), save));
}
