// The C++ piece table has to behave exactly like a plain string.
import assert from "node:assert/strict";
import { test } from "node:test";
import engine from "../src/engine";
import { FIRST_SEED, Random, SEEDS } from "./helpers";

function randomText(random: Random): string {
  let text = "";
  for(let n = 1 + random.int(4); n > 0; n--) text += ["a", "b", "\n", "é", "漢", "😀"][random.int(6)];
  return text;
}

test("random inserts and deletes", () => {
  for(let seed = FIRST_SEED; seed < FIRST_SEED + SEEDS; seed++) {
    const random = new Random(seed);
    let expected = seed % 3 === 0 ? "" : "hello world\nthis is a document\n";
    let typing = 0; // position of continuous typing
    engine.openFile("session", "file", "a.txt", expected);
    for(let step = 0; step < 300; step++) {
      const action = random.next();
      if(expected === "" || action < 0.6) {
        const offset = action < 0.3 ? Math.min(typing, expected.length) : random.int(expected.length + 1);
        const text = randomText(random);
        engine.insert("session", "file", offset, text);
        expected = expected.slice(0, offset) + text + expected.slice(offset);
        typing = offset + text.length;
      } else {
        const offset = random.int(expected.length);
        const length = 1 + random.int(Math.min(8, expected.length - offset));
        engine.remove("session", "file", offset, length);
        expected = expected.slice(0, offset) + expected.slice(offset + length);
        typing = offset;
      }
      assert.equal(engine.getBuffer("session", "file"), expected, `seed ${seed}, step ${step}`);
    }
    engine.closeFile("session", "file");
  }
});

test("invalid positions are refused and change nothing", () => {
  engine.openFile("session", "file", "a.txt", "abc");
  assert.throws(() => engine.insert("session", "file", 4, "x"));
  assert.throws(() => engine.insert("session", "file", -1, "x"));
  assert.equal(engine.getBuffer("session", "file"), "abc");
  engine.closeFile("session", "file");
});
