const { test } = require("node:test");
const assert = require("node:assert/strict");

process.env.MONGODB_URI = "mongodb://localhost:27017/fake-health-test";
process.env.DB_NAME = "pizzahub_health_test";

const mongoState = {
  healthCommand: async () => ({ ok: 1 }),
};

class FakeMongoClient {
  constructor(uri, options) {
    this.uri = uri;
    this.options = options;
  }

  async connect() {}

  db(name) {
    return {
      name,
      command: async (command) => {
        if (name === "admin") {
          return { ok: 1 };
        }

        return mongoState.healthCommand(command);
      },
    };
  }
}

const mongodbPath = require.resolve("mongodb");

require.cache[mongodbPath] = {
  id: mongodbPath,
  filename: mongodbPath,
  loaded: true,
  exports: {
    MongoClient: FakeMongoClient,
    ServerApiVersion: { v1: "1" },
  },
};

test("pingDatabase reports disconnected, successful, failed, and timed-out pings", async () => {
  const originalLog = console.log;
  const originalError = console.error;

  console.log = () => {};
  console.error = () => {};

  try {
    const { connectDB, pingDatabase } = require("../src/config/db");

    assert.equal(await pingDatabase(20), false);

    const database = await connectDB();

    assert.equal(database.name, "pizzahub_health_test");

    mongoState.healthCommand = async () => ({ ok: 1 });
    assert.equal(await pingDatabase(100), true);

    mongoState.healthCommand = async () => {
      throw new Error("connection failed");
    };
    assert.equal(await pingDatabase(100), false);

    mongoState.healthCommand = () => new Promise(() => {});
    const startedAt = Date.now();
    const timedOutResult = await pingDatabase(25);
    const elapsed = Date.now() - startedAt;

    assert.equal(timedOutResult, false);
    assert.equal(elapsed >= 15, true);
    assert.equal(elapsed < 1000, true);
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
});
