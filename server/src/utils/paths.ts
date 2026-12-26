// KEEP IN SYNC with extension/src/utils/sharedPaths.ts

// Never shared. Besides being useless for others, some of these are dangerous to accept from
// other people: VS Code and Git run commands configured in .vscode and .git.
const IGNORED = new Set([
  ".git", ".vscode", ".sync.json", ".sync-backup", ".gitignore", ".vscodeignore",
  "node_modules", "dist", "out", "build", ".next", ".nuxt", ".cache",
  "__pycache__", ".venv", "venv",
  ".ds_store", "thumbs.db",
  // Often contain passwords and keys.
  ".ssh", ".aws", ".netrc", ".npmrc", "id_rsa", "id_ecdsa", "id_ed25519",
]);

/** Largest file that is shared, in characters. */
export const MAX_FILE_LENGTH = 2 * 1024 * 1024;

/**
 * True if `value` is a relative path with "/" separators that stays inside the workspace and
 * is not on the ignore list. Everything received over the network has to pass this check.
 */
export function isSharedPath(value: unknown): value is string {
  if(typeof value !== "string" || value === "" || value.length > 1000) return false;
  // Backslashes, drive letters and NTFS streams would mean something else on Windows.
  if(/[\\:\u0000-\u001f]/.test(value)) return false;
  return value.split("/").every((part) => {
    // Covers "", "." and ".." as well as "name." and "name ", which Windows treats as "name".
    if(part === "" || part.endsWith(".") || part.endsWith(" ")) return false;
    if(Buffer.byteLength(part) > 255) return false; // no system can store it
    const name = part.toLowerCase();
    return !IGNORED.has(name) && name !== ".env" && !name.startsWith(".env.") && !name.endsWith(".pem");
  });
}

export function parentPath(path: string): string {
  return path.slice(0, Math.max(0, path.lastIndexOf("/")));
}

/** True for the path itself and everything below it. */
export function isInside(path: string, folder: string): boolean {
  return path === folder || path.startsWith(folder + "/");
}
