import { withTreeLock } from "../db/operation";
import { ConnectedUser, sendError } from "../session/sessionManager";
import { handleCursor, handleFileClose, handleFileEdit, handleFileOpen } from "./fileMessages";
import { handleCreate, handleDelete, handleRename, handleSyncRequest } from "./treeMessages";

type Handler = (user: ConnectedUser, message: any) => Promise<void> | void;

/** Two users changing the tree at the same time must not get in each other's way. */
function exclusive(handler: Handler): Handler {
  return (user, message) => withTreeLock(user.workspaceId, async () => handler(user, message));
}

const handlers = new Map<unknown, Handler>(Object.entries({
  SYNC_REQUEST: exclusive(handleSyncRequest),
  CREATE: exclusive(handleCreate),
  DELETE: exclusive(handleDelete),
  RENAME: exclusive(handleRename),
  FILE_OPEN: handleFileOpen,
  FILE_CLOSE: handleFileClose,
  FILE_EDIT: handleFileEdit,
  CURSOR: handleCursor,
}));

export async function onLiveMessage(user: ConnectedUser, data: Buffer): Promise<void> {
  let message: any;
  try {
    message = JSON.parse(data.toString());
  } catch {
    sendError(user.ws, "INVALID_JSON", "Message payload must be valid JSON");
    return;
  }
  const handler = handlers.get(message?.type);
  if(!handler) {
    sendError(user.ws, "UNKNOWN_TYPE", "The server does not know this message. Update the server and the extension.");
    return;
  }
  try {
    await handler(user, message);
  } catch (err: any) {
    console.error(`[Server] Could not process ${message.type} from ${user.username}:`, err);
    sendError(user.ws, "SERVER_ERROR", `The server could not process ${message.type}`);
  }
}
