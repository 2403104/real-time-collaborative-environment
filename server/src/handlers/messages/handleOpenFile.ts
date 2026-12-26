import { ConnectedUser, getUserFromWs, userEntersFile } from "../../session/sessionManager";
import { getFileContent, getNodeByPath, getOrCreateFileNodeByPath } from "../../db/operation";
import { broadcastFileCreated, broadcastSessionState, sendError, sendFileSync } from "../../broadcast";
import engine from "../../engine/index";
import { normalizeEol } from "../../ot/textOperation";
import { getLastEditId, getRevision, startRevisions } from "../../ot/revisions";
import { markDirty, registerFileInDirtyTracker } from "../../timers/dirtyTracker";

/**
 * Opens a file for a user and answers with FILE_SYNC, the content all further edits refer to.
 * `content` is the user's local text. It is only used if the server has nothing stored yet.
 */
export async function handleOpenFile(user: ConnectedUser, message: {filePath: string, openId: string, content?: string}) : Promise<void> {
  const {sessionKey, workspaceId, username} = user;
  const {filePath} = message;
  if(!filePath) {
    sendError(user.ws, "MISSING_PATH", "FILE_OPEN requires path.");
    return;  
  }
  const isNew = !(await getNodeByPath(workspaceId, filePath));
  const node = await getOrCreateFileNodeByPath(workspaceId, filePath);
  if(!node) {
    sendError(user.ws, "FILE_NOT_FOUND", `File not found: ${filePath}`);
    return;
  }

  if(node.type != "file") {
    sendError(user.ws, "NOT_A_FILE", `Path is not a file: ${filePath}`);
    return;
  }
  if(isNew) broadcastFileCreated(sessionKey, filePath);
  
  const fileId = node._id.toString();
  if(!engine.isFileOpen(sessionKey, fileId)) {
    const stored = normalizeEol(await getFileContent(fileId));
    // Another user may have opened it while we were loading.
    if(!engine.isFileOpen(sessionKey, fileId)) {
      const content = stored || normalizeEol(message.content ?? "");
      engine.openFile(sessionKey, fileId, filePath, content);
      startRevisions(sessionKey, fileId, content);
      registerFileInDirtyTracker(sessionKey, fileId);
      if(content !== stored) markDirty(sessionKey, fileId);
    }
  }

  // No await from here on: the user must not miss edits made after the content was read.
  if(!getUserFromWs(user.ws)) return;
  userEntersFile(sessionKey, user.userId, fileId, filePath);
  engine.setViewer(sessionKey, fileId, username);
  sendFileSync(
    user,
    filePath,
    message.openId,
    engine.getBuffer(sessionKey, fileId),
    getRevision(sessionKey, fileId),
    getLastEditId(sessionKey, fileId, user.userId)
  );
  broadcastSessionState(sessionKey, engine.getAllFileStates(sessionKey));
  console.log(
    `[OpenFile] ${username} viewing ${filePath} in session ${sessionKey}`
  );
}
