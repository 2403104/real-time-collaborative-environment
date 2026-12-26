import crypto from "crypto";
import mongoose from "mongoose";
import FSNode from "../models/FSNode";
import FileContent from "../models/FileContent";
import Session from "../models/Session";
import User from "../models/User";
import Workspace from "../models/Workspace";
import { isInside, parentPath } from "../utils/paths";

export interface FileData {
  path: string;
  content: string;
}

export interface NodeInfo {
  id: string;
  path: string;
  type: "file" | "folder";
}

export function computeHash(content: string): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

function toNodeInfo(node: { _id: unknown; path: string; type: "file" | "folder" }): NodeInfo {
  return { id: String(node._id), path: node.path, type: node.type };
}

/** Matches a path and everything below it. */
function subtree(workspaceId: string, path: string) {
  const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return { workspaceId, $or: [{ path }, { path: { $regex: `^${escaped}/` } }] };
}

// -- FILE CONTENT --

/** Throws if saving fails, so that the caller can keep the content and try again. */
export async function saveFileContent(nodeId: string, content: string): Promise<void> {
  const update = { $set: { content, hash: computeHash(content) } };
  const { matchedCount } = await FileContent.updateOne({ nodeId }, update);
  if(matchedCount === 0 && await FSNode.exists({ _id: nodeId })) {
    await FileContent.updateOne({ nodeId }, update, { upsert: true });
  }
  await FSNode.updateOne({ _id: nodeId }, { $set: { size: content.length } });
}

export async function getFileContent(nodeId: string): Promise<string | null> {
  const doc = await FileContent.findOne({ nodeId }).select("content").lean();
  return doc?.content ?? null;
}

export async function getFileHashes(nodeIds: string[]): Promise<Map<string, string>> {
  const docs = await FileContent.find({ nodeId: { $in: nodeIds } }).select("nodeId hash").lean();
  return new Map(docs.map((doc) => [String(doc.nodeId), doc.hash]));
}

export async function getFileContents(nodeIds: string[]): Promise<Map<string, string>> {
  const docs = await FileContent.find({ nodeId: { $in: nodeIds } }).select("nodeId content").lean();
  return new Map(docs.map((doc) => [String(doc.nodeId), doc.content]));
}

// -- FILE TREE --

const treeQueues = new Map<string, Promise<unknown>>(); // by workspaceId

/** Runs tasks that change the tree of a workspace one after the other. */
export function withTreeLock<T>(workspaceId: string, task: () => Promise<T>): Promise<T> {
  const result = (treeQueues.get(workspaceId) ?? Promise.resolve()).then(task);
  const settled = result.catch(() => {}).then(() => {
    if(treeQueues.get(workspaceId) === settled) treeQueues.delete(workspaceId);
  });
  treeQueues.set(workspaceId, settled);
  return result;
}

export async function getNode(workspaceId: string, path: string): Promise<NodeInfo | null> {
  const node = await FSNode.findOne({ workspaceId, path }).select("path type").lean();
  return node ? toNodeInfo(node) : null;
}

export async function getNodes(ids: string[]): Promise<NodeInfo[]> {
  const nodes = await FSNode.find({ _id: { $in: ids } }).select("path type").lean();
  return nodes.map(toNodeInfo);
}

export async function getAllNodes(workspaceId: string): Promise<NodeInfo[]> {
  const nodes = await FSNode.find({ workspaceId }).select("path type").lean();
  return nodes.map(toNodeInfo);
}

/** What a session stores: number of files and folders, and characters. */
export async function getUsage(workspaceId: string): Promise<{ nodes: number; size: number }> {
  const [usage] = await FSNode.aggregate([
    { $match: { workspaceId: new mongoose.Types.ObjectId(workspaceId) } },
    { $group: { _id: null, nodes: { $sum: 1 }, size: { $sum: "$size" } } },
  ]);
  return { nodes: usage?.nodes ?? 0, size: usage?.size ?? 0 };
}

/**
 * Creates files and folders including missing parent folders. Paths that exist already are
 * left alone, and so is anything below a path that is a file. Returns only what was really created.
 */
