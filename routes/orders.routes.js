import { Router } from "express";
import { ObjectId } from "mongodb";
import { getDb } from "../lib/db.js";
import { ApiError, asyncHandler, ok } from "../lib/errors.js";
import { ORDER_STATUSES } from "../lib/constants.js";
import {
  escapeRegex,
  fetchUsersByIds,
  paginationMeta,
  parsePagination,
  serializeOrder,
  serializePublicVendor,
  toObjectId,
} from "../lib/helpers.js";
import { getOrderStatusStats } from "../lib/stats.js";
import { requireAuth, requireRole } from "../middleware/auth.js";

const router = Router();

function serializeCustomerSummary(doc) {
  if (!doc) return null;
  return {
    id: doc._id ? doc._id.toString() : String(doc.id || ""),
    name: doc.name || "",
    email: doc.email || "",
    image: doc.image || null,
  };
}

export async function attachOrderRelations(db, docs) {
  const [vendorMap, customerMap] = await Promise.all([
    fetchUsersByIds(
      db,
      docs.map((doc) => doc.vendorId),
      serializePublicVendor
    ),
    fetchUsersByIds(
      db,
      docs.map((doc) => doc.customerId),
      serializeCustomerSummary
    ),
  ]);
  return docs.map((doc) =>
    serializeOrder(doc, {
      vendor: vendorMap.get(String(doc.vendorId)) || null,
      customer: customerMap.get(String(doc.customerId)) || null,
    })
  );
}

function parseDeliveryDate(value) {
  if (!value) throw new ApiError(400, "Delivery date is required.");
  const raw = String(value).trim();
  let parsed;
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    parsed = new Date(`${raw}T00:00:00.000Z`);
  } else {
    parsed = new Date(raw);
  }
  if (Number.isNaN(parsed.getTime())) {
    throw new ApiError(400, "Delivery date is invalid. Use a valid date.");
  }
  const normalized = new Date(
    Date.UTC(parsed.getUTCFullYear(), parsed.getUTCMonth(), parsed.getUTCDate())
  );
  const now = new Date();
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  if (normalized.getTime() < today.getTime()) {
    throw new ApiError(400, "Delivery date cannot be in the past.");
  }
  return normalized;
}

// POST /api/orders — customer places an order. Prices come from MongoDB only.
router.post(
  "/",
  requireAuth,
  asyncHandler(async (req, res) => {
    if (req.user.role === "vendor") {
      throw new ApiError(403, "Vendors cannot place customer orders or order their own menu items.");
    }
    if (req.user.role !== "customer") {
      throw new ApiError(403, "Admin accounts cannot place customer orders.");
    }

    const body = req.body || {};
    const itemIdRaw = body.itemId ?? body.menuItemId;
    const itemObjectId = toObjectId(itemIdRaw);
    if (!itemObjectId) throw new ApiError(400, "A valid menu item ID is required.");

    const db = await getDb();
    const item = await db.collection("menuItems").findOne({ _id: itemObjectId });
    if (!item) throw new ApiError(404, "Menu item not found.");
    if (item.vendorId === req.user.id) {
      throw new ApiError(403, "You cannot order your own menu items.");
    }
    if (item.status !== "approved" || item.isAvailable !== true) {
      throw new ApiError(400, "This menu item is not available for ordering.");
    }

    const deliveryDate = parseDeliveryDate(body.deliveryDate);
    const deliveryAddress = String(body.deliveryAddress ?? "").trim();
    if (deliveryAddress.length < 5 || deliveryAddress.length > 500) {
      throw new ApiError(400, "Delivery address must be between 5 and 500 characters.");
    }

    let message = "";
    if (body.message !== undefined && body.message !== null) {
      message = String(body.message).trim();
      if (message.length > 1000) {
        throw new ApiError(400, "Additional message/instructions must be 1000 characters or fewer.");
      }
    }

    // Prevent duplicate active orders for the same item and delivery date.
    const existingActive = await db.collection("orders").findOne({
      customerId: req.user.id,
      itemId: item._id.toString(),
      deliveryDate,
      status: { $in: ["pending", "accepted"] },
    });
    if (existingActive) {
      throw new ApiError(
        409,
        "You already have an active order for this item on this delivery date."
      );
    }

    const vendorObjectId = toObjectId(item.vendorId);
    const vendorDoc = vendorObjectId
      ? await db.collection("users").findOne({ _id: vendorObjectId })
      : null;
    if (!vendorDoc || vendorDoc.role !== "vendor" || vendorDoc.isBlocked) {
      throw new ApiError(400, "This restaurant is not currently available for ordering.");
    }
    const vendorName = vendorDoc.businessName || vendorDoc.name || "PizzaHub Vendor";
    const now = new Date();
    const price = Number(item.price);
    const doc = {
      _id: new ObjectId(),
      itemId: item._id.toString(),
      vendorId: String(item.vendorId),
      customerId: req.user.id,
      deliveryDate,
      deliveryAddress,
      message,
      status: "pending",
      itemNameSnapshot: item.itemName,
      itemImageSnapshot: Array.isArray(item.images) && item.images.length ? item.images[0] : "",
      priceSnapshot: price,
      quantity: 1,
      totalPrice: Math.round(price * 100) / 100,
      customerNameSnapshot: req.user.name || "",
      customerEmailSnapshot: req.user.email || "",
      vendorNameSnapshot: vendorName,
      createdAt: now,
      updatedAt: now,
    };

    await db.collection("orders").insertOne(doc);
    const [serialized] = await attachOrderRelations(db, [doc]);
    return ok(res, { order: serialized }, 201);
  })
);

