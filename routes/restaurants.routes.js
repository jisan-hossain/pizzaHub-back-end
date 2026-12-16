import { Router } from "express";
import { getDb } from "../lib/db.js";
import { ApiError, asyncHandler, ok } from "../lib/errors.js";
import {
  isValidImageUrl,
  requireObjectId,
  serializeMenuItem,
  serializePublicVendor,
  serializeUser,
  toObjectId,
} from "../lib/helpers.js";
import { requireAuth, requireRole } from "../middleware/auth.js";

const router = Router();

function serializeRestaurantProfile(doc) {
  const vendor = serializePublicVendor(doc);
  return {
    ...vendor,
    ownerName: doc.name || "",
    email: doc.email || "",
    restaurantImage: doc.restaurantImage || doc.image || "",
    restaurantLocation: doc.restaurantLocation || "",
    restaurantCity: doc.restaurantCity || "",
    restaurantDescription: doc.restaurantDescription || "",
    restaurantContact: doc.restaurantContact || "",
    restaurantPhone: doc.restaurantPhone || "",
    isPremium: doc.subscriptionPlan === "premium",
    subscriptionPlan: doc.subscriptionPlan === "premium" ? "premium" : "free",
    createdAt: doc.createdAt || null,
    updatedAt: doc.updatedAt || null,
  };
}

// GET /api/restaurants/me — vendor's own restaurant profile.
router.get(
  "/me",
  requireRole("vendor"),
  asyncHandler(async (req, res) => {
    return ok(res, { restaurant: serializeRestaurantProfile(req.userDoc) });
  })
);

// PUT /api/restaurants/me — create/update the authenticated vendor's restaurant profile.
router.put(
  "/me",
  requireRole("vendor"),
  asyncHandler(async (req, res) => {
    const body = req.body || {};
    const updates = {};

    const businessName = String(body.businessName ?? "").trim();
    if (businessName.length < 2 || businessName.length > 100) {
      throw new ApiError(400, "Restaurant/business name must be between 2 and 100 characters.");
    }
    updates.businessName = businessName;

    const description = String(body.restaurantDescription ?? body.description ?? "").trim();
    if (description.length < 5 || description.length > 2000) {
      throw new ApiError(400, "Restaurant description must be between 5 and 2000 characters.");
    }
    updates.restaurantDescription = description;

    const location = String(body.restaurantLocation ?? body.location ?? "").trim();
    if (location.length < 2 || location.length > 150) {
      throw new ApiError(400, "Restaurant location must be between 2 and 150 characters.");
    }
    updates.restaurantLocation = location;

    const city = String(body.restaurantCity ?? body.city ?? "").trim();
    if (city.length < 2 || city.length > 100) {
      throw new ApiError(400, "City/area must be between 2 and 100 characters.");
    }
    updates.restaurantCity = city;

    if (body.restaurantImage !== undefined || body.image !== undefined) {
      const rawImage = body.restaurantImage ?? body.image;
      if (rawImage === null || rawImage === "") {
        updates.restaurantImage = "";
      } else {
        const image = String(rawImage).trim();
        if (image.length > 1000 || !isValidImageUrl(image)) {
          throw new ApiError(400, "Restaurant image must be a valid HTTPS image URL.");
        }
        updates.restaurantImage = image;
      }
    }

    if (body.restaurantContact !== undefined || body.contact !== undefined) {
      const contact = String(body.restaurantContact ?? body.contact ?? "").trim();
      if (contact.length > 150) {
        throw new ApiError(400, "Contact information must be 150 characters or fewer.");
      }
      updates.restaurantContact = contact;
    }

    if (body.restaurantPhone !== undefined || body.phone !== undefined) {
      const phone = String(body.restaurantPhone ?? body.phone ?? "").trim();
      if (phone.length > 40) {
        throw new ApiError(400, "Phone number must be 40 characters or fewer.");
      }
      updates.restaurantPhone = phone;
    }

    const db = await getDb();
    const userId = requireObjectId(req.user.id, "user id");
    updates.updatedAt = new Date();

    const updated = await db
      .collection("users")
      .findOneAndUpdate({ _id: userId }, { $set: updates }, { returnDocument: "after" });

    if (!updated) throw new ApiError(404, "Vendor account not found.");

    return ok(res, {
      restaurant: serializeRestaurantProfile(updated),
      user: serializeUser(updated),
    });
  })
);

// GET /api/restaurants — public list of restaurants (vendors).
router.get(
  "/",
  asyncHandler(async (req, res) => {
    const db = await getDb();
    const search = String(req.query.search || "").trim();
    const match = { role: "vendor", isBlocked: { $ne: true } };
    if (search) {
      const regex = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      match.$or = [
        { businessName: regex },
        { name: regex },
        { restaurantLocation: regex },
        { restaurantCity: regex },
      ];
    }

    const restaurants = await db
      .collection("users")
      .aggregate([
        { $match: match },
        {
          $lookup: {
            from: "menuItems",
            let: { vid: { $toString: "$_id" } },
            pipeline: [
              {
                $match: {
                  $expr: {
                    $and: [
                      { $eq: ["$vendorId", "$$vid"] },
                      { $eq: ["$status", "approved"] },
                      { $eq: ["$isAvailable", true] },
                    ],
                  },
                },
              },
              { $count: "count" },
            ],
            as: "menuCount",
          },
        },
        {
          $addFields: {
            itemCount: { $ifNull: [{ $arrayElemAt: ["$menuCount.count", 0] }, 0] },
            premiumRank: { $cond: [{ $eq: ["$subscriptionPlan", "premium"] }, 0, 1] },
          },
        },
        { $sort: { premiumRank: 1, createdAt: -1 } },
        { $limit: 50 },
        { $project: { menuCount: 0, premiumRank: 0 } },
      ])
      .toArray();

    return ok(res, {
      restaurants: restaurants.map((doc) => ({
        ...serializePublicVendor(doc),
        itemCount: doc.itemCount || 0,
      })),
    });
  })
);

// GET /api/restaurants/:vendorId — public restaurant profile + approved/available menu items.
router.get(
  "/:vendorId",
  asyncHandler(async (req, res) => {
    const vendorObjectId = toObjectId(req.params.vendorId);
    if (!vendorObjectId) throw new ApiError(404, "Restaurant not found.");

    const db = await getDb();
    const vendorDoc = await db.collection("users").findOne({
      _id: vendorObjectId,
      role: "vendor",
      isBlocked: { $ne: true },
    });
    if (!vendorDoc) throw new ApiError(404, "Restaurant not found.");

    const items = await db
      .collection("menuItems")
      .find({ vendorId: vendorDoc._id.toString(), status: "approved", isAvailable: true })
      .sort({ createdAt: -1 })
      .limit(50)
      .toArray();

    const vendor = serializePublicVendor(vendorDoc);
    return ok(res, {
      restaurant: vendor,
      menuItems: items.map((item) => serializeMenuItem(item, vendor)),
    });
  })
);

export default router;
