require("dotenv").config();

if (process.env.USE_CUSTOM_DNS === "true") {
  const dns = require("node:dns");
  dns.setServers(["1.1.1.1", "8.8.8.8"]);
}

const { MongoClient } = require("mongodb");

const promoteAdmin = async () => {
  const uri = process.env.MONGODB_URI;
  const dbName = process.env.DB_NAME || "pizzahub";

  const email = process.argv[2]?.trim().toLowerCase();

  if (!uri) {
    throw new Error("MONGODB_URI is missing.");
  }

  if (!email) {
    throw new Error(
      'Usage: node scripts/promote-admin.js "email"'
    );
  }

  const client = new MongoClient(uri);

  try {
    await client.connect();

    const users = client.db(dbName).collection("users");

    const user = await users.findOne({ email });

    if (!user) {
      throw new Error("No account found with that email.");
    }

    if (user.role === "admin") {
      console.log("Account is already an administrator.");
      console.log("Account email:", user.email);
      console.log("Role: admin");
      return;
    }

    await users.updateOne(
      { _id: user._id },
      {
        $set: {
          role: "admin",
          updatedAt: new Date(),
        },
      }
    );

    console.log("Admin account updated successfully!");
    console.log("Account email:", user.email);
    console.log("New role: admin");
  } finally {
    await client.close();
  }
};

promoteAdmin().catch((error) => {
  console.error("Admin promotion failed:", error.message);
  process.exitCode = 1;
});