// GET /api/orders/stats — role-scoped order statistics.
router.get(
  "/stats",
  requireAuth,
  asyncHandler(async (req, res) => {
    const db = await getDb();
    const match =
      req.user.role === "admin"
        ? {}
        : req.user.role === "vendor"
          ? { vendorId: req.user.id }
          : { customerId: req.user.id };
    const stats = await getOrderStatusStats(db, match);
    return ok(res, { stats, role: req.user.role });
  })
);

// GET /api/orders/my — customer's own order history.
router.get(
  "/my",
  requireRole("customer"),
  asyncHandler(async (req, res) => {
    const db = await getDb();
    const { page, limit, skip } = parsePagination(req.query, { defaultLimit: 10, maxLimit: 50 });
    const baseFilter = { customerId: req.user.id };
    const filter = { ...baseFilter };

    const status = String(req.query.status || "").trim();
    if (status) {
      if (!ORDER_STATUSES.includes(status)) {
        throw new ApiError(400, `Invalid order status. Allowed: ${ORDER_STATUSES.join(", ")}.`);
      }
      filter.status = status;
    }

    const search = String(req.query.search || "").trim();
    if (search) {
      const regex = new RegExp(escapeRegex(search.slice(0, 100)), "i");
      filter.$or = [
        { itemNameSnapshot: regex },
        { deliveryAddress: regex },
        { vendorNameSnapshot: regex },
      ];
    }

    const [total, docs, stats] = await Promise.all([
      db.collection("orders").countDocuments(filter),
      db
        .collection("orders")
        .find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
        .toArray(),
      getOrderStatusStats(db, baseFilter),
    ]);

    return ok(res, {
      orders: await attachOrderRelations(db, docs),
      pagination: paginationMeta(total, page, limit),
      stats,
    });
  })
);

async function findCustomerOrder(db, orderId, customerId) {
  const objectId = toObjectId(orderId);
  if (!objectId) throw new ApiError(404, "Order not found.");
  const doc = await db.collection("orders").findOne({ _id: objectId });
  if (!doc) throw new ApiError(404, "Order not found.");
  if (doc.customerId !== customerId) {
    throw new ApiError(403, "You do not have permission to access this order.");
  }
  return doc;
}

// GET /api/orders/my/:id — customer's own order detail.
router.get(
  "/my/:id",
  requireRole("customer"),
  asyncHandler(async (req, res) => {
    const db = await getDb();
    const doc = await findCustomerOrder(db, req.params.id, req.user.id);
    const [order] = await attachOrderRelations(db, [doc]);
    return ok(res, { order });
  })
);

// PATCH /api/orders/my/:id/cancel — customer cancels only pending own orders.
router.patch(
  "/my/:id/cancel",
  requireRole("customer"),
  asyncHandler(async (req, res) => {
    const db = await getDb();
    const objectId = toObjectId(req.params.id);
    if (!objectId) throw new ApiError(404, "Order not found.");

    const updated = await db.collection("orders").findOneAndUpdate(
      { _id: objectId, customerId: req.user.id, status: "pending" },
      { $set: { status: "cancelled", updatedAt: new Date() } },
      { returnDocument: "after" }
    );

    if (!updated) {
      const existing = await db.collection("orders").findOne({ _id: objectId });
      if (!existing) throw new ApiError(404, "Order not found.");
      if (existing.customerId !== req.user.id) {
        throw new ApiError(403, "You do not have permission to cancel this order.");
      }
      throw new ApiError(400, "Only pending orders can be cancelled.");
    }

    const [order] = await attachOrderRelations(db, [updated]);
    return ok(res, { order });
  })
);

