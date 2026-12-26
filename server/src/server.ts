import fs from "fs";
import http from "http";
import https from "https";
import { Duplex } from "stream";
import express from "express";
import { WebSocket, WebSocketServer } from "ws";

import config from "./config";
import { connectMongo, disconnectMongo, isMongoConnected } from "./db/mongo";
import { onLiveHello, onSyncHello, refuseVersion } from "./handlers/onConnection";
import { onDisconnect } from "./handlers/onDisconnect";
import { onLiveMessage } from "./handlers/onLiveMessage";
import { onSyncMessage } from "./handlers/onSyncMessage";
import { startCleanup } from "./session/cleanup";
import { acquireConnection, getAddress, releaseConnection } from "./session/limits";
import { saveAll } from "./session/openFiles";
import { ConnectedUser } from "./session/sessionManager";
import { handleSocket } from "./session/socket";

const MAX_MESSAGE_BYTES = 32 * 1024 * 1024;
const HEARTBEAT_INTERVAL = 30_000; // ms
const SHUTDOWN_TIMEOUT = 20_000;   // ms
const SERVICE_RESTART = 1012;      // close code; clients connect again

const app = express();
app.disable("x-powered-by");
app.get("/", (req, res) => {
  res.type("text").send("SyncStream server is running. Set sync.serverUrl in VS Code to this address, starting with wss:// or ws://.");
});
/** The process works. Hosts restart the server if this fails, so it does not depend on the database. */
app.get("/health", (req, res) => {
  res.type("text").send("OK");
});
/** Everything works, for monitoring. */
app.get("/ready", (req, res) => {
  const isReady = isMongoConnected() && !isShuttingDown;
  res.status(isReady ? 200 : 503).type("text").send(isReady ? "OK" : "No connection to the database");
});

const { tlsCert, tlsKey } = config.server;
const server = tlsCert && tlsKey
  ? https.createServer({ cert: fs.readFileSync(tlsCert), key: fs.readFileSync(tlsKey) }, app)
  : http.createServer(app);

/*
 * Every client has two connections, so that heavy work never holds up typing:
 *   /live  edits, cursors, presence: small messages, sent without compression or waiting
 *   /sync  everything about files on disk: whole contents, compressed and with flow control
 */
const liveServer = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: MAX_MESSAGE_BYTES });
const syncServer = new WebSocketServer({ noServer: true, perMessageDeflate: { threshold: 1024 }, maxPayload: MAX_MESSAGE_BYTES });

function rejectUpgrade(socket: Duplex, status: string): void {
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

server.on("upgrade", (req, socket, head) => {
  socket.on("error", () => socket.destroy());
  const [path, query = ""] = (req.url ?? "").split("?");
  const target = path === "/live" ? liveServer : path === "/sync" ? syncServer : null;
  if(!target) return rejectUpgrade(socket, "404 Not Found");
  if(isShuttingDown) return rejectUpgrade(socket, "503 Service Unavailable");
  const address = getAddress(req);
  if(!acquireConnection(address)) return rejectUpgrade(socket, "429 Too Many Requests");
  socket.once("close", () => releaseConnection(address));
  target.handleUpgrade(req, socket, head, (ws) => {
    alive.add(ws);
    ws.on("pong", () => alive.add(ws));
    if(query.includes("protocol=")) { // extensions up to 0.3 sent everything in the address
      ws.on("error", () => {});
      refuseVersion(ws);
    } else if(target === liveServer) {
      acceptLive(ws, address);
    } else {
      acceptSync(ws);
    }
  });
});

const alive = new WeakSet<WebSocket>();
let isShuttingDown = false;

function acceptLive(ws: WebSocket, address: string): void {
  let user: ConnectedUser | null = null;
  handleSocket(ws, {
    onHello: async (hello, enqueue) => {
      user = await onLiveHello(ws, address, hello, enqueue);
      return user !== null;
    },
    onMessage: async (data) => {
      // Not confirmed anymore while shutting down, so the client sends it again after reconnecting.
      if(user && !user.isRemoved && !isShuttingDown) await onLiveMessage(user, data);
    },
    onClose: async () => { if(user) await onDisconnect(user); },
  });
}

function acceptSync(ws: WebSocket): void {
  let user: ConnectedUser | null = null;
  handleSocket(ws, {
    onHello: async (hello) => {
      user = onSyncHello(ws, hello);
      return user !== null;
    },
    onMessage: async (data) => {
      if(user?.syncWs === ws && !user.isRemoved && !isShuttingDown) await onSyncMessage(user, data);
    },
    onClose: () => { if(user?.syncWs === ws) user.syncWs = null; },
  });
}

// Connections that broke without a close message would otherwise stay in the user list.
setInterval(() => {
  for(const ws of [...liveServer.clients, ...syncServer.clients]) {
    if(!alive.has(ws) && !ws.isPaused) { // while paused, the answer is not read
      ws.terminate();
      continue;
    }
    alive.delete(ws);
    ws.ping();
  }
}, HEARTBEAT_INTERVAL).unref();

/** Saves everything and stops. If that takes too long, for example without a database, it stops anyway. */
async function shutdown(reason: string, exitCode: number): Promise<void> {
  if(isShuttingDown) return;
  isShuttingDown = true;
  console.log(`[Server] ${reason} - saving open files and shutting down...`);
  setTimeout(() => {
    console.error("[Server] Could not save everything in time");
    process.exit(1);
  }, SHUTDOWN_TIMEOUT).unref();
  server.close();
  try {
    await saveAll();
    for(const ws of [...liveServer.clients, ...syncServer.clients]) ws.close(SERVICE_RESTART, "Restarting");
    await disconnectMongo();
  } catch (err: any) {
    console.error("[Server] Error while shutting down:", err.message);
    exitCode = 1;
  }
  process.exit(exitCode);
}

process.on("SIGTERM", () => shutdown("SIGTERM", 0));
process.on("SIGINT", () => {
  if(isShuttingDown) process.exit(1); // Ctrl+C a second time
  shutdown("SIGINT", 0);
});
// The state may be damaged after an unknown error: save, stop, and let the host start us again.
process.on("uncaughtException", (err) => {
  console.error("[Server] Unexpected error:", err);
  shutdown("Unexpected error", 1);
});
process.on("unhandledRejection", (err) => {
  console.error("[Server] Unexpected error in the background:", err);
});

async function start(): Promise<void> {
  await connectMongo();
  startCleanup();
  const { host, port } = config.server;
  server.on("error", (err) => {
    console.error("[Server] Could not start:", err.message);
    process.exit(1);
  });
  server.listen({ port, host }, () => {
    const address = `${tlsCert && tlsKey ? "wss" : "ws"}://localhost:${port}`;
    console.log(`[Server] Listening on port ${port}`);
    console.log(`[Server] Live WS endpoint: ${address}/live`);
    console.log(`[Server] Sync WS endpoint: ${address}/sync`);
  });
}

start().catch((err) => {
  console.error("[Server] Could not start:", err.message);
  process.exit(1);
});
