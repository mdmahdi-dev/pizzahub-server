const { MongoClient, ServerApiVersion } = require("mongodb");

const uri = process.env.MONGODB_URI;
const dbName = process.env.DB_NAME || "pizzahub";

if (!uri) {
  throw new Error("MONGODB_URI is missing from environment variables.");
}

const client = new MongoClient(uri, {
  serverApi: {
    version: ServerApiVersion.v1,
    strict: true,
    deprecationErrors: true,
  },
});

let database;

const connectDB = async () => {
  try {
    await client.connect();

    await client.db("admin").command({ ping: 1 });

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

module.exports = { connectDB, getDB };