// GET /api/orders/vendor — vendor's incoming orders (only their products).
router.get(
  "/vendor",
  requireRole("vendor"),
  asyncHandler(async (req, res) => {
    const db = await getDb();
    const { page, limit, skip } = parsePagination(req.query, { defaultLimit: 10, maxLimit: 50 });
    const baseFilter = { vendorId: req.user.id };
    const filter = { ...baseFilter };

    const status = String(req.query.status || "").trim();
    if (status) {
      if (!ORDER_STATUSES.includes(status)) {
        throw new ApiError(400, `Invalid order status. Allowed: ${ORDER_STATUSES.join(", ")}.`);
      }
      filter.status = status;
    }

    const search = String(req.query.search || "").trim();
    if (search) {
      const regex = new RegExp(escapeRegex(search.slice(0, 100)), "i");
      filter.$or = [
        { itemNameSnapshot: regex },
        { deliveryAddress: regex },
        { customerNameSnapshot: regex },
        { customerEmailSnapshot: regex },
      ];
    }

    const [total, docs, stats] = await Promise.all([
      db.collection("orders").countDocuments(filter),
      db
        .collection("orders")
        .find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
        .toArray(),
      getOrderStatusStats(db, baseFilter),
    ]);

    return ok(res, {
      orders: await attachOrderRelations(db, docs),
      pagination: paginationMeta(total, page, limit),
      stats,
    });
  })
);

async function updateVendorOrderStatus(req, res, nextStatus) {
  const db = await getDb();
  const objectId = toObjectId(req.params.id);
  if (!objectId) throw new ApiError(404, "Order not found.");

  const updated = await db.collection("orders").findOneAndUpdate(
    { _id: objectId, vendorId: req.user.id, status: "pending" },
    { $set: { status: nextStatus, updatedAt: new Date() } },
    { returnDocument: "after" }
  );

  if (!updated) {
    const existing = await db.collection("orders").findOne({ _id: objectId });
    if (!existing) throw new ApiError(404, "Order not found.");
    if (existing.vendorId !== req.user.id) {
      throw new ApiError(403, "You can only manage orders for your own menu items.");
    }
    throw new ApiError(400, "Only pending orders can be accepted or rejected.");
  }

  const [order] = await attachOrderRelations(db, [updated]);
  return ok(res, { order });
}

// PATCH /api/orders/vendor/:id/accept
router.patch(
  "/vendor/:id/accept",
  requireRole("vendor"),
  asyncHandler(async (req, res) => updateVendorOrderStatus(req, res, "accepted"))
);

// PATCH /api/orders/vendor/:id/reject
router.patch(
  "/vendor/:id/reject",
  requireRole("vendor"),
  asyncHandler(async (req, res) => updateVendorOrderStatus(req, res, "rejected"))
);

// GET /api/orders/vendor/:id — vendor's own order detail.
router.get(
  "/vendor/:id",
  requireRole("vendor"),
  asyncHandler(async (req, res) => {
    const db = await getDb();
    const objectId = toObjectId(req.params.id);
    if (!objectId) throw new ApiError(404, "Order not found.");
    const doc = await db.collection("orders").findOne({ _id: objectId });
    if (!doc) throw new ApiError(404, "Order not found.");
    if (doc.vendorId !== req.user.id) {
      throw new ApiError(403, "You do not have permission to access this order.");
    }
    const [order] = await attachOrderRelations(db, [doc]);
    return ok(res, { order });
  })
);

// GET /api/orders/admin — admin lists all orders with search/filter/pagination.
router.get(
  "/admin",
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const db = await getDb();
    const { page, limit, skip } = parsePagination(req.query, { defaultLimit: 10, maxLimit: 100 });
    const filter = {};

    const status = String(req.query.status || "").trim();
    if (status) {
      if (!ORDER_STATUSES.includes(status)) {
        throw new ApiError(400, `Invalid order status. Allowed: ${ORDER_STATUSES.join(", ")}.`);
      }
      filter.status = status;
    }

    const vendorId = String(req.query.vendorId || "").trim();
    if (vendorId) filter.vendorId = vendorId;
    const customerId = String(req.query.customerId || "").trim();
    if (customerId) filter.customerId = customerId;

    const search = String(req.query.search || "").trim();
    if (search) {
      const regex = new RegExp(escapeRegex(search.slice(0, 100)), "i");
      filter.$or = [
        { itemNameSnapshot: regex },
        { deliveryAddress: regex },
        { customerNameSnapshot: regex },
        { customerEmailSnapshot: regex },
        { vendorNameSnapshot: regex },
      ];
    }

    const [total, docs, stats] = await Promise.all([
      db.collection("orders").countDocuments(filter),
      db
        .collection("orders")
        .find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
        .toArray(),
      getOrderStatusStats(db, {}),
    ]);

    return ok(res, {
      orders: await attachOrderRelations(db, docs),
      pagination: paginationMeta(total, page, limit),
      stats,
    });
  })
);

// GET /api/orders/admin/:id — admin order detail.
router.get(
  "/admin/:id",
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const db = await getDb();
    const objectId = toObjectId(req.params.id);
    if (!objectId) throw new ApiError(404, "Order not found.");
    const doc = await db.collection("orders").findOne({ _id: objectId });
    if (!doc) throw new ApiError(404, "Order not found.");
    const [order] = await attachOrderRelations(db, [doc]);
    return ok(res, { order });
  })
);

export default router;
