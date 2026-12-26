import { randomUUID } from "crypto";
import { IncomingMessage } from "http";
import { WebSocket } from "ws";
import { findOrCreateUser, getWorkspaceBySessionKey } from "../db/operation";
import Session from "../models/Session";
import Workspace from "../models/Workspace";
import { closeFile, getFileOf, getSessionFiles } from "../session/openFiles";
import { updatePresence } from "../session/presence";
import { PROTOCOL_VERSION } from "../protocol";
import { addUser, ConnectedUser, getUser, send, sendError } from "../session/sessionManager";

/** Close code for errors that will not go away by reconnecting. */
const REFUSED = 4000;

/** A client connects to /sync after it was accepted on /live. */
export function onSyncConnection(ws: WebSocket, req: IncomingMessage): ConnectedUser | null {
  const params = new URL(req.url ?? "", "http://localhost").searchParams;
  const user = getUser(params.get("sessionKey") ?? "", params.get("clientId") ?? "");
  if(!user) {
    ws.close(1008, "Connect to /live first"); // the client tries again
    return null;
  }
  user.syncWs?.terminate();
  user.syncWs = ws;
  send(ws, { type: "SYNC_READY" });
  return user;
}

export async function onConnection(
  ws: WebSocket,
  req: IncomingMessage,
  enqueueLive: ConnectedUser["enqueueLive"]
): Promise<void> {
  const refuse = (code: string, message: string) => {
    sendError(ws, code, message);
    ws.close(REFUSED, code);
  };
  try {
    const params = new URL(req.url ?? "", "http://localhost").searchParams;
    const action = params.get("action");
    const machineId = params.get("machineId");
    const clientId = params.get("clientId");
    const username = params.get("username")?.trim().slice(0, 40);
    const isNew = action === "new_session";

    if(params.get("protocol") !== PROTOCOL_VERSION) {
      refuse("WRONG_VERSION", "Server and extension have different versions. Update both, then reload this window.");
      return;
    }
    if(!machineId || !clientId || !username || (!isNew && action !== "join_session")) {
      refuse("MISSING_PARAMS", "The request is incomplete");
      return;
    }

    const user = await findOrCreateUser(machineId, username);
    let sessionKey: string;
    let workspaceId: string;
    if(isNew) {
      sessionKey = randomUUID();
      const workspace = await Workspace.create({
        sessionKey,
        name: params.get("workspaceName") || "workspace",
        ownerId: user._id,
      });
      workspaceId = workspace._id.toString();
      await Session.create({ sessionKey, workspaceId, totalUsers: [user._id] });
    } else {
      sessionKey = params.get("sessionKey") ?? "";
      const workspace = await getWorkspaceBySessionKey(sessionKey);
      if(!workspace) {
        refuse("SESSION_NOT_FOUND", "There is no session with this key");
        return;
      }
      workspaceId = workspace._id.toString();
      await Session.updateOne({ sessionKey }, { $addToSet: { totalUsers: user._id } });
    }
    if(ws.readyState !== WebSocket.OPEN) return;

    const connected = addUser({ ws, clientId, username, sessionKey, workspaceId, enqueueLive });
    // Left over if the previous connection of this client broke; it will open its files again.
    const stale = getSessionFiles(sessionKey).filter((file) => getFileOf(connected, file.fileId));
    await Promise.all(stale.map((file) => closeFile(connected, file)));

    send(ws, { type: "SESSION_READY", isNew, sessionKey, userId: connected.userId, username: connected.username });
    updatePresence(sessionKey);
    console.log(`[Connection] ${connected.username} ${isNew ? "created" : "joined"} a session`);
  } catch (err: any) {
    console.error("[Connection] Error:", err.message);
    ws.close(1011, "Internal server error"); // the client tries again
  }
}
