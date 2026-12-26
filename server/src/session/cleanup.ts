import config from "../config";
import { deleteWorkspace, getUnusedWorkspaces, touchWorkspace, withTreeLock } from "../db/operation";
import { getActiveSessions, getSessionUsers } from "./sessionManager";

const INTERVAL = 60 * 60 * 1000; // ms
const FIRST_DELAY = 60 * 1000;   // ms
const DAY = 24 * INTERVAL;

/** Deletes sessions that nobody has used for a long time, so that the database does not fill up. */
export function startCleanup(): void {
  if(config.sessionDays === 0) return;
  const run = () => {
    cleanUp().catch((err) => console.error("[Cleanup] Failed, trying again in an hour:", err.message));
  };
  setTimeout(run, FIRST_DELAY).unref();
  setInterval(run, INTERVAL).unref();
}

export async function cleanUp(now = Date.now()): Promise<void> {
  for(const workspaceId of getActiveSessions()) await touchWorkspace(workspaceId);
  const unused = await getUnusedWorkspaces(new Date(now - config.sessionDays * DAY));
  for(const workspaceId of unused) {
    if(getSessionUsers(workspaceId).length === 0) await withTreeLock(workspaceId, () => deleteWorkspace(workspaceId));
  }
  if(unused.length > 0) console.log(`[Cleanup] Deleted ${unused.length} sessions not used for ${config.sessionDays} days`);
}
