import WebSocket from "ws";
import * as vscode from "vscode";
import { pauseEditSync, stopEditSync } from "../handlers/editHandler";
import { storeNow } from "../handlers/mirror";
import { clientId, getConfiguredUsername, getServerUrl, session } from "../session";
import { clearPeople, showConnectionState } from "../ui/people";
import { handleMessage } from "./messages";

const MAX_RECONNECT_ATTEMPTS = 20;
const MAX_RECONNECT_DELAY = 30_000;
/** The server pings every 30 seconds. Without any sign of life the connection is dead. */
const SILENCE_TIMEOUT = 75_000;

let socket: WebSocket | null = null;
/** True once the server has accepted us into the session. */
let joined = false;
let reconnectAttempts = 0;
let reconnectTimer: NodeJS.Timeout | null = null;

export function createSession(workspaceName: string): void {
  disconnect();
  connect({ action: "new_session", workspaceName });
}

export function joinSession(sessionKey: string): void {
  disconnect();
  connect({ action: "join_session", sessionKey });
}

function connect(parameters: Record<string, string>): void {
  const query = new URLSearchParams({
    ...parameters,
    clientId,
    machineId: vscode.env.machineId,
    username: getConfiguredUsername(),
  });
  const serverUrl = getServerUrl();
  let current: WebSocket;
  try {
    current = new WebSocket(`${serverUrl}/live?${query}`);
  } catch (err: any) {
    vscode.window.showErrorMessage(`Sync: "${serverUrl}" is not a valid server address (setting sync.serverUrl).`);
    return;
  }
  socket = current;
  showConnectionState(session.key ? "reconnecting" : "connecting");

  let silence: NodeJS.Timeout | undefined;
  const heard = () => {
    clearTimeout(silence);
    silence = setTimeout(() => current.terminate(), SILENCE_TIMEOUT);
  };
  heard();

  current.on("ping", heard);
  current.on("message", (data) => {
    heard();
    if(current !== socket) return; // replaced by a newer connection
    let message: any;
    try {
      message = JSON.parse(data.toString());
    } catch {
      console.error("[Sync] Received an invalid message");
      return;
    }
    if(message.type === "SESSION_READY") {
      joined = true;
      reconnectAttempts = 0;
      showConnectionState("connected");
    }
    handleMessage(message, () => current === socket);
  });
  current.on("error", (err) => console.warn("[Sync] Connection error:", err.message)); // "close" follows
  current.on("close", (code) => {
    clearTimeout(silence);
    if(current !== socket) return;
    socket = null;
    joined = false;
    pauseEditSync();
    clearPeople();
    // Codes from 4000 are refusals by our server; it has sent an ERROR with the reason.
    if(session.key && code < 4000) {
      scheduleReconnect();
      return;
    }
    showConnectionState("offline");
    if(code < 4000) {
      vscode.window.showErrorMessage(`Sync: Cannot reach the server at ${serverUrl}. Is it running? (setting sync.serverUrl)`);
    }
  });
}

function scheduleReconnect(): void {
  if(reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
    showConnectionState("offline");
    vscode.window.showErrorMessage("Sync: Lost the connection to the server.", "Reconnect").then((choice) => {
      if(choice && session.key && !socket) {
        reconnectAttempts = 0;
        connect({ action: "join_session", sessionKey: session.key });
      }
    });
    return;
  }
  showConnectionState("reconnecting");
  const delay = Math.min(1000 * 2 ** reconnectAttempts, MAX_RECONNECT_DELAY);
  reconnectAttempts++;
  reconnectTimer = setTimeout(() => connect({ action: "join_session", sessionKey: session.key }), delay);
}

/** Leaves the current session, if there is one. */
export function disconnect(): void {
  if(reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;
  reconnectAttempts = 0;
  const current = socket;
  socket = null;
  joined = false;
  current?.close(1000);
  storeNow();
  session.key = "";
  stopEditSync();
  clearPeople();
  showConnectionState("offline");
}

/** Whether messages can be sent. */
export function isReady(): boolean {
  return joined && socket?.readyState === WebSocket.OPEN;
}

export function send(message: object): void {
  if(isReady()) socket!.send(JSON.stringify(message));
}
