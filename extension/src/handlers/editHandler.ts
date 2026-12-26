import * as fs from "fs";
import * as vscode from "vscode";
import { PendingUpdate, SyncedText } from "../ot/syncedText";
import { TextEdit, TextOperation, apply, diff, fromEdits, isNoop, normalizeEol, toEdits, transformOffset } from "../ot/textOperation";
import { isReady, sendLive as send } from "../socket/connection";
import { CursorRange, removeAllCursors, renderCursors } from "../ui/cursors";
import { MAX_FILE_LENGTH, isInside } from "../utils/sharedPaths";
import { readTextFile, toAbsolutePath, toSharedPath, withoutGitIgnored } from "../utils/workspace";
import * as mirror from "./mirror";
import { getLastMove } from "./outbox";

/*
 * Keeps open documents in sync with the server.
 *
 * All positions sent over the network count line breaks as one character ("\n"), no matter
 * whether the local file uses LF or CRLF.
 *
 * Applying a remote edit also triggers onDidChangeTextDocument. Such an event is recognised by
 * the text the document has afterwards, not by the reported change: VS Code is free to report a
 * different but equivalent change (replacing "wh" by "while" is reported as inserting "ile").
 */

type FileMessage =
  | { type: "FILE_SYNC"; openId: string; fileId: string; content: string; version: number; rev: number; lastEditId: string | null }
  | { type: "FILE_MISSING"; openId: string }
  | { type: "FILE_EDIT"; fileId: string; rev: number; op: TextOperation; userId: string }
  | { type: "FILE_ACK"; fileId: string; id: string; rev: number }
  | { type: "FILE_REOPEN"; fileId: string }
  | { type: "CURSOR"; fileId: string; userId: string; ranges: CursorRange[] }
  | { type: "CURSOR_REQUEST"; fileId: string };

type Task = FileMessage | { type: "UNDO"; source: "undo" | "redo" };

interface TrackedFile {
  path: string;
  document: vscode.TextDocument;
  sync: SyncedText;
  /** Our latest FILE_OPEN. Answers to earlier ones are outdated and ignored. */
  openId: string;
  /** Given by the server with the first FILE_SYNC. */
  fileId: string;
  /** Text the document had when it was opened; null once it was compared with the server. */
  openedText: string | null;
  /** Server messages and undo commands are handled one after the other. */
  tasks: Task[];
  isProcessing: boolean;
  /** Update that is being written into the document right now. */
  applying: { expectedText: string; commit: () => void; done: boolean } | null;
  wasDirty: boolean;
  /** The document was closed, but some edits still have to reach the server. */
  isClosing: boolean;
  /**
   * Set after "Don't Save": the document went back to the content on disk. That concerns only
   * this window, so the document is disconnected from `sync` until it is closed or loaded again.
   */
  revertedText: string | null;
  cursors: Map<string, CursorRange[]>; // by userId
}

const MAX_APPLY_ATTEMPTS = 100;
const RETRY_DELAY = 20;       // ms
const CURSOR_DELAY = 50;      // ms
const REATTACH_DELAY = 400;   // ms
const MOVE_TIMEOUT = 10_000;  // ms
const MISSING_DELAY = 2000;   // ms

const files = new Map<string, TrackedFile>(); // by path
let isSyncing = false;

// Paths being renamed. VS Code replaces the document of a renamed file by another one, so
// nothing happens to these files until that is done.
const moves = new Set<{ from: string; to: string | null; timer: NodeJS.Timeout }>();

// Files that were found not to be excluded by .gitignore.
const allowed = new Set<string>();

const idPrefix = Math.random().toString(36).slice(2);
let idCounter = 0;

function nextId(): string {
  return `${idPrefix}-${++idCounter}`;
}

export function registerEditHandlers(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.workspace.onDidOpenTextDocument(trackDocument),
    vscode.workspace.onDidChangeTextDocument(handleDocumentChange),
    vscode.workspace.onDidCloseTextDocument(handleDocumentClose),
    vscode.window.onDidChangeTextEditorSelection(({ textEditor }) => {
      if(textEditor === vscode.window.activeTextEditor) scheduleCursor();
    }),
    vscode.window.onDidChangeActiveTextEditor(() => {
      updateContext();
      scheduleCursor();
    }),
    vscode.window.onDidChangeVisibleTextEditors(() => files.forEach((file) => showCursors(file))),
    vscode.commands.registerCommand("sync.undo", () => undo("undo")),
    vscode.commands.registerCommand("sync.redo", () => undo("redo"))
  );
}

