import mongoose from "mongoose";
import config from "../config";

const ATTEMPTS = 6;

/** Hosts often start the database and the server at the same time, so try for a while. */
export async function connectMongo(): Promise<void> {
  mongoose.connection.on("disconnected", () => console.warn("[MongoDB] Disconnected."));
  mongoose.connection.on("reconnected", () => console.log("[MongoDB] Reconnected."));
  mongoose.connection.on("error", (err) => console.error("[MongoDB] Connection error:", err.message));
  for(let attempt = 1; ; attempt++) {
    try {
      await mongoose.connect(config.mongo.uri, { serverSelectionTimeoutMS: 5000, socketTimeoutMS: 45_000 });
      console.log("[MongoDB] Connected.");
      return;
    } catch (err: any) {
      if(attempt === ATTEMPTS) throw new Error(`cannot connect to MongoDB: ${err.message}`);
      console.warn(`[MongoDB] Attempt ${attempt} of ${ATTEMPTS} failed: ${err.message}`);
      await mongoose.disconnect().catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
    }
  }
}

export function isMongoConnected(): boolean {
  return mongoose.connection.readyState === mongoose.ConnectionStates.connected;
}

export async function disconnectMongo(): Promise<void> {
  await mongoose.disconnect();
}
