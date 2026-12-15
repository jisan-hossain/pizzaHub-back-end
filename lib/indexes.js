/**
 * Idempotent MongoDB index setup. Called once after the singleton connection
 * opens and never closes connections.
 */
let ensuredForDb = null;

function hasKey(indexes, keyName) {
  return indexes.some(
    (index) =>
      index.key &&
      Object.keys(index.key).length === Object.keys(keyName).length &&
      Object.keys(keyName).every((field) => index.key[field] === keyName[field])
  );
}

export async function ensureIndexes(db) {
  if (ensuredForDb === db) return;
  ensuredForDb = db;

  const users = db.collection("users");
  const menuItems = db.collection("menuItems");
  const orders = db.collection("orders");
  const transactions = db.collection("transactions");

  // Users: keep Better Auth's own indexes, and add useful lookup indexes.
  try {
    let existingUserIndexes = [];
    try {
      existingUserIndexes = await users.listIndexes().toArray();
    } catch {
      existingUserIndexes = [];
    }
    if (!hasKey(existingUserIndexes, { email: 1 })) {
      await users.createIndex({ email: 1 }, { unique: true, name: "email_1" });
    }
    if (!hasKey(existingUserIndexes, { role: 1 })) {
      await users.createIndex({ role: 1 }, { name: "role_1" });
    }
    if (!hasKey(existingUserIndexes, { subscriptionPlan: 1 })) {
      await users.createIndex({ subscriptionPlan: 1 }, { name: "subscriptionPlan_1" });
    }
    if (!hasKey(existingUserIndexes, { isBlocked: 1 })) {
      await users.createIndex({ isBlocked: 1 }, { name: "isBlocked_1" });
    }
  } catch (error) {
    console.warn("User index warning:", error.message);
  }

  // Menu items.
  await menuItems.createIndex({ vendorId: 1, createdAt: -1 }, { name: "vendorId_1_createdAt_-1" });
  await menuItems.createIndex({ vendorId: 1, status: 1 }, { name: "vendorId_1_status_1" });
  await menuItems.createIndex(
    { status: 1, isAvailable: 1, category: 1, createdAt: -1 },
    { name: "status_availability_category_createdAt" }
  );
  await menuItems.createIndex(
    { status: 1, isAvailable: 1, location: 1 },
    { name: "status_availability_location" }
  );
  await menuItems.createIndex(
    { status: 1, isAvailable: 1, price: 1 },
    { name: "status_availability_price" }
  );
  await menuItems.createIndex({ category: 1 }, { name: "category_1" });
  await menuItems.createIndex({ status: 1 }, { name: "status_1" });
  await menuItems.createIndex({ isAvailable: 1 }, { name: "isAvailable_1" });
  await menuItems.createIndex({ location: 1 }, { name: "location_1" });
  await menuItems.createIndex({ price: 1 }, { name: "price_1" });

  // Orders.
  await orders.createIndex({ customerId: 1, createdAt: -1 }, { name: "customerId_1_createdAt_-1" });
  await orders.createIndex({ vendorId: 1, createdAt: -1 }, { name: "vendorId_1_createdAt_-1" });
  await orders.createIndex({ status: 1 }, { name: "status_1" });
  await orders.createIndex({ vendorId: 1, status: 1 }, { name: "vendorId_1_status_1" });
  await orders.createIndex({ customerId: 1, status: 1 }, { name: "customerId_1_status_1" });
  await orders.createIndex(
    { customerId: 1, itemId: 1, deliveryDate: 1, status: 1 },
    { name: "customer_item_delivery_status" }
  );

  // Transactions: unique Stripe identifiers for idempotent verification.
  await transactions.createIndex(
    { stripeSessionId: 1 },
    { unique: true, name: "stripeSessionId_1_unique" }
  );
  await transactions.createIndex(
    { stripePaymentIntentId: 1 },
    {
      unique: true,
      sparse: true,
      name: "stripePaymentIntentId_1_unique_sparse",
    }
  );
  await transactions.createIndex({ vendorId: 1, createdAt: -1 }, { name: "vendorId_1_createdAt_-1" });
  await transactions.createIndex({ status: 1 }, { name: "status_1" });
  await transactions.createIndex({ createdAt: -1 }, { name: "createdAt_-1" });
}
