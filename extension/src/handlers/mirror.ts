// Keeps the files on disk that are not open in the editor up to date, without ever losing
// something the user has changed.
import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { session } from "../session";
import { apply, diff, transform } from "../ot/textOperation";
import { isInside, parentPath } from "../utils/sharedPaths";
import {
  getWorkspaceRoot, hashText, isOpen, isPossibleHere, isTakenByOtherCase, readTextFile, toAbsolutePath,
} from "../utils/workspace";
import { ChangeResult, sendChange } from "./outbox";

const STORAGE_KEY = "sync.sharedFiles";
const BACKUP_FOLDER = ".sync-backup";

// Hash of the content that a file on disk had when it was last the same as on the server.
// A file with a different hash was changed here, outside of the editor or while offline.
let shared = new Map<string, string>();

// Folders of the session that exist on disk.
let folders = new Set<string>();

/** Something that is on its way to the server. The path follows if it is renamed; "" if it was deleted. */
export interface Tracked {
  path: string;
}
const tracked = new Set<Tracked>();

/** Changes made on disk that the server has not confirmed yet. */
interface Update extends Tracked {
  sent: string;
  /** Newest content the server has sent since. */
  received: string | null;
}
const updates = new Set<Update>();

// Version of the newest content seen of a file, over /live or /sync. /live is often faster, so
// contents from /sync can be outdated when they arrive.
let versions = new Map<string, number>();

// False while a folder is being filled for the first time. If that is interrupted, joining again
// has to start over instead of treating the user's own files as part of the session.
let isComplete = false;

let storage: vscode.Memento | null = null;
let storeTimer: NodeJS.Timeout | null = null;
let backedUp: string[] = [];

export function initMirror(context: vscode.ExtensionContext): void {
  storage = context.workspaceState;
}

interface StoredFiles {
  sessionId: string;
  sessionKey: string;
  files: Record<string, string>; // hashes by path
}

/** Whether this folder has already been part of the session. */
export function isKnownSession({ id, key }: { id?: string; key?: string }): boolean {
  const stored = getStored();
  if(!stored) return false;
  // Versions before 1.0 have only stored the key.
  return id && stored.sessionId ? stored.sessionId === id : stored.sessionKey === key;
}

function getStored(): StoredFiles | undefined {
  return storage?.get<StoredFiles>(STORAGE_KEY);
}

export function loadShared(complete: boolean): void {
  shared = new Map(complete && isKnownSession(session) ? Object.entries(getStored()!.files) : []);
  versions = new Map();
  folders = new Set();
  tracked.clear();
  updates.clear();
  isComplete = complete;
  store();
}

export function setComplete(): void {
  isComplete = true;
  store();
}

/** Whether the server has told us the content of a file (since `version`) in this session. */
export function hasVersion(sharedPath: string, version = 0): boolean {
  return (versions.get(sharedPath) ?? -1) >= version;
}

export function noteVersion(sharedPath: string, version: number): void {
  versions.set(sharedPath, Math.max(version, versions.get(sharedPath) ?? 0));
}

export function store(): void {
  if(storeTimer || !session.id || !isComplete) return;
  storeTimer = setTimeout(storeNow, 1000);
}

/** Has to be called before the session changes. */
export function storeNow(): void {
  if(!storeTimer) return;
  clearTimeout(storeTimer);
  storeTimer = null;
  if(!session.id) return;
  const files = Object.fromEntries(shared);
  // If the window is closed now, we never learn whether the server got these. Sending them again
  // could apply a change twice, so then our version becomes a backup instead.
  for(const { path: sharedPath } of updates) delete files[sharedPath];
  const stored: StoredFiles = { sessionId: session.id, sessionKey: session.key, files };
  storage?.update(STORAGE_KEY, stored);
}

export function markShared(sharedPath: string, content: string): void {
  shared.set(sharedPath, hashText(content));
  store();
}

export function wasShared(sharedPath: string): boolean {
  return shared.has(sharedPath);
}

/** Whether the server has (or had) this content, so that it does not need a backup. */
export function isSharedContent(sharedPath: string, content: string): boolean {
  return shared.get(sharedPath) === hashText(content) || getUpdate(sharedPath)?.sent === content;
}

