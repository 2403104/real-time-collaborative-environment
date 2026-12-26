// What a public server has to withstand: crashes, abuse, and broken or malicious clients.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import mongoose from "mongoose";
import { cleanUp } from "../src/session/cleanup";
import { MAX_FILE_LENGTH } from "../src/utils/paths";
import { Channel, isRunning, mongoUri, options, port, sleep, startServer, stopServer, TestClient } from "./client";

const env = {
  MAX_USERS_PER_SESSION: "4", MAX_FILES_PER_SESSION: "60", MAX_MB_PER_SESSION: "5", MAX_CONNECTIONS_PER_IP: "30",
  MAX_NEW_SESSIONS_PER_HOUR: "1000", MAX_MESSAGES_PER_SECOND: "400", TRUST_PROXY: "1",
};
before(async () => { if(mongoUri) await startServer(env); });
after(async () => { if(mongoUri) await stopServer(); });

const create = (path: string, content = "") => ({ type: "CREATE", files: [{ path, content }], folders: [] });

test("typing without a pause is saved, even if the server is killed", options, async () => {
  const a = await TestClient.connect();
  const { fileId } = await a.open("a.txt", "");
  let text = "";
  const start = Date.now();
  while(Date.now() - start < 7000) {
    a.live.send({ type: "FILE_EDIT", fileId, id: String(text.length), rev: text.length, op: text ? [text.length, "x"] : ["x"] });
    await a.live.next("FILE_ACK");
    text += "x";
    await sleep(100);
  }
  await stopServer("SIGKILL");
  await startServer(env);
  const b = await TestClient.connect(a.key);
  const saved = (await b.folder()).files["a.txt"];
  assert.ok(saved.length > 20 && text.startsWith(saved), `saved ${saved.length} of ${text.length}`);
  b.close();
});

test("the owner can change the key, remove people and delete the session; others cannot", options, async () => {
  const owner = await TestClient.connect(undefined, "owner");
  const b = await TestClient.connect(owner.key, "b");
  const c = await TestClient.connect(owner.key, "c");
  assert.ok(owner.ready.ownerToken);
  assert.equal(b.ready.ownerToken, undefined);
  for(const message of [{ type: "CHANGE_KEY" }, { type: "REMOVE_USER", userId: c.ready.userId }, { type: "DELETE_SESSION" }]) {
    b.live.send(message);
    assert.equal((await b.live.next("ERROR")).code, "NOT_OWNER");
  }
  b.live.send({ type: "CLAIM_OWNER", token: randomUUID() });
  b.live.send({ type: "CLAIM_OWNER", token: { $ne: "" } });

  owner.live.send({ type: "CHANGE_KEY" });
  const { sessionKey } = await b.live.next("KEY_CHANGED");
  assert.notEqual(sessionKey, owner.key);
  assert.equal((await TestClient.connect(owner.key)).ready.code, "SESSION_NOT_FOUND");
  await b.changed(create("still.txt", "works"));

  owner.live.send({ type: "REMOVE_USER", userId: c.ready.userId });
  assert.equal((await c.live.next("ERROR")).code, "REMOVED");
  assert.equal(await c.live.closed(), 4001);
  assert.ok(!c.live.messages.some((message) => message.type === "KEY_CHANGED"));
  const { sessionKey: newest } = await b.live.next("KEY_CHANGED");
  assert.equal((await TestClient.connect(sessionKey)).ready.code, "SESSION_NOT_FOUND");
  assert.ok(!b.live.messages.some((message) => message.type === "OWNER"));

  // The owner reconnects: the token proves who they are.
  owner.close();
  await b.live.next((message) => message.type === "PRESENCE" && message.users.length === 1);
  const again = await TestClient.connect(newest, "owner");
  again.live.send({ type: "CLAIM_OWNER", token: owner.ready.ownerToken });
  await again.live.next("OWNER");
  await b.open("still.txt");
  again.live.send({ type: "DELETE_SESSION" });
  assert.equal((await b.live.next("ERROR")).code, "SESSION_DELETED");
  assert.equal(await b.live.closed(), 4002);
  assert.equal((await TestClient.connect(newest)).ready.code, "SESSION_NOT_FOUND");
});

