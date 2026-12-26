import crypto from "crypto";
import { WebSocket } from "ws";
import { OutgoingMessage } from "../protocol";

export interface ConnectedUser {
  ws: WebSocket;
  /** Chosen by the client and kept over reconnects. Secret: whoever knows it can take over the connection. */
  clientId: string;
  /** What other users see. */
  userId: string;
  username: string;
  sessionKey: string;
  workspaceId: string;
}

const sessions = new Map<string, Map<string, ConnectedUser>>(); // sessionKey -> clientId -> user
const usersBySocket = new Map<WebSocket, ConnectedUser>();

export function publicId(clientId: string): string {
  return crypto.createHash("sha256").update(clientId).digest("hex").slice(0, 16);
}

/** Two people may have the same name: the second one becomes "name (2)". */
function uniqueName(sessionKey: string, clientId: string, name: string): string {
  const taken = new Set(
    getSessionUsers(sessionKey).filter((user) => user.clientId !== clientId).map((user) => user.username)
  );
  let result = name;
  for(let n = 2; taken.has(result); n++) result = `${name} (${n})`;
  return result;
}

export function addUser(user: Omit<ConnectedUser, "userId">): ConnectedUser {
  const connected: ConnectedUser = {
    ...user,
    userId: publicId(user.clientId),
    username: uniqueName(user.sessionKey, user.clientId, user.username),
  };
  let session = sessions.get(user.sessionKey);
  if(!session) sessions.set(user.sessionKey, session = new Map());
  // A reconnect can arrive before the old connection is noticed to be dead.
  const previous = session.get(user.clientId);
  if(previous) {
    usersBySocket.delete(previous.ws);
    previous.ws.terminate();
  }
  session.set(user.clientId, connected);
  usersBySocket.set(user.ws, connected);
  return connected;
}

export function removeUser(user: ConnectedUser): void {
  usersBySocket.delete(user.ws);
  const session = sessions.get(user.sessionKey);
  if(session?.get(user.clientId) !== user) return;
  session.delete(user.clientId);
  if(session.size === 0) sessions.delete(user.sessionKey);
}

export function getUserFromWs(ws: WebSocket): ConnectedUser | null {
  return usersBySocket.get(ws) ?? null;
}

export function getUser(sessionKey: string, clientId: string): ConnectedUser | null {
  return sessions.get(sessionKey)?.get(clientId) ?? null;
}

export function getSessionUsers(sessionKey: string): ConnectedUser[] {
  return Array.from(sessions.get(sessionKey)?.values() ?? []);
}

// -- SENDING --

export function send(ws: WebSocket, message: OutgoingMessage): void {
  if(ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
}

export function sendError(ws: WebSocket, code: string, message: string): void {
  send(ws, { type: "ERROR", code, message });
}

export function broadcast(users: Iterable<ConnectedUser>, message: OutgoingMessage, except?: ConnectedUser): void {
  const data = JSON.stringify(message); // once for all receivers
  for(const user of users) {
    if(user !== except && user.ws.readyState === WebSocket.OPEN) user.ws.send(data);
  }
}
