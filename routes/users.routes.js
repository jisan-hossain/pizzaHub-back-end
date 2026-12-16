import { Router } from "express";
import { getDb } from "../lib/db.js";
import { ApiError, asyncHandler, ok } from "../lib/errors.js";
import {
  isValidImageUrl,
  requireObjectId,
  serializeUser,
  toObjectId,
} from "../lib/helpers.js";
import { requireAuth } from "../middleware/auth.js";

const router = Router();

// GET /api/users/me — current authenticated user with fresh role/premium/block state.
router.get(
  "/me",
  requireAuth,
  asyncHandler(async (req, res) => {
    return ok(res, { user: req.user });
  })
);

// PATCH /api/users/me — update only safe profile fields (name, image).
// Role, isBlocked, subscriptionPlan and restaurant fields are never accepted here.
router.patch(
  "/me",
  requireAuth,
  asyncHandler(async (req, res) => {
    const body = req.body || {};
    const updates = {};

    if (body.name !== undefined) {
      const name = String(body.name).trim();
      if (name.length < 2 || name.length > 80) {
        throw new ApiError(400, "Full name must be between 2 and 80 characters.");
      }
      updates.name = name;
    }

    if (body.image !== undefined) {
      if (body.image === null || body.image === "") {
        updates.image = null;
      } else {
        const image = String(body.image).trim();
        if (image.length > 1000 || !isValidImageUrl(image)) {
          throw new ApiError(400, "Profile image must be a valid HTTPS image URL.");
        }
        updates.image = image;
      }
    }

    if (Object.keys(updates).length === 0) {
      throw new ApiError(400, "No valid profile fields provided. Only name and image can be updated.");
    }

    const db = await getDb();
    const userId = requireObjectId(req.user.id, "user id");
    updates.updatedAt = new Date();

    const updated = await db
      .collection("users")
      .findOneAndUpdate({ _id: userId }, { $set: updates }, { returnDocument: "after" });

    if (!updated) throw new ApiError(404, "User account not found.");

    return ok(res, { user: serializeUser(updated) });
  })
);

// GET /api/users/:id — admin-only user lookup without sensitive auth data.
router.get(
  "/:id",
  requireAuth,
  asyncHandler(async (req, res) => {
    if (req.user.role !== "admin") {
      throw new ApiError(403, "You do not have permission to view this user.");
    }
    const objectId = toObjectId(req.params.id);
    if (!objectId) throw new ApiError(404, "User not found.");
    const db = await getDb();
    const doc = await db.collection("users").findOne({ _id: objectId });
    if (!doc) throw new ApiError(404, "User not found.");
    return ok(res, { user: serializeUser(doc) });
  })
);

export default router;