// -- SESSION --

/** Called after creating, joining or rejoining a session, and when only /sync was reconnected. */
export function startEditSync(): void {
  if(!isReady()) return;
  if(!isSyncing) {
    isSyncing = true;
    // After a reconnect: files we already know, including edits made while offline.
    for(const file of files.values()) requestSync(file);
  }
  vscode.workspace.textDocuments.forEach(trackDocument);
  updateContext();
}

/** Called when the connection is lost. Local edits are kept until the session is joined again. */
export function pauseEditSync(): void {
  isSyncing = false;
  for(const file of files.values()) {
    file.sync.synced = false;
    file.tasks.length = 0;
    file.cursors.clear();
  }
  removeAllCursors();
}

/** Called when the user leaves the session. */
export function stopEditSync(): void {
  isSyncing = false;
  files.clear();
  allowed.clear();
  removeAllCursors();
  updateContext();
}

/** Undo is only taken over from VS Code in shared files. */
function updateContext(): void {
  const document = vscode.window.activeTextEditor?.document;
  vscode.commands.executeCommand("setContext", "sync.isShared", document !== undefined && findFile(document) !== undefined);
}

// -- LOCAL DOCUMENTS --

function createSync(file: () => TrackedFile, text: string): SyncedText {
  return new SyncedText(text, nextId, (op) => moveCursors(file(), op));
}

function trackDocument(document: vscode.TextDocument): void {
  if(!isSyncing || document.isClosed) return;
  const path = toSharedPath(document.uri);
  if(!path || !fs.existsSync(document.uri.fsPath)) return;
  for(const { to } of moves) if(to && isInside(path, to)) return; // continues in endMove()

  const existing = files.get(path);
  if(existing) {
    // After renaming, the file continues in a new document. A closing file is tracked again
    // as soon as its last edits are delivered.
    if(!existing.isClosing && !isMoving(existing) && existing.document !== document) attachDocument(existing, document);
    return;
  }
  const text = normalizeEol(document.getText());
  if(text.length > MAX_FILE_LENGTH || text.includes("\0")) return;
  if(!mirror.wasShared(path) && !allowed.has(path)) {
    withoutGitIgnored([path]).then((paths) => {
      if(paths.length === 0) return;
      allowed.add(path);
      trackDocument(document);
    });
    return;
  }

  const file: TrackedFile = {
    path,
    document,
    sync: createSync(() => file, text),
    openId: "",
    fileId: "",
    openedText: text,
    tasks: [],
    isProcessing: false,
    applying: null,
    wasDirty: document.isDirty,
    isClosing: false,
    revertedText: null,
    cursors: new Map(),
  };
  files.set(path, file);
  requestSync(file);
  updateContext();
}

function attachDocument(file: TrackedFile, document: vscode.TextDocument): void {
  file.document = document;
  file.wasDirty = document.isDirty;
  const text = normalizeEol(document.getText());
  if(text !== file.sync.text) file.sync.localEdit(diff(file.sync.text, text));
  updateContext();
  showCursors(file);
  sendPending(file);
  processTasks(file);
}

/** Asks the server for the current content; it answers with FILE_SYNC. */
function requestSync(file: TrackedFile, withContent = !mirror.wasShared(file.path)): void {
  file.sync.synced = false;
  file.tasks.length = 0;
  file.openId = nextId();
  send({
    type: "FILE_OPEN",
    path: file.path,
    openId: file.openId,
    content: withContent ? file.sync.text : undefined, // the server knows shared files already
    afterTree: getLastMove(),
  });
}

/**
 * The server does not know a file that was shared. Most likely somebody has just deleted or
 * renamed it, and /sync tells us in a moment. Otherwise the file is shared again.
 */
function handleMissing(file: TrackedFile): void {
  const { openId } = file;
  setTimeout(() => {
    if(files.get(file.path) === file && file.openId === openId && isSyncing) requestSync(file, true);
  }, MISSING_DELAY);
}

