// Passes messages from the server on to the part of the extension that handles them.
import * as vscode from "vscode";
import { finishDiskSync, pauseDiskSync, scanBeforeSync, startDiskSync } from "../handlers/diskSync";
import { handleFileMessage, isAnythingMoving, reopenFiles, startEditSync, trackDocuments } from "../handlers/editHandler";
import * as mirror from "../handlers/mirror";
import { confirmChange, isOutboxEmpty, resendChanges } from "../handlers/outbox";
import {
  countFiles, handleCreated, handleDeleted, handleRenamed, handleSyncDone, handleSyncStart, requestFolderSync, shareFolder,
} from "../handlers/treeHandler";
import { isSyncReady } from "./connection";
import { becomeOwner, claimOwner, saveOwnerToken } from "./owner";
import { saveKey, session } from "../session";
import { notifyDeleted, showFileProgress, showInfo } from "../ui/notifications";
import { updatePeople } from "../ui/people";

const CHECK_DELAY = 1000; // ms
const FILES_PER_STEP = 20;
const TREE_CHANGES = new Set(["CREATED", "DELETED", "RENAMED"]);

/** The folder still has to be shared, because we have just started the session. */
let hasToShare = false;
/** We have just joined, so show what is loaded even if it is nothing. */
let isJoining = false;
/** We have joined a session for the first time, and its content is not complete yet. */
let isFirstSync = false;

const ERROR_PAUSE = 30_000; // ms
const lastErrors = new Map<string, number>(); // time by code

function showError(message: { code: string; message: string }): void {
  console.error(`[Sync] ${message.code}: ${message.message}`);
  // Hundreds of files can fail for the same reason.
  if(session.id && Date.now() - (lastErrors.get(message.code) ?? 0) < ERROR_PAUSE) return;
  lastErrors.set(message.code, Date.now());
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
    case "OWNER":
      becomeOwner();
      break;
    case "KEY_CHANGED":
      changeKey(message);
      break;
    case "ERROR":
      showError(message);
      break;
    default:
      handleFileMessage(message);
  }
}

interface SessionReady {
  isNew: boolean;
  sessionId: string;
  sessionKey: string;
  ownerToken?: string;
  userId: string;
  username: string;
}

function startSession(message: SessionReady): void {
  const { isNew, sessionId, sessionKey, ownerToken, userId, username } = message;
  const isReconnect = session.id === sessionId;
  Object.assign(session, { id: sessionId, key: sessionKey, userId, username });
  if(ownerToken) saveOwnerToken(sessionId, ownerToken);
  else claimOwner(sessionId); // the server has to know it again on every connection
  if(isReconnect) return; // continues with SYNC_READY

  hasToShare = isNew;
  isJoining = !isNew;
  isFirstSync = !isNew && !mirror.isKnownSession(session);
  mirror.loadShared(!isFirstSync);
  saveKey(sessionKey);
  if(isNew) {
    offerKey(sessionKey);
    enqueue(startDiskSync); // before sharing: remembers what is in the folder now
    startEditSync(); // files are uploaded in the background
  } else {
    showInfo(`Connected. You joined the session as ${username}.`);
  }
}

function changeKey({ sessionKey, by }: { sessionKey: string; by: string }): void {
  session.key = sessionKey;
  saveKey(sessionKey);
  mirror.store();
  const message = session.isOwner
    ? "Sync: The session has a new key. The old one does not work anymore."
    : `Sync: ${by} changed the session key. You stay connected.`;
  vscode.window.showInformationMessage(message, "Copy Session Key").then((choice) => {
    if(choice) vscode.env.clipboard.writeText(sessionKey);
  });
}

async function offerKey(sessionKey: string): Promise<void> {
  const choice = await vscode.window.showInformationMessage(
    `Sync: Connected. New session started with the key ${sessionKey}. Share it only with people you trust.`, "Copy Session Key"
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

/** Files that are being loaded from the session. */
let transfer: { progress: ReturnType<typeof showFileProgress>; total: number } | null = null;

/** The connection was closed. After connecting again it starts over. */
export function cancelTransfer(): void {
  transfer?.progress.close();
  transfer = null;
}

function finishTransfer(): void {
  if(!transfer) return;
  const { total } = transfer;
  cancelTransfer();
  showInfo(total === 0 ? "Workspace synced. Everything was up to date." : `Workspace synced: ${countFiles(total)} loaded.`);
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

/** In small steps, so that the progress is visible and the extension stays responsive. */
async function writeFiles(files: any[], folders: string[]): Promise<void> {
  const sessionId = session.id;
  handleCreated([], folders);
  for(let i = 0; i < files.length && session.id === sessionId; i += FILES_PER_STEP) {
    const step = files.slice(i, i + FILES_PER_STEP);
    handleCreated(step, []);
    transfer?.progress.add(step.length);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** Must not wait for an answer of the server: that would be handled only after this. */
async function handleFolderMessage(message: any): Promise<void> {
  for(let i = 0; isAnythingMoving() && i < 500; i++) await new Promise((resolve) => setTimeout(resolve, 20));
  // The server did this before it got what we are still sending, but here it happens afterwards.
  // For example, a file we have just created in a folder that somebody else was renaming.
  if(TREE_CHANGES.has(message.type) && !isOutboxEmpty()) requestCheck();
  switch(message.type) {
    case "SYNC_READY":
      isChecking = false;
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
      cancelTransfer();
      if(!isSyncReady()) break; // disconnected meanwhile: starts over
      if(isJoining || (message.total > 0 && !isChecking)) {
        transfer = { progress: showFileProgress("Syncing workspace", message.total), total: message.total };
      }
      isJoining = false;
      break;
    case "SYNC_FILES":
      await writeFiles(message.files, message.folders);
      break;
    case "SYNC_DONE":
      handleSyncDone();
      finishTransfer();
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
      notifyDeleted(message.by, message.path);
      break;
    case "RENAMED":
      await handleRenamed(message.oldPath, message.newPath);
      break;
    default:
      console.warn("[Sync] Unknown message type:", message.type);
  }
}
