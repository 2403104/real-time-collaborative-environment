<p align="center">
  <img src="extension/images/icon.png" width="128" alt="SyncStream Collab logo">
</p>

<h1 align="center">SyncStream Collab</h1>

<p align="center">
  Edit the same project together in VS Code, in real time, on a server you run yourself.
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="DEPLOYMENT.md">Deployment</a> ·
  <a href="#security-and-privacy">Security</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="extension/CHANGELOG.md">Changelog</a>
</p>

One person starts a session and shares its key. Everybody who joins gets the whole project and sees every change as it is typed.

## Features

- **Live editing.** Edits made at the same time are merged, so everybody ends up with the same text. This includes completions, snippets, multiple cursors, emoji, and files with LF and CRLF line breaks.
- **Live cursors.** You see where the others are, in their own colour and with their name.
- **Undo for your own edits.** `Ctrl+Z` never removes what somebody else typed.
- **Whole projects.** Creating, deleting, renaming and moving files and folders is synced, not only the file you have open.
- **Changes made in a terminal.** `sed`, `mv`, `rm`, `git checkout` and other programs are synced as well. See [README-CLI.md](README-CLI.md).
- **Made for bad connections.** You can keep typing while offline. Your edits are merged when the connection is back.
- **Nothing is overwritten silently.** If a session would replace one of your files, your version is moved to `.sync-backup` first.
- **Control for the owner.** Whoever starts a session can change its key, remove people and delete the session.

## Quick start

To try it on one computer you need the server and the extension. [SETUP.md](SETUP.md) shows how to install both.

1. Open a project folder in VS Code, press `Ctrl+Shift+P` (`Cmd+Shift+P` on macOS) and run **Sync: New Session**. Copy the session key.
2. Open an **empty** folder in another window, run **Sync: Join Existing Session** and paste the key.
3. Open the same file in both windows and type.

To use it with people anywhere, put the server on the internet. [DEPLOYMENT.md](DEPLOYMENT.md) describes two ways: a virtual server with Docker, or a hosting service.

[extension/README.md](extension/README.md) lists all commands and settings.

## Security and privacy

- **The session key gives full access to the shared files.** Share it only with people you trust. They can change and delete files in your folder, so treat what they write like any code from others: read it before you run it.
- **Use `wss://` over the internet.** With `ws://`, the key and all files travel unencrypted.
- **Files are stored on the server**, unencrypted in its database. Whoever runs the server can read them.
- **Some files are never shared:** `.git`, `.vscode`, `.env` files, common private key files, `node_modules`, build folders, everything excluded by `.gitignore`, binary files, and files over 2 MB. Do not rely on this for secrets in other files.
- **Sessions are deleted** when the owner deletes them, or after nobody has used them for 90 days (`SESSION_DAYS`).
- **There is no version history.** Keep using Git.
- There is no read-only access. Everybody in a session can edit.

## Limits

These are the defaults. The person running the server can change those marked with *.

| | |
|---|---|
| People per session * | 50 |
| Files per session * | 20,000 |
| Size of a session * | 100 MB |
| Size of a file | 2 MB |

One server process handles all sessions. Do not run several copies of the server on the same database, because each keeps the open files in its own memory.

## How it works

```
extension/     VS Code extension (TypeScript)
server/        WebSocket server (TypeScript), stores sessions in MongoDB
  cpp-engine/  text of the open files as a piece table (C++, Node addon)
  test/        tests
```

**Two connections.** Every window has two connections to the server:

| | Carries | How |
|---|---|---|
| `/live` | Edits, cursors, who is online | Small messages, sent immediately |
| `/sync` | Joining, uploads, saved contents, creating, renaming and deleting | Compressed, in parts, waits for slow receivers |

A large transfer therefore does not hold up typing. The two can overtake each other, so file contents have a version and older ones are ignored. Changes to files and folders are numbered and repeated until the server confirms them.

**Merging edits.** An edit is an operation such as `[5, "abc", -2, 10]`: keep 5 characters, insert `abc`, delete 2, keep 10. The server puts all edits of a file in one order. An edit based on an older state is adjusted to those made since (operational transformation), by the server and in the same way by the extension. A client sends one edit at a time and collects further ones until it is confirmed.

**Changes on disk.** The extension compares the folder with how it looked before, and the server merges a changed file with what others have typed. [README-CLI.md](README-CLI.md) has the details.

**Saving.** The server saves a file to the database 3 seconds after the last edit, and at least every 5 seconds while people keep typing. It also saves everything when it is stopped.

## Development

[SETUP.md](SETUP.md) explains how to build everything. To run the tests:

```bash
cd server
npm test
```

They compare the C++ engine with plain strings, and simulate people who type at the same time, lose the connection and undo, using the real code of the server and the extension.

- `SEEDS=5000 npm test` runs more random cases (default 300).
- `TEST_MONGO_URI=mongodb://localhost:27017/synctest npm test` also starts the server and tests it over WebSockets. Use a separate database.

`textOperation.ts` and the rules for paths exist in both the server and the extension and have to stay the same. A test checks this. When messages between the two change, increase `PROTOCOL_VERSION` in both.
