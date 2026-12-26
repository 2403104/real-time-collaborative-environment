import dotenv from "dotenv";
dotenv.config();

const config = {
  server: {
    port: parseInt(process.env.PORT || "8080", 10),
    host: process.env.HOST || "0.0.0.0",
    // Paths of a certificate and its key; if both are set the server uses wss:// instead of ws://
    tlsCert: process.env.TLS_CERT || "",
    tlsKey: process.env.TLS_KEY || "",
  },
  mongo: {
    uri: process.env.MONGO_URI || "mongodb://localhost:27017/syncdb",
  },
  engine: {
    path: process.env.ENGINE_PATH || "../../cpp-engine/build/Release/engine.node",
  },
} as const;

export default config;
