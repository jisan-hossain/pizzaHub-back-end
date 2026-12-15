import { Router } from "express";
import { getDb } from "../lib/db.js";
import { asyncHandler, ok } from "../lib/errors.js";
import { FREE_ITEM_LIMIT, PREMIUM_PLAN_NAME } from "../lib/constants.js";
import {
  serializeMenuItem,
  serializePublicVendor,
  serializeUser,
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

// GET /api/dashboard/customer — real MongoDB stats + recent orders for customer.
router.get(
  "/customer",
  requireRole("customer"),
  asyncHandler(async (req, res) => {
    const db = await getDb();
    const match = { customerId: req.user.id };
    const [orderStats, recentDocs] = await Promise.all([
      getOrderStatusStats(db, match),
      db.collection("orders").find(match).sort({ createdAt: -1, _id: -1 }).limit(5).toArray(),
    ]);

    const recentOrders = await attachOrderRelations(db, recentDocs);
    return ok(res, {
      stats: {
        totalOrders: orderStats.total,
        pendingOrders: orderStats.pending,
        acceptedOrders: orderStats.accepted,
        rejectedOrders: orderStats.rejected,
        cancelledOrders: orderStats.cancelled,
        totalValue: orderStats.totalValue,
      },
      orderStats,
      recentOrders,
      chart: orderStatusChart(orderStats),
    });
  })
);

// GET /api/dashboard/vendor — real MongoDB stats, menu/order charts, subscription usage.
router.get(
  "/vendor",
  requireRole("vendor"),
  asyncHandler(async (req, res) => {
    const db = await getDb();
    const vendorId = req.user.id;
    const menuMatch = { vendorId };
    const orderMatch = { vendorId };

    const [menuStats, orderStats, limitUsed, recentOrderDocs, recentItemDocs] = await Promise.all([
      getMenuStatusStats(db, menuMatch),
      getOrderStatusStats(db, orderMatch),
      db.collection("menuItems").countDocuments({
        vendorId,
        status: { $in: ["pending", "approved"] },
      }),
      db.collection("orders").find(orderMatch).sort({ createdAt: -1, _id: -1 }).limit(5).toArray(),
      db.collection("menuItems").find(menuMatch).sort({ createdAt: -1, _id: -1 }).limit(5).toArray(),
    ]);

    const isPremium = req.user.subscriptionPlan === PREMIUM_PLAN_NAME;
    const vendor = serializePublicVendor(req.userDoc);
    const [recentOrders, recentItems] = await Promise.all([
      attachOrderRelations(db, recentOrderDocs),
      Promise.resolve(recentItemDocs.map((item) => serializeMenuItem(item, vendor))),
    ]);

    const subscription = {
      plan: isPremium ? "premium" : "free",
      subscriptionPlan: isPremium ? "premium" : "free",
      isPremium,
      premiumSince: req.user.premiumSince || null,
      limitUsed,
      activeItems: menuStats.active,
      maxItems: isPremium ? null : FREE_ITEM_LIMIT,
      remaining: isPremium ? null : Math.max(FREE_ITEM_LIMIT - limitUsed, 0),
    };

    return ok(res, {
      stats: {
        totalMenuItems: menuStats.total,
        activeMenuItems: menuStats.active,
        pendingMenuItems: menuStats.pending,
        approvedMenuItems: menuStats.approved,
        rejectedMenuItems: menuStats.rejected,
        inactiveMenuItems: menuStats.inactive,
        totalOrders: orderStats.total,
        pendingOrders: orderStats.pending,
        acceptedOrders: orderStats.accepted,
        rejectedOrders: orderStats.rejected,
        cancelledOrders: orderStats.cancelled,
        totalOrderValue: orderStats.totalValue,
      },
      menuStats,
      orderStats,
      subscription,
      recentOrders,
      recentItems,
      charts: {
        menuStatus: menuStatusChart(menuStats),
        orderStatus: orderStatusChart(orderStats),
      },
      user: serializeUser(req.userDoc),
    });
  })
);

export default router;
