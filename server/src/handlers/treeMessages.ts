// Messages about files and folders on disk.
import {
  computeHash, createNodes, deleteNodes, FileData, getAllNodes, getFileContent, getFileContents, getFileHashes, getNode, getNodes,
  renameNodes, withTreeLock,
} from "../db/operation";
import { normalizeEol } from "../ot/textOperation";
import { discardFilesIn, getSessionFiles, getText, renameFilesIn } from "../session/openFiles";
import { SyncMessage, VersionedFile } from "../protocol";
import { broadcastSync, ConnectedUser, getSessionUsers, nextVersion, sendSync } from "../session/sessionManager";
import { isInside, isSharedPath, MAX_FILE_LENGTH } from "../utils/paths";

const CHUNK_LENGTH = 1024 * 1024; // characters per SYNC_FILES message
const FILES_PER_QUERY = 100;

function toOthers(user: ConnectedUser, message: SyncMessage): void {
  broadcastSync(getSessionUsers(user.sessionKey), message, user);
}

export async function handleCreate(user: ConnectedUser, message: any): Promise<void> {
  const files: FileData[] = (Array.isArray(message.files) ? message.files : [])
    .filter((file: any) => isSharedPath(file?.path) && typeof file.content === "string" && file.content.length <= MAX_FILE_LENGTH)
    .map(({ path, content }: FileData) => ({ path, content: normalizeEol(content) }));
  const folders: string[] = (Array.isArray(message.folders) ? message.folders : []).filter(isSharedPath);
  const version = nextVersion(); // before creating: somebody may open and change a file right after
  const created = await createNodes(user.workspaceId, files, folders);
  if(created.files.length === 0 && created.folders.length === 0) return;
  toOthers(user, { type: "CREATED", files: created.files.map((file) => ({ ...file, version })), folders: created.folders });
}

export async function handleDelete(user: ConnectedUser, message: any): Promise<void> {
  const { path } = message;
  if(!isSharedPath(path) || !await deleteNodes(user.workspaceId, path)) return;
  discardFilesIn(user.sessionKey, path);
  toOthers(user, { type: "DELETED", path, by: user.username });
}

export async function handleRename(user: ConnectedUser, message: any): Promise<void> {
  const { oldPath, newPath } = message;
  if(!isSharedPath(oldPath) || !isSharedPath(newPath) || isInside(newPath, oldPath)) return;

  if(!await getNode(user.workspaceId, oldPath)) return; // deleted, or done already and sent again
  const existing = await getNode(user.workspaceId, newPath);
  if(existing) {
    // Somebody else has created it meanwhile. Keep both files: undo the rename for this user.
    sendSync(user, { type: "ERROR", code: "PATH_EXISTS", message: `${newPath} already exists in the session` });
    sendSync(user, { type: "RENAMED", oldPath: newPath, newPath: oldPath });
    if(existing.type === "file") {
      const open = getSessionFiles(user.sessionKey).find((file) => file.fileId === existing.id);
      const stored = open ? "" : await getFileContent(existing.id) ?? "";
      sendSync(user, { type: "FILE_CONTENT", path: newPath, content: open ? getText(open) : stored, version: nextVersion() });
    }
    return;
  }
  if(!await renameNodes(user.workspaceId, oldPath, newPath)) return;
  renameFilesIn(user.sessionKey, oldPath, newPath);
  toOthers(user, { type: "RENAMED", oldPath, newPath });
}

/**
 * Brings the folder of a user up to date. The client sends the hashes of its files and gets
 * everything that is missing or different. SYNC_START comes first and tells the client enough to
 * start live editing; the contents follow in the background.
 */
export async function handleSyncRequest(user: ConnectedUser, message: any): Promise<void> {
  const local = new Map<string, unknown>(Object.entries(message.files ?? {}));
  const outdated = await withTreeLock(user.workspaceId, async () => {
    const nodes = await getAllNodes(user.workspaceId);
    const fileNodes = nodes.filter((node) => node.type === "file");
    const hashes = await getFileHashes(fileNodes.map((node) => node.id));
    // Open files can be newer than the database.
    for(const file of getSessionFiles(user.sessionKey)) hashes.set(file.fileId, computeHash(getText(file)));

    const missing = fileNodes.filter((node) => local.get(node.path) !== hashes.get(node.id));
    const known = new Set(fileNodes.map((node) => node.path));
    sendSync(user, {
      type: "SYNC_START",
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
    const sent = await withTreeLock(user.workspaceId, () => sendContents(user, ids));
    await sent.done; // wait for slow connections, without blocking anybody else
  }
  sendSync(user, { type: "SYNC_DONE" });
}

async function sendContents(user: ConnectedUser, ids: string[]): Promise<{ done: Promise<void> }> {
  const version = nextVersion(); // before reading: what is saved meanwhile is newer
  const [nodes, contents] = await Promise.all([getNodes(ids), getFileContents(ids)]);
  const open = new Map(getSessionFiles(user.sessionKey).map((file) => [file.fileId, file]));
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
    if(file?.viewers.has(user.clientId)) continue;
    const content = file ? getText(file) : contents.get(node.id) ?? "";
    files.push({ path: node.path, content, version });
    length += content.length;
    if(length >= CHUNK_LENGTH) flush();
  }
  flush();
  return { done };
}
