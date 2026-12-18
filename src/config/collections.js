
const { getDB } = require("./db");

const COLLECTION_NAMES = Object.freeze({
  users: "users",
  menuItems: "menuItems",
  orders: "orders",
  transactions: "transactions",
});

const getCollections = () => {
  const db = getDB();

  return {
    users: db.collection(COLLECTION_NAMES.users),
    menuItems: db.collection(COLLECTION_NAMES.menuItems),
    orders: db.collection(COLLECTION_NAMES.orders),
    transactions: db.collection(COLLECTION_NAMES.transactions),
  };
};

module.exports = { COLLECTION_NAMES, getCollections };
