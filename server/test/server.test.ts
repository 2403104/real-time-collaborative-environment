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

type Matcher = string | ((message: any) => boolean);

/** One connection, and the messages that arrived on it. */
class Channel {
  messages: any[] = [];
  closeCode = 0;

  constructor(readonly ws: WebSocket) {
    ws.on("message", (data) => this.messages.push(JSON.parse(data.toString())));
    ws.on("close", (code) => { this.closeCode = code; });
    ws.on("error", () => {});
  }

  send(message: object | string): void {
    this.ws.send(typeof message === "string" ? message : JSON.stringify(message));
  }

  /** Waits for a message and removes it and everything before it. */
  async next(matches: Matcher): Promise<any> {
    const matcher = typeof matches === "string" ? (message: any) => message.type === matches : matches;
    for(let waited = 0; waited < 5000; waited += 5) {
      const index = this.messages.findIndex(matcher);
      if(index >= 0) return this.messages.splice(0, index + 1)[index];
      await sleep(5);
    }
    throw new Error(`no ${matches}, only ${JSON.stringify(this.messages).slice(0, 500)}`);
  }

  async closed(): Promise<number> {
    for(let waited = 0; waited < 5000 && !this.closeCode; waited += 5) await sleep(5);
    return this.closeCode;
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

class TestClient {
  live!: Channel;
  sync!: Channel;
  key = "";
  private seq = 0;
  private constructor(private clientId: string) {}

  static async connect(sessionKey?: string, username = "test", clientId: string = randomUUID()): Promise<TestClient> {
    const client = new TestClient(clientId);
    const query = new URLSearchParams({ machineId: "test", clientId, username, workspaceName: "test", protocol: "3" });
    query.set("action", sessionKey === undefined ? "new_session" : "join_session");
    if(sessionKey !== undefined) query.set("sessionKey", sessionKey);
    client.live = new Channel(new WebSocket(`ws://127.0.0.1:${port}/live?${query}`));
    const first = await client.live.next((message) => message.type === "SESSION_READY" || message.type === "ERROR");
    client.key = first.sessionKey;
    if(client.key) await client.connectSync();
    return client;
  }

  async connectSync(): Promise<void> {
    this.sync = new Channel(new WebSocket(`ws://127.0.0.1:${port}/sync?${new URLSearchParams({ sessionKey: this.key, clientId: this.clientId })}`));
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

test("files, folders, renaming and deleting", options, async () => {
  const a = await TestClient.connect();
  const b = await TestClient.connect(a.key);
  a.change({ type: "CREATE", files: [{ path: "src/x/a.txt", content: "1\r\n2" }, { path: "src/x.txt", content: "x" }], folders: ["empty"] });
  const created = await b.sync.next("CREATED");
  assert.deepEqual(created.folders.sort(), ["empty", "src", "src/x"]);
  assert.deepEqual(await b.folder(), {
    files: { "src/x/a.txt": "1\n2", "src/x.txt": "x" }, folders: ["empty", "src", "src/x"], extraFiles: [],
  });
  assert.deepEqual(await b.folder({ "src/x.txt": computeHash("x"), "mine.txt": computeHash("m") }), {
    files: { "src/x/a.txt": "1\n2" }, folders: ["empty", "src", "src/x"], extraFiles: ["mine.txt"],
  });

  a.change({ type: "RENAME", oldPath: "src/x", newPath: "lib/y" }); // must not touch src/x.txt
  assert.equal((await b.sync.next("RENAMED")).newPath, "lib/y");
  assert.deepEqual(Object.keys((await b.folder()).files).sort(), ["lib/y/a.txt", "src/x.txt"]);

  // Not possible: the client then compares everything.
  for(const [oldPath, newPath] of [["src/x.txt", "lib/y/a.txt"], ["src/x", "z"], ["lib", "lib/inside"]]) {
    const seq = a.change({ type: "RENAME", oldPath, newPath });
    assert.equal((await a.sync.next((message) => message.seq === seq)).ok, false);
  }
  assert.deepEqual(Object.keys((await b.folder()).files).sort(), ["lib/y/a.txt", "src/x.txt"]);

  a.change({ type: "DELETE", path: "lib" });
  await b.sync.next("DELETED");
  assert.deepEqual((await b.folder()).files, { "src/x.txt": "x" });
  a.close();
  b.close();
});

test("dangerous and broken messages are refused", options, async () => {
  const a = await TestClient.connect();
  const b = await TestClient.connect(a.key);
  const bad = ["../evil", "/etc/evil", "a/../../evil", ".git/hooks/post-checkout", ".vscode/tasks.json", "..\\evil", "C:evil", 5, null];
  a.change({ type: "CREATE", files: [{ path: "ok.txt", content: "ok" }], folders: [] });
  await b.sync.next("CREATED");
  a.change({ type: "CREATE", files: bad.map((path) => ({ path, content: "evil" })), folders: bad });
  for(const path of bad) {
    a.change({ type: "RENAME", oldPath: "ok.txt", newPath: path });
    a.change({ type: "RENAME", oldPath: path, newPath: "x" });
    a.change({ type: "DELETE", path });
    a.live.send({ type: "FILE_OPEN", path, openId: "1", content: "evil" });
  }
  a.change({ type: "DELETE", path: { $ne: "" } });
  a.sync.send("{ not json");
  a.sync.send("null");
  a.sync.send({ type: "FILE_EDIT" });
  a.live.send("{ not json");
  a.live.send("null");
  a.live.send({ type: "constructor" });
  a.sync.send({ type: "SYNC_REQUEST", files: null });
  a.change({ type: "CREATE", files: "x", folders: { a: 1 } });
  a.live.send({ type: "FILE_EDIT", fileId: "unknown", id: "1", rev: 0, op: [1] });

  a.live.send({ type: "FILE_OPEN", path: "ok.txt", openId: "open", content: "" });
  const { fileId } = await a.live.next((message) => message.openId === "open");
  for(const op of [[3], [2, -1], ["x", 5], [NaN], "x", null, [{}], [1.5, 0.5], [-3]]) {
    a.live.send({ type: "FILE_EDIT", fileId, id: "1", rev: 0, op });
    await a.live.next("FILE_REOPEN");
  }
  a.live.send({ type: "FILE_EDIT", fileId, id: "1", rev: 7, op: [2] });
  await a.live.next("FILE_REOPEN");
  a.live.send({ type: "CURSOR", fileId, rev: 0, ranges: [[-5, 1e9], "x", ["a", null]] });
  a.live.send({ type: "CURSOR", fileId, rev: 0, ranges: "x" });

  assert.deepEqual(await b.folder(), { files: { "ok.txt": "ok" }, folders: [], extraFiles: [] });
  assert.ok(!b.sync.messages.some((message) => ["RENAMED", "DELETED", "CREATED"].includes(message.type)));

  // Files of another session cannot be reached.
  const stranger = await TestClient.connect();
  stranger.live.send({ type: "FILE_EDIT", fileId, id: "1", rev: 0, op: ["evil", 2] });
  await stranger.live.next("FILE_REOPEN");
  assert.equal((await b.folder()).files["ok.txt"], "ok");
  for(const client of [a, b, stranger]) client.close();
});

test("unknown sessions are refused for good, names are unique", options, async () => {
  const refused = await TestClient.connect("does-not-exist");
  assert.equal(await refused.live.closed(), 4000);

  const a = await TestClient.connect(undefined, "sam");
  const b = await TestClient.connect(a.key, "sam");
  const { users } = await b.live.next((message) => message.type === "PRESENCE" && message.users.length === 2);
  assert.deepEqual(users.map((user: any) => user.name).sort(), ["sam", "sam (2)"]);
  assert.equal(new Set(users.map((user: any) => user.id)).size, 2);
  a.close();
  await b.live.next((message) => message.type === "PRESENCE" && message.users.length === 1);
  b.close();
});

test("many users creating the same files at once", options, async () => {
  const first = await TestClient.connect();
  const clients = await Promise.all(Array.from({ length: 5 }, () => TestClient.connect(first.key)));
  const files = Array.from({ length: 30 }, (_, i) => ({ path: `d${i % 3}/f${i}.txt`, content: `content ${i}` }));
  clients.forEach((client, i) => {
    client.change({ type: "CREATE", files, folders: ["d0"] });
    client.live.send({ type: "FILE_OPEN", path: files[i].path, openId: "open", content: files[i].content });
  });
  await Promise.all(clients.map(async (client, i) => {
    assert.equal((await client.live.next("FILE_SYNC")).content, `content ${i}`);
  }));
  assert.deepEqual((await first.folder()).files, Object.fromEntries(files.map(({ path, content }) => [path, content])));
  for(const client of [first, ...clients]) client.close();
});

test("edits survive a restart of the server", options, async () => {
  const a = await TestClient.connect();
  a.live.send({ type: "FILE_OPEN", path: "a.txt", openId: "1", content: "start" });
  const { fileId } = await a.live.next("FILE_SYNC");
  a.live.send({ type: "FILE_EDIT", fileId, id: "e", rev: 0, op: [5, " 漢😀"] });
  await a.live.next("FILE_ACK");
  await stopServer(); // before the edit is saved by the timer
  await startServer();
  const b = await TestClient.connect(a.key);
  assert.deepEqual((await b.folder()).files, { "a.txt": "start 漢😀" });
  b.close();
});

test("/sync needs an accepted /live connection", options, async () => {
  const channel = new Channel(new WebSocket(`ws://127.0.0.1:${port}/sync?sessionKey=x&clientId=y`));
  assert.equal(await channel.closed(), 1008);
  const a = await TestClient.connect();
  const spy = new Channel(new WebSocket(`ws://127.0.0.1:${port}/sync?sessionKey=${a.key}&clientId=unknown`));
  assert.equal(await spy.closed(), 1008);
  a.close();
  await a.sync.closed(); // ends together with /live
});

test("live messages and files on disk stay on their own connection", options, async () => {
  const a = await TestClient.connect();
  const b = await TestClient.connect(a.key);
  const { fileId } = await a.open("a.txt", "x");
  await b.sync.next("CREATED");
  await b.open("a.txt");
  a.live.send({ type: "FILE_EDIT", fileId, id: "1", rev: 0, op: ["y", 1] });
  await b.live.next("FILE_EDIT");
  await a.changed({ type: "RENAME", oldPath: "a.txt", newPath: "b.txt" });
  await b.sync.next("RENAMED");
  for(const { live, sync } of [a, b]) {
    assert.ok(live.messages.every((m) => /^(FILE_|CURSOR|PRESENCE)/.test(m.type) && m.type !== "FILE_CONTENT"));
    assert.ok(sync.messages.every((m) => !/^(FILE_EDIT|FILE_ACK|CURSOR|PRESENCE)/.test(m.type)));
  }
  a.close();
  b.close();
});

test("opening a file waits for a rename that is still on its way", options, async () => {
  const a = await TestClient.connect();
  const b = await TestClient.connect(a.key);
  await a.changed({ type: "CREATE", files: [{ path: "old.txt", content: "text" }, { path: "x.txt", content: "x" }], folders: [] });
  const other = await a.open("x.txt");
  const opened = a.open("new.txt", "text", { afterTree: 2 });
  a.live.send({ type: "FILE_EDIT", fileId: other.fileId, id: "1", rev: 0, op: [1, "!"] }); // is not held up
  await sleep(100);
  assert.ok(a.live.messages.some((message) => message.type === "FILE_ACK"));
  assert.equal((await b.folder()).files["new.txt"], undefined);
  a.change({ type: "RENAME", oldPath: "old.txt", newPath: "new.txt" });
  assert.equal((await opened).content, "text");
  assert.deepEqual(Object.keys((await b.folder()).files).sort(), ["new.txt", "x.txt"]);

  a.live.send({ type: "FILE_OPEN", path: "never.txt", openId: "never", content: "", afterTree: 3 });
  a.live.send({ type: "FILE_CLOSE", fileId: "", path: "never.txt" }); // closed before it was opened
  await a.changed({ type: "DELETE", path: "nothing" });
  await sleep(50);
  assert.equal((await b.folder()).files["never.txt"], undefined);
  a.close();
  b.close();
});

test("changes can be sent again after /sync broke, and nothing is missed", options, async () => {
  const a = await TestClient.connect();
  const b = await TestClient.connect(a.key);
  const changes = [
    { type: "CREATE", files: [{ path: "a.txt", content: "a" }, { path: "gone.txt", content: "" }], folders: [], seq: 1 },
    { type: "RENAME", oldPath: "a.txt", newPath: "b.txt", seq: 2 },
    { type: "DELETE", path: "gone.txt", seq: 3 },
  ];
  changes.forEach((change) => a.sync.send(change));
  await a.sync.next((message) => message.seq === 3);
  a.sync.ws.terminate();
  await a.connectSync();
  changes.slice(1).forEach((change) => a.sync.send(change)); // as if the confirmations were lost
  await a.sync.next((message) => message.seq === 3);
  assert.ok(!a.sync.messages.some((message) => message.type === "ERROR"));
  assert.deepEqual((await b.folder()).files, { "b.txt": "a" });

  b.sync.ws.terminate(); // /live goes on
  await a.changed({ type: "CREATE", files: [{ path: "c.txt", content: "c" }], folders: [] });
  assert.equal((await b.open("b.txt")).content, "a");
  await b.connectSync();
  assert.deepEqual((await b.folder({ "b.txt": "old" })).files, { "c.txt": "c" }); // b.txt is open, so it comes over /live
  a.close();
  b.close();
});

test("contents have increasing versions; users get them only for files they do not have open", options, async () => {
  const a = await TestClient.connect();
  const b = await TestClient.connect(a.key);
  await a.changed({ type: "CREATE", files: [{ path: "a.txt", content: "1" }], folders: [] });
  const created = (await b.sync.next("CREATED")).files[0].version;
  const first = await b.open("a.txt");
  assert.ok(first.version > created);
  const { fileId } = await a.open("a.txt");
  a.live.send({ type: "FILE_EDIT", fileId, id: "1", rev: 0, op: [1, "2"] });
  await b.live.next("FILE_EDIT");
  assert.deepEqual((await b.folder({ "a.txt": "old" })).files, {});
  assert.deepEqual((await b.folder()).files, { "a.txt": "12" }); // is not on disk at all
  b.live.send({ type: "FILE_CLOSE", fileId, path: "a.txt" });
  const saved = await b.sync.next("FILE_CONTENT");
  assert.equal(saved.content, "12");
  assert.ok(saved.version > first.version);
  a.close();
  b.close();
});

test("an unknown file is reported instead of created if no content was sent", options, async () => {
  const a = await TestClient.connect();
  assert.equal((await a.open("unknown.txt")).type, "FILE_MISSING");
  assert.deepEqual((await a.folder()).files, {});
  a.close();
});

test("changes made on disk are merged with what others are typing", options, async () => {
  const a = await TestClient.connect();
  const b = await TestClient.connect(a.key);
  const base = "one\ntwo\nthree\n";
  await a.changed({ type: "CREATE", files: [{ path: "a.txt", content: base }], folders: [] });
  const update = async (content: string, from: string) => {
    a.sync.messages = [];
    const seq = a.change({ type: "UPDATE", path: "a.txt", baseHash: computeHash(from), content });
    const { ok, isSame } = await a.sync.next((message) => message.type === "TREE_ACK" && message.seq === seq);
    return { ok, isSame };
  };

  // Nobody has it open.
  assert.deepEqual(await update("one\nTWO\nthree\n", base), { ok: true, isSame: true });
  assert.equal((await b.sync.next("FILE_CONTENT")).content, "one\nTWO\nthree\n");

  // B types at the same time and has not saved.
  const { fileId, content } = await b.open("a.txt");
  b.live.send({ type: "FILE_EDIT", fileId, id: "1", rev: 0, op: ["typed ", content.length] });
  await b.live.next("FILE_ACK");
  const seq = a.change({ type: "UPDATE", path: "a.txt", baseHash: computeHash(content), content: content + "four\n" });
  const merged = await a.sync.next("FILE_CONTENT");
  assert.equal(merged.content, "typed one\nTWO\nthree\nfour\n");
  const { ok, isSame } = await a.sync.next((message) => message.seq === seq);
  assert.deepEqual({ ok, isSame }, { ok: true, isSame: false });
  const edit = await b.live.next("FILE_EDIT");
  assert.deepEqual([edit.op, edit.userId], [[content.length + 6, "four\n"], ""]);

  // Sent again because the confirmation was lost: not applied twice.
  a.sync.send({ type: "UPDATE", path: "a.txt", baseHash: computeHash(content), content: content + "four\n", seq });
  assert.equal((await a.sync.next((message) => message.seq === seq)).ok, true);
  assert.equal((await b.open("a.txt")).content, merged.content);

  // Based on the merged content.
  assert.deepEqual(await update(merged.content + "five\n", merged.content), { ok: true, isSame: true });

  // Based on something nobody knows: refused, and the current content comes back.
  const unknown = a.change({ type: "UPDATE", path: "a.txt", baseHash: computeHash("?"), content: "?!" });
  assert.equal((await a.sync.next("FILE_CONTENT")).content, merged.content + "five\n");
  assert.equal((await a.sync.next((message) => message.seq === unknown)).ok, false);

  // Renamed by somebody else meanwhile: the old name must not come back.
  await b.changed({ type: "RENAME", oldPath: "a.txt", newPath: "b.txt" });
  const missing = a.change({ type: "UPDATE", path: "a.txt", baseHash: computeHash(merged.content), content: "x" });
  const answer = await a.sync.next((message) => message.seq === missing);
  assert.deepEqual([answer.ok, answer.isMissing], [false, true]);
  assert.deepEqual(Object.keys((await a.folder()).files), ["b.txt"]);
  a.close();
  b.close();
});

test("closing a file brings the file on disk up to date", options, async () => {
  const a = await TestClient.connect();
  const b = await TestClient.connect(a.key);
  const { fileId } = await a.open("a.txt", "x");
  await b.sync.next("CREATED");
  await b.open("a.txt");
  a.live.send({ type: "FILE_EDIT", fileId, id: "1", rev: 0, op: [1, "y"] });
  await b.live.next("FILE_EDIT");
  b.live.send({ type: "FILE_CLOSE", fileId, path: "a.txt", hash: computeHash("x") }); // A still has it open
  assert.equal((await b.sync.next("FILE_CONTENT")).content, "xy");
  a.close();
  b.close();
});
