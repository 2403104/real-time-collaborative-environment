import { ConnectedUser, getFileIdByPath, userLeavesFile } from "../../session/sessionManager";
import { sendError, broadcastSessionState } from "../../broadcast";
import engine from "../../engine";
import { releaseFileIfUnused } from "../../timers/dirtyTracker";

export async function handleCloseFile(user: ConnectedUser, message: {filePath: string}) : Promise<void> {
  const {sessionKey, userId, username} = user;
  const {filePath} = message;
  if(!filePath) {
    sendError(user.ws, "MISSING_PATH", "FILE_CLOSE requires path.");
    return;  
  }
  const fileId = getFileIdByPath(sessionKey, filePath);
  if(!fileId) return;

  leaveFile(sessionKey, userId, username, fileId);
  await releaseFileIfUnused(sessionKey, fileId);
  broadcastSessionState(sessionKey, engine.getAllFileStates(sessionKey));
  console.log(
    `[CloseFile] ${username} closed ${filePath} in session ${sessionKey}`
  );
}

export function leaveFile(sessionKey: string, userId: string, username: string, fileId: string): void {
  engine.clearViewer(sessionKey, fileId, username);
  if(engine.getModifyingUser(sessionKey, fileId) === username) {
    engine.clearModifyingUser(sessionKey, fileId);
  }
  userLeavesFile(sessionKey, userId, fileId);
}
