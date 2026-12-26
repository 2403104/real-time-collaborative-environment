// Creating, deleting and renaming files and folders, and getting the folder in sync.
import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { session } from "../session";
import { isReady, sendSync } from "../socket/connection";
import { requestCheck } from "../socket/messages";
import { showFileProgress, showInfo } from "../ui/notifications";
import { hashText, listShared, readTextFile, toAbsolutePath, toSharedPath, withoutGitIgnored } from "../utils/workspace";
import { beginMove, endMove, forgetFiles } from "./editHandler";
import * as mirror from "./mirror";
import { redirect, sendChange } from "./outbox";

interface FileData {
  path: string;
  content: string;
}

const CHUNK_LENGTH = 1024 * 1024; // characters per message
const MAX_CHUNKS_ON_THE_WAY = 4;  // wait for the server instead of filling the memory
const MANY_FILES = 2000;          // ask before sharing more than this

// Changes made by this extension trigger the same events as changes made by the user.
const ownRenames = new Set<string>();
const ownDeletes = new Set<string>();

export function registerTreeHandlers(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.workspace.onDidCreateFiles(async ({ files }) => {
      for(const uri of files) await shareCreated(uri);
    }),
    vscode.workspace.onDidDeleteFiles(({ files }) => {
      for(const uri of files) {
        if(ownDeletes.delete(uri.fsPath)) continue;
        const sharedPath = toSharedPath(uri);
        if(sharedPath) sendDelete(sharedPath);
      }
    }),
    vscode.workspace.onWillRenameFiles(({ files }) => {
      for(const { oldUri, newUri } of files) {
        const oldPath = toSharedPath(oldUri);
        if(oldPath) beginMove(oldPath, toSharedPath(newUri));
      }
    }),
    vscode.workspace.onDidRenameFiles(async ({ files }) => {
      for(const { oldUri, newUri } of files) {
        const oldPath = toSharedPath(oldUri);
        const newPath = toSharedPath(newUri);
        if(oldPath && newPath) {
          mirror.renameShared(oldPath, newPath);
          if(!ownRenames.delete(`${oldUri.fsPath}\n${newUri.fsPath}`) && session.id) {
            sendChange({ type: "RENAME", oldPath, newPath });
          }
          endMove(oldPath, newPath);
        } else if(oldPath) { // renamed to something that is not shared
          sendDelete(oldPath);
          endMove(oldPath, oldPath);
        } else if(newPath) {
          await shareCreated(newUri);
        }
      }
    }),
    vscode.workspace.onDidSaveTextDocument((document) => {
      const sharedPath = toSharedPath(document.uri);
      const content = sharedPath && isReady() ? readTextFile(document.uri.fsPath) : null;
      if(sharedPath && content !== null) mirror.markShared(sharedPath, content);
    })
  );
}

export function sendDelete(sharedPath: string): void {
  if(!session.id) return;
  forgetFiles(sharedPath);
  mirror.forgetShared(sharedPath);
  sendChange({ type: "DELETE", path: sharedPath });
}

async function shareCreated(uri: vscode.Uri): Promise<void> {
  const sharedPath = toSharedPath(uri);
  if(!sharedPath || !session.id) return;
  const stat = fs.statSync(uri.fsPath, { throwIfNoEntry: false });
  if(stat?.isDirectory()) {
    const { files, folders } = await listShared(sharedPath);
    await sendFiles(await withoutGitIgnored(files), await withoutGitIgnored([sharedPath, ...folders]));
  } else if(stat) {
    await sendFiles(await withoutGitIgnored([sharedPath]), []);
  }
}