function findFile(document: vscode.TextDocument): TrackedFile | undefined {
  for(const file of files.values()) if(file.document === document) return file;
  return undefined;
}

function handleDocumentChange(event: vscode.TextDocumentChangeEvent): void {
  const { document } = event;
  const file = findFile(document);
  if(!file || file.isClosing) return;
  const { wasDirty, applying, sync } = file;
  file.wasDirty = document.isDirty;
  if(file.revertedText !== null) return; // compared with the server again in reattach()

  const newText = normalizeEol(document.getText());
  if(newText === sync.text) return; // e.g. only the line endings or the dirty flag changed

  if(applying && !applying.done && newText === applying.expectedText) {
    applying.commit();
    applying.done = true;
  } else if(wasLoadedFromDisk(event, newText) && (wasDirty || mirror.isSharedContent(file.path, newText))) {
    file.revertedText = newText;
    setTimeout(() => reattach(file), REATTACH_DELAY);
    return;
  } else {
    sync.localEdit(describeChange(sync.text, newText, event));
    // Changed by another program: the file on disk is what the others get now.
    if(!document.isDirty && isSyncing && readTextFile(document.uri.fsPath) === newText) mirror.markShared(file.path, newText);
  }
  sendPending(file);
}

/** VS Code replaced the content by that of the file on disk, for example because of "Don't Save". */
function wasLoadedFromDisk(event: vscode.TextDocumentChangeEvent, newText: string): boolean {
  const { document, reason } = event;
  return !document.isDirty && reason === undefined && readTextFile(document.uri.fsPath) === newText;
}

/** If the document is still open after a revert, it gets the shared content again. */
function reattach(file: TrackedFile): void {
  if(files.get(file.path) !== file || file.isClosing || file.revertedText === null) return;
  if(!isSyncing || file.sync.hasUnsentWork() || file.isProcessing) {
    setTimeout(() => reattach(file), REATTACH_DELAY);
    return;
  }
  const { revertedText } = file;
  const text = normalizeEol(file.document.getText());
  file.revertedText = null;
  file.sync = createSync(() => file, revertedText);
  if(text !== revertedText) file.sync.localEdit(diff(revertedText, text)); // typed since then
  requestSync(file);
}

/** Expresses a change event as an operation on the text with "\n" line breaks. */
function describeChange(oldText: string, newText: string, event: vscode.TextDocumentChangeEvent): TextOperation {
  // Every line break before a position counts as two characters in a CRLF document.
  const extraPerLine = event.document.eol === vscode.EndOfLine.CRLF ? 1 : 0;
  const edits: TextEdit[] = event.contentChanges.map(({ range, rangeOffset, rangeLength, text }) => ({
    offset: rangeOffset - range.start.line * extraPerLine,
    length: rangeLength - (range.end.line - range.start.line) * extraPerLine,
    text: normalizeEol(text),
  }));
  const op = fromEdits(edits, oldText.length);
  // The document itself is the truth: if the reported changes do not lead there, compare the texts.
  return op && apply(oldText, op) === newText ? op : diff(oldText, newText);
}

function sendPending(file: TrackedFile): void {
  if(!isSyncing || !isReady()) return;
  const edit = file.sync.takeOutgoing();
  if(edit) send({ type: "FILE_EDIT", fileId: file.fileId, ...edit });
  else if(file === cursorFile && cursorIsOutdated) scheduleCursor();
}

function handleDocumentClose(document: vscode.TextDocument): void {
  const file = findFile(document);
  if(!file || isMoving(file)) return;
  file.isClosing = true;
  finishClosing(file);
}

function finishClosing(file: TrackedFile): void {
  if(!file.isClosing || files.get(file.path) !== file) return;
  if(isSyncing && file.sync.hasUnsentWork()) return; // called again after the next message
  files.delete(file.path);
  if(cursorFile === file) cursorFile = null;
  updateContext();
  if(!isSyncing) return;
  send({ type: "FILE_CLOSE", fileId: file.fileId, path: file.path });
  // It may have been opened again in the meantime.
  vscode.workspace.textDocuments.forEach(trackDocument);
}

// -- RENAMING AND DELETING --

