import { randomUUID } from "crypto";
import { WebSocket } from "ws";
import config from "../config";
import { createWorkspace, findOrCreateUser, getWorkspaceBySessionKey, touchWorkspace } from "../db/operation";
import Session from "../models/Session";
import { PROTOCOL_VERSION } from "../protocol";
import { mayCreateSession } from "../session/limits";
import { closeFile, getFileOf, getSessionFiles } from "../session/openFiles";
import { updatePresence } from "../session/presence";
import { addUser, ConnectedUser, getSessionUsers, getUser, send, sendError } from "../session/sessionManager";
import { Enqueue, REFUSED } from "../session/socket";

export function refuse(ws: WebSocket, code: string, message: string): null {
  sendError(ws, code, message);
  ws.close(REFUSED, code);
  return null;
}

export function refuseVersion(ws: WebSocket): null {
  return refuse(ws, "WRONG_VERSION", "Server and extension have different versions. Update both, then reload this window.");
}

/** Text from a client, on one line and without characters that change how it is displayed. */
function cleanText(value: unknown, maxLength: number): string {
  if(typeof value !== "string") return "";
  return value.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, "").trim().slice(0, maxLength);
}

function isId(value: unknown): value is string {
  return typeof value === "string" && value.length >= 16 && value.length <= 200;
}

/** First message on /live: starts or joins a session. Returns null if it was refused. */
export async function onLiveHello(ws: WebSocket, address: string, hello: any, enqueueLive: Enqueue): Promise<ConnectedUser | null> {
  if(hello?.protocol !== PROTOCOL_VERSION) return refuseVersion(ws);
  const { action, machineId, clientId, sessionKey } = hello;
  const username = cleanText(hello.username, 40);
  const isNew = action === "new_session";
  if(!isId(machineId) || !isId(clientId) || !username || (!isNew && action !== "join_session")) {
    return refuse(ws, "MISSING_PARAMS", "The request is incomplete.");
  }
  if(isNew && !mayCreateSession(address)) {
    return refuse(ws, "TOO_MANY_SESSIONS", "Too many sessions were started from your network. Try again in an hour.");
  }

  const ownerToken = isNew ? randomUUID() : undefined;
  let workspace;
  if(ownerToken) {
    const { _id } = await findOrCreateUser(machineId, username);
    workspace = await createWorkspace(cleanText(hello.workspaceName, 200) || "workspace", _id, ownerToken);
  } else {
    workspace = typeof sessionKey === "string" ? await getWorkspaceBySessionKey(sessionKey.trim()) : null;
    if(!workspace) {
      return refuse(ws, "SESSION_NOT_FOUND", "There is no session with this key. It may have been changed or deleted: ask for a new one.");
    }
    const { _id } = await findOrCreateUser(machineId, username);
    await Session.updateOne({ workspaceId: workspace._id }, { $addToSet: { totalUsers: _id } });
    await touchWorkspace(String(workspace._id));
  }
  const workspaceId = String(workspace._id);
  const { usersPerSession } = config.limits;
  if(usersPerSession && !getUser(workspaceId, clientId) && getSessionUsers(workspaceId).length >= usersPerSession) {
    return refuse(ws, "SESSION_FULL", `This session is full (${usersPerSession} people).`);
  }
  if(ws.readyState !== WebSocket.OPEN) return null;

  const user = addUser({ ws, clientId, username, workspaceId, enqueueLive, isOwner: isNew });
  // Left over if the previous connection of this client broke; it will open its files again.
  const stale = getSessionFiles(workspaceId).filter((file) => getFileOf(user, file.fileId));
  await Promise.all(stale.map((file) => closeFile(user, file)));

  send(ws, {
    type: "SESSION_READY", isNew, sessionId: workspaceId, sessionKey: workspace.sessionKey, ownerToken,
    userId: user.userId, username: user.username,
  });
  updatePresence(workspaceId);
  console.log(`[Connection] ${user.username} ${isNew ? "created" : "joined"} a session`);
  return user;
}

/** A client connects to /sync after it was accepted on /live. */
export function onSyncHello(ws: WebSocket, hello: any): ConnectedUser | null {
  const user = typeof hello?.sessionId === "string" && isId(hello.clientId) ? getUser(hello.sessionId, hello.clientId) : null;
  if(!user) {
    ws.close(1008, "Connect to /live first"); // the client tries again
    return null;
  }
  user.syncWs?.terminate();
  user.syncWs = ws;
  send(ws, { type: "SYNC_READY" });
  return user;
}
