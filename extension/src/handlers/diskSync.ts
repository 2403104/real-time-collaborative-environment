/*
 * Notices what commands and other programs do in the shared folder: rm, mv, mkdir, sed, git, ...
 *
 * VS Code only reports what is done in its own Explorer, and its file watcher can miss changes
 * (Linux limits the number of watchers). So the folder itself is compared with what it looked
 * like before. File events, finished terminal commands and a timer only decide when to look.
 */
import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { session } from "../session";
import { enqueue } from "../socket/messages";
import { isInside, isSharedPath, parentPath } from "../utils/sharedPaths";
import { getWorkspaceRoot, isOpen, readTextFile, toAbsolutePath, withoutGitIgnored } from "../utils/workspace";
import { isAnythingMoving, isTracked, mergeFromDisk, moveEditors, trackDocuments } from "./editHandler";
import * as mirror from "./mirror";
import { sendChange } from "./outbox";
import { confirmSharing, requestFolderSync, sendDelete, sendFiles } from "./treeHandler";

interface Entry {
  kind: "file" | "folder" | "other";
  /** Stays the same when it is renamed. */
  id: string;
  /** Changes with the content. */
  state: string;
  /** Since when it looks like this. */
  since: number;
}
type Listing = Map<string, Entry>;

/** Something counts only if it is the same in two looks: programs often use temporary files. */
const SETTLE_TIME = 300;        // ms
const MIN_INTERVAL = 3000;      // ms
/** Look less often if that takes long: at most 1 % of the time. */
const INTERVAL_FACTOR = 100;
/** Ask before deleting more files than this for everybody. */
const MANY_DELETED = 50;

let isActive = false;
let hasStarted = false;
/** The folder as it was when everything in it had been dealt with. */
let handled: Listing = new Map();
let lastLook: Listing = new Map();
/** Excluded by .gitignore. Such folders are not even looked into. */
let ignored = new Set<string>();
let gitignoreState = "";
/** New files that are on their way to the server. */
const sending = new Set<string>();
let mayDeleteMany = false;

let timer: NodeJS.Timeout | undefined;
let nextLook = Infinity;
let isQueued = false;
let interval = MIN_INTERVAL;

export function registerDiskSync(context: vscode.ExtensionContext): void {
  const watcher = vscode.workspace.createFileSystemWatcher("**/*");
  const look = () => lookIn(SETTLE_TIME / 2);
  context.subscriptions.push(
    watcher, watcher.onDidCreate(look), watcher.onDidChange(look), watcher.onDidDelete(look),
    vscode.window.onDidChangeWindowState(look)
  );
  // Newer than the oldest version of VS Code we support.
  const onDidEndCommand = (vscode.window as any).onDidEndTerminalShellExecution;
  if(onDidEndCommand) context.subscriptions.push(onDidEndCommand(look));
}

// -- SESSION --

/** Everything that is in the folder now counts as known. */
export async function startDiskSync(): Promise<void> {
  ignored = new Set();
  gitignoreState = "";
  let listing = await list();
  for(let attempt = 0; !listing && attempt < 10; attempt++) { // something is being deleted right now
    await new Promise((resolve) => setTimeout(resolve, SETTLE_TIME));
    listing = await list();
  }
  if(!listing) throw new Error("The shared folder cannot be read. Changes made in a terminal are not shared.");
  hasStarted = true;
  await updateIgnored([...listing.keys()]);
  handled = listing;
  lastLook = listing;
  for(const [sharedPath, { kind }] of listing) if(kind === "folder" && !ignored.has(sharedPath)) mirror.addFolder(sharedPath);
  isActive = true;
  lookIn(MIN_INTERVAL);
}

/** Shares what was changed while /sync was not connected, before the server tells us its state. */
export async function scanBeforeSync(): Promise<void> {
  if(!isActive) return;
  await scan();
  await new Promise((resolve) => setTimeout(resolve, SETTLE_TIME));
  await scan();
}

export function pauseDiskSync(): void {
  isActive = false;
}

/** The folder is complete. */
export async function finishDiskSync(): Promise<void> {
  if(!hasStarted) {
    await startDiskSync();
    return;
  }
  isActive = true; // reconnected: compare with how it was before
  lookIn(0);
}

export function stopDiskSync(): void {
  isActive = false;
  hasStarted = false;
  handled = new Map();
  lastLook = new Map();
  sending.clear();
  mayDeleteMany = false;
  clearTimeout(timer);
  nextLook = Infinity;
}

// -- LOOKING --

function lookIn(delay: number): void {
  const time = Date.now() + delay;
  if(!isActive || isQueued || time >= nextLook) return;
  clearTimeout(timer);
  nextLook = time;
  timer = setTimeout(async () => {
    nextLook = Infinity;
    isQueued = true;
    // In line with the messages of the server: what they change is not mistaken for our own changes.
    await enqueue(scan);
    isQueued = false;
    lookIn(interval);
  }, delay);
}

