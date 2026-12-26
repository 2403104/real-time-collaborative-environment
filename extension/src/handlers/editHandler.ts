import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { getRelativePath, resolveAbsolutePath } from "../utils/pathUtils";
import { shouldIgnore } from "../utils/ignoreFilter";
import { isConnected, send } from "../socket/connection";
import { showError } from "../ui/notifications";
import { getSession } from "../utils/session";
import { PendingUpdate, SyncedText } from "../ot/syncedText";
import { TextEdit, TextOperation, apply, diff, fromEdits, isNoop, normalizeEol, toEdits } from "../ot/textOperation";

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
  | { type: "FILE_SYNC"; filePath: string; openId: string; content: string; rev: number; lastEditId: string | null }
  | { type: "FILE_EDIT"; filePath: string; rev: number; op: TextOperation }
  | { type: "FILE_ACK"; filePath: string; id: string; rev: number }
  | { type: "FILE_REOPEN"; filePath: string };

interface TrackedFile {
  path: string;
  document: vscode.TextDocument;
  sync: SyncedText;
  /** Our latest FILE_OPEN. Answers to earlier ones are outdated and ignored. */
  openId: string;
  /** Server messages are handled one after the other. */
  messages: FileMessage[];
  isProcessing: boolean;
  /** Remote update that is being written into the document right now. */
  applying: { expectedText: string; commit: () => void; done: boolean } | null;
  /** The document was closed, but some edits still have to reach the server. */
  isClosing: boolean;
}

const MAX_APPLY_ATTEMPTS = 100;
const RETRY_DELAY_MS = 20;

const files = new Map<string, TrackedFile>();
let isSessionReady = false;
let sessionKeyOfFiles = "";

const idPrefix = Math.random().toString(36).slice(2);
let idCounter = 0;

function nextId(): string {
  return `${idPrefix}-${++idCounter}`;
}

export function registerEditHandlers(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.workspace.onDidOpenTextDocument((document) => {
      if(isSessionReady) trackDocument(document);
    }),
    vscode.workspace.onDidChangeTextDocument(handleDocumentChange),
    vscode.workspace.onDidCloseTextDocument(handleDocumentClose)
  );
}

// -- SESSION --

/** Called once the workspace is in sync after creating, joining or rejoining a session. */
export function startEditSync(): void {
  const { sessionKey } = getSession();
  if(sessionKey !== sessionKeyOfFiles) files.clear();
  sessionKeyOfFiles = sessionKey;
  isSessionReady = true;

  // After a reconnect: files we already know, including edits made while offline.
  for(const file of files.values()) requestSync(file);
  vscode.workspace.textDocuments.forEach(trackDocument);
}

/** Called when the connection is lost. Local edits are kept until the session is joined again. */
export function pauseEditSync(): void {
  isSessionReady = false;
  for(const file of files.values()) {
    file.sync.synced = false;
    file.messages.length = 0;
  }
}

/** Called when the user leaves the session. */
export function stopEditSync(): void {
  isSessionReady = false;
  files.clear();
}

// -- LOCAL DOCUMENTS --

function trackDocument(document: vscode.TextDocument): void {
  if(document.uri.scheme !== "file" || document.isClosed) return;
  const relativePath = getRelativePath(document.uri);
  if(!relativePath || shouldIgnore(relativePath)) return;
  // A closing file is tracked again as soon as its last edits are delivered.
  if(files.has(relativePath) || !fs.existsSync(document.uri.fsPath)) return;

  const file: TrackedFile = {
    path: relativePath,
    document,
    sync: new SyncedText(normalizeEol(document.getText()), nextId),
    openId: "",
    messages: [],
    isProcessing: false,
    applying: null,
    isClosing: false,
  };
  files.set(relativePath, file);
  requestSync(file);
}

/** Asks the server for the current content; it answers with FILE_SYNC. */
function requestSync(file: TrackedFile): void {
  file.sync.synced = false;
  file.messages.length = 0;
  file.openId = nextId();
  send({ type: "FILE_OPEN", filePath: file.path, openId: file.openId, content: file.sync.text });
}

function findFile(document: vscode.TextDocument): TrackedFile | undefined {
  if(document.uri.scheme !== "file") return undefined;
  const relativePath = getRelativePath(document.uri);
  const file = relativePath ? files.get(relativePath) : undefined;
  return file?.document === document ? file : undefined;
}

function handleDocumentChange(event: vscode.TextDocumentChangeEvent): void {
  const file = findFile(event.document);
  if(!file || file.isClosing) return;

  const newText = normalizeEol(event.document.getText());
  if(newText === file.sync.text) return; // e.g. only the line endings or the dirty flag changed

  const { applying } = file;
  if(applying && !applying.done && newText === applying.expectedText) {
    applying.commit();
    applying.done = true;
  } else {
    file.sync.localEdit(describeChange(file.sync.text, newText, event));
  }
  sendPending(file);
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
  if(!isSessionReady || !isConnected()) return;
  const edit = file.sync.takeOutgoing();
  if(edit) send({ type: "FILE_EDIT", filePath: file.path, ...edit });
}

