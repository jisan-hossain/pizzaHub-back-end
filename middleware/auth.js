import { fromNodeHeaders } from "better-auth/node";
import { auth } from "../lib/auth.js";
import { connectDB, getDb, getDbSync } from "../lib/db.js";
import { toObjectId, serializeUser } from "../lib/helpers.js";
import { ApiError } from "../lib/errors.js";

async function loadFreshUser(userId) {
  const objectId = toObjectId(userId);
  if (!objectId) return null;
  return getDbSync().collection("users").findOne({ _id: objectId });
}

/**
 * Reads the real Better Auth session from the request cookies, then loads the
 * fresh MongoDB user document so role / isBlocked / subscriptionPlan changes
 * take effect immediately.
 */
export async function attachUser(req, res, next) {
  try {
    // Session lookup also hits MongoDB through Better Auth; ensure the shared
    // client is connected/reconnected before it is used.
    await connectDB();
    const session = await auth.api.getSession({
      headers: fromNodeHeaders(req.headers),
    });

    if (session?.user?.id) {
      const userDoc = await loadFreshUser(session.user.id);
      if (userDoc) {
        req.authSession = session.session;
        req.userDoc = userDoc;
        req.user = serializeUser(userDoc);
      }
    }
    return next();
  } catch (error) {
    // Invalid/expired session cookie should behave as unauthenticated, not crash.
    console.warn("Session lookup failed:", error.message);
    return next();
  }
}

export function requireAuth(req, res, next) {
  if (!req.user) return next(new ApiError(401, "Authentication required. Please sign in."));
  if (req.user.isBlocked) {
    return next(new ApiError(403, "Your account has been blocked. Please contact PizzaHub support."));
  }
  return next();
}

export function requireRole(...roles) {
  return function roleMiddleware(req, res, next) {
    if (!req.user) return next(new ApiError(401, "Authentication required. Please sign in."));
    if (req.user.isBlocked) {
      return next(new ApiError(403, "Your account has been blocked. Please contact PizzaHub support."));
    }
    if (!roles.includes(req.user.role)) {
      return next(new ApiError(403, "You do not have permission to perform this action."));
    }
    return next();
  };
}

/** Convenience for handlers that need the live user document. */
export async function getFreshUserDoc(userId) {
  const db = await getDb();
  const objectId = toObjectId(userId);
  if (!objectId) return null;
  return db.collection("users").findOne({ _id: objectId });
}
