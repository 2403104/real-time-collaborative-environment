import { FileData } from "./db/operation";
import { TextOperation } from "./ot/textOperation";

/** One cursor or selection: [anchor, active], as offsets into the text at a given revision. */
export type CursorRange = [number, number];

export interface PresenceUser {
  id: string;
  name: string;
}

export interface PresenceFile {
  path: string;
  viewers: string[]; // user ids
  editors: string[]; // user ids of those who typed in the last seconds
}

/** Increase this whenever server and extension have to be updated together. */
export const PROTOCOL_VERSION = "3";

/** Contents carry a version, see nextVersion(). */
export type VersionedFile = FileData & { version: number };

/** What the server sends on /live. */
export type LiveMessage =
  | { type: "SESSION_READY"; isNew: boolean; sessionKey: string; userId: string; username: string }
  | { type: "PRESENCE"; users: PresenceUser[]; files: PresenceFile[] }
  | { type: "ERROR"; code: string; message: string }
  // Open files. After FILE_SYNC they are addressed by fileId, which survives renaming.
  | { type: "FILE_SYNC"; openId: string; fileId: string; content: string; version: number; rev: number; lastEditId: string | null }
  | { type: "FILE_MISSING"; openId: string }
  /** `userId` is empty if the file was changed on disk, not in an editor. */
  | { type: "FILE_EDIT"; fileId: string; rev: number; op: TextOperation; userId: string }
  | { type: "FILE_ACK"; fileId: string; id: string; rev: number }
  | { type: "FILE_REOPEN"; fileId: string }
  | { type: "CURSOR"; fileId: string; userId: string; ranges: CursorRange[] }
  | { type: "CURSOR_REQUEST"; fileId: string };

/** What the server sends on /sync: everything about files on disk. */
export type SyncMessage =
  | { type: "SYNC_READY" }
  | { type: "SYNC_START"; version: number; total: number; extraFiles: string[] }
  | { type: "SYNC_FILES"; files: VersionedFile[]; folders: string[] }
  | { type: "SYNC_DONE" }
  | { type: "TREE_ACK"; seq: number; ok: boolean; isSame?: boolean }
  | { type: "CREATED"; files: VersionedFile[]; folders: string[] }
  | { type: "DELETED"; path: string; by: string }
  | { type: "RENAMED"; oldPath: string; newPath: string }
  | { type: "FILE_CONTENT"; path: string; content: string; version: number }
  | { type: "ERROR"; code: string; message: string };
