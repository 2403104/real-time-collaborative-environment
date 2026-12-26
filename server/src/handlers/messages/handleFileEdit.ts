import { ConnectedUser, getFileIdByPath } from "../../session/sessionManager";
import { broadcastToSession, sendError, sendToUser } from "../../broadcast";
import { applyEdit } from "../../ot/revisions";
import { handleStartModifying } from "./handleStartModifying";
import { handleStopModifying } from "./handleStopModifying";
import { markDirty } from "../../timers/dirtyTracker";

const modifyingCooldowns = new Map<string, ReturnType<typeof setTimeout>>();
const MODIFYING_TIMEOUT = 3000; // ms

export async function handleFileEdit(
  user: ConnectedUser, 
  message: { filePath: string; id: string; rev: number; op: unknown }
): Promise<void> {
  const { sessionKey, username, userId } = user;
  const { filePath, id, rev, op } = message;

  if (!filePath || !id || rev === undefined || !op) {
    sendError(user.ws, "MISSING_FIELDS", "FILE_EDIT requires filePath, id, rev and op.");
    return;
  }

  const fileId = getFileIdByPath(sessionKey, filePath);
  const applied = fileId ? applyEdit(sessionKey, fileId, userId, id, rev, op) : null;
  if (!fileId || !applied) {
    // The client is out of step with the server: it has to load the file again.
    console.warn(`[FileEdit] Rejected edit of ${filePath} by ${username}, asking for reopen`);
    sendToUser(user, { type: "FILE_REOPEN", filePath });
    return;
  }

  // No await between applying and sending: everybody has to receive edits in revision order.
  sendToUser(user, { type: "FILE_ACK", filePath, id, rev: applied.rev });
  broadcastToSession(
    sessionKey,
    { type: "FILE_EDIT", filePath, rev: applied.rev, op: applied.op, sentBy: username },
    userId
  );
  markDirty(sessionKey, fileId);

  const cooldownKey = `${sessionKey}:${userId}:${filePath}`;
  if (!modifyingCooldowns.has(cooldownKey)) {
    handleStartModifying(user, { filePath });
  }
  clearTimeout(modifyingCooldowns.get(cooldownKey));
  modifyingCooldowns.set(
    cooldownKey,
    setTimeout(() => {
      modifyingCooldowns.delete(cooldownKey);
      // The file may have been closed in the meantime.
      if (getFileIdByPath(sessionKey, filePath)) handleStopModifying(user, { filePath });
    }, MODIFYING_TIMEOUT)
  )
}
