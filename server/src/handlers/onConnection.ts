import { randomUUID } from "crypto";
import { IncomingMessage } from "http";
import { WebSocket } from "ws";
import { findOrCreateUser, getWorkspaceBySessionKey } from "../db/operation";
import Session from "../models/Session";
import Workspace from "../models/Workspace";
import { closeFile, getFileOf, getSessionFiles } from "../session/openFiles";
import { updatePresence } from "../session/presence";
import { addUser, send, sendError } from "../session/sessionManager";

/** Close code for errors that will not go away by reconnecting. */
const REFUSED = 4000;

export async function onConnection(ws: WebSocket, req: IncomingMessage): Promise<void> {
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

    if(!machineId || !clientId || !username || (!isNew && action !== "join_session")) {
      refuse("MISSING_PARAMS", "The server needs a newer version of the extension");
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

    const connected = addUser({ ws, clientId, username, sessionKey, workspaceId });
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
