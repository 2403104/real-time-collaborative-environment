"use strict";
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
Object.defineProperty(exports, "__esModule", { value: true });
exports.normalizeEol = normalizeEol;
exports.isNoop = isNoop;
exports.baseLength = baseLength;
exports.isValidOperation = isValidOperation;
exports.apply = apply;
exports.toEdits = toEdits;
exports.fromEdits = fromEdits;
exports.diff = diff;
exports.compose = compose;
exports.transform = transform;
function normalizeEol(text) {
    return text.replace(/\r\n?/g, "\n");
}
/** Appends a component, merging neighbours. Inserts always go before an adjacent delete. */
function push(op, part) {
    if (part === 0 || part === "")
        return;
    const last = op.length - 1;
    const prev = op[last];
    if (typeof part === "string") {
        if (typeof prev === "string") {
            op[last] = prev + part;
        }
        else if (typeof prev === "number" && prev < 0) {
            const beforeDelete = op[last - 1];
            if (typeof beforeDelete === "string")
                op[last - 1] = beforeDelete + part;
            else
                op.splice(last, 0, part);
        }
        else {
            op.push(part);
        }
    }
    else if (typeof prev === "number" && prev > 0 === part > 0) {
        op[last] = prev + part;
    }
    else {
        op.push(part);
    }
}
function isNoop(op) {
    return op.every((part) => typeof part === "number" && part > 0);
}
/** Length of the document the operation can be applied to. */
function baseLength(op) {
    return op.reduce((sum, part) => (typeof part === "number" ? sum + Math.abs(part) : sum), 0);
}
function isValidOperation(value) {
    return Array.isArray(value) && value.every((part) => typeof part === "string" ? part.length > 0 : Number.isSafeInteger(part) && part !== 0);
}
function apply(text, op) {
    if (baseLength(op) !== text.length) {
        throw new Error(`Operation expects length ${baseLength(op)} but text has length ${text.length}`);
    }
    let result = "";
    let index = 0;
    for (const part of op) {
        if (typeof part === "string") {
            result += part;
        }
        else if (part > 0) {
            result += text.slice(index, index + part);
            index += part;
        }
        else {
            index -= part;
        }
    }
    return result;
}
/** Replacements described by an operation; all offsets refer to the document before the operation. */
function toEdits(op) {
    const edits = [];
    let index = 0;
    let current = null;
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
        }
        else {
            current.length -= part;
            index -= part;
        }
    }
    return edits;
}
/** Inverse of toEdits. Edits must not overlap; returns null if they do not fit the document. */
function fromEdits(edits, docLength) {
    const op = [];
    let index = 0;
    for (const edit of [...edits].sort((a, b) => a.offset - b.offset)) {
        if (edit.offset < index || edit.length < 0 || edit.offset + edit.length > docLength)
            return null;
        push(op, edit.offset - index);
        push(op, edit.text);
        push(op, -edit.length);
        index = edit.offset + edit.length;
    }
    push(op, docLength - index);
    return op;
}
function isHighSurrogate(code) {
    return code >= 0xd800 && code <= 0xdbff;
}
function isLowSurrogate(code) {
    return code >= 0xdc00 && code <= 0xdfff;
}
/** Smallest single replacement that turns one text into the other. */
function diff(from, to) {
    const shortest = Math.min(from.length, to.length);
    let start = 0;
    while (start < shortest && from.charCodeAt(start) === to.charCodeAt(start))
        start++;
    // Never cut an emoji (surrogate pair) in half.
    if (start > 0 && isHighSurrogate(from.charCodeAt(start - 1)))
        start--;
    let end = 0;
    while (end < shortest - start &&
        from.charCodeAt(from.length - 1 - end) === to.charCodeAt(to.length - 1 - end))
        end++;
    if (end > 0 && isLowSurrogate(from.charCodeAt(from.length - end)))
        end--;
    const op = [];
    push(op, start);
    push(op, to.slice(start, to.length - end));
    push(op, -(from.length - end - start));
    push(op, end);
    return op;
}
/** Reads an operation piece by piece. */
class Reader {
    constructor(op) {
        this.op = op;
        this.index = 0;
        this.current = op[0];
    }
    peek() {
        return this.current;
    }
    next() {
        this.current = this.op[++this.index];
    }
    /** Consumes `count` characters of the current component. */
    take(count) {
        const part = this.current;
        if (typeof part === "string")
            this.current = part.slice(count);
        else if (part !== undefined)
            this.current = part > 0 ? part - count : part + count;
        if (this.current === 0 || this.current === "")
            this.next();
    }
}
/** One operation with the effect of applying `first` and then `second`. */
function compose(first, second) {
    const result = [];
    const a = new Reader(first);
    const b = new Reader(second);
    for (;;) {
        const x = a.peek();
        const y = b.peek();
        if (x === undefined && y === undefined)
            return result;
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
        if (x === undefined || y === undefined)
            throw new Error("compose: operations do not fit together");
        const count = Math.min(typeof x === "string" ? x.length : x, Math.abs(y));
        if (y > 0)
            push(result, typeof x === "string" ? x.slice(0, count) : count);
        else if (typeof x !== "string")
            push(result, -count);
        a.take(count);
        b.take(count);
    }
}
/**
 * Takes two operations made on the same document and returns [a', b'] such that
 * applying a then b' gives the same text as applying b then a'.
 * When both insert at the same place, the text of `a` comes first.
 */
function transform(a, b) {
    const aPrime = [];
    const bPrime = [];
    const readA = new Reader(a);
    const readB = new Reader(b);
    for (;;) {
        const x = readA.peek();
        const y = readB.peek();
        if (x === undefined && y === undefined)
            return [aPrime, bPrime];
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
        if (x === undefined || y === undefined)
            throw new Error("transform: operations do not fit together");
        const count = Math.min(Math.abs(x), Math.abs(y));
        if (x > 0 && y > 0) {
            push(aPrime, count);
            push(bPrime, count);
        }
        else if (x < 0 && y > 0) {
            push(aPrime, -count);
        }
        else if (x > 0 && y < 0) {
            push(bPrime, -count);
        }
        readA.take(count);
        readB.take(count);
    }
}
//# sourceMappingURL=textOperation.js.map