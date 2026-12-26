// Messages about files and folders on disk.
import config from "../config";
import {
  computeHash, createNodes, deleteNodes, FileData, getAllNodes, getFileContents, getFileHashes, getNode, getNodes, getUsage,
  renameNodes, withTreeLock,
} from "../db/operation";
import { normalizeEol } from "../ot/textOperation";
import { discardFilesIn, getSessionFiles, getText, renameFilesIn, takeSnapshot, updateFromDisk } from "../session/openFiles";
import { SyncMessage, VersionedFile } from "../protocol";
import { broadcastSync, ConnectedUser, getSessionUsers, nextVersion, sendError, sendSync } from "../session/sessionManager";
import { isInside, isSharedPath, MAX_FILE_LENGTH } from "../utils/paths";

const CHUNK_LENGTH = 1024 * 1024; // characters per SYNC_FILES message
const FILES_PER_QUERY = 100;

/** `isSame`: the file is now exactly what the client sent. Otherwise its new content was sent back. */
export interface ChangeResult {
  ok: boolean;
  isSame?: boolean;
  /** Not there anymore: deleted or renamed by somebody else at the same time. */
  isMissing?: boolean;
  /** The session is full. Trying again does not help. */
  isRefused?: boolean;
}

function toOthers(user: ConnectedUser, message: SyncMessage): void {
  broadcastSync(getSessionUsers(user.workspaceId), message, user);
}

/** Whether there is space for more files. If not, the user is told. Has to be called with the tree locked. */
export async function checkSpace(user: ConnectedUser, files: FileData[], folderCount: number): Promise<boolean> {
  const { filesPerSession, megabytesPerSession } = config.limits;
  const { nodes, size } = await getUsage(user.workspaceId);
  const added = files.reduce((sum, { content }) => sum + content.length, 0);
  if((!filesPerSession || nodes + files.length + folderCount <= filesPerSession)
    && (!megabytesPerSession || size + added <= megabytesPerSession * 1024 * 1024)) return true;
  sendError(user.ws, "SESSION_TOO_LARGE",
    `The session is full (${filesPerSession} files or ${megabytesPerSession} MB). New files are not shared anymore.`);
  return false;
}

export async function handleCreate(user: ConnectedUser, message: any): Promise<ChangeResult> {
  const files: FileData[] = (Array.isArray(message.files) ? message.files : [])
    .filter((file: any) => isSharedPath(file?.path) && typeof file.content === "string" && file.content.length <= MAX_FILE_LENGTH)
    .map(({ path, content }: FileData) => ({ path, content: normalizeEol(content) }));
  const folders: string[] = (Array.isArray(message.folders) ? message.folders : []).filter(isSharedPath);
  if(files.length + folders.length > 0 && !await checkSpace(user, files, folders.length)) return { ok: false, isRefused: true };
  const version = nextVersion(); // before creating: somebody may open and change a file right after
  const created = await createNodes(user.workspaceId, files, folders);
  if(created.files.length > 0 || created.folders.length > 0) {
    toOthers(user, { type: "CREATED", files: created.files.map((file) => ({ ...file, version })), folders: created.folders });
  }
  return { ok: true };
}

/** A file was changed on disk, by a command or another program. */
export async function handleUpdate(user: ConnectedUser, message: any): Promise<ChangeResult> {
  const { path, baseHash, content, seq } = message;
  if(!isSharedPath(path) || typeof content !== "string" || content.length > MAX_FILE_LENGTH) return { ok: false };
  const node = await getNode(user.workspaceId, path);
  if(!node) return { ok: false, isMissing: true };
  if(node.type !== "file") return { ok: false };
  const normalized = normalizeEol(content);
  const { text, isMerged } = await updateFromDisk(user, node, { id: String(seq), baseHash, content: normalized });
  // Merged with edits of others, or not based on anything known: this is the content now.
  if(text !== normalized) sendSync(user, { type: "FILE_CONTENT", path, content: text, version: nextVersion() });
  return { ok: isMerged, isSame: text === normalized };
}

/*
 * Two users may delete or rename the same thing at the same time. Whoever is second gets
 * ok = false: the folder of that user then differs from the session, and the client compares
 * everything with SYNC_REQUEST.
 */

