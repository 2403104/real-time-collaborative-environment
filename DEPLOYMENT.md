# Running a public server

This guide puts the server on the internet, so that people can work together from anywhere.

| | Virtual server with Docker | Hosting service |
|---|---|---|
| You need | A Linux server and a domain name | An account at a service that runs Docker images, and a MongoDB Atlas database |
| Encryption (`wss://`) | Set up automatically by Caddy | Included |
| Updates and backups | You | Partly the service |
| Good for | Full control | Little work |

For a group of 20 people, 1 CPU and 2 GB of memory are enough with Docker (server and database), or 512 MB for the server alone.

## Option A: virtual server with Docker

### 1. Prepare

- Install [Docker](https://docs.docker.com/engine/install/) on the server.
- Create a DNS record (type A) for your domain, for example `sync.example.com`, that points to the address of the server.
- Open the ports 80 and 443 in the firewall. Port 80 is needed to get the certificate.

### 2. Start

```bash
git clone https://github.com/2403104/real-time-collaborative-environment.git
cd real-time-collaborative-environment
cp .env.example .env
nano .env                       # enter your domain
docker compose up -d --build
```

This starts the sync server, MongoDB and Caddy, which gets a certificate and renews it. All three start again after a crash or a reboot.

### 3. Check

```bash
curl https://sync.example.com/ready
```

It should answer `OK`. If not, `docker compose logs` shows the reason.

The address for the extension is `wss://sync.example.com`.

### Updating

```bash
git pull
docker compose up -d --build
```

The server saves all open files before it stops. Connected people reconnect by themselves, and what they type meanwhile is kept.

### Backups

The database holds all shared files. This writes it to a file:

```bash
docker compose exec -T mongo mongodump --quiet --archive --gzip --db syncdb > "backup-$(date +%F).gz"
```

To run it every night, add it to `crontab -e` and copy the files to another computer. To restore a backup, stop the server first, because it keeps open files in memory:

```bash
docker compose stop server
docker compose exec -T mongo mongorestore --archive --gzip --drop < backup-2026-01-31.gz
docker compose start server
```

## Option B: hosting service

This works with services that run a Dockerfile and support WebSockets, such as Render, Railway or Fly.io. The names of the settings differ a little.

1. **Database.** Create a cluster in [MongoDB Atlas](https://www.mongodb.com/atlas), with a database user of its own and a long random password. Under **Network Access**, allow the addresses of the hosting service. If it has no fixed ones, you have to allow access from anywhere (`0.0.0.0/0`), and the password is the only protection.
2. **Service.** Create a web service from your GitHub repository, with `server` as the root directory and Docker as the runtime.
3. **Environment variables.** Set `MONGO_URI` to the address of the database, including its name `syncdb`. Set `TRUST_PROXY` as described [below](#limits-behind-a-proxy).
4. **Health check.** Use the path `/health`.
5. **One instance.** Set the number of instances to exactly 1 and turn off automatic scaling.
6. **No sleeping.** Free plans often stop a service that is not used. Starting it again can take a minute.
7. **No overlapping deployments.** Some services start the new version while the old one is still running. For that moment, people in the same session could be on different servers. If you can, choose to stop the old version first, or update when nobody is working.

Then open `https://<your service>/ready` in a browser. It should show `OK`. The address for the extension is the same with `wss://` instead of `https://`.

### Limits behind a proxy

The server limits how many connections and new sessions one address can have. Behind a proxy, it has to know how many proxies there are to find the address of the client: `TRUST_PROXY=1` for one.

If you do not know the number, switch these two limits off instead. Otherwise everybody could share one limit:

```
MAX_CONNECTIONS_PER_IP=0
MAX_NEW_SESSIONS_PER_HOUR=0
```

Never set `TRUST_PROXY` higher than the real number, because then clients can pretend to have any address.

## Giving people the extension

Everybody needs the extension and the address of your server.

**With the address built in:** change the default of `sync.serverUrl` in [extension/package.json](extension/package.json) from `ws://localhost:8080` to your address before you package it. Then nobody has to set anything.

```bash
cd extension
npm install
npm run package
```

This creates `sync-extension-1.0.0.vsix`. To share it:

- **As a file:** attach it to a GitHub release. People install it with **Extensions: Install from VSIX** in the Command Palette (`Ctrl+Shift+P`).
- **In the Marketplace:** [create a publisher](https://code.visualstudio.com/api/working-with-extensions/publishing-extension#create-a-publisher), enter its ID as `publisher` in `extension/package.json`, and upload the file on the [management page](https://marketplace.visualstudio.com/manage).

The server and the extension have to use the same protocol. After an update that changes it, people with an old extension get a message asking them to update.

## Before you make it public

- [ ] The database password is new and was never committed. Passwords that were in Git once stay in its history, so change them in the database.
- [ ] The address starts with `wss://`.
- [ ] `/ready` is checked by a monitoring service, so you notice problems before others do.
- [ ] Backups run, and you have restored one once to try it.
- [ ] The limits fit your server. [server/.env.example](server/.env.example) lists them all. Everybody who can reach the server can create sessions.
- [ ] You have told people that their files are stored on your server, and when they are deleted.

## Problems

| | |
|---|---|
| The server stops at once | `MONGO_URI` is wrong, or the database does not allow the address of the server |
| `/ready` shows "No connection to the database" | The database is down. The server connects again by itself |
| No certificate | The DNS record does not point to the server yet, or port 80 is closed |
| People are disconnected every minute | A proxy closes quiet connections. The server sends a ping every 30 seconds, so allow at least 60 |
| "429 Too Many Requests" | A limit for one address was reached, see [Limits behind a proxy](#limits-behind-a-proxy) |