/** Sends files in chunks and returns how many were left out (binary, too large or no space in the session). */
export async function sendFiles(
  paths: string[],
  folders: string[],
  onProgress: (count: number) => void = () => {}
): Promise<number> {
  let files: FileData[] = [];
  let length = 0;
  let skipped = 0;
  let hasEnded = false; // the session
  const onTheWay = new Set<Promise<void>>();
  for(const folder of folders) mirror.addFolder(folder);
  const flush = async () => {
    if(files.length === 0 && folders.length === 0) return;
    const chunk = files.map((file) => mirror.track({ ...file }));
    const sessionId = session.id;
    const sent: Promise<void> = sendChange({ type: "CREATE", files, folders }).then(({ ok, isRefused }) => {
      onTheWay.delete(sent);
      onProgress(chunk.length);
      if(isRefused) skipped += chunk.length;
      chunk.forEach(mirror.untrack);
      if(session.id !== sessionId) hasEnded = true;
      // Only now: a file that is recorded as shared but unknown to the server counts as deleted.
      else if(ok) for(const file of chunk) if(file.path && !mirror.wasShared(file.path)) mirror.markShared(file.path, file.content);
      // What others have renamed or deleted meanwhile is checked, see handleFolderMessage() in messages.ts.
    });
    onTheWay.add(sent);
    files = [];
    folders = [];
    length = 0;
    await new Promise((resolve) => setImmediate(resolve)); // keep the extension responsive
    if(onTheWay.size >= MAX_CHUNKS_ON_THE_WAY) await Promise.race(onTheWay);
  };
  for(const sharedPath of paths) {
    if(hasEnded) return skipped;
    const absolutePath = toAbsolutePath(sharedPath);
    const content = absolutePath ? readTextFile(absolutePath) : null;
    if(content === null) {
      skipped++;
      continue;
    }
    files.push({ path: sharedPath, content });
    length += content.length;
    if(length >= CHUNK_LENGTH || files.length >= 500) await flush();
  }
  await flush();
  await Promise.all(onTheWay);
  return skipped;
}

// -- STARTING A SESSION --

/** Asks before sharing a lot, for example a data set. */
export async function confirmSharing(count: number): Promise<boolean> {
  if(count <= MANY_FILES) return true;
  const choice = await vscode.window.showWarningMessage(
    `Share ${count} files?`, { modal: true, detail: "Otherwise a file is shared when you open it." }, "Share All"
  );
  return choice === "Share All";
}

/** Shares everything that is in the folder already. */
export async function shareFolder(): Promise<void> {
  const all = await listShared();
  const paths = await withoutGitIgnored(all.files);
  const folders = await withoutGitIgnored(all.folders);
  if(paths.length === 0 && folders.length === 0) return;
  if(!await confirmSharing(paths.length)) return;
  const sessionId = session.id;
  const progress = showFileProgress("Sharing the workspace", paths.length);
  try {
    const skipped = await sendFiles(paths, folders, progress.add);
    if(session.id !== sessionId) return;
    const reason = skipped > 0 ? ` ${countFiles(skipped)} not shared: binary, larger than 2 MB, or the session is full.` : "";
    showInfo(`Workspace synced: ${countFiles(paths.length - skipped)} shared.${reason}`);
  } finally {
    progress.close();
  }
}

export function countFiles(count: number): string {
  return count === 1 ? "1 file" : `${count} files`;
}

/** Asks the server for everything that is missing or different here. */
export async function requestFolderSync(): Promise<void> {
  const files: Record<string, string> = {};
  const all = (await listShared()).files;
  const allowed = new Set(await withoutGitIgnored(all));
  for(const sharedPath of all) {
    if(!allowed.has(sharedPath) && !mirror.wasShared(sharedPath)) continue;
    const absolutePath = toAbsolutePath(sharedPath);
    const content = absolutePath ? readTextFile(absolutePath) : null;
    if(content !== null) files[sharedPath] = hashText(content);
  }
  // Missing here means that we need them again, not that they were deleted for everybody.
  const existing = new Set(all);
  for(const sharedPath of mirror.getSharedFiles()) if(!existing.has(sharedPath)) mirror.forgetShared(sharedPath);
  localFiles = files;
  sendSync({ type: "SYNC_REQUEST", files });
}

let localFiles: Record<string, string> = {};

/** `extraFiles` exist here but not in the session. */
export async function handleSyncStart(extraFiles: string[], version: number, isFirstSync: boolean): Promise<void> {
  const createdHere: string[] = [];
  for(const sharedPath of extraFiles) {
    const absolutePath = toAbsolutePath(sharedPath);
    if(!absolutePath || !(sharedPath in localFiles)) continue;
    if(mirror.hasVersion(sharedPath, version)) continue; // opened, and thereby shared, in the meantime
    if(isFirstSync) {
      mirror.backUpFile(sharedPath);
      removeEmptyFolders(path.dirname(sharedPath));
    } else if(mirror.wasShared(sharedPath)) { // deleted by somebody else while we were away
      await handleDeleted(sharedPath);
      removeEmptyFolders(path.dirname(sharedPath)); // those still in the session are sent again
    } else {
      createdHere.push(sharedPath);
    }
  }
  if(createdHere.length > 0) void sendFiles(createdHere, []); // the answer is handled later
}