export async function createNodes(
  workspaceId: string,
  files: FileData[],
  folders: string[]
): Promise<{ files: FileData[]; folders: string[] }> {
  const types = new Map<string, "file" | "folder">();
  for(const file of files) types.set(file.path, "file");
  for(const start of [...folders, ...files.map((file) => parentPath(file.path))]) {
    for(let path = start; path && types.get(path) !== "folder"; path = parentPath(path)) types.set(path, "folder");
  }
  if(types.size === 0) return { files: [], folders: [] };

  // Nothing can be inside of a file, neither one that exists nor one that is created right now.
  const parents = [...types].filter(([, type]) => type === "folder").map(([path]) => path);
  const blocking = await FSNode.find({ workspaceId, type: "file", path: { $in: parents } }).select("path").lean();
  for(const { path: file } of blocking) for(const path of [...types.keys()]) if(isInside(path, file)) types.delete(path);

  const entries = [...types];
  const newFiles = files.filter((file) => types.get(file.path) === "file");
  const ids = new Map(entries.map(([path]) => [path, new mongoose.Types.ObjectId()]));
  // Contents first: if the server stops in between, no file is left without its content.
  if(newFiles.length > 0) {
    await FileContent.insertMany([...new Map(newFiles.map((file) => [file.path, file])).values()].map(({ path, content }) => ({
      nodeId: ids.get(path),
      content,
      hash: computeHash(content),
    })));
  }
  const sizes = new Map(newFiles.map(({ path, content }) => [path, content.length]));
  const operations = entries.map(([path, type]) => ({
    updateOne: {
      filter: { workspaceId: new mongoose.Types.ObjectId(workspaceId), path },
      update: { $setOnInsert: { _id: ids.get(path), type, name: path.slice(path.lastIndexOf("/") + 1), size: sizes.get(path) ?? 0 } },
      upsert: true,
    },
  }));
  let upsertedIds: Record<number, unknown>;
  try {
    ({ upsertedIds } = await FSNode.bulkWrite(operations, { ordered: false }));
  } catch (err: any) {
    // Somebody else created one of the paths at the same moment. The others were created.
    if(err?.code !== 11000 || !err.result) {
      await FileContent.deleteMany({ nodeId: { $in: [...ids.values()] } }).catch(() => {});
      throw err;
    }
    ({ upsertedIds } = err.result);
  }

  const created = new Set(Object.keys(upsertedIds).map((index) => entries[Number(index)][0]));
  const existing = newFiles.filter((file) => !created.has(file.path)).map((file) => ids.get(file.path)!);
  if(existing.length > 0) await FileContent.deleteMany({ nodeId: { $in: existing } });
  return {
    files: newFiles.filter((file) => created.has(file.path)),
    folders: entries.filter(([path, type]) => type === "folder" && created.has(path)).map(([path]) => path),
  };
}

/** Deletes a file or a folder with everything in it. */
export async function deleteNodes(workspaceId: string, path: string): Promise<boolean> {
  const nodes = await FSNode.find(subtree(workspaceId, path)).select("_id").lean();
  if(nodes.length === 0) return false;
  const ids = nodes.map((node) => node._id);
  await FSNode.deleteMany({ _id: { $in: ids } });
  await FileContent.deleteMany({ nodeId: { $in: ids } });
  return true;
}

/** Renames or moves a file or folder. The new path must be free. */
export async function renameNodes(workspaceId: string, oldPath: string, newPath: string): Promise<boolean> {
  const nodes = await FSNode.find(subtree(workspaceId, oldPath)).select("path").lean();
  if(nodes.length === 0 || isInside(newPath, oldPath)) return false;
  await createNodes(workspaceId, [], [parentPath(newPath)]);
  await FSNode.bulkWrite(nodes.map((node) => {
    const path = newPath + node.path.slice(oldPath.length);
    return {
      updateOne: {
        filter: { _id: node._id },
        update: { $set: { path, name: path.slice(path.lastIndexOf("/") + 1) } },
      },
    };
  }));
  return true;
}

// -- USERS AND WORKSPACES --

export async function findOrCreateUser(machineId: string, username: string) {
  return User.findOneAndUpdate({ machineId }, { machineId, username }, { upsert: true, returnDocument: "after" });
}

export async function getWorkspaceBySessionKey(sessionKey: string) {
  return Workspace.findOne({ sessionKey }).lean();
}

export async function createWorkspace(name: string, userId: mongoose.Types.ObjectId, ownerToken: string) {
  const sessionKey = crypto.randomUUID();
  const workspace = await Workspace.create({ sessionKey, name, ownerId: userId, ownerTokenHash: computeHash(ownerToken) });
  await Session.create({ sessionKey, workspaceId: workspace._id, totalUsers: [userId] });
  return workspace;
}

export async function isOwnerToken(workspaceId: string, token: string): Promise<boolean> {
  return await Workspace.exists({ _id: workspaceId, ownerTokenHash: computeHash(token) }) !== null;
}

/** From now on nobody can join with the old key. */
export async function changeSessionKey(workspaceId: string): Promise<string> {
  const sessionKey = crypto.randomUUID();
  const { matchedCount } = await Workspace.updateOne({ _id: workspaceId }, { $set: { sessionKey } });
  if(matchedCount === 0) throw new Error("the session does not exist anymore");
  await Session.updateOne({ workspaceId }, { $set: { sessionKey } });
  return sessionKey;
}

export async function touchWorkspace(workspaceId: string): Promise<void> {
  await Workspace.updateOne({ _id: workspaceId }, { $set: { lastUsedAt: new Date() } });
}

/** Deletes a session with everything in it. The key stops working first. */
export async function deleteWorkspace(workspaceId: string): Promise<void> {
  await Workspace.deleteOne({ _id: workspaceId });
  await Session.deleteMany({ workspaceId });
  const ids = (await FSNode.find({ workspaceId }).select("_id").lean()).map((node) => node._id);
  for(let i = 0; i < ids.length; i += 1000) await FileContent.deleteMany({ nodeId: { $in: ids.slice(i, i + 1000) } });
  await FSNode.deleteMany({ workspaceId });
}

/** Sessions nobody has used since `date`. */
export async function getUnusedWorkspaces(date: Date): Promise<string[]> {
  // Sessions from before this was recorded count as used now.
  await Workspace.updateMany({ lastUsedAt: { $exists: false } }, { $set: { lastUsedAt: new Date() } });
  const workspaces = await Workspace.find({ lastUsedAt: { $lt: date } }).select("_id").limit(100).lean();
  return workspaces.map(({ _id }) => String(_id));
}
