import * as vscode from "vscode";
import { registerDiskSync } from "./handlers/diskSync";
import { registerEditHandlers } from "./handlers/editHandler";
import { initMirror, isKnownSession } from "./handlers/mirror";
import { registerTreeHandlers } from "./handlers/treeHandler";
import { readSavedKey, session } from "./session";
import { createSession, disconnect, joinSession, registerConnection, setRejoin, shouldRejoin } from "./socket/connection";
import { registerOwner } from "./socket/owner";
import { registerPeople, showConnectionState } from "./ui/people";
import { getWorkspaceRoot, listShared } from "./utils/workspace";

export function activate(context: vscode.ExtensionContext): void {
  initMirror(context);
  registerConnection(context);
  registerOwner(context);
  registerPeople(context);
  showConnectionState("offline");
  registerTreeHandlers(context);
  registerEditHandlers(context);
  registerDiskSync(context);
  context.subscriptions.push(
    vscode.commands.registerCommand("sync.newSession", newSession),
    vscode.commands.registerCommand("sync.joinSession", askAndJoin),
    vscode.commands.registerCommand("sync.leaveSession", leaveSession),
    vscode.commands.registerCommand("sync.copySessionKey", copySessionKey)
  );
  // The window was reloaded or closed during a session.
  if(shouldRejoin() && getWorkspaceRoot() && isKnownSession({ key: readSavedKey() })) joinSession(readSavedKey());
}

export function deactivate(): void {
  disconnect();
}

function hasFolder(): boolean {
  if(getWorkspaceRoot()) return true;
  vscode.window.showErrorMessage("Sync: Please open a folder first.");
  return false;
}

function newSession(): void {
  if(hasFolder()) createSession(vscode.workspace.workspaceFolders![0].name);
}

async function askAndJoin(): Promise<void> {
  if(!hasFolder()) return;
  const input = await vscode.window.showInputBox({
    prompt: "Enter the session key",
    placeHolder: "e.g. 550e8400-e29b-41d4-a716-446655440000",
    value: readSavedKey(),
    ignoreFocusOut: true,
  });
  const sessionKey = input?.trim();
  if(!sessionKey) {
    vscode.window.showWarningMessage("Sync: No session key entered.");
    return;
  }
  if(!isKnownSession({ key: sessionKey }) && !await confirmReplacing()) return;
  joinSession(sessionKey);
}

/** Joining makes the folder the same as the session, so ask if there is something in it. */
async function confirmReplacing(): Promise<boolean> {
  const { files } = await listShared();
  if(files.length === 0) return true;
  const choice = await vscode.window.showWarningMessage(
    `This folder contains ${files.length === 1 ? "a file" : `${files.length} files`}. Join the session here?`,
    {
      modal: true,
      detail: "The folder will get the content of the session. Your files that are different or not part of the session are moved to the folder .sync-backup.",
    },
    "Join"
  );
  return choice === "Join";
}

function leaveSession(): void {
  if(!session.key) {
    vscode.window.showInformationMessage("Sync: You are not in a session.");
    return;
  }
  disconnect();
  setRejoin(false);
  vscode.window.showInformationMessage("Sync: You left the session and are disconnected from the server.");
}

async function copySessionKey(): Promise<void> {
  if(!session.key) {
    vscode.window.showInformationMessage("Sync: You are not in a session.");
    return;
  }
  await vscode.env.clipboard.writeText(session.key);
  vscode.window.setStatusBarMessage("$(check) Session key copied", 3000);
}
