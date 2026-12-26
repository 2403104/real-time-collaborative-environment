import { WebSocket } from "ws";
import config from "../config";

/** Runs a task in order with the messages of a connection. */
export type Enqueue = (task: () => Promise<void>) => void;

const HELLO_TIMEOUT = 15_000;               // ms
const MAX_HELLO_BYTES = 16 * 1024;
const MAX_WAITING_MESSAGES = 1000;
const MAX_WAITING_BYTES = 32 * 1024 * 1024;
const BURST = 5; // seconds worth of messages that may arrive at once

/** Try again later. */
export const UNEXPECTED_ERROR = 1011;
/** From 4000: reconnecting does not help. An ERROR with the reason was sent before. */
export const REFUSED = 4000;

interface Handlers {
  /** The first message says who is connecting. Returns false if the connection was refused. */
  onHello: (message: any, enqueue: Enqueue) => Promise<boolean>;
  onMessage: (data: Buffer) => Promise<void>;
  onClose: () => Promise<void> | void;
}

/**
 * Everything of one connection runs strictly one after the other. Otherwise an edit could
 * overtake the FILE_OPEN before it. If something unexpected goes wrong, the connection is closed:
 * the client then connects again and compares everything, instead of staying out of step.
 */
export function handleSocket(ws: WebSocket, { onHello, onMessage, onClose }: Handlers): void {
  let queue: Promise<void> = Promise.resolve();
  let state: "new" | "accepted" | "closed" = "new";
  let waitingMessages = 0;
  let waitingBytes = 0;

  const enqueue: Enqueue = (task) => {
    queue = queue.then(task).catch((err: any) => {
      console.error("[Server] Closing a connection after an error:", err);
      state = "closed"; // what arrives until it is closed is sent again by the client
      ws.close(UNEXPECTED_ERROR, "Internal server error");
    });
  };

  // A client that sends faster than it is allowed to, or than we can work, is slowed down, not refused.
  const rate = config.limits.messagesPerSecond;
  let allowance = rate * BURST;
  let lastMessage = Date.now();
  let isThrottled = false;
  const isBusy = () => waitingMessages > MAX_WAITING_MESSAGES || waitingBytes > MAX_WAITING_BYTES;
  const update = () => {
    if(ws.readyState !== WebSocket.OPEN) return;
    if(isThrottled || isBusy()) ws.pause();
    else if(ws.isPaused) ws.resume();
  };
  const checkRate = () => {
    if(!rate) return;
    const now = Date.now();
    allowance = Math.min(rate * BURST, allowance + ((now - lastMessage) / 1000) * rate) - 1;
    lastMessage = now;
    if(allowance >= 0 || isThrottled) return;
    isThrottled = true;
    setTimeout(() => {
      isThrottled = false;
      update();
    }, 1000).unref();
  };

  const timeout = setTimeout(() => {
    if(state === "new") ws.close(1008, "No HELLO received");
  }, HELLO_TIMEOUT);

  ws.on("error", (err) => console.warn("[Server] Socket error:", err.message)); // "close" follows
  ws.on("message", (raw) => {
    const data = raw as Buffer;
    waitingMessages++;
    waitingBytes += data.length;
    checkRate();
    enqueue(async () => {
      try {
        if(state === "accepted") {
          await onMessage(data);
        } else if(state === "new") {
          state = await onHello(parseHello(data), enqueue) ? "accepted" : "closed";
          clearTimeout(timeout);
        }
      } finally {
        waitingMessages--;
        waitingBytes -= data.length;
        update();
      }
    });
    update();
  });
  ws.on("close", () => {
    clearTimeout(timeout);
    enqueue(async () => onClose());
  });
}

/** Null if it is not a HELLO. */
function parseHello(data: Buffer): any {
  if(data.length > MAX_HELLO_BYTES) return null;
  try {
    const message = JSON.parse(data.toString());
    return message?.type === "HELLO" ? message : null;
  } catch {
    return null;
  }
}
