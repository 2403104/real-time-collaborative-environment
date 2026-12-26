import { TextOperation, apply, compose, diff, isNoop, transform } from "./textOperation";

export interface OutgoingEdit {
  id: string;
  rev: number;
  op: TextOperation;
}

/** An incoming server message, translated into what has to change in the local document. */
export interface PendingUpdate {
  op: TextOperation;
  commit: () => void;
}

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
export class SyncedText {
  text: string;
  rev = 0;
  /** False until the server has told us its content, and again after a disconnect. */
  synced = false;

  private serverText: string;
  private outstanding: { id: string; op: TextOperation } | null = null;
  private buffer: TextOperation | null = null;

  constructor(text: string, private readonly nextId: () => string) {
    this.text = text;
    this.serverText = text;
  }

  hasUnsentWork(): boolean {
    return this.outstanding !== null || this.buffer !== null;
  }

  /** The user changed the document. */
  localEdit(op: TextOperation): void {
    this.text = apply(this.text, op);
    const buffer = this.buffer ? compose(this.buffer, op) : op;
    this.buffer = isNoop(buffer) ? null : buffer;
  }

  /** The next edit to send, or null if there is nothing to send right now. */
  takeOutgoing(): OutgoingEdit | null {
    if (!this.synced || this.outstanding || !this.buffer) return null;
    this.outstanding = { id: this.nextId(), op: this.buffer };
    this.buffer = null;
    return { id: this.outstanding.id, rev: this.rev, op: this.outstanding.op };
  }

  /** The server accepted our outstanding edit. */
  acknowledge(id: string, rev: number): void {
    if (!this.synced || this.outstanding?.id !== id) return;
    this.serverText = apply(this.serverText, this.outstanding.op);
    this.outstanding = null;
    this.rev = rev;
  }

  /** Another user's edit. The caller changes the document by `op` and then calls commit(). */
  prepareRemoteEdit(op: TextOperation, rev: number): PendingUpdate {
    let remote = op;
    let outstanding = this.outstanding;
    let buffer = this.buffer;
    if (outstanding) {
      const [mine, theirs] = transform(outstanding.op, remote);
      outstanding = { id: outstanding.id, op: mine };
      remote = theirs;
    }
    if (buffer) [buffer, remote] = transform(buffer, remote);
    return {
      op: remote,
      commit: () => {
        this.serverText = apply(this.serverText, op);
        this.outstanding = outstanding;
        this.buffer = buffer && !isNoop(buffer) ? buffer : null;
        this.text = apply(this.text, remote);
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
  prepareSync(content: string, rev: number, lastEditId: string | null): PendingUpdate {
    let base = this.serverText;
    let local = this.buffer;
    if (this.outstanding) {
      const withOutstanding = apply(base, this.outstanding.op);
      if (this.outstanding.id === lastEditId || withOutstanding === content) {
        base = withOutstanding;
      } else {
        local = local ? compose(this.outstanding.op, local) : this.outstanding.op;
      }
    }
    let remote = diff(base, content);
    if (local) [local, remote] = transform(local, remote);
    return {
      op: remote,
      commit: () => {
        this.serverText = content;
        this.outstanding = null;
        this.buffer = local && !isNoop(local) ? local : null;
        this.text = apply(this.text, remote);
        this.rev = rev;
        this.synced = true;
      },
    };
  }
}
