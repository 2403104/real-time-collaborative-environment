import fs from "fs";
import http from "http";
import https from "https";
import express from "express";
import { WebSocket, WebSocketServer } from "ws";

import config from "./config";
import { connectMongo, disconnectMongo } from "./db/mongo";
import { onConnection, onSyncConnection } from "./handlers/onConnection";
import { onDisconnect } from "./handlers/onDisconnect";
import { onLiveMessage } from "./handlers/onLiveMessage";
import { onSyncMessage } from "./handlers/onSyncMessage";
import { saveAll } from "./session/openFiles";
import { ConnectedUser, getUserFromWs } from "./session/sessionManager";

const MAX_MESSAGE_BYTES = 32 * 1024 * 1024;
const HEARTBEAT_INTERVAL = 30_000; // ms

const app = express();
app.get("/health", (req, res) => {
  res.status(200).send("OK");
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

server.on("upgrade", (req, socket, head) => {
  const path = (req.url ?? "").split("?")[0];
  const target = path === "/live" ? liveServer : path === "/sync" ? syncServer : null;
  if(!target) {
    socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
    return;
  }
  target.handleUpgrade(req, socket, head, (ws) => target.emit("connection", ws, req));
});

const alive = new WeakSet<WebSocket>();
let isShuttingDown = false;

type Enqueue = (task: () => Promise<void>) => void;

/**
 * Everything of one connection runs strictly one after the other. Otherwise an edit could
 * overtake the FILE_OPEN before it, and messages sent while connecting would get lost.
 */
function handleSocket(ws: WebSocket, onOpen: (enqueue: Enqueue) => Promise<void>, onMessage: (data: Buffer) => Promise<void>): Enqueue {
  let queue: Promise<void> = Promise.resolve();
  const enqueue: Enqueue = (task) => {
    queue = queue.then(task).catch((err: any) => {
      console.error("[Server] Error while handling a connection:", err);
    });
  };
  alive.add(ws);
  ws.on("pong", () => alive.add(ws));
  ws.on("error", (err) => console.warn("[Server] Socket error:", err.message)); // "close" follows
  enqueue(() => onOpen(enqueue));
  // Not confirmed anymore while shutting down, so the client sends it again after reconnecting.
  ws.on("message", (data) => enqueue(async () => {
    if(!isShuttingDown) await onMessage(data as Buffer);
  }));
  return enqueue;
}

liveServer.on("connection", (ws, req) => {
  const enqueue = handleSocket(ws, (enqueueLive) => onConnection(ws, req, enqueueLive), async (data) => {
    const user = getUserFromWs(ws);
    if(user) await onLiveMessage(user, data);
  });
  ws.on("close", () => enqueue(() => onDisconnect(ws)));
});

syncServer.on("connection", (ws, req) => {
  let user: ConnectedUser | null = null;
  handleSocket(ws, async () => { user = onSyncConnection(ws, req); }, async (data) => {
    if(user?.syncWs === ws) await onSyncMessage(user, data);
  });
  ws.on("close", () => { if(user?.syncWs === ws) user.syncWs = null; });
});

// Connections that broke without a close message would otherwise stay in the user list.
setInterval(() => {
  for(const ws of [...liveServer.clients, ...syncServer.clients]) {
    if(!alive.has(ws)) {
      ws.terminate();
      continue;
    }
    alive.delete(ws);
    ws.ping();
  }
}, HEARTBEAT_INTERVAL).unref();

async function shutdown(signal: string): Promise<void> {
  console.log(`[Server] ${signal} - saving open files and shutting down...`);
  isShuttingDown = true;
  liveServer.close();
  syncServer.close();
  server.close();
  await saveAll();
  await disconnectMongo();
  process.exit(0);
}

async function bootstrap(): Promise<void> {
  await connectMongo();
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
  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));
}

bootstrap().catch((err) => {
  console.error("[Server] Bootstrap failed:", err.message);
  process.exit(1);
});
