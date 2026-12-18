require("dotenv").config();

const dns = require("node:dns");

dns.setServers(["1.1.1.1", "8.8.8.8"]);

const app = require("./app");
const { connectDB } = require("./config/db");
const { initializeIndexes } = require("./config/indexes");

const PORT = process.env.PORT || 5000;

const startServer = async () => {
  try {
    await connectDB();
    await initializeIndexes();

    console.log("MongoDB indexes initialized.");

    app.listen(PORT, () => {
      console.log(`PizzaHub API is running on port ${PORT}`);
    });
  } catch (error) {
    console.error("Failed to start PizzaHub server:", error.message);
    process.exit(1);
  }
};

if (require.main === module) {
  startServer();
}

module.exports = { startServer };