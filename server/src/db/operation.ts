import crypto from "crypto";
import mongoose from "mongoose";
import FSNode from "../models/FSNode";
import FileContent from "../models/FileContent";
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

/**
 * Creates files and folders including missing parent folders. Paths that exist already are
 * left alone. Returns only what was really created.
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

  const entries = [...types];
  const operations = entries.map(([path, type]) => ({
    updateOne: {
      filter: { workspaceId: new mongoose.Types.ObjectId(workspaceId), path },
      update: { $setOnInsert: { type, name: path.slice(path.lastIndexOf("/") + 1) } },
      upsert: true,
    },
  }));
  let upsertedIds: Record<number, unknown>;
  try {
    ({ upsertedIds } = await FSNode.bulkWrite(operations, { ordered: false }));
  } catch (err: any) {
    // Somebody else created one of the paths at the same moment. The others were created.
    if(err?.code !== 11000 || !err.result) throw err;
    ({ upsertedIds } = err.result);
  }

  const created = new Map(Object.entries(upsertedIds).map(([index, id]) => [entries[Number(index)][0], id]));
  const newFiles = files.filter((file) => created.has(file.path));
  if(newFiles.length > 0) {
    await FileContent.insertMany(newFiles.map(({ path, content }) => ({
      nodeId: created.get(path),
      content,
      hash: computeHash(content),
    })));
  }
  return {
    files: newFiles,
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
