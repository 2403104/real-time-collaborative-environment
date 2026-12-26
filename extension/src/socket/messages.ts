// Passes messages from the server on to the part of the extension that handles them.
import * as vscode from "vscode";
import { handleFileMessage, startEditSync } from "../handlers/editHandler";
import * as mirror from "../handlers/mirror";
import { confirmChange, resendChanges } from "../handlers/outbox";
import {
  handleCreated, handleDeleted, handleRenamed, handleSyncDone, handleSyncStart, requestFolderSync, shareFolder,
  shareLocalChanges,
} from "../handlers/treeHandler";
import { saveKey, session } from "../session";
import { updatePeople } from "../ui/people";

/** The folder still has to be shared, because we have just started the session. */
let hasToShare = false;
/** We have joined a session for the first time, and its content is not complete yet. */
let isFirstSync = false;

function showError(message: { code: string; message: string }): void {
  console.error(`[Sync] ${message.code}: ${message.message}`);
  vscode.window.showErrorMessage(`Sync: ${message.message}`);
}

// -- /live --

export function handleLiveMessage(message: any): void {
  switch(message.type) {
    case "SESSION_READY":
      startSession(message);
      break;
    case "PRESENCE":
      updatePeople(message.users, message.files);
      break;
    case "ERROR":
      showError(message);
      break;
    default:
      handleFileMessage(message);
  }
}

function startSession(message: { isNew: boolean; sessionKey: string; userId: string; username: string }): void {
  const { isNew, sessionKey, userId, username } = message;
  const isReconnect = session.key === sessionKey;
  Object.assign(session, { key: sessionKey, userId, username });
  if(isReconnect) return; // continues with SYNC_READY

  hasToShare = isNew;
  isFirstSync = !isNew && !mirror.isKnownSession(sessionKey);
  mirror.loadShared(sessionKey, !isFirstSync);
  saveKey(sessionKey);
  if(isNew) {
    offerKey(sessionKey);
    startEditSync(); // files are uploaded in the background
  } else {
    vscode.window.setStatusBarMessage(`$(check) Joined the session as ${username}`, 5000);
  }
}

async function offerKey(sessionKey: string): Promise<void> {
  const choice = await vscode.window.showInformationMessage(
    "Sync: Session started. Share the key only with people you trust.", "Copy Session Key"
  );
  if(choice) await vscode.env.clipboard.writeText(sessionKey);
}

// -- /sync --

// Changes on disk are made one after the other, in the order the server sent them.
let queue: Promise<void> = Promise.resolve();

/** `isCurrent` tells whether the connection the message came from is still in use. */
export function handleSyncMessage(message: any, isCurrent: () => boolean): void {
  if(message.type === "ERROR") {
    showError(message);
    return;
  }
  if(message.type === "SYNC_READY") resendChanges(); // right now, before anything newer is sent
  queue = queue
    .then(() => isCurrent() ? handleFolderMessage(message) : undefined)
    .catch((err) => {
      console.error(`[Sync] Could not process ${message.type}:`, err);
      vscode.window.showErrorMessage(`Sync: ${err.message}`);
    });
}

/** Must not wait for an answer of the server: that would be handled only after this. */
async function handleFolderMessage(message: any): Promise<void> {
  switch(message.type) {
    case "SYNC_READY":
      if(hasToShare) {
        hasToShare = false;
        shareFolder().catch((err) => vscode.window.showErrorMessage(`Sync: Could not share the folder: ${err.message}`));
      } else {
        await requestFolderSync(); // continues with SYNC_START
      }
      break;
    case "SYNC_START":
      await handleSyncStart(message.extraFiles, isFirstSync);
      startEditSync(); // the contents follow in the background
      break;
    case "SYNC_FILES":
      handleCreated(message.files, message.folders);
      break;
    case "SYNC_DONE":
      handleSyncDone();
      isFirstSync = false;
      mirror.setComplete();
      await shareLocalChanges();
      break;
    case "TREE_ACK":
      confirmChange(message.seq, message.ok);
      break;
    case "CREATED":
      handleCreated(message.files, message.folders);
      break;
    case "FILE_CONTENT":
      handleCreated([message], []);
      break;
    case "DELETED":
      await handleDeleted(message.path);
      vscode.window.setStatusBarMessage(`$(trash) ${message.by} deleted ${message.path}`, 5000);
      break;
    case "RENAMED":
      await handleRenamed(message.oldPath, message.newPath);
      break;
    default:
      console.warn("[Sync] Unknown message type:", message.type);
  }
}
