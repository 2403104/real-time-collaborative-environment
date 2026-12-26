import crypto from "crypto";
import { WebSocket } from "ws";
import { LiveMessage, SyncMessage } from "../protocol";

export interface ConnectedUser {
  /** The /live connection. The user is online as long as it is open. */
  ws: WebSocket;
  /** The /sync connection; null while it is not (yet) connected. */
  syncWs: WebSocket | null;
  /** Number of the last CREATE, DELETE or RENAME of this client that is done. */
  treeDone: number;
  /** FILE_OPEN messages that have to wait for a RENAME or DELETE sent before them on /sync. */
  waitingOpens: any[];
  /** Runs a task in order with the messages of the /live connection. */
  enqueueLive: (task: () => Promise<void>) => void;
  /** Chosen by the client and kept over reconnects. Secret: whoever knows it can take over the connection. */
  clientId: string;
  /** What other users see. */
  userId: string;
  username: string;
  /** Identifies the session. Its key is only needed to join, and can be changed. */
  workspaceId: string;
  /** Started the session, see ownerMessages.ts. */
  isOwner: boolean;
  /** Was removed from the session: whatever still arrives is ignored. */
  isRemoved: boolean;
}

const sessions = new Map<string, Map<string, ConnectedUser>>(); // workspaceId -> clientId -> user

/** More than this waiting for one client means that it does not keep up. */
const MAX_BUFFERED_BYTES = 64 * 1024 * 1024;

export function publicId(clientId: string): string {
  return crypto.createHash("sha256").update(clientId).digest("hex").slice(0, 16);
}

/** Two people may have the same name: the second one becomes "name (2)". */
function uniqueName(workspaceId: string, clientId: string, name: string): string {
  const taken = new Set(
    getSessionUsers(workspaceId).filter((user) => user.clientId !== clientId).map((user) => user.username)
  );
  let result = name;
  for(let n = 2; taken.has(result); n++) result = `${name} (${n})`;
  return result;
}

type NewUser = Omit<ConnectedUser, "userId" | "syncWs" | "treeDone" | "waitingOpens" | "isRemoved">;

export function addUser(user: NewUser): ConnectedUser {
  const connected: ConnectedUser = {
    ...user,
    syncWs: null,
    treeDone: 0,
    waitingOpens: [],
    isRemoved: false,
    userId: publicId(user.clientId),
    username: uniqueName(user.workspaceId, user.clientId, user.username),
  };
  let session = sessions.get(user.workspaceId);
  if(!session) sessions.set(user.workspaceId, session = new Map());
  // A reconnect can arrive before the old connection is noticed to be dead.
  const previous = session.get(user.clientId);
  if(previous) {
    previous.isRemoved = true;
    previous.ws.terminate();
    previous.syncWs?.terminate();
  }
  session.set(user.clientId, connected);
  return connected;
}

export function removeUser(user: ConnectedUser): void {
  user.syncWs?.close(1000);
  user.syncWs = null;
  const session = sessions.get(user.workspaceId);
  if(session?.get(user.clientId) !== user) return;
  session.delete(user.clientId);
  if(session.size === 0) sessions.delete(user.workspaceId);
}

/** False after leaving, and after reconnecting with a new connection. */
export function isConnected(user: ConnectedUser): boolean {
  return sessions.get(user.workspaceId)?.get(user.clientId) === user;
}

export function getActiveSessions(): string[] {
  return [...sessions.keys()];
}

export function getUser(workspaceId: string, clientId: string): ConnectedUser | null {
  return sessions.get(workspaceId)?.get(clientId) ?? null;
}

export function getSessionUsers(workspaceId: string): ConnectedUser[] {
  return Array.from(sessions.get(workspaceId)?.values() ?? []);
}

// -- SENDING --

export function send(ws: WebSocket, message: LiveMessage | SyncMessage): void {
  sendData(ws, JSON.stringify(message));
}

/** A client that does not keep up is disconnected before it fills the memory; it then connects again. */
function sendData(ws: WebSocket, data: string): void {
  if(ws.readyState !== WebSocket.OPEN) return;
  if(ws.bufferedAmount > MAX_BUFFERED_BYTES) ws.terminate();
  else ws.send(data);
}

/** Sends on /sync. Resolves once the data has left, so that large transfers do not pile up in memory. */
export function sendSync(user: ConnectedUser, message: SyncMessage): Promise<void> {
  const { syncWs } = user;
  return new Promise((resolve) => {
    if(syncWs?.readyState === WebSocket.OPEN) syncWs.send(JSON.stringify(message), () => resolve());
    else resolve();
  });
}

/** Users without a /sync connection get everything they miss when they connect it again. */
export function broadcastSync(users: Iterable<ConnectedUser>, message: SyncMessage, except?: ConnectedUser): void {
  const data = JSON.stringify(message);
  for(const user of users) {
    if(user !== except && user.syncWs) sendData(user.syncWs, data);
  }
}

let lastVersion = 0;

/**
 * Number for a file content that is read now; later ones are always higher. /live and /sync can
 * overtake each other, so clients ignore contents older than what they already have.
 */
export function nextVersion(): number {
  return lastVersion = Math.max(lastVersion + 1, Date.now()); // also increases over restarts
}

export function sendError(ws: WebSocket, code: string, message: string): void {
  send(ws, { type: "ERROR", code, message });
}

export function broadcast(users: Iterable<ConnectedUser>, message: LiveMessage, except?: ConnectedUser): void {
  const data = JSON.stringify(message); // once for all receivers
  for(const user of users) {
    if(user !== except) sendData(user.ws, data);
  }
}
