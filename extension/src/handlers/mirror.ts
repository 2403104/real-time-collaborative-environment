// Keeps the files on disk that are not open in the editor up to date, without ever losing
// something the user has changed.
import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { session } from "../session";
import { isInside } from "../utils/sharedPaths";
import { getWorkspaceRoot, hashText, isOpen, readTextFile, toAbsolutePath } from "../utils/workspace";

const STORAGE_KEY = "sync.sharedFiles";
const BACKUP_FOLDER = ".sync-backup";

// Hash of the content that a file on disk had when it was last the same as on the server.
// A file with a different hash was changed here, outside of the editor or while offline.
let shared = new Map<string, string>();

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

/** Whether this folder has already been part of the session. */
export function isKnownSession(sessionKey: string): boolean {
  return storage?.get<{ sessionKey: string }>(STORAGE_KEY)?.sessionKey === sessionKey;
}

export function loadShared(sessionKey: string, complete: boolean): void {
  const stored = storage?.get<{ sessionKey: string; files: Record<string, string> }>(STORAGE_KEY);
  shared = new Map(stored?.sessionKey === sessionKey ? Object.entries(stored.files) : []);
  versions = new Map();
  isComplete = complete;
  store();
}

export function setComplete(): void {
  isComplete = true;
  store();
}

/** Whether the server has told us the content of a file in this session. */
export function hasVersion(sharedPath: string): boolean {
  return versions.has(sharedPath);
}

export function noteVersion(sharedPath: string, version: number): void {
  versions.set(sharedPath, Math.max(version, versions.get(sharedPath) ?? 0));
}

function store(): void {
  if(storeTimer || !session.key || !isComplete) return;
  storeTimer = setTimeout(storeNow, 1000);
}

/** Has to be called before the session changes. */
export function storeNow(): void {
  if(!storeTimer) return;
  clearTimeout(storeTimer);
  storeTimer = null;
  if(session.key) storage?.update(STORAGE_KEY, { sessionKey: session.key, files: Object.fromEntries(shared) });
}

export function markShared(sharedPath: string, content: string): void {
  shared.set(sharedPath, hashText(content));
  store();
}

export function wasShared(sharedPath: string): boolean {
  return shared.has(sharedPath);
}

export function isSharedContent(sharedPath: string, content: string): boolean {
  return shared.get(sharedPath) === hashText(content);
}

export function forgetShared(sharedPath: string): void {
  for(const key of [...shared.keys()]) if(isInside(key, sharedPath)) shared.delete(key);
  store();
}

export function renameShared(oldPath: string, newPath: string): void {
  for(const [key, hash] of [...shared]) {
    if(!isInside(key, oldPath)) continue;
    shared.delete(key);
    shared.set(newPath + key.slice(oldPath.length), hash);
  }
  for(const [key, version] of [...versions]) {
    if(!isInside(key, oldPath)) continue;
    versions.delete(key);
    noteVersion(newPath + key.slice(oldPath.length), version);
  }
  store();
}

/**
 * Writes content from the server to disk, unless the file is open: then the editor takes care
 * of it. Returns false if nothing was written because only the file here has changed.
 */
export function writeFile(sharedPath: string, content: string, version: number): boolean {
  if(version < (versions.get(sharedPath) ?? 0)) return true; // we have something newer
  noteVersion(sharedPath, version);
  const absolutePath = toAbsolutePath(sharedPath);
  if(!absolutePath || isOpen(absolutePath)) return true;
  if(fs.existsSync(absolutePath)) {
    const current = readTextFile(absolutePath);
    if(current === content) {
      markShared(sharedPath, content);
      return true;
    }
    if(current !== null && isSharedContent(sharedPath, content)) return false;
    if(current === null || !isSharedContent(sharedPath, current)) backUpFile(sharedPath);
  }
  fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
  fs.writeFileSync(absolutePath, content);
  markShared(sharedPath, content);
  return true;
}

export function createFolder(sharedPath: string): void {
  const absolutePath = toAbsolutePath(sharedPath);
  if(absolutePath) fs.mkdirSync(absolutePath, { recursive: true });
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
