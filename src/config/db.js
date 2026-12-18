const { MongoClient, ServerApiVersion } = require("mongodb");

const DEFAULT_DB_NAME = "pizzahub";
const DEFAULT_PING_TIMEOUT_MS = 2000;

let client;
let database;

const getDbName = () => process.env.DB_NAME || DEFAULT_DB_NAME;

const createClient = () => {
  const uri = process.env.MONGODB_URI;

  if (!uri) {
    throw new Error("MONGODB_URI is missing from environment variables.");
  }

  return new MongoClient(uri, {
    serverApi: {
      version: ServerApiVersion.v1,
      strict: true,
      deprecationErrors: true,
    },
  });
};

const connectDB = async () => {
  try {
    if (!client) {
      client = createClient();
    }

    await client.connect();

    await client.db("admin").command({ ping: 1 });

    const dbName = getDbName();
    database = client.db(dbName);

    console.log(`MongoDB connected successfully: ${dbName}`);

    return database;
  } catch (error) {
    console.error("MongoDB connection failed:", error.message);
    throw error;
  }
};

const getDB = () => {
  if (!database) {
    throw new Error("Database is not connected.");
  }

  return database;
};

/**
 * Checks the already-connected database with a bounded ping. Returns false on
 * failure or timeout so callers can return a safe status without exposing
 * database errors or connection details.
 */
const pingDatabase = async (
  timeoutMs = DEFAULT_PING_TIMEOUT_MS
) => {
  if (!database) {
    return false;
  }

  const effectiveTimeout =
    Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : DEFAULT_PING_TIMEOUT_MS;

  let timer;

  try {
    await Promise.race([
      database.command({ ping: 1 }),
      new Promise((resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error("Database ping timed out."));
        }, effectiveTimeout);
      }),
    ]);

    return true;
  } catch {
    return false;
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
};

module.exports = {
  connectDB,
  getDB,
  pingDatabase,
  DEFAULT_PING_TIMEOUT_MS,
};