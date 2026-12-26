// Starts the real server and talks to it over WebSockets. Needs a MongoDB for testing:
// TEST_MONGO_URI=mongodb://localhost:27017/synctest npm test
import assert from "node:assert/strict";
import { ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { WebSocket } from "ws";
import { computeHash } from "../src/db/operation";

const mongoUri = process.env.TEST_MONGO_URI;
const options = { skip: mongoUri ? false : "TEST_MONGO_URI is not set" };
const port = 20000 + (process.pid % 20000);
let server: ChildProcess;

function startServer(): Promise<void> {
  server = spawn(process.execPath, ["--require", "ts-node/register/transpile-only", "src/server.ts"], {
    env: { ...process.env, PORT: String(port), HOST: "127.0.0.1", MONGO_URI: mongoUri },
    stdio: ["ignore", "pipe", "inherit"],
  });
  return new Promise((resolve, reject) => {
    server.stdout!.on("data", (data) => { if(String(data).includes("Listening")) resolve(); });
    server.on("exit", (code) => reject(new Error(`server stopped with ${code}`)));
  });
}

async function stopServer(): Promise<void> {
  const stopped = new Promise((resolve) => server.once("exit", resolve));
  server.kill("SIGTERM");
  await stopped;
}

before(async () => { if(mongoUri) await startServer(); });
after(async () => { if(mongoUri) await stopServer(); });

class TestClient {
  messages: any[] = [];
  key = "";
  closeCode = 0;
  private constructor(private ws: WebSocket) {
    ws.on("message", (data) => this.messages.push(JSON.parse(data.toString())));
    ws.on("close", (code) => { this.closeCode = code; });
  }

  static async connect(sessionKey?: string, username = "test", clientId = randomUUID()): Promise<TestClient> {
    const query = new URLSearchParams({ machineId: "test", clientId, username, workspaceName: "test" });
    query.set("action", sessionKey === undefined ? "new_session" : "join_session");
    if(sessionKey !== undefined) query.set("sessionKey", sessionKey);
    const client = new TestClient(new WebSocket(`ws://127.0.0.1:${port}/live?${query}`));
    const first = await client.next((message) => message.type === "SESSION_READY" || message.type === "ERROR");
    client.key = first.sessionKey;
    return client;
  }

  send(message: object | string): void {
    this.ws.send(typeof message === "string" ? message : JSON.stringify(message));
  }

  close(): void {
    this.ws.close();
  }

  /** Waits for a message and removes it and everything before it. */
  async next(matches: string | ((message: any) => boolean)): Promise<any> {
    const test = typeof matches === "string" ? (message: any) => message.type === matches : matches;
    for(let waited = 0; waited < 5000; waited += 10) {
      const index = this.messages.findIndex(test);
      if(index >= 0) return this.messages.splice(0, index + 1)[index];
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`no ${matches}, only ${JSON.stringify(this.messages).slice(0, 500)}`);
  }

  /** What a user who joins now would get. */
  async folder(local: Record<string, string> = {}): Promise<{ files: Record<string, string>; folders: string[]; extraFiles: string[] }> {
    this.send({ type: "SYNC_REQUEST", files: local });
    const { extraFiles } = await this.next("SYNC_START");
    const files: Record<string, string> = {};
    const folders: string[] = [];
    for(;;) {
      const message = await this.next((m) => m.type === "SYNC_FILES" || m.type === "SYNC_DONE");
      if(message.type === "SYNC_DONE") return { files, folders: folders.sort(), extraFiles };
      for(const { path, content } of message.files) files[path] = content;
      folders.push(...message.folders);
    }
  }
}

test("files, folders, renaming and deleting", options, async () => {
  const a = await TestClient.connect();
  const b = await TestClient.connect(a.key);
  a.send({ type: "CREATE", files: [{ path: "src/x/a.txt", content: "1\r\n2" }, { path: "src/x.txt", content: "x" }], folders: ["empty"] });
  const created = await b.next("CREATED");
  assert.deepEqual(created.folders.sort(), ["empty", "src", "src/x"]);
  assert.deepEqual(await b.folder(), {
    files: { "src/x/a.txt": "1\n2", "src/x.txt": "x" }, folders: ["empty", "src", "src/x"], extraFiles: [],
  });
  assert.deepEqual(await b.folder({ "src/x.txt": computeHash("x"), "mine.txt": computeHash("m") }), {
    files: { "src/x/a.txt": "1\n2" }, folders: ["empty", "src", "src/x"], extraFiles: ["mine.txt"],
  });

  a.send({ type: "RENAME", oldPath: "src/x", newPath: "lib/y" }); // must not touch src/x.txt
  assert.equal((await b.next("RENAMED")).newPath, "lib/y");
  assert.deepEqual(Object.keys((await b.folder()).files).sort(), ["lib/y/a.txt", "src/x.txt"]);

  a.send({ type: "RENAME", oldPath: "src/x.txt", newPath: "lib/y/a.txt" }); // exists already
  assert.deepEqual(await a.next("RENAMED"), { type: "RENAMED", oldPath: "lib/y/a.txt", newPath: "src/x.txt" });
  assert.equal((await a.next("FILE_CONTENT")).content, "1\n2");

  a.send({ type: "DELETE", path: "lib" });
  await b.next("DELETED");
  assert.deepEqual((await b.folder()).files, { "src/x.txt": "x" });
  a.close();
  b.close();
});

test("dangerous and broken messages are refused", options, async () => {
  const a = await TestClient.connect();
  const b = await TestClient.connect(a.key);
  const bad = ["../evil", "/etc/evil", "a/../../evil", ".git/hooks/post-checkout", ".vscode/tasks.json", "..\\evil", "C:evil", 5, null];
  a.send({ type: "CREATE", files: [{ path: "ok.txt", content: "ok" }], folders: [] });
  await b.next("CREATED");
  a.send({ type: "CREATE", files: bad.map((path) => ({ path, content: "evil" })), folders: bad });
  for(const path of bad) {
    a.send({ type: "RENAME", oldPath: "ok.txt", newPath: path });
    a.send({ type: "RENAME", oldPath: path, newPath: "x" });
    a.send({ type: "DELETE", path });
    a.send({ type: "FILE_OPEN", path, openId: "1", content: "evil" });
  }
  a.send({ type: "DELETE", path: { $ne: "" } });
  a.send("{ not json");
  a.send("null");
  a.send({ type: "constructor" });
  a.send({ type: "SYNC_REQUEST", files: null });
  a.send({ type: "CREATE", files: "x", folders: { a: 1 } });
  a.send({ type: "FILE_EDIT", fileId: "unknown", id: "1", rev: 0, op: [1] });

  a.send({ type: "FILE_OPEN", path: "ok.txt", openId: "open", content: "" });
  const { fileId } = await a.next((message) => message.openId === "open");
  for(const op of [[3], [2, -1], ["x", 5], [NaN], "x", null, [{}], [1.5, 0.5], [-3]]) {
    a.send({ type: "FILE_EDIT", fileId, id: "1", rev: 0, op });
    await a.next("FILE_REOPEN");
  }
  a.send({ type: "FILE_EDIT", fileId, id: "1", rev: 7, op: [2] });
  await a.next("FILE_REOPEN");
  a.send({ type: "CURSOR", fileId, rev: 0, ranges: [[-5, 1e9], "x", ["a", null]] });
  a.send({ type: "CURSOR", fileId, rev: 0, ranges: "x" });

  assert.deepEqual(await b.folder(), { files: { "ok.txt": "ok" }, folders: [], extraFiles: [] });
  assert.ok(!b.messages.some((message) => ["RENAMED", "DELETED", "CREATED"].includes(message.type)));

  // Files of another session cannot be reached.
  const stranger = await TestClient.connect();
  stranger.send({ type: "FILE_EDIT", fileId, id: "1", rev: 0, op: ["evil", 2] });
  await stranger.next("FILE_REOPEN");
  assert.equal((await b.folder()).files["ok.txt"], "ok");
  for(const client of [a, b, stranger]) client.close();
});

test("unknown sessions are refused for good, names are unique", options, async () => {
  const refused = await TestClient.connect("does-not-exist");
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(refused.closeCode, 4000);

  const a = await TestClient.connect(undefined, "sam");
  const b = await TestClient.connect(a.key, "sam");
  const { users } = await b.next((message) => message.type === "PRESENCE" && message.users.length === 2);
  assert.deepEqual(users.map((user: any) => user.name).sort(), ["sam", "sam (2)"]);
  assert.equal(new Set(users.map((user: any) => user.id)).size, 2);
  a.close();
  await b.next((message) => message.type === "PRESENCE" && message.users.length === 1);
  b.close();
});

test("many users creating the same files at once", options, async () => {
  const first = await TestClient.connect();
  const clients = await Promise.all(Array.from({ length: 5 }, () => TestClient.connect(first.key)));
  const files = Array.from({ length: 30 }, (_, i) => ({ path: `d${i % 3}/f${i}.txt`, content: `content ${i}` }));
  clients.forEach((client, i) => {
    client.send({ type: "CREATE", files, folders: ["d0"] });
    client.send({ type: "FILE_OPEN", path: files[i].path, openId: "open", content: files[i].content });
  });
  await Promise.all(clients.map(async (client, i) => {
    assert.equal((await client.next("FILE_SYNC")).content, `content ${i}`);
  }));
  assert.deepEqual((await first.folder()).files, Object.fromEntries(files.map(({ path, content }) => [path, content])));
  for(const client of [first, ...clients]) client.close();
});

test("edits survive a restart of the server", options, async () => {
  const a = await TestClient.connect();
  a.send({ type: "FILE_OPEN", path: "a.txt", openId: "1", content: "start" });
  const { fileId } = await a.next("FILE_SYNC");
  a.send({ type: "FILE_EDIT", fileId, id: "e", rev: 0, op: [5, " 漢😀"] });
  await a.next("FILE_ACK");
  await stopServer(); // before the edit is saved by the timer
  await startServer();
  const b = await TestClient.connect(a.key);
  assert.deepEqual((await b.folder()).files, { "a.txt": "start 漢😀" });
  b.close();
});
