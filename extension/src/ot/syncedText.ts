import { TextOperation, apply, compose, diff, invert, isNoop, transform, transformOffset } from "./textOperation";

export interface OutgoingEdit {
  id: string;
  rev: number;
  op: TextOperation;
}

/** Something that has to change in the local document. Call commit() once the document has changed by `op`. */
export interface PendingUpdate {
  op: TextOperation;
  commit: () => void;
}

export type EditSource = "edit" | "undo" | "redo";

const MAX_UNDO_STEPS = 200;
/** Typing without a longer pause is undone in one step, but at most this much of it. */
const UNDO_GROUP_PAUSE = 600;
const UNDO_GROUP_DURATION = 4000;

/**
 * Sync state of one file, independent of VS Code.
 *
 *   serverText --outstanding--> --buffer--> text
 *
 * serverText   what the server had at revision `rev`
 * outstanding  local edit that was sent and is not acknowledged yet (at most one)
 * buffer       local edits made since then
 * text         what the local document contains
 *
 * It also keeps the undo history. That contains only the user's own edits, adjusted for
 * everything the others have changed since.
 */
export class SyncedText {
  text: string;
  rev = 0;
  /** False until the server has told us its content, and again after a disconnect. */
  synced = false;

  private serverText: string;
  private outstanding: { id: string; op: TextOperation } | null = null;
  private buffer: TextOperation | null = null;

  private undoStack: TextOperation[] = [];
  private redoStack: TextOperation[] = [];
  private undoGroup: { start: number; last: number; inserting: boolean } | null = null;

  /** `onChange` is called with every change of `text`. */
  constructor(
    text: string,
    private readonly nextId: () => string,
    private readonly onChange: (op: TextOperation) => void = () => {}
  ) {
    this.text = text;
    this.serverText = text;
  }

  hasUnsentWork(): boolean {
    return this.outstanding !== null || this.buffer !== null;
  }

  /** The user changed the document. */
  localEdit(op: TextOperation, source: EditSource = "edit"): void {
    this.remember(op, source);
    this.text = apply(this.text, op);
    const buffer = this.buffer ? compose(this.buffer, op) : op;
    this.buffer = isNoop(buffer) ? null : buffer;
    this.onChange(op);
  }

  /** The user's last own edit, turned around. Null if there is nothing to undo or redo. */
  prepareUndo(source: "undo" | "redo"): PendingUpdate | null {
    const stack = source === "undo" ? this.undoStack : this.redoStack;
    // Others may have removed the text an edit was about.
    while (stack.length > 0 && isNoop(stack[stack.length - 1])) stack.pop();
    const op = stack[stack.length - 1];
    return op ? { op, commit: () => this.localEdit(op, source) } : null;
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

  /** Another user's edit. */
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
        this.rev = rev;
        this.applyRemote(remote);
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
        this.rev = rev;
        this.synced = true;
        this.applyRemote(remote);
      },
    };
  }

  /** Translates a position in the server's text into one in the local text. */
  fromServerOffset(offset: number): number {
    if (this.outstanding) offset = transformOffset(this.outstanding.op, offset);
    return this.buffer ? transformOffset(this.buffer, offset) : offset;
  }

  private applyRemote(op: TextOperation): void {
    if (isNoop(op)) return;
    this.text = apply(this.text, op);
    this.undoStack = adjustStack(this.undoStack, op);
    this.redoStack = adjustStack(this.redoStack, op);
    this.onChange(op);
  }

  /** Must be called before `text` changes. */
  private remember(op: TextOperation, source: EditSource): void {
    const inverse = invert(this.text, op);
    if (source === "undo") {
      this.undoStack.pop();
      this.redoStack.push(inverse);
      this.undoGroup = null;
      return;
    }
    if (source === "redo") {
      this.redoStack.pop();
      this.undoStack.push(inverse);
      this.undoGroup = null;
      return;
    }
    this.redoStack = [];
    const now = Date.now();
    const inserting = op.every((part) => typeof part === "string" || part > 0);
    const group = this.undoGroup;
    const previous = this.undoStack.length - 1;
    if (
      group && previous >= 0 && group.inserting === inserting &&
      now - group.last < UNDO_GROUP_PAUSE && now - group.start < UNDO_GROUP_DURATION
    ) {
      this.undoStack[previous] = compose(inverse, this.undoStack[previous]);
      group.last = now;
      return;
    }
    this.undoStack.push(inverse);
    if (this.undoStack.length > MAX_UNDO_STEPS) this.undoStack.shift();
    this.undoGroup = { start: now, last: now, inserting };
  }
}

/** Adjusts a stack of operations, the last of which applies to the current text, for a remote edit. */
function adjustStack(stack: TextOperation[], remote: TextOperation): TextOperation[] {
  const result: TextOperation[] = new Array(stack.length);
  for (let i = stack.length - 1; i >= 0; i--) {
    [result[i], remote] = transform(stack[i], remote);
  }
  return result;
}
