// Passes messages from the server on to the part of the extension that handles them.
import * as vscode from "vscode";
import { finishDiskSync, pauseDiskSync, scanBeforeSync, startDiskSync } from "../handlers/diskSync";
import { handleFileMessage, isAnythingMoving, reopenFiles, startEditSync, trackDocuments } from "../handlers/editHandler";
import * as mirror from "../handlers/mirror";
import { confirmChange, isOutboxEmpty, resendChanges } from "../handlers/outbox";
import {
  handleCreated, handleDeleted, handleRenamed, handleSyncDone, handleSyncStart, requestFolderSync, shareFolder,
} from "../handlers/treeHandler";
import { isSyncReady } from "./connection";
import { saveKey, session } from "../session";
import { updatePeople } from "../ui/people";

const CHECK_DELAY = 1000; // ms
const TREE_CHANGES = new Set(["CREATED", "DELETED", "RENAMED"]);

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
    enqueue(startDiskSync); // before sharing: remembers what is in the folder now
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
  enqueue(async () => {
    if(isCurrent()) await handleFolderMessage(message);
  });
}

/** Everything is being compared, see requestCheck(). */
let isChecking = false;
let checkTimer: NodeJS.Timeout | undefined;

/**
 * This folder may differ from the session, because several people have renamed or deleted the
 * same things at once. Compares everything as soon as it is quiet, and repairs what is different.
 */
export function requestCheck(): void {
  clearTimeout(checkTimer);
  checkTimer = setTimeout(() => enqueue(async () => {
    if(!isSyncReady()) return; // connecting again compares everything anyway
    await scanBeforeSync();
    if(!isOutboxEmpty()) {
      requestCheck();
      return;
    }
    isChecking = true;
    pauseDiskSync();
    await requestFolderSync(); // continues with SYNC_START
  }), CHECK_DELAY);
}

/** Runs a task that reads or changes the shared folder. */
export function enqueue(task: () => Promise<void>): Promise<void> {
  queue = queue.then(task).catch((err) => {
    console.error("[Sync] Could not update the folder:", err);
    vscode.window.showErrorMessage(`Sync: ${err.message}`);
  });
  return queue;
}

/** Must not wait for an answer of the server: that would be handled only after this. */
async function handleFolderMessage(message: any): Promise<void> {
  for(let i = 0; isAnythingMoving() && i < 500; i++) await new Promise((resolve) => setTimeout(resolve, 20));
  // The server did this before it got what we are still sending, but here it happens afterwards.
  // For example, a file we have just created in a folder that somebody else was renaming.
  if(TREE_CHANGES.has(message.type) && !isOutboxEmpty()) requestCheck();
  switch(message.type) {
    case "SYNC_READY":
      if(hasToShare) {
        hasToShare = false;
        shareFolder().catch((err) => vscode.window.showErrorMessage(`Sync: Could not share the folder: ${err.message}`));
      } else {
        await scanBeforeSync();
        pauseDiskSync(); // the folder is incomplete until SYNC_DONE
        await requestFolderSync(); // continues with SYNC_START
      }
      break;
    case "SYNC_START":
      await handleSyncStart(message.extraFiles, message.version, isFirstSync);
      startEditSync(); // the contents follow in the background
      break;
    case "SYNC_FILES":
      handleCreated(message.files, message.folders);
      break;
    case "SYNC_DONE":
      handleSyncDone();
      isFirstSync = false;
      mirror.setComplete();
      await finishDiskSync();
      if(isChecking) reopenFiles();
      isChecking = false;
      break;
    case "TREE_ACK":
      confirmChange(message.seq, message);
      break;
    case "CREATED":
      handleCreated(message.files, message.folders);
      trackDocuments(); // some may still be open from before they were deleted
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
