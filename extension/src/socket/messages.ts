// Passes messages from the server on to the part of the extension that handles them.
import * as vscode from "vscode";
import { handleFileMessage, startEditSync } from "../handlers/editHandler";
import * as mirror from "../handlers/mirror";
import {
  handleCreated, handleDeleted, handleRenamed, handleSyncDone, handleSyncStart, requestFolderSync, shareFolder,
  shareLocalChanges,
} from "../handlers/treeHandler";
import { saveKey, session } from "../session";
import { updatePeople } from "../ui/people";

// Changes on disk are made one after the other, in the order the server sent them.
let queue: Promise<void> = Promise.resolve();
let received = new Set<string>();

/** `isCurrent` tells whether the connection the message came from is still in use. */
export function handleMessage(message: any, isCurrent: () => boolean): void {
  switch(message.type) {
    case "FILE_SYNC":
    case "FILE_EDIT":
    case "FILE_ACK":
    case "FILE_REOPEN":
    case "CURSOR":
    case "CURSOR_REQUEST":
      handleFileMessage(message);
      return;
    case "PRESENCE":
      updatePeople(message.users, message.files);
      return;
    case "ERROR":
      console.error(`[Sync] ${message.code}: ${message.message}`);
      vscode.window.showErrorMessage(`Sync: ${message.message}`);
      return;
  }
  queue = queue
    .then(() => isCurrent() ? handleFolderMessage(message) : undefined)
    .catch((err) => {
      console.error(`[Sync] Could not process ${message.type}:`, err);
      vscode.window.showErrorMessage(`Sync: ${err.message}`);
    });
}

async function handleFolderMessage(message: any): Promise<void> {
  switch(message.type) {
    case "SESSION_READY":
      await startSession(message);
      break;
    case "SYNC_START":
      received = new Set();
      await handleSyncStart(message.extraFiles);
      break;
    case "SYNC_FILES":
      for(const file of message.files) received.add(file.path);
      handleCreated(message.files, message.folders);
      break;
    case "SYNC_DONE":
      handleSyncDone(received);
      startEditSync();
      await shareLocalChanges();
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

async function startSession(message: { isNew: boolean; sessionKey: string; userId: string; username: string }): Promise<void> {
  const { isNew, sessionKey, userId, username } = message;
  const isReconnect = session.key === sessionKey;
  const isFirst = !isReconnect && !mirror.isKnownSession(sessionKey);
  Object.assign(session, { key: sessionKey, userId, username });
  if(!isReconnect) mirror.loadShared(sessionKey);
  saveKey(sessionKey);

  if(isNew) {
    offerKey(sessionKey);
    await shareFolder();
    startEditSync();
  } else {
    if(!isReconnect) vscode.window.setStatusBarMessage(`$(check) Joined the session as ${username}`, 5000);
    await requestFolderSync(isFirst); // continues with SYNC_START
  }
}

async function offerKey(sessionKey: string): Promise<void> {
  const choice = await vscode.window.showInformationMessage(
    "Sync: Session started. Share the key only with people you trust.", "Copy Session Key"
  );
  if(choice) await vscode.env.clipboard.writeText(sessionKey);
}