function filesIn(path: string): TrackedFile[] {
  return [...files.values()].filter((file) => isInside(file.path, path));
}

function isMoving(file: TrackedFile): boolean {
  for(const { from } of moves) if(isInside(file.path, from)) return true;
  return false;
}

/** Called before VS Code renames something. `to` is null if it will not be shared anymore. */
export function beginMove(from: string, to: string | null): void {
  // There is no event if renaming fails or is cancelled.
  const timer = setTimeout(() => finishMove(from, from), MOVE_TIMEOUT);
  moves.add({ from, to, timer });
}

/** Called after VS Code has renamed something. */
export function endMove(oldPath: string, newPath: string): void {
  for(const file of filesIn(oldPath)) {
    files.delete(file.path);
    file.path = newPath + file.path.slice(oldPath.length);
    files.set(file.path, file);
  }
  finishMove(oldPath, newPath);
}

function finishMove(from: string, currentPath: string): void {
  for(const move of moves) {
    if(move.from !== from) continue;
    clearTimeout(move.timer);
    moves.delete(move);
  }
  vscode.workspace.textDocuments.forEach(trackDocument);
  for(const file of filesIn(currentPath)) {
    if(file.document.isClosed) handleDocumentClose(file.document);
    processTasks(file);
  }
}

/** The path was deleted: nothing in it is synced anymore. */
export function forgetFiles(path: string): void {
  for(const file of filesIn(path)) {
    files.delete(file.path);
    if(isSyncing) send({ type: "FILE_CLOSE", fileId: file.fileId, path: file.path });
  }
  updateContext();
}

// -- MESSAGES FROM THE SERVER --

export function handleFileMessage(message: FileMessage): void {
  if(!isSyncing) return;
  for(const file of files.values()) {
    if("openId" in message ? file.openId === message.openId : file.fileId === message.fileId) {
      if(message.type === "FILE_SYNC") mirror.noteVersion(file.path, message.version);
      file.tasks.push(message);
      processTasks(file);
      return;
    }
  }
}

async function processTasks(file: TrackedFile): Promise<void> {
  if(file.isProcessing) return;
  file.isProcessing = true;
  try {
    while(!isMoving(file) && file.tasks.length > 0) {
      await processTask(file, file.tasks.shift()!);
      sendPending(file);
    }
  } catch (err: any) {
    console.error(`[Sync] Lost track of ${file.path}, loading it again:`, err);
    restart(file);
  } finally {
    file.isProcessing = false;
  }
  finishClosing(file);
}

async function processTask(file: TrackedFile, task: Task): Promise<void> {
  const { sync } = file;
  switch(task.type) {
    case "UNDO":
      await runUndo(file, task.source);
      return;
    case "FILE_REOPEN":
      requestSync(file);
      return;
    case "FILE_MISSING":
      handleMissing(file);
      return;
    case "FILE_SYNC":
      if(task.openId !== file.openId) return;
      file.fileId = task.fileId;
      if(file.openedText !== null) compareWithServer(file, file.openedText, task.content);
      await updateDocument(file, () => file.sync.prepareSync(task.content, task.rev, task.lastEditId));
      if(!file.document.isDirty && file.sync.text === task.content) mirror.markShared(file.path, task.content);
      if(file === cursorFile || file.document === vscode.window.activeTextEditor?.document) scheduleCursor();
      return;
  }
  if(!sync.synced) return; // already contained in the FILE_SYNC we are waiting for
  switch(task.type) {
    case "FILE_ACK":
      sync.acknowledge(task.id, task.rev);
      return;
    case "FILE_EDIT": {
      const op = await updateDocument(file, () => sync.prepareRemoteEdit(task.op, task.rev));
      if(op) followEdit(file, task.userId, op);
      return;
    }
    case "CURSOR":
      setCursor(file, task.userId, task.ranges.map(([anchor, active]) => [
        sync.fromServerOffset(anchor), sync.fromServerOffset(active),
      ]));
      return;
    case "CURSOR_REQUEST":
      if(file === cursorFile) scheduleCursor();
      return;
  }
}