test("a session has a limited number of people, files and characters", options, async () => {
  const a = await TestClient.connect();
  const people = [a, ...await Promise.all([1, 2, 3].map(() => TestClient.connect(a.key)))];
  const refused = await TestClient.connect(a.key);
  assert.equal(refused.ready.code, "SESSION_FULL");
  assert.equal(await refused.live.closed(), 4000);

  const send = async (message: object) => {
    const seq = a.change(message);
    return a.sync.next((answer) => answer.type === "TREE_ACK" && answer.seq === seq);
  };
  const many = Array.from({ length: 61 }, (_, i) => ({ path: `f${i}`, content: "" }));
  const answer = await send({ type: "CREATE", files: many, folders: [] });
  assert.deepEqual([answer.ok, answer.isRefused], [false, true]);
  assert.equal((await a.live.next("ERROR")).code, "SESSION_TOO_LARGE");
  for(const path of ["1", "2"]) assert.equal((await send(create(path, "x".repeat(MAX_FILE_LENGTH)))).ok, true);
  assert.equal((await send(create("3", "x".repeat(MAX_FILE_LENGTH)))).isRefused, true);
  a.live.messages = [];
  a.live.send({ type: "FILE_OPEN", path: "4", openId: "4", content: "x".repeat(MAX_FILE_LENGTH) });
  await a.live.next("ERROR");
  assert.equal((await send({ type: "DELETE", path: "1" })).ok, true);
  assert.equal((await send(create("3", "x".repeat(MAX_FILE_LENGTH)))).ok, true);
  for(const person of people) person.close();
});

test("a file cannot grow without limit, and never contains \\r", options, async () => {
  const a = await TestClient.connect();
  const { fileId } = await a.open("a.txt", "x".repeat(MAX_FILE_LENGTH - 1));
  const edit = (id: string, rev: number, op: unknown[]) => a.live.send({ type: "FILE_EDIT", fileId, id, rev, op });
  edit("1", 0, [MAX_FILE_LENGTH - 1, "ab"]);
  assert.equal((await a.live.next("FILE_REOPEN")).id, "1");
  edit("2", 0, [MAX_FILE_LENGTH - 1, "\r"]);
  assert.equal((await a.live.next("FILE_REOPEN")).id, "2");
  edit("3", 0, ["ab", -5, MAX_FILE_LENGTH - 6]);
  assert.equal((await a.live.next("FILE_ACK")).id, "3");
  a.close();
});

test("a file cannot be inside of another file", options, async () => {
  const a = await TestClient.connect();
  await a.changed(create("a", "file"));
  await a.changed({ type: "CREATE", files: [{ path: "a/b/c", content: "" }, { path: "ok", content: "" }], folders: ["a/d"] });
  await a.changed({ type: "CREATE", files: [{ path: "n", content: "x" }, { path: "n/m", content: "y" }], folders: [] });
  assert.deepEqual(await a.folder(), { files: { a: "file", ok: "", "n/m": "y" }, folders: ["n"], extraFiles: [] });
  a.close();
});

test("connections: wrong versions, no HELLO, too many from one address", options, async () => {
  const old = await Channel.open("/live?action=new_session&protocol=3&clientId=x");
  assert.equal((await old.next("ERROR")).code, "WRONG_VERSION");
  assert.equal(await old.closed(), 4000);
  for(const first of ["", "x", "null", "[]", "{}", { type: "HELLO" }, { type: "HELLO", protocol: "4", action: "new_session" }, "x".repeat(100_000)]) {
    const channel = await Channel.open("/live");
    channel.send(first);
    assert.equal(await channel.closed(), 4000);
  }
  // Behind a proxy everybody is counted on their own; what a client claims itself does not matter.
  const from = (address: string) => Channel.open("/live", { "x-forwarded-for": `1.2.3.${Math.random()}, ${address}` });
  const channels = await Promise.all(Array.from({ length: 35 }, () => from("9.9.9.9")));
  assert.equal(channels.filter((channel) => channel.ws.readyState === channel.ws.OPEN).length, 30);
  const other = await from("8.8.8.8");
  assert.equal(other.ws.readyState, other.ws.OPEN);
  for(const channel of [...channels, other]) channel.ws.terminate();
  await sleep(100);
  const later = await from("9.9.9.9");
  assert.equal(later.ws.readyState, later.ws.OPEN);
  later.ws.terminate();
});

