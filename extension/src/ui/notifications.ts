// Pop-ups about the connection, transfers and what others have deleted.
import * as vscode from "vscode";

const CONNECTING_DELAY = 500; // ms, no pop-up if it is faster
const MIN_PROGRESS_TIME = 1500; // ms, otherwise nobody could read it for a small folder
const DELETED_DELAY = 1000;   // ms, collects what is deleted together

export function showInfo(message: string): void {
  vscode.window.showInformationMessage(`Sync: ${message}`);
}

// -- PROGRESS --

interface Progress {
  /** Without `percent` the bar only shows that something is going on. */
  report(message: string, percent?: number): void;
  close(): void;
}

/** A notification that stays until it is closed. */
function showProgress(title: string): Progress {
  let reporter: vscode.Progress<{ message?: string; increment?: number }> | null = null;
  let current: { message: string; percent: number } | null = null;
  let shownPercent = 0;
  let close = () => {};
  const closed = new Promise<void>((resolve) => { close = resolve; });
  const update = () => {
    if(!reporter || !current) return;
    reporter.report({ message: current.message, increment: current.percent - shownPercent });
    shownPercent = current.percent;
  };
  vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Sync: ${title}` }, (progress) => {
    reporter = progress;
    update(); // VS Code calls this a bit later
    return closed;
  });
  return {
    report: (message, percent = 0) => {
      current = { message, percent };
      update();
    },
    close,
  };
}

/** Shows how many of `total` files are done, for example "45% (9 / 20 files)". */
export function showFileProgress(title: string, total: number): { add(count: number): void; close(): void } {
  const progress = showProgress(title);
  const start = Date.now();
  let done = 0;
  const report = () => {
    const percent = total > 0 ? Math.floor((done / total) * 100) : 100;
    progress.report(`${percent}% (${done} / ${total} files)`, percent);
  };
  report();
  return {
    add: (count) => {
      done = Math.min(total, done + count);
      report();
    },
    close: () => { setTimeout(progress.close, start + MIN_PROGRESS_TIME - Date.now()); },
  };
}

// -- CONNECTION --

let connecting: { close(): void } | null = null;
const retries = new Map<string, { progress: Progress; timer?: NodeJS.Timeout }>(); // by title

export function showConnecting(url: string): void {
  hideConnecting();
  let progress: Progress | null = null;
  const timer = setTimeout(() => {
    progress = showProgress("Connecting");
    progress.report(url);
  }, CONNECTING_DELAY);
  connecting = {
    close: () => {
      clearTimeout(timer);
      progress?.close();
    },
  };
}

export function hideConnecting(): void {
  connecting?.close();
  connecting = null;
}

/** Counts down to the next attempt to connect. The same pop-up is used until hideRetry(). */
export function showRetry(title: string, attempt: string, delay: number): void {
  const retry = retries.get(title) ?? { progress: showProgress(title) };
  retries.set(title, retry);
  clearInterval(retry.timer);
  const end = Date.now() + delay;
  const report = () => {
    const seconds = Math.round((end - Date.now()) / 1000); // timers are not exact
    if(seconds <= 0) clearInterval(retry.timer);
    retry.progress.report(seconds > 0 ? `Retry ${attempt} in ${seconds} s` : `Retry ${attempt}: connecting...`);
  };
  retry.timer = setInterval(report, 1000);
  report();
}

/** Returns whether it was shown. */
export function hideRetry(title: string): boolean {
  const retry = retries.get(title);
  if(!retry) return false;
  clearInterval(retry.timer);
  retry.progress.close();
  return retries.delete(title);
}

// -- DELETED BY OTHERS --

const deleted = new Map<string, string[]>(); // by username

/** One pop-up for everything somebody deletes at once. */
export function notifyDeleted(username: string, path: string): void {
  const paths = deleted.get(username);
  if(paths) {
    paths.push(path);
    return;
  }
  deleted.set(username, [path]);
  setTimeout(() => {
    const all = deleted.get(username) ?? [];
    deleted.delete(username);
    const more = all.length > 3 ? ` and ${all.length - 3} more` : "";
    vscode.window.showWarningMessage(`Sync: ${username} deleted ${all.slice(0, 3).join(", ")}${more}`);
  }, DELETED_DELAY);
}
