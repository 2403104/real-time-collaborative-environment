/*
 * The two connections to the server:
 *   /live  edits, cursors and presence. We are in the session as long as it is open.
 *   /sync  files on disk. It is opened after /live and reconnects on its own, so a large
 *          transfer or a problem with it never interrupts typing.
 */
import WebSocket from "ws";
import * as vscode from "vscode";
import { stopDiskSync } from "../handlers/diskSync";
import { pauseEditSync, stopEditSync } from "../handlers/editHandler";
import { storeNow } from "../handlers/mirror";
import { clearOutbox } from "../handlers/outbox";
import { clientId, getConfiguredUsername, getServerUrl, session } from "../session";
import { hideConnecting, hideRetry, showConnecting, showInfo, showRetry } from "../ui/notifications";
import { clearPeople, showConnectionState } from "../ui/people";
import { cancelTransfer, handleLiveMessage, handleSyncMessage } from "./messages";

/** Has to be the same as PROTOCOL_VERSION of the server. */
const PROTOCOL_VERSION = "3";
const MAX_RECONNECT_ATTEMPTS = 20;
const MAX_RECONNECT_DELAY = 30_000;
/** The server pings every 30 seconds. Without any sign of life a connection is dead. */
const SILENCE_TIMEOUT = 75_000;

const LIVE_LOST = "Disconnected from the server. Your edits are sent when the connection is back.";
const SYNC_LOST = "The connection for files was lost. Typing still works.";

let live: WebSocket | null = null;
/** True once the server has accepted us into the session. */
let joined = false;
let liveAttempts = 0;
let liveTimer: NodeJS.Timeout | undefined;

let sync: WebSocket | null = null;
let syncReady = false;
let syncAttempts = 0;
let syncTimer: NodeJS.Timeout | undefined;

export function createSession(workspaceName: string): void {
  disconnect();
  connectLive({ action: "new_session", workspaceName });
}

export function joinSession(sessionKey: string): void {
  disconnect();
  connectLive({ action: "join_session", sessionKey });
}

/** Throws if the address in the settings is not valid. */
function openSocket(
  path: "/live" | "/sync",
  parameters: Record<string, string>,
  onMessage: (message: any) => void,
  onClose: (code: number) => void
): WebSocket {
  const query = new URLSearchParams({ ...parameters, clientId, protocol: PROTOCOL_VERSION });
  const socket = new WebSocket(`${getServerUrl()}${path}?${query}`);
  let silence: NodeJS.Timeout | undefined;
  const heard = () => {
    clearTimeout(silence);
    silence = setTimeout(() => socket.terminate(), SILENCE_TIMEOUT);
  };
  heard();
  socket.on("ping", heard);
  socket.on("message", (data) => {
    heard();
    let message: any;
    try {
      message = JSON.parse(data.toString());
    } catch {
      console.error(`[Sync] Received an invalid message on ${path}`);
      return;
    }
    onMessage(message);
  });
  socket.on("error", (err) => console.warn(`[Sync] Connection error on ${path}:`, err.message)); // "close" follows
  socket.on("close", (code) => {
    clearTimeout(silence);
    onClose(code);
  });
  return socket;
}

function getDelay(attempts: number): number {
  return Math.min(1000 * 2 ** attempts, MAX_RECONNECT_DELAY);
}

// -- LIVE --

function connectLive(parameters: Record<string, string>): void {
  try {
    const socket: WebSocket = live = openSocket(
      "/live",
      { ...parameters, machineId: vscode.env.machineId, username: getConfiguredUsername() },
      (message) => {
        if(socket !== live) return; // replaced by a newer connection
        if(message.type === "SESSION_READY") {
          joined = true;
          liveAttempts = 0;
          showConnectionState("connected");
          hideConnecting();
          if(hideRetry(LIVE_LOST)) showInfo("Connected again.");
        }
        handleLiveMessage(message);
        if(message.type === "SESSION_READY") connectSync();
      },
      (code) => {
        if(socket === live) handleLiveClosed(code);
      }
    );
  } catch {
    vscode.window.showErrorMessage(`Sync: "${getServerUrl()}" is not a valid server address (setting sync.serverUrl).`);
    return;
  }
  showConnectionState(session.key ? "reconnecting" : "connecting");
  if(!session.key) showConnecting(getServerUrl());
}

