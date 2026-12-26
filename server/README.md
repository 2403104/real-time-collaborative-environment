# SyncStream server

The WebSocket server of [SyncStream Collab](../README.md).

- [SETUP.md](../SETUP.md): run it on your computer
- [DEPLOYMENT.md](../DEPLOYMENT.md): run it on the internet
- [.env.example](.env.example): all settings

| Address | |
|---|---|
| `/live` | WebSocket for edits, cursors and presence |
| `/sync` | WebSocket for files |
| `/health` | `200` if the process works. For restarting it automatically |
| `/ready` | `200` if the database is connected too, otherwise `503`. For monitoring |

| Folder | |
|---|---|
| `src/handlers` | One function per kind of message |
| `src/session` | People, open files, limits and cleaning up |
| `src/ot` | Merging of edits |
| `src/db` | MongoDB |
| `cpp-engine` | Text of the open files (C++) |