/** Whether a file or folder is part of the session. */
export function isKnown(sharedPath: string): boolean {
  return shared.has(sharedPath) || folders.has(sharedPath);
}

export function getHash(sharedPath: string): string | undefined {
  return shared.get(sharedPath);
}

export function getSharedFiles(): string[] {
  return [...shared.keys()];
}

export function getFolders(): string[] {
  return [...folders];
}

/** Remembers a folder and the ones it is in. */
export function addFolder(sharedPath: string): void {
  for(let folder = sharedPath; folder && !folders.has(folder); folder = parentPath(folder)) folders.add(folder);
}

export function track<T extends Tracked>(item: T): T {
  tracked.add(item);
  return item;
}

export function untrack(item: Tracked): void {
  tracked.delete(item);
}

export function forgetShared(sharedPath: string): void {
  for(const key of [...shared.keys()]) if(isInside(key, sharedPath)) shared.delete(key);
  for(const folder of [...folders]) if(isInside(folder, sharedPath)) folders.delete(folder);
  for(const item of tracked) if(isInside(item.path, sharedPath)) item.path = "";
  store();
}

export function renameShared(oldPath: string, newPath: string): void {
  for(const [key, hash] of [...shared]) {
    if(!isInside(key, oldPath)) continue;
    shared.delete(key);
    shared.set(newPath + key.slice(oldPath.length), hash);
  }
  for(const folder of [...folders]) {
    if(isInside(folder, oldPath) && folders.delete(folder)) addFolder(newPath + folder.slice(oldPath.length));
  }
  addFolder(parentPath(newPath));
  for(const item of tracked) {
    if(isInside(item.path, oldPath)) item.path = newPath + item.path.slice(oldPath.length);
  }
  for(const [key, version] of [...versions]) {
    if(!isInside(key, oldPath)) continue;
    versions.delete(key);
    noteVersion(newPath + key.slice(oldPath.length), version);
  }
  store();
}

// -- CHANGES MADE ON DISK --

function getUpdate(sharedPath: string): Update | undefined {
  for(const update of updates) if(update.path === sharedPath) return update;
  return undefined;
}

export function isUpdating(sharedPath: string): boolean {
  return getUpdate(sharedPath) !== undefined;
}

/**
 * Sends the new content of a file that was changed on disk. The server merges it with what
 * others have typed meanwhile. One at a time per file: the next one is based on the result.
 */
export async function sendUpdate(sharedPath: string, content: string): Promise<void> {
  const baseHash = shared.get(sharedPath);
  if(baseHash === undefined || isUpdating(sharedPath)) return;
  const sessionId = session.id;
  const update: Update = track({ path: sharedPath, sent: content, received: null });
  updates.add(update);
  store();
  storeNow();
  const result = await sendChange({ type: "UPDATE", path: sharedPath, baseHash, content });
  updates.delete(update);
  untrack(update);
  if(session.id !== sessionId) return;
  if(update.path) finishUpdate(update, result);
  else if(result.isMissing) restore(sharedPath, content);
}

/** Somebody else deleted the file while our change was on its way: the change must not get lost. */
function restore(sharedPath: string, content: string): void {
  const absolutePath = toAbsolutePath(sharedPath);
  if(!absolutePath || wasShared(sharedPath) || fs.existsSync(absolutePath)) return;
  fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
  fs.writeFileSync(absolutePath, content); // diskSync.ts shares it as a new file
}

function finishUpdate({ path: sharedPath, sent, received }: Update, { ok, isSame, isMissing }: ChangeResult): void {
  if(isMissing) return; // renamed: the check that follows finds the change under the new name
  if(ok && isSame) {
    markShared(sharedPath, sent); // whatever was received is older
    return;
  }
  if(received === null) return; // failed: tried again with the next change
  const absolutePath = toAbsolutePath(sharedPath);
  if(!absolutePath || isOpen(absolutePath) || !fs.existsSync(absolutePath)) {
    // The editor gets the content over /live. What is on disk is dealt with, one way or the other.
    if(!ok) backUpText(sharedPath, sent);
    markShared(sharedPath, sent);
    return;
  }
  const current = readTextFile(absolutePath);
  if(!ok) {
    backUpFile(sharedPath);
    fs.writeFileSync(absolutePath, received);
  } else if(current !== null) {
    // The file may have been changed once more while we were waiting.
    const merged = apply(current, transform(diff(sent, received), diff(sent, current))[0]);
    if(merged !== current) fs.writeFileSync(absolutePath, merged);
  }
  markShared(sharedPath, received);
}