function handleLiveClosed(code: number): void {
  live = null;
  joined = false;
  closeSync();
  hideRetry(SYNC_LOST);
  hideConnecting();
  pauseEditSync();
  clearPeople();
  // Codes from 4000 are refusals by our server; it has sent an ERROR with the reason.
  if(session.key && code < 4000) {
    reconnectLive();
    return;
  }
  hideRetry(LIVE_LOST);
  showConnectionState("offline");
  if(code < 4000) {
    vscode.window.showErrorMessage(`Sync: Cannot reach the server at ${getServerUrl()}. Is it running? (setting sync.serverUrl)`);
  }
}

function reconnectLive(): void {
  const connect = () => connectLive({ action: "join_session", sessionKey: session.key });
  if(liveAttempts >= MAX_RECONNECT_ATTEMPTS) {
    hideRetry(LIVE_LOST);
    showConnectionState("offline");
    vscode.window.showErrorMessage(`Sync: Could not reconnect after ${MAX_RECONNECT_ATTEMPTS} attempts.`, "Reconnect").then((choice) => {
      if(!choice || !session.key || live) return;
      liveAttempts = 0;
      connect();
    });
    return;
  }
  showConnectionState("reconnecting");
  const delay = getDelay(liveAttempts++);
  showRetry(LIVE_LOST, `${liveAttempts} of ${MAX_RECONNECT_ATTEMPTS}`, delay);
  liveTimer = setTimeout(connect, delay);
}

// -- SYNC --

function connectSync(): void {
  closeSync();
  let openedAt = 0;
  const socket: WebSocket = sync = openSocket(
    "/sync",
    { sessionKey: session.key },
    (message) => {
      if(socket !== sync) return;
      if(message.type === "SYNC_READY") {
        syncReady = true;
        openedAt = Date.now();
        if(hideRetry(SYNC_LOST)) showInfo("The connection for files is back.");
      }
      handleSyncMessage(message, () => socket === sync);
    },
    () => {
      if(socket !== sync) return;
      sync = null;
      syncReady = false;
      cancelTransfer();
      if(openedAt && Date.now() - openedAt > MAX_RECONNECT_DELAY) syncAttempts = 0;
      if(!joined) return;
      const delay = getDelay(syncAttempts++);
      if(syncAttempts > 1) showRetry(SYNC_LOST, `${syncAttempts}`, delay); // the first one mostly succeeds
      syncTimer = setTimeout(connectSync, delay);
    }
  );
}

function closeSync(): void {
  clearTimeout(syncTimer);
  const socket = sync;
  sync = null;
  syncReady = false;
  cancelTransfer();
  socket?.close(1000);
}

// -- BOTH --

/** Leaves the current session, if there is one. */
export function disconnect(): void {
  clearTimeout(liveTimer);
  liveAttempts = 0;
  syncAttempts = 0;
  closeSync();
  hideConnecting();
  hideRetry(LIVE_LOST);
  hideRetry(SYNC_LOST);
  const socket = live;
  live = null;
  joined = false;
  socket?.close(1000);
  storeNow();
  session.key = "";
  stopDiskSync();
  clearOutbox();
  stopEditSync();
  clearPeople();
  showConnectionState("offline");
}

/** Whether we are in the session and live messages can be sent. */
export function isReady(): boolean {
  return joined && live?.readyState === WebSocket.OPEN;
}

export function sendLive(message: object): void {
  if(isReady()) live!.send(JSON.stringify(message));
}

export function isSyncReady(): boolean {
  return syncReady && sync?.readyState === WebSocket.OPEN;
}

export function sendSync(message: object): void {
  if(isSyncReady()) sync!.send(JSON.stringify(message));
}
