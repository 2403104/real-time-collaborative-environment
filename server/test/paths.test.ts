import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { isInside, isSharedPath } from "../src/utils/paths";

test("paths that leave the folder or are dangerous are refused", () => {
  for(const value of [
    "", ".", "..", "../a", "a/../../b", "a/..", "/etc/passwd", "a//b", "a/", "./a", "C:/x", "C:x", "a\\b", "..\\a",
    "a\0b", "a\nb", "a:stream", ".git/hooks/pre-commit", ".GIT/config", "src/.git/config", ".git./config", ".git /config",
    ".vscode/tasks.json", ".env", ".env.local", "server/.env", "node_modules/x/index.js", ".sync.json", ".sync-backup/a",
    "a".repeat(1001), "漢".repeat(86), ".ssh/config", "certs/Server.PEM", null, undefined, 1, {}, ["a"],
  ]) assert.equal(isSharedPath(value), false, JSON.stringify(value));
});

test("normal paths are accepted", () => {
  for(const value of ["a", "a.txt", "src/a b.ts", ".eslintrc", "..a", "a..b", "ü/漢字.md", ".github/workflows/ci.yml", "environment.ts"]) {
    assert.equal(isSharedPath(value), true, value);
  }
});

test("isInside only matches whole names", () => {
  assert.equal(isInside("a/b", "a"), true);
  assert.equal(isInside("a", "a"), true);
  assert.equal(isInside("ab", "a"), false);
});

test("code that exists in both the server and the extension is the same", () => {
  const read = (file: string) => fs.readFileSync(path.join(__dirname, "../..", file), "utf-8")
    .replace(/\r\n/g, "\n").replace(/^\/\/ KEEP IN SYNC.*$/m, "");
  assert.equal(read("server/src/ot/textOperation.ts"), read("extension/src/ot/textOperation.ts"));
  assert.equal(read("server/src/utils/paths.ts"), read("extension/src/utils/sharedPaths.ts"));
});
