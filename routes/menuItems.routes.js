import { Router } from "express";
import { ObjectId } from "mongodb";
import { getDb } from "../lib/db.js";
import { ApiError, asyncHandler, ok } from "../lib/errors.js";
import {
  MENU_CATEGORIES,
  MENU_STATUSES,
  FREE_ITEM_LIMIT,
  PREMIUM_PLAN_NAME,
} from "../lib/constants.js";
import {
  escapeRegex,
  fetchUsersByIds,
  getActiveVendorIds,
  isValidImageUrl,
  paginationMeta,
  parsePagination,
  serializeMenuItem,
  serializePublicVendor,
  toObjectId,
  validateMenuCategory,
} from "../lib/helpers.js";
import { requireRole } from "../middleware/auth.js";

const router = Router();

function parseImages(body) {
  let raw;
  if (body.images !== undefined) raw = body.images;
  else if (body.image !== undefined) raw = [body.image];
  else return undefined;

  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.startsWith("[")) {
      try {
        raw = JSON.parse(trimmed);
      } catch {
        raw = [trimmed];
      }
    } else {
      raw = trimmed ? [trimmed] : [];
    }
  }

  if (!Array.isArray(raw)) {
    throw new ApiError(400, "Images must be an array of image URLs.");
  }

  const images = raw.map((value) => String(value ?? "").trim()).filter(Boolean);
  if (images.length === 0) {
    throw new ApiError(400, "At least one menu item image is required.");
  }
  if (images.length > 6) {
    throw new ApiError(400, "A menu item can have at most 6 images.");
  }
  for (const image of images) {
    if (image.length > 2000 || !isValidImageUrl(image)) {
      throw new ApiError(400, "Each image must be a valid HTTPS image URL.");
    }
  }
  return images;
}

function validateMenuItemFields(body, { partial = false } = {}) {
  const fields = {};
  const input = body || {};

  if (!partial || input.itemName !== undefined) {
    const itemName = String(input.itemName ?? "").trim();
    if (itemName.length < 2 || itemName.length > 120) {
      throw new ApiError(400, "Item name must be between 2 and 120 characters.");
    }
    fields.itemName = itemName;
  }

  if (!partial || input.category !== undefined) {
    const category = String(input.category ?? "").trim();
    if (!category) throw new ApiError(400, "Category is required.");
    fields.category = validateMenuCategory(category);
  }

  if (!partial || input.description !== undefined) {
    const description = String(input.description ?? "").trim();
    if (description.length < 3 || description.length > 2000) {
      throw new ApiError(400, "Description must be between 3 and 2000 characters.");
    }
    fields.description = description;
  }

  if (!partial || input.price !== undefined) {
    if (input.price === "" || input.price === null || input.price === undefined) {
      throw new ApiError(400, "Price is required.");
    }
    const price = Number(input.price);
    if (!Number.isFinite(price) || price <= 0 || price > 100000) {
      throw new ApiError(400, "Price must be a positive number up to 100000.");
    }
    fields.price = Math.round(price * 100) / 100;
  }

  if (!partial || input.location !== undefined) {
    const location = String(input.location ?? "").trim();
    if (location.length < 2 || location.length > 150) {
      throw new ApiError(400, "Location must be between 2 and 150 characters.");
    }
    fields.location = location;
  }

  if (!partial || input.images !== undefined || input.image !== undefined) {
    const images = parseImages(input);
    if (images === undefined) {
      throw new ApiError(400, "At least one menu item image is required.");
    }
    fields.images = images;
  }

  return fields;
}

async function getOwnedItem(db, itemId, vendorId) {
  const objectId = toObjectId(itemId);
  if (!objectId) throw new ApiError(404, "Menu item not found.");
  const item = await db.collection("menuItems").findOne({ _id: objectId });
  if (!item) throw new ApiError(404, "Menu item not found.");
  if (String(item.vendorId) !== String(vendorId)) {
    throw new ApiError(403, "You can only manage your own menu items.");
  }
  return item;
}

// GET /api/menu-items/filters — public categories + active locations for UI filters.
router.get(
  "/filters",
  asyncHandler(async (req, res) => {
    const db = await getDb();
    const activeVendorIds = await getActiveVendorIds(db);
    // Use an aggregation instead of distinct(): the MongoDB client is
    // configured with strict API Version 1, which does not support distinct.
    const rows = await db
      .collection("menuItems")
      .aggregate([
        {
          $match: {
            status: "approved",
            isAvailable: true,
            vendorId: { $in: activeVendorIds },
            location: { $type: "string", $ne: "" },
          },
        },
        { $group: { _id: "$location" } },
        { $sort: { _id: 1 } },
      ])
      .toArray();
    return ok(res, {
      categories: MENU_CATEGORIES,
      locations: rows.map((row) => row._id).filter(Boolean),
    });
  })
);

