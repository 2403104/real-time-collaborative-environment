import { getSessionFiles } from "./openFiles";
import { broadcast, getSessionUsers, publicId } from "./sessionManager";

const DELAY = 100; // ms; many changes at once (opening a project) become one message

const timers = new Map<string, NodeJS.Timeout>();

/** Tells everybody in the session who is there and who has which file open. */
export function updatePresence(sessionKey: string): void {
  if(timers.has(sessionKey)) return;
  timers.set(sessionKey, setTimeout(() => {
    timers.delete(sessionKey);
    const users = getSessionUsers(sessionKey);
    broadcast(users, {
      type: "PRESENCE",
      users: users.map(({ userId, username }) => ({ id: userId, name: username })),
      files: getSessionFiles(sessionKey).map((file) => ({
        path: file.path,
        viewers: Array.from(file.viewers, publicId),
        editors: Array.from(file.editors.keys(), publicId),
      })),
    });
  }, DELAY));
}
