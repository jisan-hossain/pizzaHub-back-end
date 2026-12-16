import { Router } from "express";
import { getDb } from "../lib/db.js";
import { ApiError, asyncHandler, ok } from "../lib/errors.js";
import {
  FREE_ITEM_LIMIT,
  MENU_CATEGORIES,
  MENU_STATUSES,
  PREMIUM_PLAN_NAME,
  ROLES,
} from "../lib/constants.js";
import {
  escapeRegex,
  fetchUsersByIds,
  paginationMeta,
  parsePagination,
  serializeAdminVendor,
  serializeMenuItem,
  serializeTransaction,
  serializeUser,
  toObjectId,
  validateMenuCategory,
} from "../lib/helpers.js";
import {
  getMenuStatusStats,
  getOrderStatusStats,
  menuStatusChart,
  orderStatusChart,
} from "../lib/stats.js";
import { attachOrderRelations } from "./orders.routes.js";
import { requireRole } from "../middleware/auth.js";

const router = Router();

router.use(requireRole("admin"));

function parseBooleanQuery(value) {
  if (value === undefined || value === null || value === "") return undefined;
  const normalized = String(value).toLowerCase();
  if (normalized === "true" || normalized === "1") return true;
  if (normalized === "false" || normalized === "0") return false;
  throw new ApiError(400, "Boolean query filter must be true or false.");
}

async function getUserRoleSummary(db) {
  const rows = await db
    .collection("users")
    .aggregate([
      {
        $group: {
          _id: "$role",
          count: { $sum: 1 },
          premium: {
            $sum: { $cond: [{ $eq: ["$subscriptionPlan", PREMIUM_PLAN_NAME] }, 1, 0] },
          },
        },
      },
    ])
    .toArray();

  const summary = {
    totalUsers: 0,
    vendors: 0,
    customers: 0,
    admins: 0,
    premiumVendors: 0,
  };

  for (const row of rows) {
    const role = ROLES.includes(row._id) ? row._id : "customer";
    summary.totalUsers += row.count;
    if (role === "vendor") {
      summary.vendors += row.count;
      summary.premiumVendors += row.premium || 0;
    } else if (role === "admin") {
      summary.admins += row.count;
    } else {
      summary.customers += row.count;
    }
  }

  return summary;
}

async function listUsers(req, res, forcedRole) {
  const db = await getDb();
  const { page, limit, skip } = parsePagination(req.query, { defaultLimit: 10, maxLimit: 100 });
  const filter = {};

  const role = forcedRole || String(req.query.role || "").trim();
  if (role) {
    if (!ROLES.includes(role)) throw new ApiError(400, `Invalid role. Allowed: ${ROLES.join(", ")}.`);
    filter.role = role;
  }

  const premium = parseBooleanQuery(req.query.premium);
  if (premium === true) filter.subscriptionPlan = PREMIUM_PLAN_NAME;
  if (premium === false) filter.subscriptionPlan = { $ne: PREMIUM_PLAN_NAME };

  const blocked = parseBooleanQuery(req.query.blocked);
  if (blocked === true) filter.isBlocked = true;
  if (blocked === false) filter.isBlocked = { $ne: true };

  const search = String(req.query.search || "").trim();
  if (search) {
    const regex = new RegExp(escapeRegex(search.slice(0, 100)), "i");
    filter.$or = [{ name: regex }, { email: regex }, { businessName: regex }];
  }

  const [total, docs, summary] = await Promise.all([
    db.collection("users").countDocuments(filter),
    db
      .collection("users")
      .find(filter, {
        projection: {
          password: 0,
          accessToken: 0,
          refreshToken: 0,
          idToken: 0,
        },
      })
      .sort({ createdAt: -1, _id: -1 })
      .skip(skip)
      .limit(limit)
      .toArray(),
    getUserRoleSummary(db),
  ]);

  return ok(res, {
    users: docs.map(serializeUser),
    pagination: paginationMeta(total, page, limit),
    summary,
  });
}

// GET /api/admin/users
router.get(
  "/users",
  asyncHandler(async (req, res) => listUsers(req, res, null))
);

// GET /api/admin/vendors
router.get(
  "/vendors",
  asyncHandler(async (req, res) => listUsers(req, res, "vendor"))
);

