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

export type OutgoingMessage =
  // Session
  | { type: "SESSION_READY"; isNew: boolean; sessionKey: string; userId: string; username: string }
  | { type: "PRESENCE"; users: PresenceUser[]; files: PresenceFile[] }
  | { type: "ERROR"; code: string; message: string }
  // Files on disk
  | { type: "SYNC_START"; total: number; extraFiles: string[] }
  | { type: "SYNC_FILES"; files: FileData[]; folders: string[] }
  | { type: "SYNC_DONE" }
  | { type: "CREATED"; files: FileData[]; folders: string[] }
  | { type: "DELETED"; path: string; by: string }
  | { type: "RENAMED"; oldPath: string; newPath: string }
  | { type: "FILE_CONTENT"; path: string; content: string }
  // Open files. After FILE_SYNC they are addressed by fileId, which survives renaming.
  | { type: "FILE_SYNC"; openId: string; fileId: string; content: string; rev: number; lastEditId: string | null }
  | { type: "FILE_EDIT"; fileId: string; rev: number; op: TextOperation; userId: string }
  | { type: "FILE_ACK"; fileId: string; id: string; rev: number }
  | { type: "FILE_REOPEN"; fileId: string }
  | { type: "CURSOR"; fileId: string; userId: string; ranges: CursorRange[] }
  | { type: "CURSOR_REQUEST"; fileId: string };
