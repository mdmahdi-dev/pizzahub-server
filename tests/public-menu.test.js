const { test } = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");

const state = {
  menuItems: null,
  queries: [],
};

const collectionsPath = require.resolve("../src/config/collections");

require.cache[collectionsPath] = {
  id: collectionsPath,
  filename: collectionsPath,
  loaded: true,
  exports: {
    getCollections: () => ({
      menuItems: state.menuItems,
      users: {},
      orders: {},
      transactions: {},
    }),
  },
};

const menuRoutes = require("../src/routes/menu.routes");

const matches = (doc, filter = {}) =>
  Object.entries(filter).every(([key, expected]) => {
    const actual = doc[key];

    if (
      expected &&
      typeof expected === "object" &&
      !Array.isArray(expected) &&
      Object.prototype.hasOwnProperty.call(expected, "$regex")
    ) {
      return new RegExp(expected.$regex, expected.$options || "").test(
        String(actual ?? "")
      );
    }

    return actual === expected;
  });

class FakeMenuCollection {
  constructor(docs = []) {
    this.docs = docs;
  }

  find(filter = {}) {
    const collection = this;
    const query = {
      filter,
      sortOption: null,
    };

    state.queries.push(query);

    return {
      sort(sortOption) {
        query.sortOption = sortOption;
        return this;
      },

      async toArray() {
        let docs = collection.docs.filter((doc) =>
          matches(doc, filter)
        );

        if (query.sortOption) {
          const entries = Object.entries(query.sortOption);

          docs = [...docs].sort((a, b) => {
            for (const [key, direction] of entries) {
              if (a[key] !== b[key]) {
                return (a[key] < b[key] ? -1 : 1) * direction;
              }
            }

            return 0;
          });
        }

        return docs.map((doc) => ({ ...doc }));
      },
    };
  }
}

const createRes = () => {
  const res = {
    statusCode: 200,
    body: null,
  };

  res.status = (statusCode) => {
    res.statusCode = statusCode;
    return res;
  };

  res.json = (body) => {
    res.body = body;
    return res;
  };

  return res;
};

const createItem = (overrides = {}) => ({
  _id: new ObjectId(),
  name: "Margherita",
  description: "Tomato and mozzarella",
  category: "Pizza",
  location: "Dhaka",
  price: 10,
  status: "approved",
  isActive: true,
  ...overrides,
});

const defaultItems = () => [
  createItem({
    name: "Margherita",
    category: "Pizza",
    location: "Downtown Dhaka",
    price: 12,
  }),
  createItem({
    name: "Pepperoni Pizza",
    category: "Pizza",
    location: "Uptown Dhaka",
    price: 9,
  }),
  createItem({
    name: "Garlic Bread",
    category: "Sides",
    location: "Downtown Dhaka",
    price: 5,
  }),
  createItem({
    name: "Pending Pizza",
    category: "Pizza",
    location: "Downtown Dhaka",
    price: 1,
    status: "pending",
  }),
  createItem({
    name: "Inactive Pizza",
    category: "Pizza",
    location: "Downtown Dhaka",
    price: 1,
    isActive: false,
  }),
];

const getMenuRoute = () => {
  const layer = menuRoutes.stack.find(
    (entry) =>
      entry.route &&
      entry.route.path === "/" &&
      entry.route.methods.get
  );

  assert.ok(layer, "GET /api/menu route should exist");

  return layer.route.stack[0].handle;
};

const invokeMenu = async (query = {}, items = defaultItems()) => {
  state.menuItems = new FakeMenuCollection(items);
  state.queries = [];

  const res = createRes();

  await getMenuRoute()(
    {
      query,
    },
    res
  );

  return res;
};

test("normal search matches menu item names case-insensitively", async () => {
  const res = await invokeMenu({ search: "  margherita  " });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.results, 1);
  assert.equal(res.body.data[0].name, "Margherita");
  assert.deepEqual(state.queries[0].filter, {
    status: "approved",
    isActive: true,
    name: { $regex: "margherita", $options: "i" },
  });
});

test("location search matches locations and keeps approved active restrictions", async () => {
  const res = await invokeMenu({ location: "  downtown  " });

  assert.equal(res.statusCode, 200);
  assert.deepEqual(
    res.body.data.map((item) => item.name).sort(),
    ["Garlic Bread", "Margherita"]
  );
  assert.deepEqual(state.queries[0].filter, {
    status: "approved",
    isActive: true,
    location: { $regex: "downtown", $options: "i" },
  });
});

test("regex metacharacters in search and location are matched literally", async () => {
  const literalItem = createItem({
    name: "Deal .* + ? [ ] ( ) { } ^ $ | \\",
    location: "C++ [Dhaka] (North)",
  });
  const otherItem = createItem({
    name: "Regular Pizza",
    location: "Dhaka North",
  });

  const searchRes = await invokeMenu(
    { search: ".* + ? [ ] ( ) { } ^ $ | \\" },
    [literalItem, otherItem]
  );

  assert.equal(searchRes.statusCode, 200);
  assert.equal(searchRes.body.results, 1);
  assert.equal(searchRes.body.data[0].name, literalItem.name);
  assert.equal(
    state.queries[0].filter.name.$regex,
    "\\.\\* \\+ \\? \\[ \\] \\( \\) \\{ \\} \\^ \\$ \\| \\\\"
  );

  const locationRes = await invokeMenu(
    { location: "C++ [Dhaka] (North)" },
    [literalItem, otherItem]
  );

  assert.equal(locationRes.statusCode, 200);
  assert.equal(locationRes.body.results, 1);
  assert.equal(locationRes.body.data[0].name, literalItem.name);
});