/** Decides what happens if a file that was just opened is not the same as on the server. */
function compareWithServer(file: TrackedFile, openedText: string, content: string): void {
  file.openedText = null;
  if(openedText === content || mirror.isSharedContent(file.path, openedText)) return;
  if(mirror.isSharedContent(file.path, content)) {
    // Only changed here, by another program or while offline: pass the change on.
    const { text } = file.sync;
    file.sync = createSync(() => file, content);
    file.sync.localEdit(diff(content, text));
  } else {
    // Changed on both sides. The session wins, but nothing gets lost.
    mirror.backUpText(file.path, openedText);
  }
}

/**
 * Writes an update into the document. VS Code refuses the edit if the user typed at the same
 * moment; it is then prepared again, based on the new text. Returns what was changed.
 */
async function updateDocument(file: TrackedFile, prepare: () => PendingUpdate | null): Promise<TextOperation | null> {
  for(let attempt = 0; attempt < MAX_APPLY_ATTEMPTS; attempt++) {
    const update = prepare();
    if(!update) return null;
    const { op, commit } = update;
    const isDetached = () => file.isClosing || file.revertedText !== null;
    if(isDetached() || isNoop(op)) {
      commit();
      return op;
    }
    const applying = { expectedText: apply(file.sync.text, op), commit, done: false };
    file.applying = applying;
    const success = await vscode.workspace.applyEdit(toWorkspaceEdit(file, op));
    file.applying = null;
    if(applying.done) return op;
    if(files.get(file.path) !== file) return null; // session ended or file deleted
    if(success && !isDetached() && !isMoving(file)) throw new Error("the document did not change as expected");
    await new Promise((resolve) => setTimeout(resolve, isMoving(file) ? RETRY_DELAY * 10 : RETRY_DELAY));
  }
  // Read-only, for example. Stop here instead of trying forever.
  files.delete(file.path);
  updateContext();
  send({ type: "FILE_CLOSE", fileId: file.fileId, path: file.path });
  vscode.window.showErrorMessage(`Sync: Could not update ${file.path}. Close and open the file again to continue.`);
  return null;
}

/** Gives up local state and takes over the content of the server. */
function restart(file: TrackedFile): void {
  if(files.get(file.path) !== file) return;
  const text = normalizeEol(file.document.getText());
  file.sync = createSync(() => file, text);
  file.openedText = null;
  if(isSyncing) requestSync(file);
}

function toWorkspaceEdit(file: TrackedFile, op: TextOperation): vscode.WorkspaceEdit {
  const edit = new vscode.WorkspaceEdit();
  const edits = toEdits(op);
  const positions = toPositions(file, edits.flatMap(({ offset, length }) => [offset, offset + length]));
  edits.forEach(({ text }, i) => {
    edit.replace(file.document.uri, new vscode.Range(positions[2 * i], positions[2 * i + 1]), text);
  });
  return edit;
}

/** Line and column are the same for LF and CRLF documents, unlike offsets. Offsets must be ascending. */
function toPositions(file: TrackedFile, offsets: number[]): vscode.Position[] {
  if(file.document.eol === vscode.EndOfLine.LF) return offsets.map((offset) => file.document.positionAt(offset));
  const { text } = file.sync;
  let line = 0;
  let lineStart = 0;
  return offsets.map((offset) => {
    for(let end = text.indexOf("\n", lineStart); end !== -1 && end < offset; end = text.indexOf("\n", lineStart)) {
      line++;
      lineStart = end + 1;
    }
    return new vscode.Position(line, offset - lineStart);
  });
}

// -- UNDO --

function undo(source: "undo" | "redo"): void {
  const document = vscode.window.activeTextEditor?.document;
  const file = document && findFile(document);
  if(!file || file.isClosing || file.revertedText !== null) return;
  file.tasks.push({ type: "UNDO", source });
  processTasks(file);
}

async function runUndo(file: TrackedFile, source: "undo" | "redo"): Promise<void> {
  const op = await updateDocument(file, () => file.sync.prepareUndo(source));
  const editor = vscode.window.activeTextEditor;
  if(!op || editor?.document !== file.document) return;
  const [position] = toPositions(file, [endOfLastEdit(op)]);
  editor.selection = new vscode.Selection(position, position);
  editor.revealRange(editor.selection);
}

