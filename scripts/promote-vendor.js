
require("dotenv").config();

if (process.env.USE_CUSTOM_DNS === "true") {
  const dns = require("node:dns");
  dns.setServers(["1.1.1.1", "8.8.8.8"]);
}

const { MongoClient } = require("mongodb");

const promoteVendor = async () => {
  const uri = process.env.MONGODB_URI;
  const dbName = process.env.DB_NAME || "pizzahub";

  const email = process.argv[2]?.trim().toLowerCase();
  const businessName = process.argv[3]?.trim();

  if (!uri) {
    throw new Error("MONGODB_URI is missing.");
  }

  if (!email || !businessName) {
    throw new Error(
      'Usage: node scripts/promote-vendor.js "email" "business name"'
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
      throw new Error("Admin accounts cannot be changed to vendors.");
    }

    await users.updateOne(
      { _id: user._id },
      {
        $set: {
          role: "vendor",
          businessName,
          subscriptionPlan: "free",
          updatedAt: new Date(),
        },
      }
    );

    console.log("Vendor account updated successfully!");
    console.log("Account email:", user.email);
    console.log("Business name:", businessName);
    console.log("New role: vendor");
    console.log("Subscription: free");
  } finally {
    await client.close();
  }
};

promoteVendor().catch((error) => {
  console.error("Vendor promotion failed:", error.message);
  process.exitCode = 1;
});