const reported = new Set<string>();

/** Whether the path leads to something else on this computer, see isTakenByOtherCase(). */
export function isOtherFile(sharedPath: string): boolean {
  for(let part = sharedPath; part; part = parentPath(part)) if(!isKnown(part) && isTakenByOtherCase(part)) return true;
  return false;
}

/** Whether this computer cannot have the path. The others keep it; here it is left out. */
export function isImpossible(sharedPath: string): boolean {
  const isTaken = isOtherFile(sharedPath);
  if(!isTaken && isPossibleHere(sharedPath)) return false;
  if(!reported.has(sharedPath)) {
    reported.add(sharedPath);
    vscode.window.showWarningMessage(isTaken
      ? `Sync: ${sharedPath} is left out here, because a name that differs only in upper and lower case exists already.`
      : `Sync: ${sharedPath} is left out here, because Windows does not allow this name.`);
  }
  return true;
}

/**
 * Writes content from the server to disk, unless the file is open: then the editor takes care
 * of it. If the file was changed here as well, that change is sent to the server to be merged.
 */
export function writeFile(sharedPath: string, content: string, version: number): void {
  if(version < (versions.get(sharedPath) ?? 0)) return; // we have something newer
  noteVersion(sharedPath, version);
  if(isImpossible(sharedPath)) return;
  const absolutePath = toAbsolutePath(sharedPath);
  if(!absolutePath) return;
  const update = getUpdate(sharedPath);
  if(update) {
    update.received = content;
    return;
  }
  if(fs.existsSync(absolutePath)) {
    if(isOpen(absolutePath)) return;
    const current = readTextFile(absolutePath);
    if(current === content) {
      markShared(sharedPath, content);
      return;
    }
    if(current === null || !isSharedContent(sharedPath, current)) {
      if(current !== null && wasShared(sharedPath)) {
        void sendUpdate(sharedPath, current);
        return;
      }
      backUpFile(sharedPath);
    }
  } else if(wasShared(sharedPath)) {
    return; // just deleted here; diskSync.ts is about to notice
  }
  fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
  addFolder(parentPath(sharedPath));
  fs.writeFileSync(absolutePath, content);
  markShared(sharedPath, content);
}

export function createFolder(sharedPath: string): void {
  if(isImpossible(sharedPath)) return;
  const absolutePath = toAbsolutePath(sharedPath);
  if(!absolutePath) return;
  fs.mkdirSync(absolutePath, { recursive: true });
  addFolder(sharedPath);
}

/** Moves a file out of the way. Throws if that is not possible, so that it is never overwritten. */
export function backUpFile(sharedPath: string): void {
  const absolutePath = toAbsolutePath(sharedPath);
  if(!absolutePath || !fs.existsSync(absolutePath)) return;
  fs.renameSync(absolutePath, prepareBackup(sharedPath));
}

export function backUpText(sharedPath: string, content: string): void {
  fs.writeFileSync(prepareBackup(sharedPath), content);
}

function prepareBackup(sharedPath: string): string {
  const root = getWorkspaceRoot();
  if(!root) throw new Error("no folder is open");
  const time = new Date().toISOString().replace(/[:.]/g, "-");
  const target = path.join(root, BACKUP_FOLDER, time, sharedPath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  backedUp.push(sharedPath);
  if(backedUp.length === 1) setTimeout(reportBackups, 1500);
  return target;
}

function reportBackups(): void {
  const names = backedUp.slice(0, 3).join(", ") + (backedUp.length > 3 ? ` and ${backedUp.length - 3} more` : "");
  backedUp = [];
  vscode.window.showWarningMessage(
    `Sync: Your version of ${names} was different from the session. It was kept in ${BACKUP_FOLDER}.`
  );
}
