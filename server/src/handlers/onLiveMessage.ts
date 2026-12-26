import { ConnectedUser, sendError } from "../session/sessionManager";
import { handleChangeKey, handleClaimOwner, handleDeleteSession, handleRemoveUser } from "./ownerMessages";
import { handleCursor, handleFileClose, handleFileEdit, handleFileOpen } from "./fileMessages";

type Handler = (user: ConnectedUser, message: any) => Promise<void> | void;

const handlers = new Map<unknown, Handler>(Object.entries({
  FILE_OPEN: handleFileOpen,
  FILE_CLOSE: handleFileClose,
  FILE_EDIT: handleFileEdit,
  CURSOR: handleCursor,
  CLAIM_OWNER: handleClaimOwner,
  CHANGE_KEY: handleChangeKey,
  REMOVE_USER: handleRemoveUser,
  DELETE_SESSION: handleDeleteSession,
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
  await handler(user, message); // errors close the connection, see handleSocket()
}
