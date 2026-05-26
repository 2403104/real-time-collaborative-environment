import * as vscode from "vscode";
import { getRelativePath, resolveAbsolutePath } from "../utils/pathUtils";
import { send } from "../socket/connection";
import { sign } from "crypto";

export let expectedRemoteEdits = new Map<string, number> ();

//  Register Handlers
function normalizePath(filePath: string) : string {
  let p = filePath.replace(/\\/g, "/");
  if(p.startsWith("/")) p = p.substring(1);
  return p;
}

function normalizeText(text: string) : string {
  return text.replace(/\r\n/g, "\n");
}

export function registerEditHandlers(context: vscode.ExtensionContext): void {
  const onFileEdit = vscode.workspace.onDidChangeTextDocument((event) => {
    if (event.document.uri.scheme !== "file") return;
    const rawRelativePath = getRelativePath(event.document.uri);
    if (!rawRelativePath) return;
    const relativePath = normalizePath(rawRelativePath);
    for (const change of event.contentChanges) {
      const offset = change.rangeOffset; 
      const length = change.rangeLength;
      const text = normalizeText(change.text); 
      
      const signature = `${relativePath}:${offset}:${length}:${text}`;

      const count = expectedRemoteEdits.get(signature) || 0;
      if (count > 0) {
        if (count > 1) expectedRemoteEdits.set(signature, count - 1);
        else expectedRemoteEdits.delete(signature);
        continue; 
      }
      send({
        type: "FILE_EDIT",
        filePath: relativePath,
        offset: offset,
        length: length,
        text: text 
      });
    }
  });
  context.subscriptions.push(onFileEdit);
}



// Process incoming file edit request

async function applyEditWithRetry(edit: vscode.WorkspaceEdit, retries = 3) : Promise<boolean> {
  for(let retry = 0; retry < retries; retry++) {
    const success = await vscode.workspace.applyEdit(edit);
    if(success) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));  
  }
  return false;
}

const POOL_SIZE =  4;
let isProcessingQueue = false;
const fileQueues = new Map<string, (() => Promise<void>)[]>();
const activeFiles = new Set<string>();

// Scheduler
function scheduleNext(): void {
  if(activeFiles.size >=  POOL_SIZE) return;
  for(const [filePath, queue] of fileQueues) {
    if(activeFiles.has(filePath)) continue;
    if(queue.length === 0) {
      activeFiles.delete(filePath);
      continue;
    }
    activeFiles.add(filePath);
    drainFileQueue(filePath).catch((err) => {
      console.error(`[Sync] Failed to drain file queue: ${err.message}`);
    });
    if(activeFiles.size >= POOL_SIZE) break;
  }
};

async function drainFileQueue(filePath: string) : Promise<void> {
  const queue = fileQueues.get(filePath);
  if(!queue) {
    activeFiles.delete(filePath);
    return;
  }
  isProcessingQueue = true;
  while(queue.length > 0) {
    const task = queue.shift();
    if(task) {
      await task();
    }
  }
  isProcessingQueue = false;

  fileQueues.delete(filePath);
  activeFiles.delete(filePath);
  scheduleNext();
}

// const incomingEditQueue : (() => Promise<void>)[] = [];

// async function processEditQueue() {
//   if(isProcessingQueue) return;
//   isProcessingQueue = true;
//   while(incomingEditQueue.length > 0) {
//     const task = incomingEditQueue.shift();
//     if(task) {
//       await task(); 
//     }
//   }
//   isProcessingQueue = false;
// }


export async function handleIncomingFileEdit(message: {
  filePath: string,
  offset: number,
  length: number,
  text: string
}) : Promise<void> {
  const {filePath} = message;
  if(!fileQueues.has(filePath)) {
    fileQueues.set(filePath, []);
  }
  fileQueues.get(filePath)!.push(async () => {
    const { offset, length, text } = message;
    const absolutePath = resolveAbsolutePath(filePath);
    if (!absolutePath) return;
    const uri = vscode.Uri.file(absolutePath);
    let signature = "";
    try {
      const document = await vscode.workspace.openTextDocument(uri);
      const startPosition = document.positionAt(offset);
      const endPosition = document.positionAt(offset + length);
      const range = new vscode.Range(startPosition, endPosition);

      const normalizedText = normalizeText(text);
      signature = `${filePath}:${offset}:${length}:${normalizedText}`;

      const edit = new vscode.WorkspaceEdit();
      edit.replace(uri, range, normalizedText);

      expectedRemoteEdits.set(signature, (expectedRemoteEdits.get(signature) || 0) + 1);
      const success = await applyEditWithRetry(edit);
      // if(success) {
      //   await document.save();
      // }
    } catch (err: any) {
      console.error(`[Sync] Failed to apply remote edit: ${err.message}`);
    } finally {
      if (signature) {
        setTimeout(() => {
          const count = expectedRemoteEdits.get(signature) || 0;
          if (count > 1) expectedRemoteEdits.set(signature, count - 1);
          else expectedRemoteEdits.delete(signature);
        }, 2500);
      }
    }
  });
  scheduleNext();
  // incomingEditQueue.push(async () => {
  //   const {filePath, offset, length, text} = message;
  //   const absolutePath = resolveAbsolutePath(filePath);
  //   if(!absolutePath) return;
  //   const uri = vscode.Uri.file(absolutePath);
  //   let signature = "";
  //   try {
  //     const document = await vscode.workspace.openTextDocument(uri);
  //     const startPosition = document.positionAt(offset);
  //     const endPosition = document.positionAt(offset + length);
  //     const range = new vscode.Range(startPosition, endPosition);
      
  //     const  normalizedText = normalizeText(text);
  //     signature = `${filePath}:${offset}:${length}:${normalizedText}`; // Unique signature
      
  //     const edit = new vscode.WorkspaceEdit();
  //     edit.replace(uri, range, normalizedText);
      
  //     expectedRemoteEdits.set(signature, (expectedRemoteEdits.get(signature) || 0) + 1);
      
  //     const success = await applyEditWithRetry(edit);
  //     // if(success) {
  //     //   await document.save();
  //     // }
  //   } catch (err: any) {
  //     console.error(`[Sync] Failed to apply remote edit: ${err.message}`);
  //   } finally {
  //     if(signature) {
  //       setTimeout(() => {
  //         const count = expectedRemoteEdits.get(signature) || 0;
  //         if(count > 1) expectedRemoteEdits.set(signature, count - 1);
  //         else expectedRemoteEdits.delete(signature);          
  //       }, 2500);
  //     }
  //   }
  // });
  // processEditQueue();
}
