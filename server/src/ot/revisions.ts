import engine from "../engine";
import { TextOperation, baseLength, isValidOperation, toEdits, transform } from "./textOperation";

/** Edits kept per file so that edits based on an older revision can still be merged. */
const MAX_HISTORY = 2000;

interface FileRevisions {
  rev: number;
  length: number;            // current document length
  history: TextOperation[];  // the last edits; history[history.length - 1] produced `rev`
}

const files = new Map<string, FileRevisions>();

// Last applied edit per user and file. Kept after the file is closed, so that a client that
// lost its connection can find out whether its last edit arrived.
const lastEditIds = new Map<string, string>();

function makeKey(sessionKey: string, fileId: string): string {
  return `${sessionKey}:${fileId}`;
}

export function startRevisions(sessionKey: string, fileId: string, content: string): void {
  files.set(makeKey(sessionKey, fileId), { rev: 0, length: content.length, history: [] });
}

export function dropRevisions(sessionKey: string, fileId: string): void {
  files.delete(makeKey(sessionKey, fileId));
}

export function getRevision(sessionKey: string, fileId: string): number {
  return files.get(makeKey(sessionKey, fileId))?.rev ?? 0;
}

export function getLastEditId(sessionKey: string, fileId: string, userId: string): string | null {
  return lastEditIds.get(`${makeKey(sessionKey, fileId)}:${userId}`) ?? null;
}

/**
 * Applies an edit a client made at revision `baseRev`: it is first adjusted for everything
 * that happened since then. Returns the adjusted edit and the new revision, or null if the
 * edit does not fit (the client then has to load the file again).
 *
 * Must stay synchronous: edits of all users have to pass through here one after the other.
 */
export function applyEdit(
  sessionKey: string,
  fileId: string,
  userId: string,
  editId: string,
  baseRev: number,
  clientOp: unknown
): { op: TextOperation; rev: number } | null {
  const file = files.get(makeKey(sessionKey, fileId));
  if (!file || !isValidOperation(clientOp) || !Number.isSafeInteger(baseRev)) return null;

  const behind = file.rev - baseRev;
  if (behind < 0 || behind > file.history.length) return null;
  const missed = file.history.slice(file.history.length - behind);
  const lengthAtBase = missed.length > 0 ? baseLength(missed[0]) : file.length;
  if (baseLength(clientOp) !== lengthAtBase) return null;

  let op: TextOperation = clientOp;
  for (const other of missed) [op] = transform(op, other);

  // Back to front, so that earlier offsets stay valid.
  for (const edit of toEdits(op).reverse()) {
    if (edit.length > 0) engine.remove(sessionKey, fileId, edit.offset, edit.length);
    if (edit.text) engine.insert(sessionKey, fileId, edit.offset, edit.text);
    file.length += edit.text.length - edit.length;
  }

  file.rev++;
  file.history.push(op);
  if (file.history.length > MAX_HISTORY) file.history.shift();
  lastEditIds.set(`${makeKey(sessionKey, fileId)}:${userId}`, editId);
  return { op, rev: file.rev };
}
