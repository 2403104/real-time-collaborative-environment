// Text operations for concurrent editing (operational transformation).
//
// KEEP IN SYNC: server/src/ot/textOperation.ts and extension/src/ot/textOperation.ts
// must stay identical, because client and server have to transform edits the same way.
//
// An operation walks over the whole document from start to end:
//   n > 0   keep the next n characters
//   n < 0   delete the next -n characters
//   string  insert this text here
// Lengths are UTF-16 code units and line breaks are always "\n".

export type TextOperation = (number | string)[];

export function normalizeEol(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

/** Appends a component, merging neighbours. Inserts always go before an adjacent delete. */
function push(op: TextOperation, part: number | string): void {
  if (part === 0 || part === "") return;
  const last = op.length - 1;
  const prev = op[last];
  if (typeof part === "string") {
    if (typeof prev === "string") {
      op[last] = prev + part;
    } else if (typeof prev === "number" && prev < 0) {
      const beforeDelete = op[last - 1];
      if (typeof beforeDelete === "string") op[last - 1] = beforeDelete + part;
      else op.splice(last, 0, part);
    } else {
      op.push(part);
    }
  } else if (typeof prev === "number" && prev > 0 === part > 0) {
    op[last] = prev + part;
  } else {
    op.push(part);
  }
}

export function isNoop(op: TextOperation): boolean {
  return op.every((part) => typeof part === "number" && part > 0);
}

/** Length of the document the operation can be applied to. */
export function baseLength(op: TextOperation): number {
  return op.reduce<number>((sum, part) => (typeof part === "number" ? sum + Math.abs(part) : sum), 0);
}

export function isValidOperation(value: unknown): value is TextOperation {
  return Array.isArray(value) && value.every((part) =>
    typeof part === "string" ? part.length > 0 : Number.isSafeInteger(part) && part !== 0
  );
}

export function apply(text: string, op: TextOperation): string {
  if (baseLength(op) !== text.length) {
    throw new Error(`Operation expects length ${baseLength(op)} but text has length ${text.length}`);
  }
  let result = "";
  let index = 0;
  for (const part of op) {
    if (typeof part === "string") {
      result += part;
    } else if (part > 0) {
      result += text.slice(index, index + part);
      index += part;
    } else {
      index -= part;
    }
  }
  return result;
}

/** The operation that undoes `op`; `text` is the document before `op`. */
export function invert(text: string, op: TextOperation): TextOperation {
  const inverse: TextOperation = [];
  let index = 0;
  for (const part of op) {
    if (typeof part === "string") {
      push(inverse, -part.length);
    } else if (part > 0) {
      push(inverse, part);
      index += part;
    } else {
      push(inverse, text.slice(index, index - part));
      index -= part;
    }
  }
  return inverse;
}

/** Where a cursor is after the operation. Text inserted at the cursor ends up before it. */
export function transformOffset(op: TextOperation, offset: number): number {
  let index = 0; // in the document before the operation
  let result = offset;
  for (const part of op) {
    if (index > offset) break;
    if (typeof part === "string") {
      result += part.length;
    } else if (part > 0) {
      index += part;
    } else {
      result -= Math.min(-part, offset - index);
      index -= part;
    }
  }
  return result;
}

/** One replacement in the original document. */
export interface TextEdit {
  offset: number;
  length: number;
  text: string;
}

/** Replacements described by an operation; all offsets refer to the document before the operation. */
export function toEdits(op: TextOperation): TextEdit[] {
  const edits: TextEdit[] = [];
  let index = 0;
  let current: TextEdit | null = null;
  for (const part of op) {
    if (typeof part === "number" && part > 0) {
      index += part;
      current = null;
      continue;
    }
    if (!current) {
      current = { offset: index, length: 0, text: "" };
      edits.push(current);
    }
    if (typeof part === "string") {
      current.text += part;
    } else {
      current.length -= part;
      index -= part;
    }
  }
  return edits;
}

/** Inverse of toEdits. Edits must not overlap; returns null if they do not fit the document. */
export function fromEdits(edits: TextEdit[], docLength: number): TextOperation | null {
  const op: TextOperation = [];
  let index = 0;
  for (const edit of [...edits].sort((a, b) => a.offset - b.offset)) {
    if (edit.offset < index || edit.length < 0 || edit.offset + edit.length > docLength) return null;
    push(op, edit.offset - index);
    push(op, edit.text);
    push(op, -edit.length);
    index = edit.offset + edit.length;
  }
  push(op, docLength - index);
  return op;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** Give up looking for the smallest difference beyond this many inserted and deleted characters. */
const MAX_DIFFERENCES = 2000;

/** The smallest operation that turns one text into the other; for very different texts a simple one. */
export function diff(from: string, to: string): TextOperation {
  const shortest = Math.min(from.length, to.length);
  let start = 0;
  while (start < shortest && from.charCodeAt(start) === to.charCodeAt(start)) start++;
  // Never cut an emoji (surrogate pair) in half.
  if (start > 0 && isHighSurrogate(from.charCodeAt(start - 1))) start--;

  let end = 0;
  while (
    end < shortest - start &&
    from.charCodeAt(from.length - 1 - end) === to.charCodeAt(to.length - 1 - end)
  ) end++;
  if (end > 0 && isLowSurrogate(from.charCodeAt(from.length - end))) end--;

  const op: TextOperation = [];
  push(op, start);
  diffMiddle(op, from.slice(start, from.length - end), to.slice(start, to.length - end));
  push(op, end);
  return op;
}

function diffMiddle(op: TextOperation, from: string, to: string): void {
  if (from && to) {
    const byCharacter = findCommon(Array.from(from), Array.from(to));
    if (byCharacter) return pushDifferences(op, byCharacter, from, to);
    // Too many differences: compare whole lines instead.
    const byLine = findCommon(from.split(/(?<=\n)/), to.split(/(?<=\n)/));
    if (byLine) return pushDifferences(op, byLine, from, to);
  }
  push(op, to);
  push(op, -from.length);
}

/** Adds an operation that keeps the common parts, given as [offset in from, offset in to, length]. */
function pushDifferences(op: TextOperation, common: [number, number, number][], from: string, to: string): void {
  let i = 0;
  let j = 0;
  for (const [fromOffset, toOffset, length] of [...common, [from.length, to.length, 0]]) {
    push(op, to.slice(j, toOffset));
    push(op, i - fromOffset);
    push(op, length);
    i = fromOffset + length;
    j = toOffset + length;
  }
}

/**
 * Longest common subsequence of two lists of strings (algorithm of Myers). Returns null if they
 * have too many differences, or so little in common that keeping it would only be confusing.
 */
function findCommon(a: string[], b: string[]): [number, number, number][] | null {
  const limit = Math.min(a.length + b.length, MAX_DIFFERENCES);
  // reached[k + limit + 1]: how far one gets in `a` on diagonal k (index in a - index in b)
  const reached = new Int32Array(2 * limit + 3);
  const history: Int32Array[] = [];
  for (let d = 0; d <= limit; d++) {
    history.push(reached.slice(limit + 1 - d - 1, limit + 1 + d + 2));
    for (let k = -d; k <= d; k += 2) {
      const at = k + limit + 1;
      let x = k === -d || (k !== d && reached[at - 1] < reached[at + 1]) ? reached[at + 1] : reached[at - 1] + 1;
      while (x < a.length && x - k < b.length && a[x] === b[x - k]) x++;
      reached[at] = x;
      if (x >= a.length && x - k >= b.length) return trace(a, b, history);
    }
  }
  return null;
}

function trace(a: string[], b: string[], history: Int32Array[]): [number, number, number][] | null {
  const pairs: [number, number][] = []; // equal elements, last one first
  let x = a.length;
  let y = b.length;
  for (let d = history.length - 1; d >= 0; d--) {
    const reached = (k: number) => history[d][k + d + 1];
    const k = x - y;
    const previous = d === 0 ? 0 : k === -d || (k !== d && reached(k - 1) < reached(k + 1)) ? k + 1 : k - 1;
    const previousX = d === 0 ? 0 : reached(previous);
    const previousY = previousX - previous;
    while (x > previousX && y > previousY) pairs.push([--x, --y]);
    x = previousX;
    y = previousY;
  }
  if (pairs.length * 2 < Math.min(a.length, b.length)) return null;

  const result: [number, number, number][] = [];
  let i = 0;
  let j = 0;
  let fromOffset = 0;
  let toOffset = 0;
  for (const [nextI, nextJ] of pairs.reverse()) {
    while (i < nextI) fromOffset += a[i++].length;
    while (j < nextJ) toOffset += b[j++].length;
    const { length } = a[i];
    const last = result[result.length - 1];
    if (last && last[0] + last[2] === fromOffset && last[1] + last[2] === toOffset) last[2] += length;
    else result.push([fromOffset, toOffset, length]);
  }
  return result;
}

/** Reads an operation piece by piece. */
class Reader {
  private index = 0;
  private current: number | string | undefined;

  constructor(private readonly op: TextOperation) {
    this.current = op[0];
  }

  peek(): number | string | undefined {
    return this.current;
  }

  next(): void {
    this.current = this.op[++this.index];
  }

  /** Consumes `count` characters of the current component. */
  take(count: number): void {
    const part = this.current;
    if (typeof part === "string") this.current = part.slice(count);
    else if (part !== undefined) this.current = part > 0 ? part - count : part + count;
    if (this.current === 0 || this.current === "") this.next();
  }
}

/** One operation with the effect of applying `first` and then `second`. */
export function compose(first: TextOperation, second: TextOperation): TextOperation {
  const result: TextOperation = [];
  const a = new Reader(first);
  const b = new Reader(second);
  for (;;) {
    const x = a.peek();
    const y = b.peek();
    if (x === undefined && y === undefined) return result;
    if (typeof x === "number" && x < 0) {
      push(result, x);
      a.next();
      continue;
    }
    if (typeof y === "string") {
      push(result, y);
      b.next();
      continue;
    }
    if (x === undefined || y === undefined) throw new Error("compose: operations do not fit together");
    const count = Math.min(typeof x === "string" ? x.length : x, Math.abs(y));
    if (y > 0) push(result, typeof x === "string" ? x.slice(0, count) : count);
    else if (typeof x !== "string") push(result, -count);
    a.take(count);
    b.take(count);
  }
}

/**
 * Takes two operations made on the same document and returns [a', b'] such that
 * applying a then b' gives the same text as applying b then a'.
 * When both insert at the same place, the text of `a` comes first.
 */
export function transform(a: TextOperation, b: TextOperation): [TextOperation, TextOperation] {
  const aPrime: TextOperation = [];
  const bPrime: TextOperation = [];
  const readA = new Reader(a);
  const readB = new Reader(b);
  for (;;) {
    const x = readA.peek();
    const y = readB.peek();
    if (x === undefined && y === undefined) return [aPrime, bPrime];
    if (typeof x === "string") {
      push(aPrime, x);
      push(bPrime, x.length);
      readA.next();
      continue;
    }
    if (typeof y === "string") {
      push(aPrime, y.length);
      push(bPrime, y);
      readB.next();
      continue;
    }
    if (x === undefined || y === undefined) throw new Error("transform: operations do not fit together");
    const count = Math.min(Math.abs(x), Math.abs(y));
    if (x > 0 && y > 0) {
      push(aPrime, count);
      push(bPrime, count);
    } else if (x < 0 && y > 0) {
      push(aPrime, -count);
    } else if (x > 0 && y < 0) {
      push(bPrime, -count);
    }
    readA.take(count);
    readB.take(count);
  }
}