test("wildcard input does not match every menu item", async () => {
  const res = await invokeMenu({ search: ".*" });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.results, 0);
  assert.equal(state.queries[0].filter.name.$regex, "\\.\\*");
});

test("ReDoS-style input is treated as literal text", async () => {
  const items = [
    createItem({ name: "Margherita" }),
    createItem({ name: "Pepperoni" }),
  ];

  const startedAt = Date.now();
  const res = await invokeMenu(
    { search: "^(a+)+$", location: "(x+x+)+y" },
    items
  );
  const elapsedMs = Date.now() - startedAt;

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.results, 0);
  assert.equal(
    state.queries[0].filter.name.$regex,
    "\\^\\(a\\+\\)\\+\\$"
  );
  assert.equal(
    state.queries[0].filter.location.$regex,
    "\\(x\\+x\\+\\)\\+y"
  );
  assert.ok(elapsedMs < 1000, "literal query should finish quickly");

  const literalItems = [
    createItem({ name: "^(a+)+$", location: "(x+x+)+y" }),
  ];
  const literalRes = await invokeMenu(
    { search: "^(a+)+$", location: "(x+x+)+y" },
    literalItems
  );

  assert.equal(literalRes.statusCode, 200);
  assert.equal(literalRes.body.results, 1);
});

test("empty and whitespace-only queries are ignored", async () => {
  const emptyRes = await invokeMenu({ search: "", location: "" });

  assert.equal(emptyRes.statusCode, 200);
  assert.equal(emptyRes.body.results, 3);
  assert.deepEqual(state.queries[0].filter, {
    status: "approved",
    isActive: true,
  });

  const whitespaceRes = await invokeMenu({
    search: "   ",
    location: "\t  ",
  });

  assert.equal(whitespaceRes.statusCode, 200);
  assert.equal(whitespaceRes.body.results, 3);
  assert.deepEqual(state.queries[0].filter, {
    status: "approved",
    isActive: true,
  });
});

test("search and location exceeding 100 characters return 400", async () => {
  const longSearch = "a".repeat(101);
  const longLocation = "b".repeat(101);

  const searchRes = await invokeMenu({ search: longSearch });

  assert.equal(searchRes.statusCode, 400);
  assert.equal(searchRes.body.success, false);
  assert.match(searchRes.body.message, /Search cannot exceed 100/);
  assert.equal(state.queries.length, 0);

  const locationRes = await invokeMenu({ location: longLocation });

  assert.equal(locationRes.statusCode, 400);
  assert.equal(locationRes.body.success, false);
  assert.match(locationRes.body.message, /Location cannot exceed 100/);
  assert.equal(state.queries.length, 0);

  const maxLengthRes = await invokeMenu({
    search: "c".repeat(100),
    location: "d".repeat(100),
  });

  assert.equal(maxLengthRes.statusCode, 200);
});

test("non-string search and location values return 400", async () => {
  const searchRes = await invokeMenu({ search: ["pizza", "pasta"] });

  assert.equal(searchRes.statusCode, 400);
  assert.equal(searchRes.body.success, false);
  assert.match(searchRes.body.message, /Search must be a single string/);

  const locationRes = await invokeMenu({ location: { city: "Dhaka" } });

  assert.equal(locationRes.statusCode, 400);
  assert.equal(locationRes.body.success, false);
  assert.match(locationRes.body.message, /Location must be a single string/);
});

test("search, category, location, and price sorting combine correctly", async () => {
  const items = [
    createItem({
      name: "Spicy Pizza",
      category: "Pizza",
      location: "Downtown Dhaka",
      price: 15,
    }),
    createItem({
      name: "Spicy Pizza",
      category: "Pizza",
      location: "Downtown Dhaka",
      price: 11,
    }),
    createItem({
      name: "Spicy Pizza",
      category: "Sides",
      location: "Downtown Dhaka",
      price: 8,
    }),
    createItem({
      name: "Spicy Pizza",
      category: "Pizza",
      location: "Uptown Dhaka",
      price: 7,
    }),
  ];

  const res = await invokeMenu(
    {
      search: "spicy",
      category: "Pizza",
      location: "downtown",
      sort: "price-asc",
    },
    items
  );

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.results, 2);
  assert.deepEqual(
    res.body.data.map((item) => item.price),
    [11, 15]
  );
  assert.deepEqual(state.queries[0].filter, {
    status: "approved",
    isActive: true,
    name: { $regex: "spicy", $options: "i" },
    category: "Pizza",
    location: { $regex: "downtown", $options: "i" },
  });
  assert.deepEqual(state.queries[0].sortOption, { price: 1 });
});
