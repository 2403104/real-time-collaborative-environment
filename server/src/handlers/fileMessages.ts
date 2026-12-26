// Messages about open files.
import { createNodes, getNode, withTreeLock } from "../db/operation";
import { normalizeEol } from "../ot/textOperation";
import {
  adjustCursors, applyEdit, closeFile, getFileOf, getLastEditId, getSessionFiles, getText, getViewers, markEditing, openFile,
} from "../session/openFiles";
import { broadcast, ConnectedUser, getSessionUsers, send, sendError } from "../session/sessionManager";
import { isSharedPath, MAX_FILE_LENGTH } from "../utils/paths";

/** Answers with FILE_SYNC, the content all further edits refer to. */
export async function handleFileOpen(user: ConnectedUser, message: any): Promise<void> {
  const { path, openId, content } = message;
  if(!isSharedPath(path) || typeof openId !== "string") {
    sendError(user.ws, "INVALID_PATH", `This file cannot be shared: ${path}`);
    return;
  }
  let node = await getNode(user.workspaceId, path);
  if(!node && typeof content === "string" && content.length <= MAX_FILE_LENGTH) {
    // Not known yet, for example created outside of VS Code.
    await withTreeLock(user.workspaceId, async () => {
      const created = await createNodes(user.workspaceId, [{ path, content: normalizeEol(content) }], []);
      if(created.files.length > 0) broadcast(getSessionUsers(user.sessionKey), { type: "CREATED", ...created }, user);
    });
    node = await getNode(user.workspaceId, path);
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
    content: getText(file),
    rev: file.rev,
    lastEditId: getLastEditId(file, user),
  });
  broadcast(getViewers(file), { type: "CURSOR_REQUEST", fileId: file.fileId }, user);
}

export async function handleFileClose(user: ConnectedUser, message: any): Promise<void> {
  const file = getFileOf(user, message.fileId)
    // Closed before FILE_SYNC arrived: the client does not know the fileId yet.
    ?? getFileOf(user, getSessionFiles(user.sessionKey).find((open) => open.path === message.path)?.fileId);
  if(file) await closeFile(user, file);
}

export function handleFileEdit(user: ConnectedUser, message: any): void {
  const { fileId, id, rev, op } = message;
  const file = getFileOf(user, fileId);
  const applied = file && typeof id === "string" ? applyEdit(file, user.clientId, id, rev, op) : null;
  if(!file || !applied) {
    // The client is out of step with the server: it has to load the file again.
    console.warn(`[Files] Rejected an edit by ${user.username}, asking to reopen the file`);
    if(typeof fileId === "string") send(user.ws, { type: "FILE_REOPEN", fileId });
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
