// What only the person who started the session can do. The key alone gives nobody these rights.
import { changeSessionKey, deleteWorkspace, isOwnerToken, withTreeLock } from "../db/operation";
import { discardFilesIn } from "../session/openFiles";
import { broadcast, ConnectedUser, getSessionUsers, send, sendError } from "../session/sessionManager";
import { onDisconnect } from "./onDisconnect";

const REMOVED = 4001;
const DELETED = 4002;

function checkOwner(user: ConnectedUser): boolean {
  if(!user.isOwner) sendError(user.ws, "NOT_OWNER", "Only the person who started the session can do this.");
  return user.isOwner;
}

/** Sent after rejoining. The token was given to whoever started the session. */
export async function handleClaimOwner(user: ConnectedUser, message: any): Promise<void> {
  if(typeof message.token !== "string" || !await isOwnerToken(user.workspaceId, message.token)) return;
  user.isOwner = true;
  send(user.ws, { type: "OWNER" });
}

/** Everybody who is connected stays in and gets the new key; the old one stops working. */
export async function handleChangeKey(user: ConnectedUser): Promise<void> {
  if(checkOwner(user)) await changeKey(user);
}

/** `removed` cannot use the old key anymore and does not get the new one. */
async function changeKey(user: ConnectedUser, removed?: ConnectedUser): Promise<void> {
  const sessionKey = await changeSessionKey(user.workspaceId);
  if(removed) await disconnectUser(removed, REMOVED, "REMOVED", "You were removed from the session.");
  broadcast(getSessionUsers(user.workspaceId), { type: "KEY_CHANGED", sessionKey, by: user.username });
}

/** Also changes the key: otherwise the person could simply join again. */
export async function handleRemoveUser(user: ConnectedUser, message: any): Promise<void> {
  if(!checkOwner(user)) return;
  const person = getSessionUsers(user.workspaceId).find(({ userId }) => userId === message.userId);
  if(person && person !== user) await changeKey(user, person);
}

export async function handleDeleteSession(user: ConnectedUser): Promise<void> {
  if(!checkOwner(user)) return;
  const { workspaceId } = user;
  await withTreeLock(workspaceId, async () => {
    discardFilesIn(workspaceId, "");
    const reason = `${user.username} deleted the session. Your files stay on your computer.`;
    await Promise.all(getSessionUsers(workspaceId).map((person) => disconnectUser(person, DELETED, "SESSION_DELETED", reason)));
    await deleteWorkspace(workspaceId);
  });
  console.log(`[Session] ${user.username} deleted a session`);
}

async function disconnectUser(user: ConnectedUser, closeCode: number, code: string, message: string): Promise<void> {
  user.isRemoved = true; // nothing that is still waiting is handled anymore
  sendError(user.ws, code, message);
  user.ws.close(closeCode, code);
  await onDisconnect(user);
}
