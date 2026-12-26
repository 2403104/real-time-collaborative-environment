# SyncStream Collab

Edit the same project together in VS Code, in real time. One person starts a session and shares its key; everybody who joins gets the files and sees every change as it is typed.

## What it does

- **Live editing.** Edits made at the same time are merged, so everybody ends up with the same text. This includes completions, snippets, multiple cursors, emoji, and files with LF and CRLF line breaks.
- **Cursors.** You see where the others are, in their own colour and with their name.
- **Undo for your own edits.** `Ctrl+Z` never removes what somebody else typed.
- **Whole projects.** Existing files are shared when you start a session. Creating, deleting, renaming and moving files and folders is synced too.
- **Changes made in a terminal.** `sed`, `mv`, `rm`, `git checkout` and other programs are synced as well. See [README-CLI.md](README-CLI.md).
- **Bad connections.** You can keep typing while offline. Your edits are merged when the connection is back.
- **Nothing gets lost.** If joining a session would replace one of your files, your version is moved to `.sync-backup` first.

## Getting started

[SETUP.md](SETUP.md) explains how to build and start the server and how to install the extension. After that:

1. Open a folder and run **Sync: New Session** (`Ctrl+Shift+P`). Copy the session key.
2. In another window, or on another computer, open an empty folder, run **Sync: Join Existing Session** and paste the key.

Pop-ups show the progress of a transfer, for example `45% (9 / 20 files)`, and tell you when you are connected or disconnected. While the connection is lost, they count down to the next attempt; the time between attempts doubles from 1 to 30 seconds.

The status bar shows who is there, for example `4 | ✎ 1 | 👁 2`: four people connected, one editing and two viewing the file you have open. Click it for the list of names; select a person to go to their cursor.

| Command | |
|---|---|
| Sync: New Session | Share the open folder |
| Sync: Join Existing Session | Join with a session key |
| Sync: Leave Session | Stop syncing; the files stay on your computer |
| Sync: Copy Session Key | |
| Sync: Show People | Everybody in the session and the file they have open |

| Setting | Default | |
|---|---|---|
| `sync.serverUrl` | `ws://localhost:8080` | Address of the server |
| `sync.username` | your user account | Name the others see. If two people use the same name, the second one becomes `name (2)` |

## Good to know

- **The session key gives full access to the shared files.** Share it only with people you trust.
- These are never shared: `.git`, `.vscode`, `.env` files, `node_modules`, build folders (`dist`, `out`, `build`), files excluded by `.gitignore`, binary files and files over 2 MB.
- While VS Code is closed nothing is watched. When you join again, new and changed files are shared, but files you deleted meanwhile come back.
- **Edit > Undo** in the menu is VS Code's own undo, which also undoes edits of others. Use `Ctrl+Z`.

## How it works

```
extension/   VS Code extension (TypeScript)
server/      WebSocket server (TypeScript), stores sessions in MongoDB
  cpp-engine/  text of the open files as a piece table (C++, Node addon)
  test/        tests
```

- Every window has two connections to the server. `/live` carries edits, cursors and who is online: small messages without any waiting. `/sync` carries everything about files on disk: joining, uploading, saved contents, creating, renaming and deleting. It is compressed, sends in parts and waits for slow receivers, so a large transfer does not hold up typing.
- The two can overtake each other. File contents therefore have a version and older ones are ignored, changes to the file tree are numbered and repeated until the server confirms them, and opening a file waits for a rename that is still on its way.
- Every edit is an operation such as `[5, "abc", -2, 10]`: keep 5 characters, insert `abc`, delete 2, keep 10. The server puts all edits of a file in one order and numbers them. An edit based on an older revision is adjusted to those made since (operational transformation), by the server and in the same way by the extension.
- Positions count UTF-16 units, like VS Code, and every line break as one character.
- A client sends one edit at a time and collects further ones until it is confirmed.
- To notice changes made in a terminal, the extension compares the folder with how it looked before. The server merges a changed file with what others have typed meanwhile. [README-CLI.md](README-CLI.md) has the details.
- The server saves a file 3 seconds after the last edit, when nobody has it open anymore, and when it shuts down.

`textOperation.ts` and the path rules exist in both the server and the extension and have to stay the same. A test checks this.

## Tests

```bash
cd server
npm test
```

They compare the C++ engine with plain strings and simulate users who type at the same time, lose the connection and undo, using the real code of the server and the extension.

- `SEEDS=5000 npm test` runs more random cases (default 300).
- `TEST_MONGO_URI=mongodb://localhost:27017/synctest npm test` also starts the server and tests it over WebSockets. Use a separate database.
