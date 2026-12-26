import dotenv from "dotenv";
dotenv.config({ quiet: true });

/** A number from the environment. Stops the server if it makes no sense, instead of failing later. */
function number(name: string, fallback: number): number {
  const text = process.env[name]?.trim();
  if(!text) return fallback;
  const value = Number(text);
  if(Number.isFinite(value) && value >= 0) return value;
  console.error(`[Server] ${name} has to be a number, not "${text}"`);
  process.exit(1);
}

const config = {
  server: {
    port: number("PORT", 8080),
    host: process.env.HOST || "0.0.0.0",
    // Paths of a certificate and its key; if both are set the server uses wss:// instead of ws://
    tlsCert: process.env.TLS_CERT || "",
    tlsKey: process.env.TLS_KEY || "",
    /** How many reverse proxies are in front of the server. They tell us the address of the client. */
    trustedProxies: number("TRUST_PROXY", 0),
  },
  mongo: {
    uri: process.env.MONGO_URI || "mongodb://localhost:27017/syncdb",
  },
  engine: {
    path: process.env.ENGINE_PATH || "../../cpp-engine/build/Release/engine.node",
  },
  /** 0 means no limit. */
  limits: {
    connections: number("MAX_CONNECTIONS", 2000),
    // Generous, because everybody in an office or university can have the same address.
    connectionsPerAddress: number("MAX_CONNECTIONS_PER_IP", 200),
    newSessionsPerHour: number("MAX_NEW_SESSIONS_PER_HOUR", 60), // per address
    messagesPerSecond: number("MAX_MESSAGES_PER_SECOND", 300),   // per connection
    usersPerSession: number("MAX_USERS_PER_SESSION", 50),
    filesPerSession: number("MAX_FILES_PER_SESSION", 20_000),
    megabytesPerSession: number("MAX_MB_PER_SESSION", 100),
  },
  /** Sessions nobody has used for this long are deleted. 0: never. */
  sessionDays: number("SESSION_DAYS", 90),
} as const;

export default config;