export async function handleDelete(user: ConnectedUser, message: any): Promise<ChangeResult> {
  const { path } = message;
  if(!isSharedPath(path) || !await deleteNodes(user.workspaceId, path)) return { ok: false };
  discardFilesIn(user.workspaceId, path);
  toOthers(user, { type: "DELETED", path, by: user.username });
  return { ok: true };
}

export async function handleRename(user: ConnectedUser, message: any): Promise<ChangeResult> {
  const { oldPath, newPath } = message;
  if(!isSharedPath(oldPath) || !isSharedPath(newPath) || isInside(newPath, oldPath)) return { ok: false };
  if(await getNode(user.workspaceId, newPath)) return { ok: false };
  if(!await renameNodes(user.workspaceId, oldPath, newPath)) return { ok: false }; // is not there anymore
  renameFilesIn(user.workspaceId, oldPath, newPath);
  toOthers(user, { type: "RENAMED", oldPath, newPath });
  return { ok: true };
}

/**
 * Brings the folder of a user up to date. The client sends the hashes of its files and gets
 * everything that is missing or different. SYNC_START comes first and tells the client enough to
 * start live editing; the contents follow in the background.
 */
export async function handleSyncRequest(user: ConnectedUser, message: any): Promise<void> {
  const local = new Map<string, unknown>(Object.entries(message.files ?? {}));
  const outdated = await withTreeLock(user.workspaceId, async () => {
    const version = nextVersion();
    const nodes = await getAllNodes(user.workspaceId);
    const fileNodes = nodes.filter((node) => node.type === "file");
    const hashes = await getFileHashes(fileNodes.map((node) => node.id));
    // Open files can be newer than the database.
    for(const file of getSessionFiles(user.workspaceId)) hashes.set(file.fileId, computeHash(getText(file)));

    // The others have this content on disk now, so changes made there can refer to it.
    for(const file of getSessionFiles(user.workspaceId)) takeSnapshot(file);

    const missing = fileNodes.filter((node) => local.get(node.path) !== hashes.get(node.id));
    const known = new Set(fileNodes.map((node) => node.path));
    sendSync(user, {
      type: "SYNC_START",
      version,
      total: missing.length,
      extraFiles: [...local.keys()].filter((path) => !known.has(path)),
    });
    const folders = nodes.filter((node) => node.type === "folder").map((node) => node.path);
    if(folders.length > 0) sendSync(user, { type: "SYNC_FILES", files: [], folders });
    return missing.map((node) => node.id);
  });

  const { syncWs } = user;
  for(let i = 0; i < outdated.length && user.syncWs === syncWs; i += FILES_PER_QUERY) {
    const ids = outdated.slice(i, i + FILES_PER_QUERY);
    // Locked for each batch only, so that others can create and rename files in between.
    const sent = await withTreeLock(user.workspaceId, () => sendContents(user, ids, local));
    await sent.done; // wait for slow connections, without blocking anybody else
  }
  sendSync(user, { type: "SYNC_DONE" });
}

async function sendContents(user: ConnectedUser, ids: string[], local: Map<string, unknown>): Promise<{ done: Promise<void> }> {
  const version = nextVersion(); // before reading: what is saved meanwhile is newer
  const [nodes, contents] = await Promise.all([getNodes(ids), getFileContents(ids)]);
  const open = new Map(getSessionFiles(user.workspaceId).map((file) => [file.fileId, file]));
  let done = Promise.resolve();
  let files: VersionedFile[] = [];
  let length = 0;
  const flush = () => {
    if(files.length > 0) done = sendSync(user, { type: "SYNC_FILES", files, folders: [] });
    files = [];
    length = 0;
  };
  for(const node of nodes) { // as they are now: some may have been renamed or deleted
    const file = open.get(node.id);
    // Whoever has a file open gets it over /live. What is on its way here would soon be outdated.
    if(file?.viewers.has(user.clientId) && local.has(node.path)) continue;
    const content = file ? takeSnapshot(file) : contents.get(node.id) ?? "";
    files.push({ path: node.path, content, version });
    length += content.length;
    if(length >= CHUNK_LENGTH) flush();
  }
  flush();
  return { done };
}
