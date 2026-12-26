import { WebSocket } from "ws";
import { removeUser, getUserFromWs, getUserOpenFiles } from "../session/sessionManager";
import { removeActiveUser } from "../db/operation";
import { broadcastSessionState, broadcastTotalActiveUsers } from "../broadcast";
import { releaseFileIfUnused } from "../timers/dirtyTracker";
import { leaveFile } from "./messages/handleCloseFile";
import engine from "../engine/index"

export async function onDisconnect(ws: WebSocket) : Promise<void> {
  try {
    const user = getUserFromWs(ws);
    if(!user || user.ws !== ws) {
      // Already cleaned up, or the user has reconnected with a new socket.
      removeUser(ws);
      return;
    }
    const {sessionKey, userId, workspaceId, username} = user;

    const openFiles = getUserOpenFiles(sessionKey, userId);
    for(const fileId of openFiles) leaveFile(sessionKey, userId, username, fileId);
    removeUser(ws);

    // Saves the files nobody has open anymore, then closes them in the engine.
    await Promise.all(openFiles.map((fileId) => releaseFileIfUnused(sessionKey, fileId)));
    await removeActiveUser(workspaceId, userId);
    broadcastSessionState(sessionKey, engine.getAllFileStates(sessionKey));
    broadcastTotalActiveUsers(sessionKey);
    console.log(`[Disconnect] User ${username} left session ${sessionKey}`);
  } catch (err: any) {
    console.error("[Disconnect] error:", err.message);
  }
}
