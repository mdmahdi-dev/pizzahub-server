const { ObjectId } = require("mongodb");

const ACCOUNT_PROJECTION = {
  _id: 1,
  email: 1,
  role: 1,
  isBlocked: 1,
};

const isValidObjectId = (value) =>
  typeof value === "string" && /^[0-9a-fA-F]{24}$/.test(value);

// Better Auth's MongoDB adapter stores user `_id` values as ObjectIds by
// default and exposes them as 24-character hex strings in JWT `sub`.
// Still support exact string IDs for custom/legacy documents without ever
// falling back to an email lookup.
const findUserById = async (users, id) => {
  if (typeof id !== "string" || id.trim() === "") {
    return null;
  }

  if (isValidObjectId(id)) {
    const user = await users.findOne(
      { _id: new ObjectId(id) },
      { projection: ACCOUNT_PROJECTION }
    );

    if (user) {
      return user;
    }

    // A document may store the same 24-character hex value as a string.
    return users.findOne(
      { _id: id },
      { projection: ACCOUNT_PROJECTION }
    );
  }

  return users.findOne(
    { _id: id },
    { projection: ACCOUNT_PROJECTION }
  );
};

module.exports = {
  ACCOUNT_PROJECTION,
  findUserById,
  isValidObjectId,
};
