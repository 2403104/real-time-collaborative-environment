"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.SyncedText = void 0;
const textOperation_1 = require("./textOperation");
/**
 * Sync state of one file, independent of VS Code.
 *
 *   serverText --outstanding--> --buffer--> text
 *
 * serverText   what the server had at revision `rev`
 * outstanding  local edit that was sent and is not acknowledged yet (at most one)
 * buffer       local edits made since then
 * text         what the local document contains
 */
class SyncedText {
    constructor(text, nextId) {
        this.nextId = nextId;
        this.rev = 0;
        /** False until the server has told us its content, and again after a disconnect. */
        this.synced = false;
        this.outstanding = null;
        this.buffer = null;
        this.text = text;
        this.serverText = text;
    }
    hasUnsentWork() {
        return this.outstanding !== null || this.buffer !== null;
    }
    /** The user changed the document. */
    localEdit(op) {
        this.text = (0, textOperation_1.apply)(this.text, op);
        const buffer = this.buffer ? (0, textOperation_1.compose)(this.buffer, op) : op;
        this.buffer = (0, textOperation_1.isNoop)(buffer) ? null : buffer;
    }
    /** The next edit to send, or null if there is nothing to send right now. */
    takeOutgoing() {
        if (!this.synced || this.outstanding || !this.buffer)
            return null;
        this.outstanding = { id: this.nextId(), op: this.buffer };
        this.buffer = null;
        return { id: this.outstanding.id, rev: this.rev, op: this.outstanding.op };
    }
    /** The server accepted our outstanding edit. */
    acknowledge(id, rev) {
        if (!this.synced || this.outstanding?.id !== id)
            return;
        this.serverText = (0, textOperation_1.apply)(this.serverText, this.outstanding.op);
        this.outstanding = null;
        this.rev = rev;
    }
    /** Another user's edit. The caller changes the document by `op` and then calls commit(). */
    prepareRemoteEdit(op, rev) {
        let remote = op;
        let outstanding = this.outstanding;
        let buffer = this.buffer;
        if (outstanding) {
            const [mine, theirs] = (0, textOperation_1.transform)(outstanding.op, remote);
            outstanding = { id: outstanding.id, op: mine };
            remote = theirs;
        }
        if (buffer)
            [buffer, remote] = (0, textOperation_1.transform)(buffer, remote);
        return {
            op: remote,
            commit: () => {
                this.serverText = (0, textOperation_1.apply)(this.serverText, op);
                this.outstanding = outstanding;
                this.buffer = buffer && !(0, textOperation_1.isNoop)(buffer) ? buffer : null;
                this.text = (0, textOperation_1.apply)(this.text, remote);
                this.rev = rev;
            },
        };
    }
    /**
     * Full content from the server (file opened, or reconnected). Edits the server has not
     * seen yet are kept and sent again on top of it.
     * lastEditId is the last edit of ours the server applied: it tells whether the outstanding
     * edit arrived even though its acknowledgement was lost, so that it is not applied twice.
     */
    prepareSync(content, rev, lastEditId) {
        let base = this.serverText;
        let local = this.buffer;
        if (this.outstanding) {
            const withOutstanding = (0, textOperation_1.apply)(base, this.outstanding.op);
            if (this.outstanding.id === lastEditId || withOutstanding === content) {
                base = withOutstanding;
            }
            else {
                local = local ? (0, textOperation_1.compose)(this.outstanding.op, local) : this.outstanding.op;
            }
        }
        let remote = (0, textOperation_1.diff)(base, content);
        if (local)
            [local, remote] = (0, textOperation_1.transform)(local, remote);
        return {
            op: remote,
            commit: () => {
                this.serverText = content;
                this.outstanding = null;
                this.buffer = local && !(0, textOperation_1.isNoop)(local) ? local : null;
                this.text = (0, textOperation_1.apply)(this.text, remote);
                this.rev = rev;
                this.synced = true;
            },
        };
    }
}
exports.SyncedText = SyncedText;
//# sourceMappingURL=syncedText.js.map