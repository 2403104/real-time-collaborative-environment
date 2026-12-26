import { computeHash, getFileContent, NodeInfo, saveFileContent, withTreeLock } from "../db/operation";
import engine from "../engine";
import { TextOperation, baseLength, diff, isValidOperation, normalizeEol, toEdits, transform, transformOffset } from "../ot/textOperation";
import { CursorRange } from "../protocol";
import { isInside, MAX_FILE_LENGTH } from "../utils/paths";
import { updatePresence } from "./presence";
import { broadcast, broadcastSync, ConnectedUser, getSessionUsers, getUser, nextVersion } from "./sessionManager";

const SAVE_DELAY = 3000;        // ms after the last edit
const MAX_SAVE_DELAY = 5000;    // ms; also while somebody types without a pause
const EDITING_TIMEOUT = 3000;   // ms after the last edit
const MAX_SNAPSHOTS = 8;
const MAX_HISTORY = 2000;       // edits kept so that edits based on an older revision can be merged
const MAX_HISTORY_LENGTH = 4_000_000; // characters in these edits
// The piece table only grows. After this many edits or characters it is built again.
const MAX_ENGINE_EDITS = 20_000;
const MAX_ENGINE_LENGTH = 8_000_000;

/** A file that at least one user has open. Its text lives in the C++ engine. */
export interface OpenFile {
  workspaceId: string;
  fileId: string;
  path: string;
  viewers: Set<string>;                   // clientIds
  editors: Map<string, NodeJS.Timeout>;   // clientId -> timer that removes them again
  rev: number;
  length: number;
  history: TextOperation[];               // the last one produced `rev`
  historyLength: number;                  // characters
  engineEdits: number;                    // since the piece table was built
  engineLength: number;
  /** Contents that users may have on disk, newest last. Changes made there refer to one of them. */
  snapshots: { rev: number; hash: string; content: string }[];
  isDirty: boolean;
  dirtySince: number;                     // time, while isDirty
  saveTimer: NodeJS.Timeout | null;
  saving: Promise<void>;                  // saves of one file run one after the other
}

const files = new Map<string, OpenFile>(); // by fileId
const sessionFiles = new Map<string, Set<OpenFile>>(); // by workspaceId

// Last applied edit per file and client. Kept after closing, so that a client that lost its
// connection can find out whether its last edit arrived.
const lastEditIds = new Map<string, string>();
const MAX_LAST_EDIT_IDS = 100_000;

export function getSessionFiles(workspaceId: string): OpenFile[] {
  return [...sessionFiles.get(workspaceId) ?? []];
}

/** The file, if this user has it open. */
export function getFileOf(user: ConnectedUser, fileId: unknown): OpenFile | null {
  const file = typeof fileId === "string" ? files.get(fileId) : undefined;
  return file && file.workspaceId === user.workspaceId && file.viewers.has(user.clientId) ? file : null;
}

export function getViewers(file: OpenFile): ConnectedUser[] {
  return Array.from(file.viewers, (clientId) => getUser(file.workspaceId, clientId))
    .filter((user): user is ConnectedUser => user !== null);
}

export function getText(file: OpenFile): string {
  return engine.getBuffer(file.workspaceId, file.fileId);
}

export function getLastEditId(file: OpenFile, user: ConnectedUser): string | null {
  return lastEditIds.get(`${file.fileId}:${user.clientId}`) ?? null;
}

// -- OPEN AND CLOSE --

export async function openFile(user: ConnectedUser, node: NodeInfo): Promise<OpenFile> {
  const file = await loadFile(user, node);
  file.viewers.add(user.clientId);
  updatePresence(user.workspaceId);
  return file;
}

