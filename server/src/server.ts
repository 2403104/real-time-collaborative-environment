import fs from "fs";
import http from "http";
import https from "https";
import express from "express";
import { WebSocket, WebSocketServer } from "ws";

import config from "./config";
import { connectMongo, disconnectMongo } from "./db/mongo";
import { onConnection } from "./handlers/onConnection";
import { onDisconnect } from "./handlers/onDisconnect";
import { onLiveMessage } from "./handlers/onLiveMessage";
import { saveAll } from "./session/openFiles";
import { getUserFromWs } from "./session/sessionManager";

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

const wss = new WebSocketServer({ server, path: "/live", perMessageDeflate: false, maxPayload: MAX_MESSAGE_BYTES });
const alive = new WeakSet<WebSocket>();
let isShuttingDown = false;

wss.on("connection", (ws, req) => {
  // Everything of one connection runs strictly one after the other. Otherwise an edit could
  // overtake the FILE_OPEN before it, and messages sent during onConnection would get lost.
  let queue: Promise<void> = onConnection(ws, req);
  const enqueue = (task: () => Promise<void>) => {
    queue = queue.then(task).catch((err: any) => {
      console.error("[Server] Error while handling a connection:", err);
    });
  };

  alive.add(ws);
  ws.on("pong", () => alive.add(ws));
  ws.on("message", (data) => enqueue(async () => {
    const user = getUserFromWs(ws);
    // Not confirmed anymore, so the client sends it again after reconnecting.
    if(user && !isShuttingDown) await onLiveMessage(user, data as Buffer);
  }));
  ws.on("close", () => enqueue(() => onDisconnect(ws)));
  ws.on("error", (err) => console.warn("[Server] Socket error:", err.message)); // "close" follows
});

// Connections that broke without a close message would otherwise stay in the user list.
setInterval(() => {
  for(const ws of wss.clients) {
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
  wss.close();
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
    console.log(`[Server] Listening on ${tlsCert && tlsKey ? "wss" : "ws"}://localhost:${port}`);
  });
  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));
}

bootstrap().catch((err) => {
  console.error("[Server] Bootstrap failed:", err.message);
  process.exit(1);
});