test("a client that sends too fast is slowed down, and nothing gets lost", options, async () => {
  const a = await TestClient.connect();
  const { fileId } = await a.open("a.txt", "");
  const start = Date.now();
  for(let i = 0; i < 3000; i++) a.live.send({ type: "FILE_EDIT", fileId, id: String(i), rev: i, op: i ? [i, "x"] : ["x"] });
  await a.live.next((message) => message.type === "FILE_ACK" && message.rev === 3000);
  assert.ok(Date.now() - start > 1000);
  a.close();
});

test("random garbage does not stop the server or harm others", options, async () => {
  const good = await TestClient.connect();
  await good.changed(create("good.txt", "good"));
  let seed = 1;
  const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  const values: (() => unknown)[] = [
    () => null, () => true, () => -1, () => 1e308, () => 0.5, () => "", () => "a.txt", () => "\ud83d", () => "\0", () => "__proto__", () => "constructor",
    () => "x".repeat(random(3000)), () => [], () => ({}), () => ["x", -1, 5], () => [random(9), "\ud83d", -random(9)], () => ({ $ne: null }),
    () => [[random(9), random(9)]], () => ({ "a.txt": 1, __proto__: null }), () => [{ path: "p" + random(9), content: "c" }], () => [{ path: "a.txt/x" }],
  ];
  const types = ["FILE_OPEN", "FILE_CLOSE", "FILE_EDIT", "CURSOR", "CREATE", "UPDATE", "DELETE", "RENAME", "SYNC_REQUEST", "HELLO", "CLAIM_OWNER", "x"];
  const keys = ["path", "oldPath", "newPath", "openId", "content", "fileId", "id", "rev", "op", "ranges", "files", "folders", "seq", "baseHash", "afterTree", "token", "hash"];
  for(let round = 0; round < 6; round++) {
    const bad = await TestClient.connect();
    const { fileId } = await bad.open("a.txt", "text");
    for(let i = 0; i < 150; i++) {
      const message: any = { type: types[random(types.length)] };
      for(const key of keys) if(random(3) === 0) message[key] = values[random(values.length)]();
      if(random(3) === 0) message.fileId = fileId;
      (random(2) ? bad.live : bad.sync).send(message);
    }
    await sleep(400);
    bad.close();
  }
  assert.ok(isRunning());
  assert.deepEqual((await good.folder()).files, { "good.txt": "good" });
  assert.equal((await fetch(`http://127.0.0.1:${port}/ready`)).status, 200);
  good.close();
});

test("unused sessions are deleted, others are kept", options, async () => {
  const a = await TestClient.connect();
  await a.changed(create("a.txt", "old"));
  const b = await TestClient.connect();
  await b.changed(create("b.txt", "new"));
  a.close();
  b.close();
  await sleep(300);
  await mongoose.connect(mongoUri!);
  try {
    const id = new mongoose.Types.ObjectId(a.ready.sessionId as string);
    await mongoose.connection.collection("workspaces").updateOne({ _id: id }, { $set: { lastUsedAt: new Date(Date.now() - 91 * 86_400_000) } });
    await cleanUp();
    assert.equal(await mongoose.connection.collection("fsnodes").countDocuments({ workspaceId: id }), 0);
  } finally {
    await mongoose.disconnect();
  }
  assert.equal((await TestClient.connect(a.key)).ready.code, "SESSION_NOT_FOUND");
  const again = await TestClient.connect(b.key);
  assert.deepEqual((await again.folder()).files, { "b.txt": "new" });
  again.close();
});

test("stops cleanly", options, async () => {
  const a = await TestClient.connect();
  const { fileId } = await a.open("a.txt", "");
  a.live.send({ type: "FILE_EDIT", fileId, id: "1", rev: 0, op: ["x"] });
  await a.live.next("FILE_ACK");
  assert.equal(await stopServer(), 0);
  assert.ok([1006, 1012].includes(await a.live.closed()));
  await startServer(env);
  const b = await TestClient.connect(a.key);
  assert.deepEqual((await b.folder()).files, { "a.txt": "x" });
  b.close();
});
