// Starts the real server and talks to it over WebSockets. Needs a MongoDB for testing:
// TEST_MONGO_URI=mongodb://localhost:27017/synctest npm test
import { ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";
import { PROTOCOL_VERSION } from "../src/protocol";

export const mongoUri = process.env.TEST_MONGO_URI;
export const options = { skip: mongoUri ? false : "TEST_MONGO_URI is not set" };
export const port = 20000 + (process.pid % 20000);
let server: ChildProcess;

export function startServer(env: Record<string, string> = {}): Promise<void> {
  server = spawn(process.execPath, ["--require", "ts-node/register/transpile-only", "src/server.ts"], {
    env: { ...process.env, PORT: String(port), HOST: "127.0.0.1", MONGO_URI: mongoUri, ...env },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const current = server;
  return new Promise((resolve, reject) => {
    server.stdout!.on("data", (data) => { if(String(data).includes("Listening")) resolve(); });
    server.on("exit", (code) => reject(new Error(`server stopped with ${code}`)));
  }).then(() => { server = current; });
}

/** SIGKILL is like a crash or a power cut. Returns the exit code. */
export async function stopServer(signal: NodeJS.Signals = "SIGTERM"): Promise<number | null> {
  if(server.exitCode !== null) return server.exitCode;
  const stopped = new Promise<number | null>((resolve) => server.once("exit", resolve));
  server.kill(signal);
  return stopped;
}

export function isRunning(): boolean {
  return server.exitCode === null && server.signalCode === null;
}

type Matcher = string | ((message: any) => boolean);

/** One connection, and the messages that arrived on it. */
export class Channel {
  messages: any[] = [];
  closeCode = 0;

  constructor(readonly ws: WebSocket) {
    ws.on("message", (data) => this.messages.push(JSON.parse(data.toString())));
    ws.on("close", (code) => { this.closeCode = code; });
    ws.on("error", () => {});
  }

  static async open(path: string, headers: Record<string, string> = {}): Promise<Channel> {
    const channel = new Channel(new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers }));
    await new Promise((resolve) => {
      channel.ws.once("open", resolve);
      channel.ws.once("close", resolve);
    });
    return channel;
  }

  send(message: object | string): void {
    if(this.ws.readyState === WebSocket.OPEN) this.ws.send(typeof message === "string" ? message : JSON.stringify(message));
  }

  /** Waits for a message and removes it and everything before it. */
  async next(matches: Matcher): Promise<any> {
    const matcher = typeof matches === "string" ? (message: any) => message.type === matches : matches;
    for(let waited = 0; waited < 8000; waited += 5) {
      const index = this.messages.findIndex(matcher);
      if(index >= 0) return this.messages.splice(0, index + 1)[index];
      await sleep(5);
    }
    throw new Error(`no ${matches}, only ${JSON.stringify(this.messages).slice(0, 500)}`);
  }

  async closed(): Promise<number> {
    for(let waited = 0; waited < 8000 && !this.closeCode; waited += 5) await sleep(5);
    return this.closeCode;
  }
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class TestClient {
  live!: Channel;
  sync!: Channel;
  key = "";
  ready: any;
  private seq = 0;
  private constructor(readonly clientId: string) {}

  static async connect(sessionKey?: string, username = "test", clientId: string = randomUUID()): Promise<TestClient> {
    const client = new TestClient(clientId);
    client.live = await Channel.open("/live");
    client.live.send({
      type: "HELLO", protocol: PROTOCOL_VERSION, machineId: "test-machine-0001", clientId, username, workspaceName: "test",
      action: sessionKey === undefined ? "new_session" : "join_session", sessionKey,
    });
    client.ready = await client.live.next((message) => message.type === "SESSION_READY" || message.type === "ERROR");
    client.key = client.ready.sessionKey;
    if(client.key) await client.connectSync();
    return client;
  }

  async connectSync(): Promise<void> {
    this.sync = await Channel.open("/sync");
    this.sync.send({ type: "HELLO", sessionId: this.ready.sessionId, clientId: this.clientId });
    await this.sync.next("SYNC_READY");
  }

  /** Sends a CREATE, DELETE or RENAME and returns its number. */
  change(message: object): number {
    this.sync.send({ ...message, seq: ++this.seq });
    return this.seq;
  }

  async changed(message: object): Promise<void> {
    const seq = this.change(message);
    await this.sync.next((answer) => answer.type === "TREE_ACK" && answer.seq === seq);
  }

  async open(path: string, content?: string, more: object = {}): Promise<any> {
    const openId = randomUUID();
    this.live.send({ type: "FILE_OPEN", path, openId, content, ...more });
    return this.live.next((message) => message.openId === openId);
  }

  close(): void {
    this.live.ws.close();
  }

  /** What a user who joins now would get. */
  async folder(local: Record<string, string> = {}): Promise<{ files: Record<string, string>; folders: string[]; extraFiles: string[] }> {
    this.sync.send({ type: "SYNC_REQUEST", files: local });
    const { extraFiles } = await this.sync.next("SYNC_START");
    const files: Record<string, string> = {};
    const folders: string[] = [];
    for(;;) {
      const message = await this.sync.next((m) => m.type === "SYNC_FILES" || m.type === "SYNC_DONE");
      if(message.type === "SYNC_DONE") return { files, folders: folders.sort(), extraFiles };
      for(const { path, content } of message.files) files[path] = content;
      folders.push(...message.folders);
    }
  }
}