async function loadFile(user: ConnectedUser, node: NodeInfo): Promise<OpenFile> {
  let file = files.get(node.id);
  if(!file) {
    // Missing if another user is creating the file right now: wait for that.
    const stored = await getFileContent(node.id) ?? await withTreeLock(user.workspaceId, () => getFileContent(node.id));
    const content = normalizeEol(stored ?? "");
    file = files.get(node.id); // another user may have opened it while we were loading
    if(!file) {
      engine.openFile(user.workspaceId, node.id, node.path, content);
      file = {
        workspaceId: user.workspaceId,
        fileId: node.id,
        path: node.path,
        viewers: new Set(),
        editors: new Map(),
        rev: 0,
        length: content.length,
        history: [],
        historyLength: 0,
        engineEdits: 0,
        engineLength: content.length,
        snapshots: [],
        isDirty: false,
        dirtySince: 0,
        saveTimer: null,
        saving: Promise.resolve(),
      };
      files.set(node.id, file);
      const all = sessionFiles.get(user.workspaceId) ?? new Set();
      sessionFiles.set(user.workspaceId, all.add(file));
      takeSnapshot(file);
    }
  }
  return file;
}

export async function closeFile(user: ConnectedUser, file: OpenFile): Promise<void> {
  file.viewers.delete(user.clientId);
  stopEditing(file, user.clientId);
  broadcast(getViewers(file), { type: "CURSOR", fileId: file.fileId, userId: user.userId, ranges: [] });
  updatePresence(user.workspaceId);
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
  const all = sessionFiles.get(file.workspaceId);
  if(all?.delete(file) && all.size === 0) sessionFiles.delete(file.workspaceId);
  engine.closeFile(file.workspaceId, file.fileId);
}

/** The path was deleted ("" for everything): forget the open files in it without saving them. */
export function discardFilesIn(workspaceId: string, path: string): void {
  for(const file of getSessionFiles(workspaceId)) {
    if(path === "" || isInside(file.path, path)) discard(file);
  }
  updatePresence(workspaceId);
}

export function renameFilesIn(workspaceId: string, oldPath: string, newPath: string): void {
  for(const file of getSessionFiles(workspaceId)) {
    if(isInside(file.path, oldPath)) file.path = newPath + file.path.slice(oldPath.length);
  }
  updatePresence(workspaceId);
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

  if(clientOp.some((part) => typeof part === "string" && part.includes("\r"))) return null; // would shift all positions

  let op: TextOperation = clientOp;
  for(const other of missed) [op] = transform(op, other);
  const growth = op.reduce<number>((sum, part) => sum + (typeof part === "string" ? part.length : Math.min(part, 0)), 0);
  if(growth > 0 && file.length + growth > MAX_FILE_LENGTH) return null;

  // Back to front, so that earlier offsets stay valid.
  for(const edit of toEdits(op).reverse()) {
    if(edit.length > 0) engine.remove(file.workspaceId, file.fileId, edit.offset, edit.length);
    if(edit.text) engine.insert(file.workspaceId, file.fileId, edit.offset, edit.text);
    file.length += edit.text.length - edit.length;
    file.engineEdits++;
    file.engineLength += edit.text.length;
  }
  if(file.engineEdits > MAX_ENGINE_EDITS || file.engineLength > MAX_ENGINE_LENGTH) rebuild(file);

  file.rev++;
  remember(file, op);
  rememberEditId(`${file.fileId}:${clientId}`, editId);
  if(!file.isDirty) file.dirtySince = Date.now();
  file.isDirty = true;
  scheduleSave(file);
  return op;
}

function getInsertedLength(op: TextOperation): number {
  return op.reduce<number>((sum, part) => sum + (typeof part === "string" ? part.length : 0), 0);
}

function remember(file: OpenFile, op: TextOperation): void {
  file.history.push(op);
  file.historyLength += getInsertedLength(op);
  if(file.history.length <= MAX_HISTORY && file.historyLength <= MAX_HISTORY_LENGTH) return;
  const removed = file.history.splice(0, Math.ceil(file.history.length / 2));
  for(const old of removed) file.historyLength -= getInsertedLength(old);
}

function rebuild(file: OpenFile): void {
  const content = getText(file);
  engine.closeFile(file.workspaceId, file.fileId);
  engine.openFile(file.workspaceId, file.fileId, file.path, content);
  file.engineEdits = 0;
  file.engineLength = content.length;
}

