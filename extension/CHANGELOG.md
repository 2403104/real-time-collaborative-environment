# Changelog

## 1.0.0

The server and the extension have to be updated together.

- The owner of a session can change its key, remove people and delete the session.
- A session continues by itself after reloading the window.
- **Collaborate** in the status bar starts or joins a session.
- Changes made in a terminal are noticed faster when the system reports no file events.
- The session key is no longer part of the address of a connection, where it could end up in log files.
- The server saves while people keep typing, limits how much a single client can use, deletes unused sessions, and stops without losing edits.
- Names that Windows does not allow, and names that differ only in upper and lower case, are left out where they are not possible instead of causing errors.
- Common private key files are never shared.
- A Docker setup for running a public server.

## 0.3

- Changes made in a terminal or by other programs are synced.
- Pop-ups show the progress of transfers and the state of the connection.

## 0.2

- Live cursors, undo for your own edits, and syncing of whole folders.
- Separate connections for typing and for files.
