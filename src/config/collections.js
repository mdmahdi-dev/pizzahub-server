
const { getDB } = require("./db");

const getCollections = () => {
  const db = getDB();

  return {
    users: db.collection("users"),
    menuItems: db.collection("menuItems"),
    orders: db.collection("orders"),
    transactions: db.collection("transactions"),
  };
};

module.exports = { getCollections };