// GET /api/menu-items/featured — public featured items (premium vendors first).
router.get(
  "/featured",
  asyncHandler(async (req, res) => {
    const requested = Number.parseInt(req.query.limit, 10);
    const limit = Number.isFinite(requested) ? Math.min(Math.max(requested, 1), 24) : 6;
    const db = await getDb();
    const activeVendorIds = await getActiveVendorIds(db);

    const items = await db
      .collection("menuItems")
      .aggregate([
        {
          $match: {
            status: "approved",
            isAvailable: true,
            vendorId: { $in: activeVendorIds },
          },
        },
        {
          $addFields: {
            vendorObjectId: {
              $convert: { input: "$vendorId", to: "objectId", onError: null, onNull: null },
            },
          },
        },
        {
          $lookup: {
            from: "users",
            localField: "vendorObjectId",
            foreignField: "_id",
            as: "vendorDoc",
          },
        },
        { $unwind: "$vendorDoc" },
        {
          $match: {
            "vendorDoc.role": "vendor",
            "vendorDoc.isBlocked": { $ne: true },
          },
        },
        {
          $addFields: {
            premiumRank: {
              $cond: [{ $eq: ["$vendorDoc.subscriptionPlan", "premium"] }, 0, 1],
            },
          },
        },
        { $sort: { premiumRank: 1, createdAt: -1, _id: -1 } },
        { $limit: limit },
        { $project: { vendorDoc: 0, vendorObjectId: 0, premiumRank: 0 } },
      ])
      .toArray();

    const vendorIds = items.map((item) => item.vendorId);
    const vendorMap = await fetchUsersByIds(db, vendorIds, serializePublicVendor);
    return ok(res, {
      items: items.map((item) => serializeMenuItem(item, vendorMap.get(String(item.vendorId)) || null)),
    });
  })
);

// GET /api/menu-items/vendor/mine — authenticated vendor's own menu items.
router.get(
  "/vendor/mine",
  requireRole("vendor"),
  asyncHandler(async (req, res) => {
    const db = await getDb();
    const { page, limit, skip } = parsePagination(req.query, { defaultLimit: 50, maxLimit: 100 });
    const filter = { vendorId: req.user.id };

    const status = String(req.query.status || "").trim();
    if (status) {
      if (!MENU_STATUSES.includes(status)) {
        throw new ApiError(400, `Invalid status. Allowed: ${MENU_STATUSES.join(", ")}.`);
      }
      filter.status = status;
    }

    const search = String(req.query.search || "").trim();
    if (search) {
      const regex = new RegExp(escapeRegex(search.slice(0, 100)), "i");
      filter.$or = [{ itemName: regex }, { category: regex }, { description: regex }];
    }

    const [total, items, grouped] = await Promise.all([
      db.collection("menuItems").countDocuments(filter),
      db
        .collection("menuItems")
        .find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
        .toArray(),
      db
        .collection("menuItems")
        .aggregate([
          { $match: { vendorId: req.user.id } },
          { $group: { _id: "$status", count: { $sum: 1 } } },
        ])
        .toArray(),
    ]);

    const statusCounts = { pending: 0, approved: 0, rejected: 0, inactive: 0 };
    for (const row of grouped) {
      if (row._id in statusCounts) statusCounts[row._id] = row.count;
    }

    const activeAvailable = await db.collection("menuItems").countDocuments({
      vendorId: req.user.id,
      status: "approved",
      isAvailable: true,
    });

    const vendor = serializePublicVendor(req.userDoc);
    return ok(res, {
      items: items.map((item) => serializeMenuItem(item, vendor)),
      pagination: paginationMeta(total, page, limit),
      summary: {
        totalItems: Object.values(statusCounts).reduce((sum, count) => sum + count, 0),
        ...statusCounts,
        activeItems: activeAvailable,
        limitUsed: statusCounts.pending + statusCounts.approved,
        maxItems: req.user.subscriptionPlan === PREMIUM_PLAN_NAME ? null : FREE_ITEM_LIMIT,
        isPremium: req.user.subscriptionPlan === PREMIUM_PLAN_NAME,
        subscriptionPlan: req.user.subscriptionPlan,
      },
    });
  })
);

// GET /api/menu-items/vendor/:id — vendor's own item (including pending/rejected).
router.get(
  "/vendor/:id",
  requireRole("vendor"),
  asyncHandler(async (req, res) => {
    const db = await getDb();
    const item = await getOwnedItem(db, req.params.id, req.user.id);
    return ok(res, { item: serializeMenuItem(item, serializePublicVendor(req.userDoc)) });
  })
);

