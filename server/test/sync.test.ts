/*
 * Runs the real message handlers of the server against the real sync code of the extension.
 * Only the network, the database and VS Code are simulated: messages are delayed at random,
 * connections break, the server restarts, and users type while an edit is being applied.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import * as db from "../src/db/operation";
import { handleCursor, handleFileEdit, handleFileOpen } from "../src/handlers/fileMessages";
import { onDisconnect } from "../src/handlers/onDisconnect";
import { getSessionFiles, getText } from "../src/session/openFiles";
import { addUser, ConnectedUser } from "../src/session/sessionManager";
import { PendingUpdate, SyncedText } from "../../extension/src/ot/syncedText";
import { TextOperation, apply, diff, fromEdits, transformOffset } from "../../extension/src/ot/textOperation";
import { FIRST_SEED, Random, SEEDS } from "./helpers";

const stored = new Map<string, string>(); // instead of the database
Object.assign(db, {
  getNode: async (workspaceId: string, path: string) => ({ id: `${workspaceId}/${path}`, path, type: "file" }),
  getFileContent: async (id: string) => stored.get(id) ?? null,
  saveFileContent: async (id: string, content: string) => void stored.set(id, content),
  touchWorkspace: async () => {},
});

const statistics = { edits: 0, undos: 0, reconnects: 0, restarts: 0, collisions: 0, cursors: 0 };

class Client {
  document: string; // what VS Code shows
  sync: SyncedText;
  user: ConnectedUser | null = null;
  toServer: any[] = [];
  fromServer: any[] = [];
  cursors = new Map<string, number>();
  /** Whether the user sometimes types while an update is being applied. */
  typesMeanwhile = true;
  private openId = "";
  private fileId = "";
  private ids = 0;

  constructor(readonly name: string, private session: string, text: string, private random: Random) {
    this.document = text;
    this.sync = new SyncedText(text, () => `${name}-${++this.ids}`, (op) => {
      for(const [id, offset] of this.cursors) this.cursors.set(id, transformOffset(op, offset));
    });
  }

  connect(): void {
    const ws: any = {
      readyState: 1,
      send: (data: string) => { if(this.user?.ws === ws) this.fromServer.push(JSON.parse(data)); },
      terminate: () => {},
    };
    this.user = addUser({ ws, clientId: this.name, username: this.name, workspaceId: this.session, isOwner: false, enqueueLive: () => {} });
    this.open();
  }

  private open(): void {
    this.sync.synced = false;
    this.openId = `open-${++this.ids}`;
    this.send({ type: "FILE_OPEN", path: "a.txt", openId: this.openId, content: this.document });
  }

  /** `arrives`: whether messages on their way still reach the server. */
  async disconnect(arrives: boolean): Promise<void> {
    while(arrives && this.toServer.length > 0) await this.serverStep();
    await onDisconnect(this.user!);
    this.user = null;
    this.toServer = [];
    this.fromServer = [];
    this.cursors.clear();
    this.sync.synced = false;
  }

  private send(message: object): void {
    if(this.user) this.toServer.push(JSON.parse(JSON.stringify(message)));
  }

  /** The server handles the next message of this client. */
  async serverStep(): Promise<void> {
    const message = this.toServer.shift();
    if(!message) return;
    if(message.type === "FILE_OPEN") await handleFileOpen(this.user!, message);
    else if(message.type === "FILE_EDIT") handleFileEdit(this.user!, message);
    else handleCursor(this.user!, message);
  }

  /** The client handles the next message of the server. */
  step(): void {
    const message = this.fromServer.shift();
    if(!message || (message.type === "FILE_SYNC" ? message.openId !== this.openId : !this.sync.synced)) return;
    const { sync } = this;
    switch(message.type) {
      case "FILE_SYNC":
        this.fileId = message.fileId;
        this.update(() => sync.prepareSync(message.content, message.rev, message.lastEditId));
        break;
      case "FILE_ACK":
        sync.acknowledge(message.id, message.rev);
        break;
      case "FILE_EDIT":
        this.update(() => sync.prepareRemoteEdit(message.op, message.rev));
        break;
      case "CURSOR":
        for(const [offset] of message.ranges) this.cursors.set(message.userId, sync.fromServerOffset(offset));
        break;
      case "FILE_REOPEN":
        throw new Error("the server rejected an edit");
    }
    this.flush();
  }

  private update(prepare: () => PendingUpdate | null): void {
    for(;;) {
      const update = prepare();
      if(!update) return;
      if(this.typesMeanwhile && this.random.chance(0.15)) { // typed at the same moment: VS Code refuses the update
        statistics.collisions++;
        this.type(Client.randomText(this.random), this.random.int(this.document.length + 1), 0);
        continue;
      }
      this.document = apply(this.document, update.op);
      update.commit();
      assert.equal(sync(this), this.document);
      return;
    }
  }

  flush(): void {
    const edit = this.user && this.sync.takeOutgoing();
    if(edit) this.send({ type: "FILE_EDIT", fileId: this.fileId, ...edit });
  }

  type(text: string, offset: number, length: number): void {
    const before = this.document;
    // Like in an editor, a cursor is never in the middle of an emoji.
    const end = this.toBoundary(offset + length);
    offset = this.toBoundary(offset);
    length = end - offset;
    this.document = before.slice(0, offset) + text + before.slice(offset + length);
    const op = this.random.chance(0.5) ? fromEdits([{ offset, length, text }], before.length)! : diff(before, this.document);
    this.sync.localEdit(op as TextOperation);
    statistics.edits++;
    assert.equal(this.sync.text, this.document);
    this.flush();
  }

  private toBoundary(offset: number): number {
    return /^[\ud800-\udbff][\udc00-\udfff]/.test(this.document.slice(offset - 1, offset + 1)) ? offset + 1 : offset;
  }

  undo(source: "undo" | "redo"): boolean {
    const update = this.sync.prepareUndo(source);
    if(!update) return false;
    this.document = apply(this.document, update.op);
    update.commit();
    assert.equal(this.sync.text, this.document);
    statistics.undos++;
    this.flush();
    return true;
  }

  sendCursor(offset: number): void {
    if(this.sync.synced && !this.sync.hasUnsentWork()) {
      this.send({ type: "CURSOR", fileId: this.fileId, rev: this.sync.rev, ranges: [[offset, offset]] });
    }
  }

  static randomText(random: Random): string {
    let text = "";
    for(let n = 1 + random.int(4); n > 0; n--) text += ["a", "b", " ", "\n", "é", "😀"][random.int(6)];
    return text;
  }
}

