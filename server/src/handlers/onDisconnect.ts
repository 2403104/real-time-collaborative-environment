import { WebSocket } from "ws";
import { closeFile, getFileOf, getSessionFiles } from "../session/openFiles";
import { updatePresence } from "../session/presence";
import { getUserFromWs, removeUser } from "../session/sessionManager";

export async function onDisconnect(ws: WebSocket): Promise<void> {
  const user = getUserFromWs(ws);
  if(!user) return; // never joined, or reconnected with a new socket
  const files = getSessionFiles(user.sessionKey).filter((file) => getFileOf(user, file.fileId));
  removeUser(user);
  updatePresence(user.sessionKey);
  console.log(`[Disconnect] ${user.username} left`);
  await Promise.all(files.map((file) => closeFile(user, file)));
}
