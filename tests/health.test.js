const { test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

process.env.BETTER_AUTH_URL =
  process.env.BETTER_AUTH_URL || "http://localhost:3001";

const collectionsPath = require.resolve("../src/config/collections");

require.cache[collectionsPath] = {
  id: collectionsPath,
  filename: collectionsPath,
  loaded: true,
  exports: {
    getCollections: () => ({
      users: {},
      menuItems: {},
      orders: {},
      transactions: {},
    }),
  },
};

const dbState = {
  calls: [],
  ping: async () => true,
};

const dbPath = require.resolve("../src/config/db");

require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: {
    pingDatabase: (...args) => {
      dbState.calls.push(args);
      return dbState.ping(...args);
    },
  },
};

const josePath = require.resolve("jose");

require.cache[josePath] = {
  id: josePath,
  filename: josePath,
  loaded: true,
  exports: {
    createRemoteJWKSet: () => ({}),
    jwtVerify: async () => {
      throw new Error("Not used by health tests.");
    },
  },
};

const app = require("../src/app");

const simulateRequest = ({
  method = "GET",
  url = "/",
  headers = {},
  ip = "127.0.0.1",
  body = null,
}) =>
  new Promise((resolve, reject) => {
    const req = new http.IncomingMessage({ remoteAddress: ip });

    req.method = method;
    req.url = url;
    req.headers = { host: "localhost", ...headers };
    req.httpVersion = "1.1";
    req.httpVersionMajor = 1;
    req.httpVersionMinor = 1;

    if (body !== null && body !== undefined) {
      const payload = Buffer.isBuffer(body)
        ? body
        : Buffer.from(
            typeof body === "string" ? body : JSON.stringify(body)
          );

      req.headers["content-length"] = String(payload.length);

      if (!req.headers["content-type"]) {
        req.headers["content-type"] = "application/json";
      }

      req.push(payload);
    }

    req.push(null);

    const res = new http.ServerResponse(req);
    let responseBody = "";
    let settled = false;

    const finish = () => {
      if (settled) {
        return;
      }

      settled = true;

      const text = responseBody;
      let parsed = null;

      if (text) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = text;
        }
      }

      resolve({
        statusCode: res.statusCode,
        headers: res.getHeaders(),
        body: parsed,
        text,
      });
    };

    const appendChunk = (chunk, encoding) => {
      if (!chunk) {
        return;
      }

      if (Buffer.isBuffer(chunk)) {
        responseBody += chunk.toString(
          typeof encoding === "string" ? encoding : "utf8"
        );
      } else {
        responseBody += String(chunk);
      }
    };

    res.write = (chunk, encoding, callback) => {
      appendChunk(chunk, encoding);

      if (typeof encoding === "function") {
        encoding();
      }

      if (typeof callback === "function") {
        callback();
      }

      return true;
    };

    res.end = (chunk, encoding, callback) => {
      appendChunk(chunk, encoding);

      if (typeof encoding === "function") {
        encoding();
      }

      if (typeof callback === "function") {
        callback();
      }

      finish();
      return res;
    };

    app.handle(req, res, (error) => {
      if (error && !settled) {
        settled = true;
        reject(error);
      }
    });
  });

test("GET /api/health returns 200 when the database ping succeeds", async () => {
  dbState.calls = [];
  dbState.ping = async () => true;

  const res = await simulateRequest({ url: "/api/health" });

  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, {
    success: true,
    message: "PizzaHub server is healthy.",
    database: "connected",
    timestamp: res.body.timestamp,
  });
  assert.equal(Number.isNaN(Date.parse(res.body.timestamp)), false);
  assert.equal(dbState.calls.length, 1);
});

test("GET /api/health returns 503 when the database ping fails", async () => {
  dbState.calls = [];
  dbState.ping = async () => false;

  const res = await simulateRequest({ url: "/api/health" });

  assert.equal(res.statusCode, 503);
  assert.deepEqual(res.body, {
    success: false,
    message: "PizzaHub server is unhealthy.",
    database: "unavailable",
    timestamp: res.body.timestamp,
  });
  assert.equal(Number.isNaN(Date.parse(res.body.timestamp)), false);
  assert.equal(dbState.calls.length, 1);
});

test("GET /api/health does not expose connection strings, credentials, or internal errors", async () => {
  const secretConnectionString =
    "mongodb+srv://health-user:super-secret-password@cluster.example.net/pizzahub";

  dbState.calls = [];
  dbState.ping = async () => {
    const error = new Error(
      `Connection failed for ${secretConnectionString} at internal-host:27017`
    );
    error.stack = `Error: ${secretConnectionString}\n    at database/internal.js:10:5`;
    throw error;
  };

  const res = await simulateRequest({ url: "/api/health" });

  assert.equal(res.statusCode, 503);
  assert.deepEqual(Object.keys(res.body).sort(), [
    "database",
    "message",
    "success",
    "timestamp",
  ]);
  assert.equal(res.body.database, "unavailable");
  assert.equal(res.body.success, false);
  assert.equal(res.text.includes("super-secret-password"), false);
  assert.equal(res.text.includes("mongodb+srv"), false);
  assert.equal(res.text.includes("cluster.example.net"), false);
  assert.equal(res.text.includes("internal-host"), false);
  assert.equal(res.text.includes("internal.js"), false);
  assert.equal(res.text.includes("stack"), false);
  assert.equal(res.text.includes("Connection failed"), false);
});
