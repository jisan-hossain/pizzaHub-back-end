import { MongoClient } from "mongodb";

/**
 * Single reusable MongoDB client for the whole Express process.
 *
 * The connection promise is cached so concurrent requests and Better Auth
 * share the same topology. The client is never closed per-request; the driver
 * handles reconnection internally. If the initial connection attempt fails the
 * cached promise is cleared so a later request can retry safely.
 */

let client = null;
let connectPromise = null;
let isConnected = false;

function resolveUri() {
  if (process.env.MONGODB_URI) return process.env.MONGODB_URI;
  if (process.env.MONGODB_CONNECTION_URI) return process.env.MONGODB_CONNECTION_URI;

  // Legacy fallback for deployments that only provide DB_USER / DB_PASS.
  if (process.env.DB_USER && process.env.DB_PASS) {
    const user = process.env.DB_USER;
    const pass = encodeURIComponent(process.env.DB_PASS);
    return `mongodb+srv://${user}:${pass}@cluster0.k4uzpdp.mongodb.net/pizzaHub?retryWrites=true&w=majority`;
  }

  throw new Error("MongoDB connection string is not configured (MONGODB_URI).");
}

function resolveDbName() {
  if (process.env.MONGODB_DB_NAME) return process.env.MONGODB_DB_NAME;

  try {
    const uri = resolveUri();
    const parsed = new URL(uri);
    const pathName = parsed.pathname.replace(/^\//, "").split("/")[0];
    if (pathName) return decodeURIComponent(pathName);
  } catch {
    // Fall through to default below.
  }

  return "pizzaHub";
}

export function getMongoClient() {
  if (!client) {
    client = new MongoClient(resolveUri(), {
      serverApi: {
        version: "1",
        strict: true,
        deprecationErrors: true,
      },
    });
  }
  return client;
}

/** Synchronous Db handle (used by Better Auth during module initialisation). */
export function getDbSync() {
  return getMongoClient().db(resolveDbName());
}

/** Ensure the singleton client is connected, then return its Db handle. */
export async function connectDB() {
  if (isConnected) return getDbSync();

  if (!connectPromise) {
    connectPromise = getMongoClient()
      .connect()
      .then(async () => {
        const db = getDbSync();
        try {
          const { ensureIndexes } = await import("./indexes.js");
          await ensureIndexes(db);
        } catch (indexError) {
          console.warn("MongoDB index setup warning:", indexError.message);
        }
        isConnected = true;
        console.log("MongoDB connected successfully");
        return db;
      })
      .catch((error) => {
        // Allow a future request/startup attempt to retry without creating a new client.
        connectPromise = null;
        isConnected = false;
        throw error;
      });
  }

  return connectPromise;
}

export async function getDb() {
  await connectDB();
  return getDbSync();
}

export function isDbConnected() {
  return isConnected;
}

/** Only intended for tests and graceful shutdown scripts, never per request. */
export async function closeDB() {
  if (client) {
    await client.close();
  }
  client = null;
  connectPromise = null;
  isConnected = false;
}
