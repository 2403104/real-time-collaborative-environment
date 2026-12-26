// Messages about open files.
import { computeHash, createNodes, getNode, withTreeLock } from "../db/operation";
import { normalizeEol } from "../ot/textOperation";
import {
  adjustCursors, applyEdit, closeFile, getFileOf, getLastEditId, getSessionFiles, getViewers, markEditing, openFile, takeSnapshot,
} from "../session/openFiles";
import { broadcast, broadcastSync, ConnectedUser, getSessionUsers, nextVersion, send, sendError, sendSync } from "../session/sessionManager";
import { isSharedPath, MAX_FILE_LENGTH } from "../utils/paths";
import { checkSpace } from "./treeMessages";

/**
 * Answers with FILE_SYNC, the content all further edits refer to. Clients leave out `content` if
 * the server should know the file already; if it does not, the answer is FILE_MISSING.
 */
export async function handleFileOpen(user: ConnectedUser, message: any): Promise<void> {
  const { path, openId, content, afterTree } = message;
  user.waitingOpens = user.waitingOpens.filter((waiting) => waiting.path !== path); // replaced by this one
  if(Number.isSafeInteger(afterTree) && afterTree > user.treeDone) {
    // Sent after renaming or deleting something, but /live was faster than /sync. Continues in
    // continueWaitingOpens(); edits in other files do not have to wait.
    if(user.waitingOpens.length < 1000) user.waitingOpens.push(message);
    return;
  }
  if(!isSharedPath(path) || typeof openId !== "string") {
    sendError(user.ws, "INVALID_PATH", `This file cannot be shared: ${path}`);
    return;
  }
  let node = await getNode(user.workspaceId, path);
  if(!node && typeof content === "string" && content.length <= MAX_FILE_LENGTH) {
    // Not known yet, for example created outside of VS Code.
    await withTreeLock(user.workspaceId, async () => {
      const file = { path, content: normalizeEol(content) };
      if(await getNode(user.workspaceId, path) || !await checkSpace(user, [file], 0)) return;
      const version = nextVersion();
      const { files, folders } = await createNodes(user.workspaceId, [file], []);
      if(files.length === 0) return;
      const message = { type: "CREATED" as const, files: files.map((file) => ({ ...file, version })), folders };
      broadcastSync(getSessionUsers(user.workspaceId), message, user);
    });
    node = await getNode(user.workspaceId, path);
    if(!node) return; // no space, or inside of something that is a file
  }
  if(!node && content === undefined) {
    send(user.ws, { type: "FILE_MISSING", openId });
    return;
  }
  if(node?.type !== "file") {
    sendError(user.ws, "NOT_A_FILE", `Cannot open ${path}`);
    return;
  }
  const file = await openFile(user, node);
  // No await from here on: the user must not miss edits made after the content was read.
  send(user.ws, {
    type: "FILE_SYNC",
    openId,
    fileId: file.fileId,
    content: takeSnapshot(file),
    version: nextVersion(),
    rev: file.rev,
    lastEditId: getLastEditId(file, user),
  });
  broadcast(getViewers(file), { type: "CURSOR_REQUEST", fileId: file.fileId }, user);
}

/** Called when a CREATE, DELETE or RENAME of the user is done. */
export function continueWaitingOpens(user: ConnectedUser): void {
  const waiting = user.waitingOpens;
  user.waitingOpens = [];
  for(const message of waiting) user.enqueueLive(() => handleFileOpen(user, message));
}

export async function handleFileClose(user: ConnectedUser, message: any): Promise<void> {
  user.waitingOpens = user.waitingOpens.filter((waiting) => waiting.path !== message.path);
  const file = getFileOf(user, message.fileId)
    // Closed before FILE_SYNC arrived: the client does not know the fileId yet.
    ?? getFileOf(user, getSessionFiles(user.workspaceId).find((open) => open.path === message.path)?.fileId);
  if(!file) return;
  // From now on the file on disk of this user follows the session again. `hash` is what it has.
  const content = takeSnapshot(file);
  if(typeof message.hash === "string" && (message.hash !== computeHash(content) || message.path !== file.path)) {
    sendSync(user, { type: "FILE_CONTENT", path: file.path, content, version: nextVersion() });
  }
  await closeFile(user, file);
}

export function handleFileEdit(user: ConnectedUser, message: any): void {
  const { fileId, id, rev, op } = message;
  const file = getFileOf(user, fileId);
  const applied = file && typeof id === "string" ? applyEdit(file, user.clientId, id, rev, op) : null;
  if(!file || !applied) {
    // The client is out of step with the server: it has to load the file again.
    console.warn(`[Files] Rejected an edit by ${user.username}, asking to reopen the file`);
    if(typeof fileId === "string") send(user.ws, { type: "FILE_REOPEN", fileId, id: typeof id === "string" ? id : "" });
    return;
  }
  // No await between applying and sending: everybody has to receive edits in revision order.
  send(user.ws, { type: "FILE_ACK", fileId, id, rev: file.rev });
  broadcast(getViewers(file), { type: "FILE_EDIT", fileId, rev: file.rev, op: applied, userId: user.userId }, user);
  markEditing(file, user.clientId);
}

export function handleCursor(user: ConnectedUser, message: any): void {
  const file = getFileOf(user, message.fileId);
  const ranges = file && adjustCursors(file, message.rev, message.ranges);
  if(file && ranges) {
    broadcast(getViewers(file), { type: "CURSOR", fileId: file.fileId, userId: user.userId, ranges }, user);
  }
}
