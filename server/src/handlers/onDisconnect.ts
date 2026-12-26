import { touchWorkspace } from "../db/operation";
import { closeFile, getFileOf, getSessionFiles } from "../session/openFiles";
import { updatePresence } from "../session/presence";
import { ConnectedUser, getSessionUsers, isConnected, removeUser } from "../session/sessionManager";

/** The connection was closed, or somebody was removed from the session. */
export async function onDisconnect(user: ConnectedUser): Promise<void> {
  if(!isConnected(user)) return; // removed already, or reconnected with a new socket
  const files = getSessionFiles(user.workspaceId).filter((file) => getFileOf(user, file.fileId));
  removeUser(user);
  updatePresence(user.workspaceId);
  console.log(`[Disconnect] ${user.username} left`);
  await Promise.all(files.map((file) => closeFile(user, file)));
  if(getSessionUsers(user.workspaceId).length === 0) await touchWorkspace(user.workspaceId);
}