/** Position after the operation where a user who made this edit most likely has the cursor. */
function endOfLastEdit(op: TextOperation): number {
  let shift = 0;
  let result = 0;
  for(const { offset, length, text } of toEdits(op)) {
    result = offset + shift + text.length;
    shift += text.length - length;
  }
  return result;
}

// -- CURSORS --

let cursorFile: TrackedFile | null = null; // where others see our cursor
let cursorTimer: NodeJS.Timeout | null = null;
let cursorIsOutdated = false;

function scheduleCursor(): void {
  cursorIsOutdated = true;
  if(!isSyncing || cursorTimer) return;
  cursorTimer = setTimeout(() => {
    cursorTimer = null;
    sendCursor();
  }, CURSOR_DELAY);
}

function sendCursor(): void {
  if(!isSyncing) return;
  const editor = vscode.window.activeTextEditor;
  // Other panels (terminal, search) have no text editor: the cursor stays where it was.
  if(!editor || editor.document.uri.scheme !== "file") return;
  const file = findFile(editor.document) ?? null;
  if(cursorFile && cursorFile !== file && files.get(cursorFile.path) === cursorFile && cursorFile.sync.synced) {
    send({ type: "CURSOR", fileId: cursorFile.fileId, rev: cursorFile.sync.rev, ranges: [] });
  }
  cursorFile = file;
  if(!file || file.revertedText !== null) return;
  // Positions refer to a revision of the server, so unsent edits have to go first.
  if(!file.sync.synced || file.sync.hasUnsentWork()) return; // continues in sendPending()
  cursorIsOutdated = false;
  const extraPerLine = file.document.eol === vscode.EndOfLine.CRLF ? 1 : 0;
  const toOffset = (position: vscode.Position) => file.document.offsetAt(position) - position.line * extraPerLine;
  send({
    type: "CURSOR",
    fileId: file.fileId,
    rev: file.sync.rev,
    ranges: editor.selections.slice(0, 50).map(({ anchor, active }) => [toOffset(anchor), toOffset(active)]),
  });
}

function moveCursors(file: TrackedFile, op: TextOperation): void {
  for(const [userId, ranges] of file.cursors) {
    file.cursors.set(userId, ranges.map(([anchor, active]) => [transformOffset(op, anchor), transformOffset(op, active)]));
  }
}

/** While somebody types, the cursor is taken from the edits; this is faster than waiting for CURSOR. */
function followEdit(file: TrackedFile, userId: string, op: TextOperation): void {
  if(isNoop(op)) return;
  const end = endOfLastEdit(op);
  setCursor(file, userId, [[end, end]]);
}

function setCursor(file: TrackedFile, userId: string, ranges: CursorRange[]): void {
  if(ranges.length > 0) file.cursors.set(userId, ranges);
  else file.cursors.delete(userId);
  showCursors(file, userId);
}

/** Draws the cursors of others; with `userId` only that one, with the name next to it. */
function showCursors(file: TrackedFile, userId?: string): void {
  if(file.isClosing || isMoving(file) || file.revertedText !== null) return;
  const toPosition = (offset: number) => toPositions(file, [Math.min(offset, file.sync.text.length)])[0];
  for(const editor of vscode.window.visibleTextEditors) {
    if(editor.document !== file.document) continue;
    for(const id of userId ? [userId] : file.cursors.keys()) {
      const ranges = file.cursors.get(id) ?? [];
      renderCursors(
        editor, id, ranges.map(([anchor, active]) => new vscode.Selection(toPosition(anchor), toPosition(active))),
        userId !== undefined
      );
    }
  }
}

/** Opens a file at the place where another user is. */
export async function goToUser(userId: string, path: string): Promise<void> {
  const absolutePath = toAbsolutePath(path);
  if(!absolutePath || !fs.existsSync(absolutePath)) return;
  const editor = await vscode.window.showTextDocument(vscode.Uri.file(absolutePath), { preview: true });
  // If the file was not open yet, the cursor arrives a moment later.
  for(let attempt = 0; attempt < 20; attempt++) {
    const file = findFile(editor.document);
    const cursor = file?.cursors.get(userId)?.[0];
    if(file && cursor) {
      const [position] = toPositions(file, [Math.min(cursor[1], file.sync.text.length)]);
      editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
