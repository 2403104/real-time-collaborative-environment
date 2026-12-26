import assert from "node:assert/strict";
import { test } from "node:test";
import { apply, compose, diff, invert, toEdits, transform } from "../src/ot/textOperation";
import { FIRST_SEED, Random, SEEDS } from "./helpers";

function change(random: Random, text: string, count: number): string {
  for(let n = 0; n < count; n++) {
    const offset = random.int(text.length + 1);
    const added = ["", "x", "yz", "\n", "a line\n", "é"][random.int(6)];
    text = text.slice(0, offset) + added + text.slice(offset + random.int(5));
  }
  return text;
}

test("diff leads to the other text; compose, invert and transform fit together", () => {
  for(let seed = FIRST_SEED; seed < FIRST_SEED + SEEDS * 5; seed++) {
    const random = new Random(seed);
    const base = change(random, "one\ntwo two\n\n\nthree\n", random.int(30));
    const [a, b] = [change(random, base, random.int(6)), change(random, base, random.int(6))];
    const [toA, toB] = [diff(base, a), diff(base, b)];
    assert.equal(apply(base, toA), a, `seed ${seed}`);
    assert.equal(apply(a, invert(base, toA)), base, `seed ${seed}`);
    const [aAfterB, bAfterA] = transform(toA, toB);
    assert.equal(apply(b, aAfterB), apply(a, bAfterA), `seed ${seed}`);
    assert.equal(apply(base, compose(toA, bAfterA)), apply(a, bAfterA), `seed ${seed}`);
  }
});

test("diff keeps everything that did not change", () => {
  const from = "top\nmiddle\nbottom\n";
  assert.deepEqual(toEdits(diff(from, "TOP top\nmiddle\nbottom!\n")).map((edit) => edit.length), [0, 0]);
  // Offline edits in the middle survive edits of others above and below.
  const mine = diff(from, "top\nmid\nbottom\n");
  const others = diff(from, "1 top\nmiddle\nbottom 2\n");
  assert.equal(apply(apply(from, others), transform(mine, others)[0]), "1 top\nmid\nbottom 2\n");
});

test("diff does not cut emojis in half", () => {
  assert.deepEqual(diff("a😀b", "a😁b"), [1, "😁", -2, 1]);
  assert.deepEqual(diff("😀-😀", "😁-😀😀").filter((part) => typeof part === "string").join("").isWellFormed?.() ?? true, true);
});

test("diff is fast for large, completely different texts", () => {
  const random = new Random(1);
  const text = () => Array.from({ length: 20_000 }, () => `line ${random.int(1e9)}\n`).join("");
  const [from, to] = [text(), text()];
  const start = performance.now();
  assert.equal(apply(from, diff(from, to)), to);
  assert.ok(performance.now() - start < 2000, `${performance.now() - start} ms`);
});