// GET /api/admin/customers
router.get(
  "/customers",
  asyncHandler(async (req, res) => listUsers(req, res, "customer"))
);

// GET /api/admin/users/:id — details + safe aggregates, never auth secrets.
router.get(
  "/users/:id",
  asyncHandler(async (req, res) => {
    const objectId = toObjectId(req.params.id);
    if (!objectId) throw new ApiError(404, "User not found.");
    const db = await getDb();
    const doc = await db.collection("users").findOne({ _id: objectId });
    if (!doc) throw new ApiError(404, "User not found.");

    const user = serializeUser(doc);
    const details = { user };

    if (user.role === "vendor") {
      const [menuStats, orderStats, txSummary, recentTransactions] = await Promise.all([
        getMenuStatusStats(db, { vendorId: user.id }),
        getOrderStatusStats(db, { vendorId: user.id }),
        db
          .collection("transactions")
          .aggregate([
            { $match: { vendorId: user.id } },
            {
              $group: {
                _id: null,
                count: { $sum: 1 },
                totalAmount: { $sum: "$amount" },
              },
            },
          ])
          .toArray(),
        db
          .collection("transactions")
          .find({ vendorId: user.id })
          .sort({ createdAt: -1 })
          .limit(10)
          .toArray(),
      ]);
      details.menuStats = menuStats;
      details.orderStats = orderStats;
      details.paymentSummary = {
        count: txSummary[0]?.count || 0,
        totalAmount: txSummary[0]?.totalAmount || 0,
        currency: "usd",
      };
      details.recentTransactions = recentTransactions.map(serializeTransaction);
    } else if (user.role === "customer") {
      details.orderStats = await getOrderStatusStats(db, { customerId: user.id });
    }

    return ok(res, details);
  })
);

async function setUserBlocked(req, res, blocked) {
  const objectId = toObjectId(req.params.id);
  if (!objectId) throw new ApiError(404, "User not found.");
  if (objectId.toString() === req.user.id) {
    throw new ApiError(400, "You cannot block or unblock your own admin account.");
  }
  const db = await getDb();
  const target = await db.collection("users").findOne({ _id: objectId });
  if (!target) throw new ApiError(404, "User not found.");
  if (target.role === "admin") {
    throw new ApiError(400, "Admin accounts cannot be blocked.");
  }

  const updated = await db
    .collection("users")
    .findOneAndUpdate(
      { _id: objectId },
      { $set: { isBlocked: blocked, updatedAt: new Date() } },
      { returnDocument: "after" }
    );

  return ok(res, {
    user: serializeUser(updated),
    message: blocked ? "User blocked successfully." : "User unblocked successfully.",
  });
}

// PATCH /api/admin/users/:id/block
router.patch(
  "/users/:id/block",
  asyncHandler(async (req, res) => setUserBlocked(req, res, true))
);

// PATCH /api/admin/users/:id/unblock
router.patch(
  "/users/:id/unblock",
  asyncHandler(async (req, res) => setUserBlocked(req, res, false))
);

// GET /api/admin/menu-items — all menu items with vendor info, search and filters.
router.get(
  "/menu-items",
  asyncHandler(async (req, res) => {
    const db = await getDb();
    const { page, limit, skip } = parsePagination(req.query, { defaultLimit: 10, maxLimit: 100 });
    const filter = {};

    const status = String(req.query.status || "").trim();
    if (status) {
      if (!MENU_STATUSES.includes(status)) {
        throw new ApiError(400, `Invalid status. Allowed: ${MENU_STATUSES.join(", ")}.`);
      }
      filter.status = status;
    }

    const category = String(req.query.category || "").trim();
    if (category) filter.category = validateMenuCategory(category);

    const vendorId = String(req.query.vendorId || "").trim();
    if (vendorId) filter.vendorId = vendorId;

    const search = String(req.query.search || "").trim();
    if (search) {
      const regex = new RegExp(escapeRegex(search.slice(0, 100)), "i");
      filter.$or = [{ itemName: regex }, { description: regex }, { location: regex }];
    }

    const [total, docs, menuStats] = await Promise.all([
      db.collection("menuItems").countDocuments(filter),
      db
        .collection("menuItems")
        .find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
        .toArray(),
      getMenuStatusStats(db, {}),
    ]);

    const vendorMap = await fetchUsersByIds(
      db,
      docs.map((doc) => doc.vendorId),
      serializeAdminVendor
    );

    return ok(res, {
      items: docs.map((item) =>
        serializeMenuItem(item, vendorMap.get(String(item.vendorId)) || null)
      ),
      pagination: paginationMeta(total, page, limit),
      summary: menuStats,
    });
  })
);

