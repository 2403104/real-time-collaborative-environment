import { saveFileContent } from "../db/operation";
import engine from "../engine";
import { dropRevisions } from "../ot/revisions";
import { getFileViewers } from "../session/sessionManager";

interface DirtyEntry {
  sessionKey: string,
  fileId: string, 
  isDirty: boolean,
  timer: NodeJS.Timeout | null,
  saving: Promise<void>  // saves of one file run one after the other
};

const DEBOUNCE_TIME = 3000; // ms after last edit

const dirtyMap = new Map<string, DirtyEntry>();

function makeKey(sessionKey: string, fileId: string) : string {
  return `${sessionKey}-${fileId}`;
}

// Called when a file is first opened in c++ engine
export function registerFileInDirtyTracker(sessionKey: string, fileId: string)  : void {
  const key = makeKey(sessionKey, fileId);
  if(dirtyMap.has(key)) return;
  dirtyMap.set(key, {
    sessionKey,
    fileId,
    isDirty: false,
    timer: null,
    saving: Promise.resolve()
  })
  console.log(`[DirtyTracker] Registered file [${key}]`);  
}

// Called after every edit.
export function markDirty (sessionKey: string, fileId: string) : void {
  const entry = dirtyMap.get(makeKey(sessionKey, fileId));
  if(!entry) return;
  entry.isDirty = true;
  scheduleFlush(entry);
}

function scheduleFlush(entry: DirtyEntry): void {
  if(entry.timer) clearTimeout(entry.timer);
  entry.timer = setTimeout(async () => {
    entry.timer = null;
    await flush(entry);
    // Only the case if the file could not be saved when its last viewer left.
    if(getFileViewers(entry.sessionKey, entry.fileId).length === 0) {
      await releaseFileIfUnused(entry.sessionKey, entry.fileId);
    }
  }, DEBOUNCE_TIME);
}

/** Saves the file if it has unsaved edits. Resolves once no save of this file is running anymore. */
function flush(entry: DirtyEntry) : Promise<void> {
  entry.saving = entry.saving.then(() => save(entry));
  return entry.saving;
}

async function save(entry: DirtyEntry) : Promise<void> {
  if(!entry.isDirty) return;
  if(entry.timer) {
    clearTimeout(entry.timer);
    entry.timer = null;
  }
  // Cleared before the save, so that edits arriving while it runs mark the file dirty again.
  entry.isDirty = false;
  const key = makeKey(entry.sessionKey, entry.fileId);
  try {
    await saveFileContent(entry.fileId, engine.getBuffer(entry.sessionKey, entry.fileId));
    console.log(`[DirtyTracker] Flushed file [${key}]`);
  } catch (err: any) {
    // Stays dirty and is tried again.
    console.error(`[DirtyTracker] Failed to flush file [${key}]:`, err.message);
    entry.isDirty = true;
    if(!entry.timer) scheduleFlush(entry);
  }
}

/** Saves and closes a file in the engine once nobody has it open anymore. */
export async function releaseFileIfUnused(sessionKey: string, fileId: string) : Promise<void> {
  const key = makeKey(sessionKey, fileId);
  const entry = dirtyMap.get(key);
  if(!entry || getFileViewers(sessionKey, fileId).length > 0) return;
  await flush(entry);
  // While saving, somebody may have opened the file again.
  if(entry.isDirty || dirtyMap.get(key) !== entry || getFileViewers(sessionKey, fileId).length > 0) return;
  if(entry.timer) clearTimeout(entry.timer);
  dirtyMap.delete(key);
  dropRevisions(sessionKey, fileId);
  engine.closeFile(sessionKey, fileId);
  console.log(`[DirtyTracker] Unregistered file [${key}]`);
}

/** Saves everything, used on shutdown. */
export async function flushAll() : Promise<void> {
  await Promise.all(Array.from(dirtyMap.values(), flush));
}