/** Returns the text. Has to be called whenever it is sent to somebody who writes it to disk. */
export function takeSnapshot(file: OpenFile): string {
  const last = file.snapshots[file.snapshots.length - 1];
  if(last?.rev === file.rev) return last.content;
  const content = getText(file);
  file.snapshots.push({ rev: file.rev, hash: computeHash(content), content });
  if(file.snapshots.length > MAX_SNAPSHOTS) file.snapshots.shift();
  return content;
}

export interface DiskUpdate {
  id: string;
  /** Hash of the content the file had on the user's disk before the change. */
  baseHash: unknown;
  content: string;
}

/**
 * A file was changed on a user's disk, by a command or another program. The difference to what
 * was there before is merged with everything that was typed since. Returns the resulting text
 * and whether the change is in it: it is not if nobody knows anymore what it was based on; the client then keeps
 * the user's version as a backup.
 */
export async function updateFromDisk(
  user: ConnectedUser,
  node: NodeInfo,
  { id, baseHash, content }: DiskUpdate
): Promise<{ text: string; isMerged: boolean }> {
  const file = await loadFile(user, node);
  // No await until the edit is sent, as in handleFileEdit().
  const writer = `disk:${user.clientId}`;
  const current = takeSnapshot(file);
  // Same content already, or sent again because the confirmation was lost.
  let isMerged = current === content || lastEditIds.get(`${file.fileId}:${writer}`) === id;
  if(!isMerged) {
    const base = [...file.snapshots].reverse().find((snapshot) => snapshot.hash === baseHash);
    const op = base && diff(base.content, content);
    const applied = op && applyEdit(file, writer, id, base.rev, op);
    if(applied) {
      isMerged = true;
      broadcast(getViewers(file), { type: "FILE_EDIT", fileId: file.fileId, rev: file.rev, op: applied, userId: "" });
    }
  }
  const text = takeSnapshot(file);
  await releaseIfUnused(file);
  return { text, isMerged };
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
  if(!timer) updatePresence(file.workspaceId);
}

function stopEditing(file: OpenFile, clientId: string): void {
  const timer = file.editors.get(clientId);
  if(!timer) return;
  clearTimeout(timer);
  file.editors.delete(clientId);
  updatePresence(file.workspaceId);
}

// -- SAVING --

function scheduleSave(file: OpenFile): void {
  if(file.saveTimer) clearTimeout(file.saveTimer);
  const latest = file.dirtySince + MAX_SAVE_DELAY - Date.now();
  file.saveTimer = setTimeout(async () => {
    file.saveTimer = null;
    await save(file);
    await releaseIfUnused(file); // only if saving failed when the last viewer left
  }, Math.max(0, Math.min(SAVE_DELAY, latest)));
}

/** Saves the file if it has unsaved edits. Resolves once no save of it is running anymore. */
function save(file: OpenFile): Promise<void> {
  file.saving = file.saving.then(async () => {
    if(!file.isDirty || files.get(file.fileId) !== file) return;
    if(file.saveTimer) clearTimeout(file.saveTimer);
    file.saveTimer = null;
    // Cleared before saving, so that edits arriving meanwhile mark the file dirty again.
    file.isDirty = false;
    const content = takeSnapshot(file);
    try {
      await saveFileContent(file.fileId, content);
    } catch (err: any) {
      console.error(`[Files] Could not save ${file.path}, trying again:`, err.message);
      file.isDirty = true;
      file.dirtySince = Date.now();
      if(!file.saveTimer) scheduleSave(file);
      return;
    }
    // Deleted, or edited again: then the next save sends the content.
    if(files.get(file.fileId) !== file || file.isDirty) return;
    // Everybody else gets the new content on disk.
    const others = getSessionUsers(file.workspaceId).filter((user) => !file.viewers.has(user.clientId));
    broadcastSync(others, { type: "FILE_CONTENT", path: file.path, content, version: nextVersion() });
  });
  return file.saving;
}

/** Used on shutdown. */
export async function saveAll(): Promise<void> {
  await Promise.all(Array.from(files.values(), save));
}