function removeEmptyFolders(sharedPath: string): void {
  for(let folder = sharedPath; folder !== "."; folder = path.dirname(folder)) {
    const absolutePath = toAbsolutePath(folder);
    try {
      if(absolutePath) fs.rmdirSync(absolutePath);
    } catch {
      return; // not empty
    }
  }
}

/** What the server did not send, over /sync or /live, is the same on both sides. */
export function handleSyncDone(): void {
  for(const sharedPath of Object.keys(localFiles)) {
    const absolutePath = mirror.hasVersion(sharedPath) ? null : toAbsolutePath(sharedPath);
    const content = absolutePath ? readTextFile(absolutePath) : null;
    if(content !== null && hashText(content) === localFiles[sharedPath]) mirror.markShared(sharedPath, content);
  }
  localFiles = {};
}

// -- CHANGES BY OTHERS --

export function handleCreated(files: (FileData & { version: number })[], folders: string[]): void {
  const attempt = (sharedPath: string, action: () => void) => {
    try {
      action();
    } catch (err: any) {
      vscode.window.showErrorMessage(`Sync: Could not write ${sharedPath}: ${err.message}`);
    }
  };
  for(const folder of folders) {
    const target = redirect(folder);
    if(target) attempt(target, () => mirror.createFolder(target));
  }
  for(const { path: originalPath, content, version } of files) {
    const sharedPath = redirect(originalPath);
    if(!sharedPath) continue;
    attempt(sharedPath, () => mirror.writeFile(sharedPath, content, version));
  }
}

export async function handleDeleted(sharedPath: string): Promise<void> {
  if(mirror.isOtherFile(sharedPath)) return; // was left out here
  const absolutePath = toAbsolutePath(sharedPath);
  forgetFiles(sharedPath);
  if(absolutePath && fs.existsSync(absolutePath)) {
    // Through VS Code, because it also closes the editors and uses the trash.
    ownDeletes.add(absolutePath);
    const edit = new vscode.WorkspaceEdit();
    edit.deleteFile(vscode.Uri.file(absolutePath), { recursive: true, ignoreIfNotExists: true });
    if(!await vscode.workspace.applyEdit(edit)) {
      ownDeletes.delete(absolutePath);
      mirror.backUpFile(sharedPath);
    }
  }
  mirror.forgetShared(sharedPath);
}

export async function handleRenamed(oldPath: string, newPath: string): Promise<void> {
  const from = toAbsolutePath(oldPath);
  const to = toAbsolutePath(newPath);
  // Renamed or deleted here at the same time, or left out because of its name.
  if(!from || !fs.existsSync(from) || mirror.isOtherFile(oldPath)) {
    requestCheck();
    return;
  }
  const leaveOut = () => {
    mirror.backUpFile(oldPath);
    forgetFiles(oldPath);
    mirror.forgetShared(oldPath);
  };
  if(!to) {
    mirror.isImpossible(newPath); // tells the user
    leaveOut();
    return;
  }
  const fromStat = fs.statSync(from, { bigint: true });
  const toStat = fs.statSync(to, { bigint: true, throwIfNoEntry: false });
  // On Windows and macOS "a.txt" exists already if "A.txt" is renamed to it: it is the same file.
  if(toStat && (toStat.ino !== fromStat.ino || toStat.dev !== fromStat.dev)) {
    if(mirror.isImpossible(newPath)) { // cannot be here next to the other file
      leaveOut();
      return;
    }
    mirror.backUpFile(newPath); // exists only here, for example a binary file
  }
  fs.mkdirSync(path.dirname(to), { recursive: true });
  // Through VS Code, because open editors follow and keep their unsaved text.
  const key = `${from}\n${to}`;
  ownRenames.add(key);
  const edit = new vscode.WorkspaceEdit();
  edit.renameFile(vscode.Uri.file(from), vscode.Uri.file(to));
  if(!await vscode.workspace.applyEdit(edit)) {
    ownRenames.delete(key);
    requestCheck();
  }
}
