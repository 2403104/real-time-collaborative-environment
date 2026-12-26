// The current session and what is remembered about it.
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { createHash, randomUUID } from "crypto";
import * as vscode from "vscode";
import { getWorkspaceRoot } from "./utils/workspace";

const SYNC_FILE = ".sync.json";
const LOCAL_FILES = [SYNC_FILE, ".sync-backup/"];

/** Identifies this computer to the server, without telling it the id VS Code uses. */
export function getMachineId(): string {
  return createHash("sha256").update(`syncstream:${vscode.env.machineId}`).digest("hex");
}

/** Identifies this window to the server. Several windows on one computer are different users. */
export const clientId = randomUUID();

export const session = {
  /** Stays the same, also if the key is changed. Empty while not in a session. */
  id: "",
  /** Needed to join. */
  key: "",
  userId: "",
  username: "",
  /** We have started this session. */
  isOwner: false,
};

export function getConfiguredUsername(): string {
  const configured = vscode.workspace.getConfiguration("sync").get<string>("username")?.trim();
  if(configured) return configured;
  try {
    return os.userInfo().username || "guest";
  } catch {
    return "guest"; // some containers have no user names
  }
}

export function getServerUrl(): string {
  const url = vscode.workspace.getConfiguration("sync").get<string>("serverUrl")?.trim() || "ws://localhost:8080";
  // People often copy the address from the browser.
  return url.replace(/\/+$/, "").replace(/^http(s?):/i, "ws$1:");
}

export function readSavedKey(): string {
  const root = getWorkspaceRoot();
  if(!root) return "";
  try {
    const key = JSON.parse(fs.readFileSync(path.join(root, SYNC_FILE), "utf-8")).sessionKey;
    return typeof key === "string" ? key : "";
  } catch {
    return ""; // no session yet
  }
}

/** Remembers the key in the folder, so that the session can be joined again later. */
export function saveKey(key: string): void {
  const root = getWorkspaceRoot();
  if(!root || readSavedKey() === key) return;
  try {
    fs.writeFileSync(path.join(root, SYNC_FILE), JSON.stringify({ sessionKey: key }, null, 2) + "\n");
    // The key gives access to the session and must not end up in a repository.
    const gitignore = path.join(root, ".gitignore");
    const content = fs.existsSync(gitignore) ? fs.readFileSync(gitignore, "utf-8") : "";
    const lines = content.split(/\r?\n/).map((line) => line.trim());
    const missing = LOCAL_FILES.filter((name) => !lines.includes(name));
    if(missing.length > 0) {
      const separator = content === "" || content.endsWith("\n") ? "" : "\n";
      fs.appendFileSync(gitignore, separator + missing.join("\n") + "\n");
    }
  } catch (err: any) {
    vscode.window.showWarningMessage(`Sync: Could not save the session key: ${err.message}`);
  }
}