function sync(client: Client): string {
  return client.sync.text;
}

async function settle(clients: Client[], seed: number): Promise<void> {
  const isBusy = (client: Client) => client.toServer.length + client.fromServer.length > 0 || client.sync.hasUnsentWork();
  for(let round = 0; clients.some(isBusy); round++) {
    assert.ok(round < 100_000, `does not settle, seed ${seed}`);
    for(const client of clients) {
      await client.serverStep();
      client.step();
    }
  }
}

function serverText(session: string): string {
  const [file] = getSessionFiles(session);
  return getText(file);
}

/** Steps in time, so that the undo history is grouped in different ways. */
let now = 1_700_000_000_000;
Date.now = () => now;

test("everybody ends up with the same text", async () => {
  for(let seed = FIRST_SEED; seed < FIRST_SEED + SEEDS; seed++) {
    const random = new Random(seed);
    const session = `random-${seed}`;
    const start = "line one\nwh\nline three\n";
    stored.set(`${session}/a.txt`, start);
    const clients = Array.from({ length: 2 + random.int(3) }, (_, i) => new Client(`${session}-${i}`, session, start, random));
    clients.forEach((client) => client.connect());
    const withUndo = seed % 2 === 0;

    for(let step = 0; step < 250; step++) {
      now += random.int(500);
      const client = clients[random.int(clients.length)];
      const action = random.next();
      if(action < 0.25) {
        const offset = random.int(client.document.length + 1);
        const length = random.chance(0.4) ? random.int(Math.min(8, client.document.length - offset) + 1) : 0;
        client.type(length > 0 && random.chance(0.5) ? "" : Client.randomText(random), offset, length);
      } else if(action < 0.3) {
        if(withUndo) client.undo(random.chance(0.7) ? "undo" : "redo");
      } else if(action < 0.33) {
        client.sendCursor(random.int(client.document.length + 1));
      } else if(!client.user) {
        if(random.chance(0.3)) {
          statistics.reconnects++;
          client.connect();
        }
      } else if(action < 0.65) {
        await client.serverStep();
      } else if(action < 0.98) {
        client.step();
      } else {
        await client.disconnect(random.chance(0.5));
        if(getSessionFiles(session).length === 0) statistics.restarts++; // loaded from the database again
      }
      for(const offset of client.cursors.values()) assert.ok(offset >= 0 && offset <= client.document.length, `cursor, seed ${seed}`);
    }

    for(const client of clients) if(!client.user) client.connect();
    await settle(clients, seed);
    for(const client of clients) assert.equal(client.document, serverText(session), `seed ${seed}`);

    // Cursors point to the same position everywhere.
    const offsets = clients.map((client) => random.int(client.document.length + 1));
    clients.forEach((client, i) => client.sendCursor(offsets[i]));
    await settle(clients, seed);
    clients.forEach((client, i) => clients.forEach((other) => {
      if(other !== client) assert.equal(other.cursors.get(client.user!.userId), offsets[i], `cursor, seed ${seed}`);
      statistics.cursors++;
    }));
    for(const client of clients) await client.disconnect(true);
    assert.equal(stored.get(`${session}/a.txt`), clients[0].document, `saved text, seed ${seed}`);
  }
  console.log(JSON.stringify(statistics));
});

