# SyncStream Collab

Edit the same project together in VS Code, in real time. One person starts a session and shares its key. Everybody who joins gets the files and sees every change as it is typed.

## Features

- **Live editing** that merges edits made at the same time
- **Live cursors** with names and colours
- **Undo for your own edits only**
- **Whole projects:** files and folders you create, rename or delete are synced
- **Terminal changes** by commands such as `sed`, `mv` or `git checkout` are synced too
- **Works through bad connections:** keep typing while offline, and your edits are merged later

## Getting started

The extension connects to a public SyncStream server, so there is nothing to set up. If nobody has used it for a while, the first connection can take about a minute. To use another server, enter its address in the setting `sync.serverUrl`. You can also [run your own](https://github.com/2403104/real-time-collaborative-environment/blob/main/DEPLOYMENT.md).

**Start a session**

1. Open your project folder.
2. Click **Collaborate** in the status bar, or press `Ctrl+Shift+P` (`Cmd+Shift+P` on macOS), and choose **New Session**.
3. Copy the session key and send it to the people you want to work with.

**Join a session**

1. Open an **empty** folder.
2. Click **Collaborate**, choose **Join Existing Session** and paste the key.

If the folder is not empty, you are asked first. Files that differ from the session are moved to `.sync-backup`.

After reloading the window or opening the folder again, the session continues by itself until you choose **Sync: Leave Session**.

## Who is there

The status bar shows, for example, `4 | ✎ 1 | 👁 2`: four people connected, one editing and two viewing the file you have open. Click it for the list of names, and select a person to go to their cursor.

## Commands

| Command | |
|---|---|
| Sync: New Session | Share the open folder |
| Sync: Join Existing Session | Join with a session key |
| Sync: Leave Session | Stop syncing. The files stay on your computer |
| Sync: Copy Session Key | |
| Sync: Show People | Everybody in the session and the file they have open |
| Sync: Undo / Redo My Last Edit | `Ctrl+Z` / `Ctrl+Y` in shared files |

Only for the person who started the session, on the computer where they started it:

| Command | |
|---|---|
| Sync: Change Session Key | The old key stops working. People who are connected stay in |
| Sync: Remove Person | Disconnects them and changes the key |
| Sync: Delete Session for Everybody | Deletes the files from the server, not from your computers |

If the key is changed while somebody is offline, they need the new one to come back.

## Settings

| Setting | Default | |
|---|---|---|
| `sync.serverUrl` | `wss://syncstream-o7do.onrender.com` | Address of the server. Use `wss://` over the internet |
| `sync.username` | your user account | Name the others see |

## Security

- **The session key gives full access to the shared files.** Share it only with people you trust, and read what others write before you run it.
- Files are stored on the server, and whoever runs it can read them.
- These are never shared: `.git`, `.vscode`, `.env` files, common private key files, `node_modules`, build folders (`dist`, `out`, `build`), everything excluded by `.gitignore`, binary files, and files over 2 MB.
- There is no version history. Keep using Git.

## Good to know

- While VS Code is closed nothing is watched. When you come back, new and changed files are shared, but files you deleted meanwhile are restored.
- **Edit > Undo** in the menu is VS Code's own undo, which also undoes edits of others. Use `Ctrl+Z`.
- On Windows and macOS, `A.txt` and `a.txt` are the same file. If a session contains both, one is left out there, with a message.

## Problems

| | |
|---|---|
| No **Collaborate** in the status bar | Open a folder and trust it: **Workspaces: Manage Workspace Trust** |
| "Cannot reach the server" | Check `sync.serverUrl` and whether the server is running |
| "The server needs a newer version" | Update the extension, then run **Developer: Reload Window** |
| A file is not shared | Check `git check-ignore -v <file>` and the list above |

Please report other problems in the [issue tracker](https://github.com/2403104/real-time-collaborative-environment/issues).

## License

[MIT](https://github.com/2403104/real-time-collaborative-environment/blob/main/LICENSE)
