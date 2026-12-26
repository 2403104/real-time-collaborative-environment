/*
 * Changes to files on disk (CREATE, DELETE, RENAME) on their way to the server. They are numbered
 * and kept until the server confirms them. After a disconnect they are sent again, so changes
 * made while offline are not lost either.
 */
import { sendSync } from "../socket/connection";
import { isInside } from "../utils/sharedPaths";

export type TreeChange =
  | { type: "CREATE"; files: { path: string; content: string }[]; folders: string[] }
  | { type: "DELETE"; path: string }
  | { type: "RENAME"; oldPath: string; newPath: string };

interface Entry {
  seq: number;
  change: TreeChange;
  resolve: (ok: boolean) => void;
}

let entries: Entry[] = []; // oldest first
let lastSeq = 0;

/** Resolves with true once the server has made the change, or false if it failed or the session ended. */
export function sendChange(change: TreeChange): Promise<boolean> {
  return new Promise((resolve) => {
    const entry = { seq: ++lastSeq, change, resolve };
    entries.push(entry);
    sendSync({ ...change, seq: entry.seq });
  });
}

/** Has to be called first on every new /sync connection, so that the order stays the same. */
export function resendChanges(): void {
  for(const { seq, change } of entries) sendSync({ ...change, seq });
}

export function confirmChange(seq: number, ok: boolean): void {
  const entry = entries.find((other) => other.seq === seq);
  entries = entries.filter((other) => other !== entry);
  entry?.resolve(ok);
}

export function clearOutbox(): void {
  const old = entries;
  entries = [];
  for(const { resolve } of old) resolve(false);
}

/** Number of the last RENAME or DELETE that is not confirmed. A file opened now has to wait for it. */
export function getLastMove(): number | undefined {
  return entries.filter(({ change }) => change.type !== "CREATE").pop()?.seq;
}

/**
 * Where something the server sent for `path` belongs. It may not know yet that we have renamed
 * (then the new path is returned) or deleted it (null).
 */
export function redirect(path: string): string | null {
  for(const { change } of entries) {
    if(change.type === "DELETE" && isInside(path, change.path)) return null;
    if(change.type === "RENAME" && isInside(path, change.oldPath)) path = change.newPath + path.slice(change.oldPath.length);
  }
  return path;
}
