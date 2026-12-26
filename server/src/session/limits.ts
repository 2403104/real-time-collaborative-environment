// Keeps a public server usable: nobody can take up all connections or create endless sessions.
import { IncomingMessage } from "http";
import config from "../config";

const HOUR = 60 * 60 * 1000;
const { connections, connectionsPerAddress, newSessionsPerHour } = config.limits;

/** Every proxy appends the address it got the request from, so only the last ones can be trusted. */
export function getAddress(req: IncomingMessage): string {
  const { trustedProxies } = config.server;
  const forwarded = String(req.headers["x-forwarded-for"] ?? "").split(",").map((part) => part.trim()).filter(Boolean);
  if(trustedProxies > 0 && forwarded.length > 0) return forwarded[Math.max(0, forwarded.length - trustedProxies)];
  return req.socket.remoteAddress ?? "unknown";
}

const open = new Map<string, number>(); // connections by address
let total = 0;

/** Returns false if there are too many already; otherwise releaseConnection() has to follow. */
export function acquireConnection(address: string): boolean {
  const count = open.get(address) ?? 0;
  if((connections && total >= connections) || (connectionsPerAddress && count >= connectionsPerAddress)) return false;
  open.set(address, count + 1);
  total++;
  return true;
}

export function releaseConnection(address: string): void {
  const count = (open.get(address) ?? 1) - 1;
  if(count > 0) open.set(address, count);
  else open.delete(address);
  total--;
}

const created = new Map<string, { count: number; since: number }>(); // sessions by address

export function mayCreateSession(address: string): boolean {
  if(!newSessionsPerHour) return true;
  const now = Date.now();
  let entry = created.get(address);
  if(!entry || now - entry.since > HOUR) created.set(address, entry = { count: 0, since: now });
  return ++entry.count <= newSessionsPerHour;
}

setInterval(() => {
  const now = Date.now();
  for(const [address, { since }] of created) if(now - since > HOUR) created.delete(address);
}, HOUR).unref();