// GET /api/admin/menu-items/:id
router.get(
  "/menu-items/:id",
  asyncHandler(async (req, res) => {
    const objectId = toObjectId(req.params.id);
    if (!objectId) throw new ApiError(404, "Menu item not found.");
    const db = await getDb();
    const item = await db.collection("menuItems").findOne({ _id: objectId });
    if (!item) throw new ApiError(404, "Menu item not found.");
    const vendorDoc = toObjectId(item.vendorId)
      ? await db.collection("users").findOne({ _id: toObjectId(item.vendorId) })
      : null;
    return ok(res, {
      item: serializeMenuItem(item, serializeAdminVendor(vendorDoc)),
    });
  })
);

async function updateMenuItemStatus(req, res, nextStatus, reason) {
  const objectId = toObjectId(req.params.id);
  if (!objectId) throw new ApiError(404, "Menu item not found.");
  const db = await getDb();
  const items = db.collection("menuItems");
  const item = await items.findOne({ _id: objectId });
  if (!item) throw new ApiError(404, "Menu item not found.");

  if (nextStatus === "approved") {
    const vendorDoc = toObjectId(item.vendorId)
      ? await db.collection("users").findOne({ _id: toObjectId(item.vendorId) })
      : null;
    if (!vendorDoc || vendorDoc.role !== "vendor") {
      throw new ApiError(400, "Cannot approve this item because its vendor account no longer exists.");
    }
    if (vendorDoc.isBlocked) {
      throw new ApiError(400, "Cannot approve this item because the vendor account is blocked.");
    }
    if (vendorDoc.subscriptionPlan !== PREMIUM_PLAN_NAME) {
      const otherSlots = await items.countDocuments({
        vendorId: vendorDoc._id.toString(),
        status: { $in: ["pending", "approved"] },
        _id: { $ne: item._id },
      });
      if (otherSlots >= FREE_ITEM_LIMIT) {
        throw new ApiError(
          400,
          `Vendor has reached the Free plan limit of ${FREE_ITEM_LIMIT} active menu items.`
        );
      }
    }
  }

  const now = new Date();
  const updates = { status: nextStatus, updatedAt: now };

  if (nextStatus === "approved") {
    updates.approvedAt = now;
    updates.approvedBy = req.user.id;
    updates.rejectionReason = "";
  } else if (nextStatus === "rejected") {
    updates.rejectionReason = String(reason ?? req.body?.reason ?? req.body?.rejectionReason ?? "")
      .trim()
      .slice(0, 500);
    updates.approvedAt = null;
    updates.approvedBy = null;
  } else {
    updates.approvedAt = null;
    updates.approvedBy = null;
    updates.rejectionReason = "";
  }

  const updated = await items.findOneAndUpdate(
    { _id: objectId },
    { $set: updates },
    { returnDocument: "after" }
  );

  const vendorDoc = toObjectId(updated.vendorId)
    ? await db.collection("users").findOne({ _id: toObjectId(updated.vendorId) })
    : null;

  return ok(res, {
    item: serializeMenuItem(updated, serializeAdminVendor(vendorDoc)),
    message: `Menu item status updated to ${nextStatus}.`,
  });
}

// PATCH /api/admin/menu-items/:id/approve
router.patch(
  "/menu-items/:id/approve",
  asyncHandler(async (req, res) => updateMenuItemStatus(req, res, "approved"))
);

// PATCH /api/admin/menu-items/:id/reject
router.patch(
  "/menu-items/:id/reject",
  asyncHandler(async (req, res) => updateMenuItemStatus(req, res, "rejected", req.body?.reason))
);

// PATCH /api/admin/menu-items/:id/status — change published item status.
router.patch(
  "/menu-items/:id/status",
  asyncHandler(async (req, res) => {
    const nextStatus = String(req.body?.status || "").trim();
    if (!MENU_STATUSES.includes(nextStatus)) {
      throw new ApiError(400, `Invalid status. Allowed: ${MENU_STATUSES.join(", ")}.`);
    }
    return updateMenuItemStatus(req, res, nextStatus, req.body?.reason);
  })
);