/** Null if something cannot be read: it must not look like deleted. */
async function list(): Promise<Listing | null> {
  const root = getWorkspaceRoot();
  if(!root) return null;
  const now = Date.now();
  const listing: Listing = new Map();
  const readFolder = async (folder: string): Promise<void> => {
    const entries = await fs.promises.readdir(path.join(root, folder), { withFileTypes: true });
    await Promise.all(entries.map(async (entry) => {
      const sharedPath = folder ? `${folder}/${entry.name}` : entry.name;
      if(!isSharedPath(sharedPath) || (ignored.has(sharedPath) && !mirror.isKnown(sharedPath))) return;
      const stat = await fs.promises.lstat(path.join(root, sharedPath), { bigint: true });
      const kind = stat.isFile() ? "file" : stat.isDirectory() ? "folder" : "other"; // links are not shared
      const state = kind === "file" ? `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}` : "";
      const id = `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`; // a number alone is used again after deleting
      const last = lastLook.get(sharedPath);
      const isUnchanged = last?.kind === kind && last.id === id && last.state === state;
      listing.set(sharedPath, { kind, id, state, since: isUnchanged ? last.since : now });
      if(kind === "folder") await readFolder(sharedPath);
    }));
  };
  try {
    await readFolder("");
    return listing;
  } catch (err: any) {
    // Something has just been deleted (looked at again in a moment), or a real problem.
    if(err.code !== "ENOENT") console.warn("[Sync] Could not read the folder:", err.message);
    return null;
  }
}

/** What is part of the session already stays in it, even if .gitignore excludes it here. */
async function updateIgnored(paths: string[]): Promise<void> {
  const allowed = new Set(await withoutGitIgnored(paths));
  for(const sharedPath of paths) if(!allowed.has(sharedPath) && !mirror.isKnown(sharedPath)) ignored.add(sharedPath);
}

/** Compares the folder with how it was before and shares the differences. */
async function scan(): Promise<void> {
  if(!isActive || !session.key || isAnythingMoving()) return;
  const start = Date.now();
  checkGitignore();
  const listing = await list();
  interval = Math.max(MIN_INTERVAL, (Date.now() - start) * INTERVAL_FACTOR);
  if(!listing) {
    lookSoon();
    return;
  }
  const before = lastLook;
  lastLook = listing;
  const isSettled = (sharedPath: string) => {
    const [a, b] = [before.get(sharedPath), listing.get(sharedPath)];
    return a?.kind === b?.kind && a?.id === b?.id && a?.state === b?.state;
  };

  const files = new Set(mirror.getSharedFiles());
  const folders = new Set(mirror.getFolders());
  const isKnown = (sharedPath: string) => files.has(sharedPath) || folders.has(sharedPath);
  const isGone = (sharedPath: string) => {
    const kind = listing.get(sharedPath)?.kind;
    return kind === undefined || (kind !== "other" && (kind === "file") !== files.has(sharedPath));
  };
  const gone = [...folders, ...files].filter(isGone);
  const added = [...listing.keys()].filter((sharedPath) => {
    const last = handled.get(sharedPath);
    const { kind, id } = listing.get(sharedPath)!;
    // A different id: deleted (perhaps by somebody else) and created again since the last look.
    return kind !== "other" && (last?.kind !== kind || last.id !== id)
      && !(isKnown(sharedPath) && !isGone(sharedPath)) && !sending.has(sharedPath);
  });
  const settledGone = gone.filter(isSettled);
  const settledAdded = added.filter(isSettled);
  if(settledGone.length < gone.length || settledAdded.length < added.length) lookSoon();

  if(await shareRenames(settledGone, settledAdded, listing)) {
    lookSoon(); // continues with the new paths
    return;
  }
  if(!shareDeletes(settledGone, files)) return;
  await shareNew(settledAdded, listing);
  shareChanges([...files], listing, isSettled);

  for(const sharedPath of mirror.getFolders()) {
    const entry = listing.get(sharedPath);
    if(entry?.kind === "folder") handled.set(sharedPath, entry);
  }
  // What is gone but not settled yet is kept: it may turn out to be renamed.
  for(const sharedPath of [...handled.keys()]) if(!listing.has(sharedPath) && !isKnown(sharedPath)) handled.delete(sharedPath);
}

function lookSoon(): void {
  // After the current look, see lookIn().
  interval = Math.min(interval, SETTLE_TIME);
}

/** A changed .gitignore can apply to files that were looked at already. */
function checkGitignore(): void {
  const root = getWorkspaceRoot();
  const stat = root ? fs.statSync(path.join(root, ".gitignore"), { throwIfNoEntry: false }) : undefined;
  const state = `${stat?.size}:${stat?.mtimeMs}`;
  if(state !== gitignoreState && gitignoreState !== "") {
    // Not in the listing up to now, so whatever is not ignored anymore is found as new.
    ignored = new Set();
  }
  gitignoreState = state;
}

