// The shared folder: translating paths, reading and listing files.
import { execFile } from "child_process";
import { createHash } from "crypto";
import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { normalizeEol } from "../ot/textOperation";
import { MAX_FILE_LENGTH, isSharedPath, parentPath } from "./sharedPaths";

export function getWorkspaceRoot(): string | null {
  const folder = vscode.workspace.workspaceFolders?.[0];
  return folder?.uri.scheme === "file" ? folder.uri.fsPath : null;
}

/** Path of a file relative to the shared folder, or null if it is not shared. */
export function toSharedPath(uri: vscode.Uri): string | null {
  const root = getWorkspaceRoot();
  if(!root || uri.scheme !== "file") return null;
  const relative = path.relative(root, uri.fsPath).split(path.sep).join("/");
  return isSharedPath(relative) ? relative : null;
}

/** Windows does not allow some names that are fine elsewhere, and "nul" or "com1" are devices there. */
export function isPossibleHere(sharedPath: string, platform: string = process.platform): boolean {
  if(platform !== "win32") return true;
  return !/[<>"|?*]/.test(sharedPath)
    && !sharedPath.split("/").some((part) => /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i.test(part));
}

/**
 * On Windows and macOS "A.txt" and "a.txt" are the same file. True if there is something with
 * the same name in other letters, so that writing this path would hit the wrong file.
 */
export function isTakenByOtherCase(sharedPath: string): boolean {
  const root = getWorkspaceRoot();
  if(!root || process.platform === "linux") return false;
  const absolute = path.join(root, sharedPath);
  if(!fs.existsSync(absolute)) return false;
  try {
    return !fs.readdirSync(path.dirname(absolute)).includes(path.basename(absolute));
  } catch {
    return false;
  }
}

/**
 * Location of a shared path on this computer. Returns null for anything that would end up
 * outside of the shared folder, also by way of a symbolic link.
 */
export function toAbsolutePath(sharedPath: unknown): string | null {
  const root = getWorkspaceRoot();
  if(!root || !isSharedPath(sharedPath) || !isPossibleHere(sharedPath)) return null;
  const absolute = path.join(root, sharedPath);
  try {
    let existing = absolute;
    while(!fs.existsSync(existing)) {
      // A dangling link does not "exist" but would still be followed when writing.
      if(fs.lstatSync(existing, { throwIfNoEntry: false })?.isSymbolicLink()) return null;
      existing = path.dirname(existing);
    }
    const realRoot = fs.realpathSync(root);
    const real = fs.realpathSync(existing);
    return real === realRoot || real.startsWith(realRoot + path.sep) ? absolute : null;
  } catch {
    return null;
  }
}

export function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Text of a file with "\n" line breaks, or null if it is missing, binary or too large to share. */
export function readTextFile(absolutePath: string): string | null {
  try {
    const stat = fs.statSync(absolutePath);
    if(!stat.isFile() || stat.size > MAX_FILE_LENGTH * 4) return null; // the limit is in characters
    const data = fs.readFileSync(absolutePath);
    if(data.includes(0)) return null;
    const text = normalizeEol(new TextDecoder("utf-8", { fatal: true }).decode(data));
    return text.length <= MAX_FILE_LENGTH ? text : null;
  } catch {
    return null;
  }
}

/** Files and folders below `start` (a shared path, or "" for everything). Links are not followed. */
export async function listShared(start = ""): Promise<{ files: string[]; folders: string[] }> {
  const root = getWorkspaceRoot();
  const files: string[] = [];
  const folders: string[] = [];
  const pending = root ? [start] : [];
  while(pending.length > 0) {
    const folder = pending.pop()!;
    const entries = await fs.promises.readdir(path.join(root!, folder), { withFileTypes: true }).catch(() => []);
    for(const entry of entries) {
      const sharedPath = folder ? `${folder}/${entry.name}` : entry.name;
      if(!isSharedPath(sharedPath)) continue;
      if(entry.isDirectory()) {
        folders.push(sharedPath);
        pending.push(sharedPath);
      } else if(entry.isFile()) {
        files.push(sharedPath);
      }
    }
  }
  return { files, folders };
}

/** Leaves out files excluded by .gitignore: they often contain passwords. */
export async function withoutGitIgnored(paths: string[]): Promise<string[]> {
  if(paths.length === 0) return paths;
  const ignored = new Set(await listGitIgnored());
  if(ignored.size === 0) return paths;
  return paths.filter((sharedPath) => {
    for(let part = sharedPath; part; part = parentPath(part)) if(ignored.has(part)) return false;
    return true;
  });
}

function listGitIgnored(): Promise<string[]> {
  const root = getWorkspaceRoot();
  return new Promise((resolve) => {
    if(!root) return resolve([]);
    execFile(
      "git", ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"],
      { cwd: root, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout) => resolve(error ? [] : stdout.split("\0").filter(Boolean).map((name) => name.replace(/\/$/, "")))
    );
  });
}

/** Whether a tab shows the document. */
export function isShown(document: vscode.TextDocument): boolean {
  const uri = document.uri.toString();
  return vscode.window.tabGroups.all.some((group) => group.tabs.some((tab) => getTabUris(tab).includes(uri)));
}

export function getTabUris({ input }: vscode.Tab): string[] {
  if(input instanceof vscode.TabInputText) return [input.uri.toString()];
  if(input instanceof vscode.TabInputTextDiff) return [input.original.toString(), input.modified.toString()];
  return [];
}

/**
 * VS Code can keep a document for minutes after its tab was closed. These count as closed:
 * changing them would make the tab appear again.
 */
export const releasedDocuments = new WeakSet<vscode.TextDocument>();

export function isOpen(absolutePath: string): boolean {
  return vscode.workspace.textDocuments.some((document) =>
    !document.isClosed && !releasedDocuments.has(document) && document.uri.scheme === "file" && document.uri.fsPath === absolutePath
  );
}
