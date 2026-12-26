# Setup

How to build and run everything on your own computer. For a server on the internet, see [DEPLOYMENT.md](DEPLOYMENT.md).

You need:

- Node.js 20.19 or newer
- VS Code
- a MongoDB database, for example a free one from MongoDB Atlas
- a C++ compiler, `make` and Python 3 (to build the engine)

## 1. Install the server

```bash
cd server
npm install
npm run build:engine
```

Run `npm run build:engine` again after every change in `server/cpp-engine/src`.

## 2. Configure it

Copy the example and enter the address of your database as `MONGO_URI`:

```bash
cp .env.example .env
```

**Never put the real password in a file that is committed.** Git ignores `.env`.

## 3. Start it

```bash
npm run dev
```

You should see:

```
[MongoDB] Connected.
[Server] Listening on port 8080
[Server] Live WS endpoint: ws://localhost:8080/live
[Server] Sync WS endpoint: ws://localhost:8080/sync
```

If MongoDB cannot connect, check in Atlas under **Network Access** that your IP address is allowed.

## 4. Install the extension

```bash
cd extension
npm install
npm run package
code --install-extension syncstream-collab-1.0.0.vsix --force
```

To use the server on your computer instead of the public one, set `sync.serverUrl` to `ws://localhost:8080` in the VS Code settings.

Then run **Developer: Reload Window** (`Ctrl+Shift+P`) in every open VS Code window.

The extension does not run in Restricted Mode. If the Sync commands are missing, run **Workspaces: Manage Workspace Trust** and trust the folder.

## 5. Try it on one computer

1. Open a project folder and run **Sync: New Session**. Copy the session key from the message, or later with **Sync: Copy Session Key**.
2. Open an empty folder in a second window (**File > New Window**), run **Sync: Join Existing Session** and paste the key.
3. Open the same file in both windows and type.

Every window is a user of its own, so you can open as many as you like.

## Using several computers

**In the same network:** find the IP address of the computer with the server (`hostname -I` on Linux) and allow port 8080 in its firewall. On the other computers, set `sync.serverUrl` in the VS Code settings to `ws://<ip address>:8080`.

**Over the internet:** see [DEPLOYMENT.md](DEPLOYMENT.md).

## Updating

The server and all extensions need the same version. After an update, repeat steps 1, 3 and 4.