// DELETE /api/admin/menu-items/:id
router.delete(
  "/menu-items/:id",
  asyncHandler(async (req, res) => {
    const objectId = toObjectId(req.params.id);
    if (!objectId) throw new ApiError(404, "Menu item not found.");
    const db = await getDb();
    const existing = await db.collection("menuItems").findOne({ _id: objectId });
    if (!existing) throw new ApiError(404, "Menu item not found.");
    await db.collection("menuItems").deleteOne({ _id: objectId });
    return ok(res, { id: objectId.toString(), deleted: true });
  })
);

function buildMonthlySeries(rows) {
  const map = new Map(rows.map((row) => [row._id, row]));
  const series = [];
  const now = new Date();
  for (let index = 5; index >= 0; index -= 1) {
    const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - index, 1));
    const key = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
    const label = date.toLocaleString("en-US", { month: "short", timeZone: "UTC" });
    const row = map.get(key);
    series.push({
      month: key,
      label,
      orders: row?.count || 0,
      value: row?.value || 0,
    });
  }
  return series;
}

// GET /api/admin/stats — aggregation-based admin dashboard statistics + charts.
router.get(
  "/stats",
  asyncHandler(async (req, res) => {
    const db = await getDb();
    const sixMonthsAgo = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() - 5, 1));

    const [
      userSummary,
      menuStats,
      orderStats,
      txRows,
      categoryRows,
      monthlyRows,
      recentOrderDocs,
      recentTransactions,
    ] = await Promise.all([
      getUserRoleSummary(db),
      getMenuStatusStats(db, {}),
      getOrderStatusStats(db, {}),
      db
        .collection("transactions")
        .aggregate([
          {
            $group: {
              _id: null,
              count: { $sum: 1 },
              verifiedCount: { $sum: { $cond: [{ $eq: ["$status", "verified"] }, 1, 0] } },
              totalAmount: { $sum: "$amount" },
            },
          },
        ])
        .toArray(),
      db
        .collection("menuItems")
        .aggregate([{ $group: { _id: "$category", count: { $sum: 1 } } }])
        .toArray(),
      db
        .collection("orders")
        .aggregate([
          { $match: { createdAt: { $gte: sixMonthsAgo } } },
          {
            $group: {
              _id: { $dateToString: { format: "%Y-%m", date: "$createdAt" } },
              count: { $sum: 1 },
              value: { $sum: { $ifNull: ["$totalPrice", { $ifNull: ["$priceSnapshot", 0] }] } },
            },
          },
          { $sort: { _id: 1 } },
        ])
        .toArray(),
      db.collection("orders").find({}).sort({ createdAt: -1, _id: -1 }).limit(5).toArray(),
      db.collection("transactions").find({}).sort({ createdAt: -1, _id: -1 }).limit(5).toArray(),
    ]);

    const categoryMap = new Map(categoryRows.map((row) => [row._id, row.count]));
    const txRow = txRows[0] || { count: 0, verifiedCount: 0, totalAmount: 0 };
    const monthlyOrders = buildMonthlySeries(monthlyRows);

    return ok(res, {
      users: userSummary,
      menuItems: menuStats,
      orders: orderStats,
      transactions: {
        total: txRow.count || 0,
        verified: txRow.verifiedCount || 0,
        totalAmount: txRow.totalAmount || 0,
        currency: "usd",
      },
      charts: {
        usersByRole: [
          { name: "Customers", value: userSummary.customers },
          { name: "Vendors", value: userSummary.vendors },
          { name: "Admins", value: userSummary.admins },
        ],
        menuByCategory: MENU_CATEGORIES.map((category) => ({
          name: category,
          value: categoryMap.get(category) || 0,
        })),
        menuByStatus: menuStatusChart(menuStats),
        ordersByStatus: orderStatusChart(orderStats),
        monthlyOrders,
      },
      recentOrders: await attachOrderRelations(db, recentOrderDocs),
      recentTransactions: recentTransactions.map(serializeTransaction),
    });
  })
);

export default router;
