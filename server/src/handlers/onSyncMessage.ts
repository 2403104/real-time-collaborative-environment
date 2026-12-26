import { withTreeLock } from "../db/operation";
import { ConnectedUser, sendSync } from "../session/sessionManager";
import { continueWaitingOpens } from "./fileMessages";
import { ChangeResult, handleCreate, handleDelete, handleRename, handleSyncRequest, handleUpdate } from "./treeMessages";

type Handler = (user: ConnectedUser, message: any) => Promise<ChangeResult | void>;

/** Changes to the tree. The client numbers them and sends them again until they are confirmed. */
const treeHandlers = new Map<unknown, Handler>(Object.entries({
  CREATE: handleCreate,
  UPDATE: handleUpdate,
  DELETE: handleDelete,
  RENAME: handleRename,
}));

export async function onSyncMessage(user: ConnectedUser, data: Buffer): Promise<void> {
  let message: any;
  try {
    message = JSON.parse(data.toString());
  } catch {
    sendSync(user, { type: "ERROR", code: "INVALID_JSON", message: "Message payload must be valid JSON" });
    return;
  }
  const handler = treeHandlers.get(message?.type);
  if(!handler && message?.type !== "SYNC_REQUEST") {
    sendSync(user, {
      type: "ERROR", code: "UNKNOWN_TYPE", message: "The server does not know this message. Update the server and the extension.",
    });
    return;
  }
  let result: ChangeResult = { ok: true };
  try {
    // Two users changing the tree at the same time must not get in each other's way.
    if(handler) result = await withTreeLock(user.workspaceId, () => handler(user, message)) ?? result;
    else await handleSyncRequest(user, message);
  } catch (err: any) {
    result = { ok: false };
    console.error(`[Server] Could not process ${message.type} from ${user.username}:`, err);
    sendSync(user, { type: "ERROR", code: "SERVER_ERROR", message: `The server could not process ${message.type}` });
  }
  if(handler && Number.isSafeInteger(message.seq)) {
    user.treeDone = message.seq;
    sendSync(user, { type: "TREE_ACK", seq: message.seq, ...result });
    continueWaitingOpens(user);
  }
}
