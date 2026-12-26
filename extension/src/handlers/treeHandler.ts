// Creating, deleting and renaming files and folders, and getting the folder in sync.
import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { isReady, send } from "../socket/connection";
import { hashText, listShared, readTextFile, toAbsolutePath, toSharedPath, withoutGitIgnored } from "../utils/workspace";
import { beginMove, endMove, forgetFiles } from "./editHandler";
import * as mirror from "./mirror";

interface FileData {
  path: string;
  content: string;
}

const CHUNK_LENGTH = 1024 * 1024; // characters per message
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
          if(!ownRenames.delete(`${oldUri.fsPath}\n${newUri.fsPath}`) && isReady()) {
            send({ type: "RENAME", oldPath, newPath });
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

function sendDelete(sharedPath: string): void {
  if(!isReady()) return;
  forgetFiles(sharedPath);
  mirror.forgetShared(sharedPath);
  send({ type: "DELETE", path: sharedPath });
}

async function shareCreated(uri: vscode.Uri): Promise<void> {
  const sharedPath = toSharedPath(uri);
  if(!sharedPath || !isReady()) return;
  const stat = fs.statSync(uri.fsPath, { throwIfNoEntry: false });
  if(stat?.isDirectory()) {
    const { files, folders } = await listShared(sharedPath);
    await sendFiles(await withoutGitIgnored(files), await withoutGitIgnored([sharedPath, ...folders]));
  } else if(stat) {
    await sendFiles(await withoutGitIgnored([sharedPath]), []);
  }
}

/** Sends files in chunks and returns how many had to be left out (binary or too large). */
async function sendFiles(
  paths: string[],
  folders: string[],
  onProgress: (count: number) => void = () => {}
): Promise<number> {
  let files: FileData[] = [];
  let length = 0;
  let skipped = 0;
  const flush = async () => {
    if(files.length > 0 || folders.length > 0) send({ type: "CREATE", files, folders });
    onProgress(files.length);
    files = [];
    folders = [];
    length = 0;
    await new Promise((resolve) => setImmediate(resolve)); // keep the extension responsive
  };
  for(const sharedPath of paths) {
    const absolutePath = toAbsolutePath(sharedPath);
    const content = absolutePath ? readTextFile(absolutePath) : null;
    if(content === null) {
      skipped++;
      continue;
    }
    mirror.markShared(sharedPath, content);
    files.push({ path: sharedPath, content });
    length += content.length;
    if(length >= CHUNK_LENGTH || files.length >= 500) await flush();
  }
  await flush();
  return skipped;
}

// -- STARTING A SESSION --

/** Shares everything that is in the folder already. */
export async function shareFolder(): Promise<void> {
  const all = await listShared();
  const paths = await withoutGitIgnored(all.files);
  const folders = await withoutGitIgnored(all.folders);
  if(paths.length === 0 && folders.length === 0) return;
  if(paths.length > MANY_FILES) {
    const choice = await vscode.window.showWarningMessage(
      `Share all ${paths.length} files of this folder?`,
      { modal: true, detail: "Otherwise a file is shared when you open it." },
      "Share All"
    );
    if(!choice) return;
  }
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `Sync: Sharing ${paths.length} files` },
    async (progress) => {
      const skipped = await sendFiles(paths, folders, (count) => {
        progress.report({ increment: (count / Math.max(1, paths.length)) * 100 });
      });
      if(skipped > 0) {
        vscode.window.showInformationMessage(`Sync: ${skipped} files are binary or larger than 2 MB and are not shared.`);
      }
    }
  );
}

let isFirstSync = false;

/** Asks the server for everything that is missing or different here. */
export async function requestFolderSync(isFirst: boolean): Promise<void> {
  isFirstSync = isFirst;
  const files: Record<string, string> = {};
  const all = (await listShared()).files;
  const allowed = new Set(await withoutGitIgnored(all));
  for(const sharedPath of all) {
    if(!allowed.has(sharedPath) && !mirror.wasShared(sharedPath)) continue;
    const absolutePath = toAbsolutePath(sharedPath);
    const content = absolutePath ? readTextFile(absolutePath) : null;
    if(content !== null) files[sharedPath] = hashText(content);
  }
  localFiles = files;
  send({ type: "SYNC_REQUEST", files });
}

let localFiles: Record<string, string> = {};

/** `extraFiles` exist here but not in the session. */
export async function handleSyncStart(extraFiles: string[]): Promise<void> {
  const createdHere: string[] = [];
  for(const sharedPath of extraFiles) {
    const absolutePath = toAbsolutePath(sharedPath);
    if(!absolutePath || !(sharedPath in localFiles)) continue;
    if(isFirstSync) {
      mirror.backUpFile(sharedPath);
      removeEmptyFolders(path.dirname(sharedPath));
    } else if(mirror.wasShared(sharedPath)) { // deleted by somebody else while we were away
      await handleDeleted(sharedPath);
    } else {
      createdHere.push(sharedPath);
    }
  }
  if(createdHere.length > 0) await sendFiles(createdHere, []);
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

/** What the server did not send again is the same on both sides. */
export function handleSyncDone(received: Set<string>): void {
  for(const sharedPath of Object.keys(localFiles)) {
    const absolutePath = received.has(sharedPath) ? null : toAbsolutePath(sharedPath);
    const content = absolutePath ? readTextFile(absolutePath) : null;
    if(content !== null && hashText(content) === localFiles[sharedPath]) mirror.markShared(sharedPath, content);
  }
  localFiles = {};
}

/**
 * Files that were changed here while not connected. As open documents they are compared and
 * merged like any other; VS Code closes documents without an editor by itself after a while.
 */
export async function shareLocalChanges(): Promise<void> {
  const paths = changedHere;
  changedHere = [];
  for(const sharedPath of paths) {
    const absolutePath = toAbsolutePath(sharedPath);
    if(absolutePath) await vscode.workspace.openTextDocument(absolutePath);
  }
}

let changedHere: string[] = [];

// -- CHANGES BY OTHERS --

export function handleCreated(files: FileData[], folders: string[]): void {
  const attempt = (sharedPath: string, action: () => void) => {
    try {
      action();
    } catch (err: any) {
      vscode.window.showErrorMessage(`Sync: Could not write ${sharedPath}: ${err.message}`);
    }
  };
  for(const folder of folders) attempt(folder, () => mirror.createFolder(folder));
  for(const { path: sharedPath, content } of files) {
    attempt(sharedPath, () => {
      if(!mirror.writeFile(sharedPath, content)) changedHere.push(sharedPath);
    });
  }
}

export async function handleDeleted(sharedPath: string): Promise<void> {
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
  if(!from || !to || !fs.existsSync(from)) return;
  if(fs.existsSync(to)) mirror.backUpFile(newPath); // exists only here, for example a binary file
  fs.mkdirSync(path.dirname(to), { recursive: true });
  // Through VS Code, because open editors follow and keep their unsaved text.
  const key = `${from}\n${to}`;
  ownRenames.add(key);
  const edit = new vscode.WorkspaceEdit();
  edit.renameFile(vscode.Uri.file(from), vscode.Uri.file(to));
  if(!await vscode.workspace.applyEdit(edit)) {
    ownRenames.delete(key);
    vscode.window.showErrorMessage(`Sync: Could not rename ${oldPath} to ${newPath}`);
  }
}
