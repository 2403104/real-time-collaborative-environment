// What only the person who started a session can do: change its key, remove people, delete it.
import * as vscode from "vscode";
import { session } from "../session";
import { sendLive } from "./connection";

let secrets: vscode.SecretStorage;

export function registerOwner(context: vscode.ExtensionContext): void {
  secrets = context.secrets;
  context.subscriptions.push(
    vscode.commands.registerCommand("sync.changeSessionKey", changeKey),
    vscode.commands.registerCommand("sync.deleteSession", deleteSession)
  );
}

function setOwner(isOwner: boolean): void {
  session.isOwner = isOwner;
  vscode.commands.executeCommand("setContext", "sync.isOwner", isOwner);
}

/** The server gives this token only to whoever starts a session. */
export function saveOwnerToken(sessionId: string, token: string): void {
  setOwner(true);
  secrets.store(getName(sessionId), token).then(undefined, (err) => {
    console.warn("[Sync] Could not store the owner token:", err.message); // works until the window is closed
  });
}

/** Tells the server that we have started this session, if we have. It answers with OWNER. */
export async function claimOwner(sessionId: string): Promise<void> {
  try {
    const token = await secrets.get(getName(sessionId));
    if(token && session.id === sessionId) sendLive({ type: "CLAIM_OWNER", token });
  } catch (err: any) {
    console.warn("[Sync] Could not read the owner token:", err.message);
  }
}

export function becomeOwner(): void {
  setOwner(true);
}

export function clearOwner(): void {
  setOwner(false);
}

function getName(sessionId: string): string {
  return `owner:${sessionId}`;
}

async function confirm(question: string, detail: string, action: string): Promise<boolean> {
  if(!session.isOwner) {
    vscode.window.showInformationMessage("Sync: Only the person who started the session can do this.");
    return false;
  }
  const { id } = session;
  return await vscode.window.showWarningMessage(question, { modal: true, detail }, action) === action && session.id === id;
}

async function changeKey(): Promise<void> {
  const detail = "The old key stops working. Everybody who is connected stays in the session and gets the new key.";
  if(await confirm("Change the session key?", detail, "Change Key")) sendLive({ type: "CHANGE_KEY" });
}

export async function removePerson(userId: string, name: string): Promise<void> {
  const detail = "They keep the files they have, but cannot join again: the session gets a new key.";
  if(await confirm(`Remove ${name} from the session?`, detail, "Remove")) sendLive({ type: "REMOVE_USER", userId });
}

async function deleteSession(): Promise<void> {
  const detail = "All its files are deleted from the server and everybody is disconnected. The files on your computers stay.";
  if(!await confirm("Delete this session for everybody?", detail, "Delete Session")) return;
  const { id } = session;
  sendLive({ type: "DELETE_SESSION" });
  secrets.delete(getName(id)).then(undefined, () => {});
}
