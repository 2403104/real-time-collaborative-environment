// Messages about files and folders on disk.
import {
  computeHash, createNodes, deleteNodes, FileData, getAllNodes, getFileContent, getFileContents, getFileHashes, getNode, renameNodes,
} from "../db/operation";
import { normalizeEol } from "../ot/textOperation";
import { discardFilesIn, getSessionFiles, getText, renameFilesIn } from "../session/openFiles";
import { broadcast, ConnectedUser, getSessionUsers, send, sendError } from "../session/sessionManager";
import { isInside, isSharedPath, MAX_FILE_LENGTH } from "../utils/paths";

const CHUNK_LENGTH = 1024 * 1024; // characters per SYNC_FILES message
const FILES_PER_QUERY = 100;

function toOthers(user: ConnectedUser, message: Parameters<typeof broadcast>[1]): void {
  broadcast(getSessionUsers(user.sessionKey), message, user);
}

export async function handleCreate(user: ConnectedUser, message: any): Promise<void> {
  const files: FileData[] = (Array.isArray(message.files) ? message.files : [])
    .filter((file: any) => isSharedPath(file?.path) && typeof file.content === "string" && file.content.length <= MAX_FILE_LENGTH)
    .map(({ path, content }: FileData) => ({ path, content: normalizeEol(content) }));
  const folders: string[] = (Array.isArray(message.folders) ? message.folders : []).filter(isSharedPath);
  const created = await createNodes(user.workspaceId, files, folders);
  if(created.files.length > 0 || created.folders.length > 0) toOthers(user, { type: "CREATED", ...created });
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

  const existing = await getNode(user.workspaceId, newPath);
  if(existing) {
    // Somebody else has created it meanwhile. Keep both files: undo the rename for this user.
    sendError(user.ws, "PATH_EXISTS", `${newPath} already exists in the session`);
    send(user.ws, { type: "RENAMED", oldPath: newPath, newPath: oldPath });
    if(existing.type === "file") {
      const open = getSessionFiles(user.sessionKey).find((file) => file.fileId === existing.id);
      send(user.ws, { type: "FILE_CONTENT", path: newPath, content: open ? getText(open) : await getFileContent(existing.id) ?? "" });
    }
    return;
  }
  if(!await renameNodes(user.workspaceId, oldPath, newPath)) return;
  renameFilesIn(user.sessionKey, oldPath, newPath);
  toOthers(user, { type: "RENAMED", oldPath, newPath });
}

/**
 * Brings the folder of a joining user up to date. The client sends the hashes of its files
 * and gets everything that is missing or different.
 */
export async function handleSyncRequest(user: ConnectedUser, message: any): Promise<void> {
  const local = new Map<string, unknown>(Object.entries(message.files ?? {}));
  const nodes = await getAllNodes(user.workspaceId);
  const fileNodes = nodes.filter((node) => node.type === "file");
  const hashes = await getFileHashes(fileNodes.map((node) => node.id));

  // Open files can be newer than the database.
  const getOpenTexts = () => new Map(getSessionFiles(user.sessionKey).map((file) => [file.fileId, getText(file)]));
  for(const [fileId, text] of getOpenTexts()) hashes.set(fileId, computeHash(text));

  const outdated = fileNodes.filter((node) => local.get(node.path) !== hashes.get(node.id));
  const known = new Set(fileNodes.map((node) => node.path));
  send(user.ws, {
    type: "SYNC_START",
    total: outdated.length,
    extraFiles: [...local.keys()].filter((path) => !known.has(path)),
  });

  let files: FileData[] = [];
  let length = 0;
  const flush = (folders: string[] = []) => {
    if(files.length > 0 || folders.length > 0) send(user.ws, { type: "SYNC_FILES", files, folders });
    files = [];
    length = 0;
  };
  flush(nodes.filter((node) => node.type === "folder").map((node) => node.path));
  for(let i = 0; i < outdated.length; i += FILES_PER_QUERY) {
    const batch = outdated.slice(i, i + FILES_PER_QUERY);
    const contents = await getFileContents(batch.map((node) => node.id));
    const openTexts = getOpenTexts();
    for(const node of batch) {
      const content = openTexts.get(node.id) ?? contents.get(node.id) ?? "";
      files.push({ path: node.path, content });
      length += content.length;
      if(length >= CHUNK_LENGTH) flush();
    }
  }
  flush();
  send(user.ws, { type: "SYNC_DONE" });
}