// -- SHARING --

/** Returns whether there were any. */
async function shareRenames(gone: string[], added: string[], listing: Listing): Promise<boolean> {
  const addedById = new Map(added.map((sharedPath) => [listing.get(sharedPath)!.id, sharedPath]));
  const renamed: [string, string][] = [];
  for(const oldPath of gone.sort((a, b) => a.length - b.length)) { // folders before their content
    const last = handled.get(oldPath);
    const newPath = last && addedById.get(last.id);
    if(!newPath || listing.get(newPath)!.kind !== last.kind || isInside(newPath, oldPath)) continue;
    if(renamed.some(([from, to]) => isInside(oldPath, from) || isInside(newPath, to))) continue; // moved along
    if((await withoutGitIgnored([newPath])).length === 0) continue; // counts as deleted
    renamed.push([oldPath, newPath]);
  }
  const moving: Promise<void>[] = [];
  for(const [oldPath, newPath] of renamed) {
    moving.push(moveEditors(oldPath, newPath).catch((err) => console.error("[Sync] Could not move the editors:", err)));
    mirror.renameShared(oldPath, newPath);
    void sendChange({ type: "RENAME", oldPath, newPath });
    for(const [key, entry] of [...handled]) {
      if(!isInside(key, oldPath)) continue;
      handled.delete(key);
      handled.set(newPath + key.slice(oldPath.length), entry);
    }
  }
  await Promise.all(moving);
  return renamed.length > 0;
}

/** Returns false if the user has to be asked first. */
function shareDeletes(gone: string[], files: Set<string>): boolean {
  const all = new Set(gone);
  const hasGoneParent = (sharedPath: string) => {
    for(let folder = parentPath(sharedPath); folder; folder = parentPath(folder)) if(all.has(folder)) return true;
    return false;
  };
  const count = gone.filter((sharedPath) => files.has(sharedPath)).length;
  if(count > MANY_DELETED && !mayDeleteMany) {
    void askToDelete(count);
    return false;
  }
  mayDeleteMany = false;
  for(const sharedPath of gone) {
    if(!hasGoneParent(sharedPath)) sendDelete(sharedPath);
    handled.delete(sharedPath);
  }
  return true;
}

async function askToDelete(count: number): Promise<void> {
  pauseDiskSync();
  const sessionKey = session.key;
  const choice = await vscode.window.showWarningMessage(
    `${count} shared files are gone from this folder. Delete them for everybody?`,
    { modal: true, detail: "Otherwise they are restored here." },
    "Delete for Everybody"
  );
  if(session.key !== sessionKey) return;
  if(choice === "Delete for Everybody") {
    mayDeleteMany = true;
    isActive = true;
    lookIn(0);
  } else {
    await enqueue(requestFolderSync); // continues with SYNC_DONE
  }
}

async function shareNew(added: string[], listing: Listing): Promise<void> {
  if(added.length === 0) return;
  await updateIgnored(added);
  const allowed = added.filter((sharedPath) => {
    for(let part = sharedPath; part; part = parentPath(part)) if(ignored.has(part)) return false;
    return true;
  });
  for(const sharedPath of added) handled.set(sharedPath, listing.get(sharedPath)!);
  const files = allowed.filter((sharedPath) => listing.get(sharedPath)!.kind === "file");
  const folders = allowed.filter((sharedPath) => listing.get(sharedPath)!.kind === "folder");
  if(files.length === 0 && folders.length === 0) return;
  for(const sharedPath of files) sending.add(sharedPath);
  // Not awaited: the confirmation is handled after this.
  void (async () => {
    if(!await confirmSharing(files.length)) return;
    await sendFiles(files, folders);
    trackDocuments(); // some may still be open from before they were deleted
  })().finally(() => {
    for(const sharedPath of files) sending.delete(sharedPath);
  });
}

function shareChanges(files: string[], listing: Listing, isSettled: (sharedPath: string) => boolean): void {
  for(const sharedPath of files) {
    const entry = listing.get(sharedPath);
    if(entry?.kind !== "file" || handled.get(sharedPath)?.state === entry.state) continue;
    const absolutePath = toAbsolutePath(sharedPath);
    if(!absolutePath) continue;
    if(!isSettled(sharedPath)) {
      lookSoon();
      continue;
    }
    if(isTracked(sharedPath) || isOpen(absolutePath)) {
      const content = readTextFile(absolutePath);
      if(content !== null && !mergeFromDisk(sharedPath, content, Date.now() - entry.since)) {
        if(isTracked(sharedPath)) lookSoon();
        continue;
      }
    } else if(mirror.isUpdating(sharedPath)) {
      lookSoon();
      continue;
    } else {
      const content = readTextFile(absolutePath);
      if(content !== null && !mirror.isSharedContent(sharedPath, content)) void mirror.sendUpdate(sharedPath, content);
    }
    handled.set(sharedPath, entry);
  }
}