test("nothing is lost or doubled, and undo removes only the user's own text", async () => {
  for(let seed = FIRST_SEED; seed < FIRST_SEED + SEEDS; seed++) {
    const random = new Random(seed);
    const session = `unique-${seed}`;
    stored.set(`${session}/a.txt`, "start\n");
    const clients = Array.from({ length: 3 }, (_, i) => new Client(`${session}-${i}`, session, "start\n", random));
    clients.forEach((client) => client.connect());
    const typed: string[][] = clients.map(() => []);
    let next = 0x4e00; // every character is used only once

    for(let step = 0; step < 150; step++) {
      now += random.int(500);
      const i = random.int(clients.length);
      const client = clients[i];
      const action = random.next();
      if(action < 0.3) {
        // Not through Client.randomText, but typing during an update still adds other characters.
        const character = String.fromCharCode(next++);
        typed[i].push(character);
        client.type(character, random.int(client.document.length + 1), 0);
      } else if(!client.user) client.connect();
      else if(action < 0.63) await client.serverStep();
      else if(action < 0.98) client.step();
      else await client.disconnect(random.chance(0.5));
    }
    for(const client of clients) if(!client.user) client.connect();
    await settle(clients, seed);
    const text = serverText(session);
    for(const character of typed.flat()) assert.equal(text.split(character).length, 2, `seed ${seed}`);
    assert.ok([..."start\n"].every((character) => text.includes(character)));

    clients[0].typesMeanwhile = false; // typing would clear the redo history
    while(clients[0].undo("undo")) if(random.chance(0.5)) clients[random.int(3)].step();
    await settle(clients, seed);
    for(const client of clients) assert.equal(client.document, serverText(session), `after undo, seed ${seed}`);
    for(const character of typed[0]) assert.ok(!clients[1].document.includes(character), `undo is incomplete, seed ${seed}`);
    for(const character of [...typed[1], ...typed[2]]) {
      assert.equal(clients[0].document.split(character).length, 2, `undo removed text of others, seed ${seed}`);
    }

    while(clients[0].undo("redo"));
    await settle(clients, seed);
    for(const character of typed[0]) assert.equal(clients[1].document.split(character).length, 2, `redo, seed ${seed}`);
    for(const client of clients) await client.disconnect(true);
  }
});