// POST /api/menu-items — vendor creates a pending item (Free plan limited to 3).
router.post(
  "/",
  requireRole("vendor"),
  asyncHandler(async (req, res) => {
    const db = await getDb();
    const fields = validateMenuItemFields(req.body, { partial: false });

    if (req.user.subscriptionPlan !== PREMIUM_PLAN_NAME) {
      const limitUsed = await db.collection("menuItems").countDocuments({
        vendorId: req.user.id,
        status: { $in: ["pending", "approved"] },
      });
      if (limitUsed >= FREE_ITEM_LIMIT) {
        throw new ApiError(
          403,
          `Free plan allows up to ${FREE_ITEM_LIMIT} active menu items. Upgrade to Premium for unlimited items.`
        );
      }
    }

    const now = new Date();
    const doc = {
      _id: new ObjectId(),
      vendorId: req.user.id,
      ...fields,
      status: "pending",
      isAvailable: true,
      rejectionReason: "",
      approvedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    await db.collection("menuItems").insertOne(doc);
    return ok(res, { item: serializeMenuItem(doc, serializePublicVendor(req.userDoc)) }, 201);
  })
);

// PATCH /api/menu-items/:id/availability — vendor toggles availability.
router.patch(
  "/:id/availability",
  requireRole("vendor"),
  asyncHandler(async (req, res) => {
    if (typeof req.body?.isAvailable !== "boolean") {
      throw new ApiError(400, "isAvailable must be a boolean.");
    }
    const db = await getDb();
    const item = await getOwnedItem(db, req.params.id, req.user.id);
    const updated = await db
      .collection("menuItems")
      .findOneAndUpdate(
        { _id: item._id, vendorId: req.user.id },
        { $set: { isAvailable: req.body.isAvailable, updatedAt: new Date() } },
        { returnDocument: "after" }
      );
    return ok(res, { item: serializeMenuItem(updated, serializePublicVendor(req.userDoc)) });
  })
);

// PATCH /api/menu-items/:id — vendor edits own item. Approved edits go back to pending.
router.patch(
  "/:id",
  requireRole("vendor"),
  asyncHandler(async (req, res) => {
    const db = await getDb();
    const existing = await getOwnedItem(db, req.params.id, req.user.id);
    const fields = validateMenuItemFields(req.body, { partial: true });
    if (Object.keys(fields).length === 0) {
      throw new ApiError(400, "No valid menu item fields provided.");
    }

    const changed = Object.entries(fields).some(([key, value]) => {
      if (key === "images") return JSON.stringify(existing.images || []) !== JSON.stringify(value);
      if (key === "price") return Number(existing.price) !== Number(value);
      return String(existing[key] ?? "") !== String(value ?? "");
    });

    const willReenterReview = changed && existing.status !== "pending";
    if (willReenterReview && req.user.subscriptionPlan !== PREMIUM_PLAN_NAME) {
      const otherSlots = await db.collection("menuItems").countDocuments({
        vendorId: req.user.id,
        status: { $in: ["pending", "approved"] },
        _id: { $ne: existing._id },
      });
      if (otherSlots >= FREE_ITEM_LIMIT) {
        throw new ApiError(
          403,
          `Free plan allows up to ${FREE_ITEM_LIMIT} active menu items. Delete an active item or upgrade to Premium before resubmitting this dish.`
        );
      }
    }

    const updates = { ...fields, updatedAt: new Date() };
    if (willReenterReview) {
      updates.status = "pending";
      updates.rejectionReason = "";
      updates.approvedAt = null;
    }

    const updated = await db
      .collection("menuItems")
      .findOneAndUpdate(
        { _id: existing._id, vendorId: req.user.id },
        { $set: updates },
        { returnDocument: "after" }
      );

    return ok(res, { item: serializeMenuItem(updated, serializePublicVendor(req.userDoc)) });
  })
);

// DELETE /api/menu-items/:id — vendor deletes own item.
router.delete(
  "/:id",
  requireRole("vendor"),
  asyncHandler(async (req, res) => {
    const db = await getDb();
    const existing = await getOwnedItem(db, req.params.id, req.user.id);
    await db.collection("menuItems").deleteOne({ _id: existing._id, vendorId: req.user.id });
    return ok(res, { id: existing._id.toString(), deleted: true });
  })
);

// GET /api/menu-items — public advanced search, filtering, sorting, pagination.
// Only approved + available items are ever returned.
router.get(
  "/",
  asyncHandler(async (req, res) => {
    const db = await getDb();
    const { page, limit, skip } = parsePagination(req.query, { defaultLimit: 9, maxLimit: 50 });
    const activeVendorIds = await getActiveVendorIds(db);
    const filter = {
      status: "approved",
      isAvailable: true,
      vendorId: { $in: activeVendorIds },
    };

    const search = String(req.query.search || req.query.q || "").trim();
    if (search) {
      const regex = new RegExp(escapeRegex(search.slice(0, 100)), "i");
      const matchingVendors = search
        ? await db
            .collection("users")
            .find(
              {
                _id: { $in: activeVendorIds.map(toObjectId).filter(Boolean) },
                role: "vendor",
                isBlocked: { $ne: true },
                $or: [{ name: regex }, { businessName: regex }],
              },
              { projection: { _id: 1 } }
            )
            .toArray()
        : [];
      const matchingVendorIds = matchingVendors.map((vendor) => vendor._id.toString());
      filter.$or = [
        { itemName: regex },
        { description: regex },
        ...(matchingVendorIds.length ? [{ vendorId: { $in: matchingVendorIds } }] : []),
      ];
    }

    const category = String(req.query.category || "").trim();
    if (category) {
      filter.category = validateMenuCategory(category);
    }

    const location = String(req.query.location || "").trim();
    if (location) {
      filter.location = new RegExp(escapeRegex(location.slice(0, 100)), "i");
    }

    const minPriceRaw = req.query.minPrice;
    const maxPriceRaw = req.query.maxPrice;
    if (minPriceRaw !== undefined && String(minPriceRaw).trim() !== "") {
      const minPrice = Number(minPriceRaw);
      if (!Number.isFinite(minPrice) || minPrice < 0) {
        throw new ApiError(400, "minPrice must be a non-negative number.");
      }
      filter.price = { ...(filter.price || {}), $gte: minPrice };
    }
    if (maxPriceRaw !== undefined && String(maxPriceRaw).trim() !== "") {
      const maxPrice = Number(maxPriceRaw);
      if (!Number.isFinite(maxPrice) || maxPrice < 0) {
        throw new ApiError(400, "maxPrice must be a non-negative number.");
      }
      filter.price = { ...(filter.price || {}), $lte: maxPrice };
    }
    if (filter.price && filter.price.$gte !== undefined && filter.price.$lte !== undefined) {
      if (filter.price.$gte > filter.price.$lte) {
        throw new ApiError(400, "minPrice cannot be greater than maxPrice.");
      }
    }

    const sortKey = String(req.query.sort || "newest").trim();
    const sortMap = {
      newest: { createdAt: -1, _id: -1 },
      price_asc: { price: 1, createdAt: -1 },
      price_desc: { price: -1, createdAt: -1 },
    };
    if (!(sortKey in sortMap)) {
      throw new ApiError(400, "Invalid sort option. Use newest, price_asc, or price_desc.");
    }

    const [total, items] = await Promise.all([
      db.collection("menuItems").countDocuments(filter),
      db
        .collection("menuItems")
        .find(filter)
        .sort(sortMap[sortKey])
        .skip(Math.min(skip, 100000))
        .limit(limit)
        .toArray(),
    ]);

    const vendorMap = await fetchUsersByIds(
      db,
      items.map((item) => item.vendorId),
      serializePublicVendor
    );

    return ok(res, {
      items: items.map((item) => serializeMenuItem(item, vendorMap.get(String(item.vendorId)) || null)),
      pagination: paginationMeta(total, page, limit),
      query: { search, category, location, minPrice: minPriceRaw ?? null, maxPrice: maxPriceRaw ?? null, sort: sortKey },
    });
  })
);

// GET /api/menu-items/:id — public detail (approved + available from an active vendor only).
router.get(
  "/:id",
  asyncHandler(async (req, res) => {
    const objectId = toObjectId(req.params.id);
    if (!objectId) throw new ApiError(404, "Menu item not found.");

    const db = await getDb();
    const item = await db.collection("menuItems").findOne({
      _id: objectId,
      status: "approved",
      isAvailable: true,
    });
    if (!item) throw new ApiError(404, "Menu item not found.");

    const vendorObjectId = toObjectId(item.vendorId);
    const vendorDoc = vendorObjectId
      ? await db.collection("users").findOne({
          _id: vendorObjectId,
          role: "vendor",
          isBlocked: { $ne: true },
        })
      : null;
    if (!vendorDoc) throw new ApiError(404, "Menu item not found.");

    return ok(res, {
      item: serializeMenuItem(item, serializePublicVendor(vendorDoc)),
    });
  })
);

export default router;
