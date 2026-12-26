"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.registerEditHandlers = registerEditHandlers;
exports.startEditSync = startEditSync;
exports.pauseEditSync = pauseEditSync;
exports.stopEditSync = stopEditSync;
exports.handleFileMessage = handleFileMessage;
const fs = __importStar(require("fs"));
const path = __importStar(require("path"));
const vscode = __importStar(require("vscode"));
const pathUtils_1 = require("../utils/pathUtils");
const ignoreFilter_1 = require("../utils/ignoreFilter");
const connection_1 = require("../socket/connection");
const notifications_1 = require("../ui/notifications");
const session_1 = require("../utils/session");
const syncedText_1 = require("../ot/syncedText");
const textOperation_1 = require("../ot/textOperation");
const MAX_APPLY_ATTEMPTS = 100;
const RETRY_DELAY_MS = 20;
const files = new Map();
let isSessionReady = false;
let sessionKeyOfFiles = "";
const idPrefix = Math.random().toString(36).slice(2);
let idCounter = 0;
function nextId() {
    return `${idPrefix}-${++idCounter}`;
}
function registerEditHandlers(context) {
    context.subscriptions.push(vscode.workspace.onDidOpenTextDocument((document) => {
        if (isSessionReady)
            trackDocument(document);
    }), vscode.workspace.onDidChangeTextDocument(handleDocumentChange), vscode.workspace.onDidCloseTextDocument(handleDocumentClose));
}
// -- SESSION --
/** Called once the workspace is in sync after creating, joining or rejoining a session. */
function startEditSync() {
    const { sessionKey } = (0, session_1.getSession)();
    if (sessionKey !== sessionKeyOfFiles)
        files.clear();
    sessionKeyOfFiles = sessionKey;
    isSessionReady = true;
    // After a reconnect: files we already know, including edits made while offline.
    for (const file of files.values())
        requestSync(file);
    vscode.workspace.textDocuments.forEach(trackDocument);
}
/** Called when the connection is lost. Local edits are kept until the session is joined again. */
function pauseEditSync() {
    isSessionReady = false;
    for (const file of files.values()) {
        file.sync.synced = false;
        file.messages.length = 0;
    }
}
/** Called when the user leaves the session. */
function stopEditSync() {
    isSessionReady = false;
    files.clear();
}
// -- LOCAL DOCUMENTS --
function trackDocument(document) {
    if (document.uri.scheme !== "file" || document.isClosed)
        return;
    const relativePath = (0, pathUtils_1.getRelativePath)(document.uri);
    if (!relativePath || (0, ignoreFilter_1.shouldIgnore)(relativePath))
        return;
    // A closing file is tracked again as soon as its last edits are delivered.
    if (files.has(relativePath) || !fs.existsSync(document.uri.fsPath))
        return;
    const file = {
        path: relativePath,
        document,
        sync: new syncedText_1.SyncedText((0, textOperation_1.normalizeEol)(document.getText()), nextId),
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
function requestSync(file) {
    file.sync.synced = false;
    file.messages.length = 0;
    file.openId = nextId();
    (0, connection_1.send)({ type: "FILE_OPEN", filePath: file.path, openId: file.openId, content: file.sync.text });
}
function findFile(document) {
    if (document.uri.scheme !== "file")
        return undefined;
    const relativePath = (0, pathUtils_1.getRelativePath)(document.uri);
    const file = relativePath ? files.get(relativePath) : undefined;
    return file?.document === document ? file : undefined;
}
function handleDocumentChange(event) {
    const file = findFile(event.document);
    if (!file || file.isClosing)
        return;
    const newText = (0, textOperation_1.normalizeEol)(event.document.getText());
    if (newText === file.sync.text)
        return; // e.g. only the line endings or the dirty flag changed
    const { applying } = file;
    if (applying && !applying.done && newText === applying.expectedText) {
        applying.commit();
        applying.done = true;
    }
    else {
        file.sync.localEdit(describeChange(file.sync.text, newText, event));
    }
    sendPending(file);
}
/** Expresses a change event as an operation on the text with "\n" line breaks. */
function describeChange(oldText, newText, event) {
    // Every line break before a position counts as two characters in a CRLF document.
    const extraPerLine = event.document.eol === vscode.EndOfLine.CRLF ? 1 : 0;
    const edits = event.contentChanges.map(({ range, rangeOffset, rangeLength, text }) => ({
        offset: rangeOffset - range.start.line * extraPerLine,
        length: rangeLength - (range.end.line - range.start.line) * extraPerLine,
        text: (0, textOperation_1.normalizeEol)(text),
    }));
    const op = (0, textOperation_1.fromEdits)(edits, oldText.length);
    // The document itself is the truth: if the reported changes do not lead there, compare the texts.
    return op && (0, textOperation_1.apply)(oldText, op) === newText ? op : (0, textOperation_1.diff)(oldText, newText);
}
function sendPending(file) {
    if (!isSessionReady || !(0, connection_1.isConnected)())
        return;
    const edit = file.sync.takeOutgoing();
    if (edit)
        (0, connection_1.send)({ type: "FILE_EDIT", filePath: file.path, ...edit });
}
function handleDocumentClose(document) {
    const file = findFile(document);
    if (!file)
        return;
    file.isClosing = true;
    finishClosing(file);
}
function finishClosing(file) {
    if (!file.isClosing || files.get(file.path) !== file)
        return;
    if (isSessionReady && file.sync.hasUnsentWork())
        return; // called again after the next message
    files.delete(file.path);
    if (!isSessionReady)
        return;
    (0, connection_1.send)({ type: "FILE_CLOSE", filePath: file.path });
    // It may have been opened again in the meantime.
    vscode.workspace.textDocuments.forEach(trackDocument);
}
// -- MESSAGES FROM THE SERVER --
async function handleFileMessage(message) {
    if (!isSessionReady)
        return;
    const file = files.get(message.filePath);
    if (!file) {
        // Somebody edits a file that is not open here. Opening it starts tracking it, and the
        // FILE_SYNC that follows already contains this edit.
        if (message.type === "FILE_EDIT")
            await openInBackground(message.filePath);
        return;
    }
    file.messages.push(message);
    await processMessages(file);
}
async function openInBackground(relativePath) {
    const absolutePath = (0, pathUtils_1.resolveAbsolutePath)(relativePath);
    if (!absolutePath || (0, ignoreFilter_1.shouldIgnore)(relativePath))
        return;
    if (!fs.existsSync(absolutePath)) {
        fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
        fs.writeFileSync(absolutePath, "");
    }
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(absolutePath));
    if (isSessionReady)
        trackDocument(document);
}
async function processMessages(file) {
    if (file.isProcessing)
        return;
    file.isProcessing = true;
    try {
        let message;
        while ((message = file.messages.shift())) {
            await processMessage(file, message);
            sendPending(file);
        }
    }
    catch (err) {
        console.error(`[Sync] Lost track of ${file.path}, loading it again:`, err);
        restart(file);
    }
    finally {
        file.isProcessing = false;
    }
    finishClosing(file);
}
async function processMessage(file, message) {
    const { sync } = file;
    if (message.type === "FILE_REOPEN") {
        requestSync(file);
    }
    else if (message.type === "FILE_SYNC") {
        if (message.openId !== file.openId)
            return;
        await updateDocument(file, () => sync.prepareSync(message.content, message.rev, message.lastEditId));
    }
    else if (!sync.synced) {
        return; // already contained in the FILE_SYNC we are waiting for
    }
    else if (message.type === "FILE_ACK") {
        sync.acknowledge(message.id, message.rev);
    }
    else {
        await updateDocument(file, () => sync.prepareRemoteEdit(message.op, message.rev));
    }
}
/**
 * Writes a remote update into the document. VS Code refuses the edit if the user typed at the
 * same moment; it is then prepared again, based on the new text.
 */
async function updateDocument(file, prepare) {
    for (let attempt = 0; attempt < MAX_APPLY_ATTEMPTS; attempt++) {
        const { op, commit } = prepare();
        if (file.isClosing || (0, textOperation_1.isNoop)(op)) {
            commit();
            return;
        }
        const applying = { expectedText: (0, textOperation_1.apply)(file.sync.text, op), commit, done: false };
        file.applying = applying;
        const success = await vscode.workspace.applyEdit(toWorkspaceEdit(file, op));
        file.applying = null;
        if (applying.done)
            return;
        if (files.get(file.path) !== file)
            return; // session ended
        if (success)
            throw new Error("the document did not change as expected");
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
    }
    (0, notifications_1.showError)(`Sync: Could not update ${file.path}. Close and open the file again to continue.`);
    throw new Error("the document rejects edits");
}
/** Gives up local state and takes over the content of the server. */
function restart(file) {
    if (files.get(file.path) !== file)
        return;
    file.sync = new syncedText_1.SyncedText((0, textOperation_1.normalizeEol)(file.document.getText()), nextId);
    if (isSessionReady)
        requestSync(file);
}
function toWorkspaceEdit(file, op) {
    const { text } = file.sync;
    let index = 0;
    let line = 0;
    let lineStart = 0;
    // Line and column are the same for LF and CRLF documents, unlike offsets.
    const positionAt = (offset) => {
        for (; index < offset; index++) {
            if (text.charCodeAt(index) === 10) {
                line++;
                lineStart = index + 1;
            }
        }
        return new vscode.Position(line, offset - lineStart);
    };
    const edit = new vscode.WorkspaceEdit();
    for (const { offset, length, text: inserted } of (0, textOperation_1.toEdits)(op)) {
        const start = positionAt(offset);
        edit.replace(file.document.uri, new vscode.Range(start, positionAt(offset + length)), inserted);
    }
    return edit;
}
//# sourceMappingURL=editHandler.js.map