function handleDocumentClose(document: vscode.TextDocument): void {
  const file = findFile(document);
  if(!file) return;
  file.isClosing = true;
  finishClosing(file);
}

function finishClosing(file: TrackedFile): void {
  if(!file.isClosing || files.get(file.path) !== file) return;
  if(isSessionReady && file.sync.hasUnsentWork()) return; // called again after the next message
  files.delete(file.path);
  if(!isSessionReady) return;
  send({ type: "FILE_CLOSE", filePath: file.path });
  // It may have been opened again in the meantime.
  vscode.workspace.textDocuments.forEach(trackDocument);
}

// -- MESSAGES FROM THE SERVER --

export async function handleFileMessage(message: FileMessage): Promise<void> {
  if(!isSessionReady) return;
  const file = files.get(message.filePath);
  if(!file) {
    // Somebody edits a file that is not open here. Opening it starts tracking it, and the
    // FILE_SYNC that follows already contains this edit.
    if(message.type === "FILE_EDIT") await openInBackground(message.filePath);
    return;
  }
  file.messages.push(message);
  await processMessages(file);
}

async function openInBackground(relativePath: string): Promise<void> {
  const absolutePath = resolveAbsolutePath(relativePath);
  if(!absolutePath || shouldIgnore(relativePath)) return;
  if(!fs.existsSync(absolutePath)) {
    fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
    fs.writeFileSync(absolutePath, "");
  }
  const document = await vscode.workspace.openTextDocument(vscode.Uri.file(absolutePath));
  if(isSessionReady) trackDocument(document);
}

async function processMessages(file: TrackedFile): Promise<void> {
  if(file.isProcessing) return;
  file.isProcessing = true;
  try {
    let message: FileMessage | undefined;
    while((message = file.messages.shift())) {
      await processMessage(file, message);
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

async function processMessage(file: TrackedFile, message: FileMessage): Promise<void> {
  const { sync } = file;
  if(message.type === "FILE_REOPEN") {
    requestSync(file);
  } else if(message.type === "FILE_SYNC") {
    if(message.openId !== file.openId) return;
    await updateDocument(file, () => sync.prepareSync(message.content, message.rev, message.lastEditId));
  } else if(!sync.synced) {
    return; // already contained in the FILE_SYNC we are waiting for
  } else if(message.type === "FILE_ACK") {
    sync.acknowledge(message.id, message.rev);
  } else {
    await updateDocument(file, () => sync.prepareRemoteEdit(message.op, message.rev));
  }
}

/**
 * Writes a remote update into the document. VS Code refuses the edit if the user typed at the
 * same moment; it is then prepared again, based on the new text.
 */
async function updateDocument(file: TrackedFile, prepare: () => PendingUpdate): Promise<void> {
  for(let attempt = 0; attempt < MAX_APPLY_ATTEMPTS; attempt++) {
    const { op, commit } = prepare();
    if(file.isClosing || isNoop(op)) {
      commit();
      return;
    }
    const applying = { expectedText: apply(file.sync.text, op), commit, done: false };
    file.applying = applying;
    const success = await vscode.workspace.applyEdit(toWorkspaceEdit(file, op));
    file.applying = null;
    if(applying.done) return;
    if(files.get(file.path) !== file) return; // session ended
    if(success) throw new Error("the document did not change as expected");
    await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
  }
  showError(`Sync: Could not update ${file.path}. Close and open the file again to continue.`);
  throw new Error("the document rejects edits");
}

/** Gives up local state and takes over the content of the server. */
function restart(file: TrackedFile): void {
  if(files.get(file.path) !== file) return;
  file.sync = new SyncedText(normalizeEol(file.document.getText()), nextId);
  if(isSessionReady) requestSync(file);
}

function toWorkspaceEdit(file: TrackedFile, op: TextOperation): vscode.WorkspaceEdit {
  const { text } = file.sync;
  let index = 0;
  let line = 0;
  let lineStart = 0;
  // Line and column are the same for LF and CRLF documents, unlike offsets.
  const positionAt = (offset: number): vscode.Position => {
    for(; index < offset; index++) {
      if(text.charCodeAt(index) === 10) {
        line++;
        lineStart = index + 1;
      }
    }
    return new vscode.Position(line, offset - lineStart);
  };

  const edit = new vscode.WorkspaceEdit();
  for(const { offset, length, text: inserted } of toEdits(op)) {
    const start = positionAt(offset);
    edit.replace(file.document.uri, new vscode.Range(start, positionAt(offset + length)), inserted);
  }
  return edit;
}
