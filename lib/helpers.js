import { ObjectId } from "mongodb";
import { ApiError } from "./errors.js";
import { MENU_CATEGORIES, ROLES } from "./constants.js";

export function toObjectId(value) {
  if (value instanceof ObjectId) return value;
  if (typeof value === "string" && ObjectId.isValid(value) && /^[a-f\d]{24}$/i.test(value)) {
    return new ObjectId(value);
  }
  return null;
}

export function requireObjectId(value, label = "id") {
  const objectId = toObjectId(value);
  if (!objectId) throw new ApiError(400, `Invalid ${label}.`);
  return objectId;
}

export function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function isValidHttpUrl(value) {
  try {
    const url = new URL(String(value));
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Image URLs are rendered by next/image. Production remote patterns only
 * allow HTTPS, so plain HTTP URLs are rejected up front to prevent an item
 * from being saved/approved but failing to render for customers. Local HTTP
 * URLs remain usable during local development.
 */
export function isValidImageUrl(value) {
  try {
    const url = new URL(String(value));
    if (!url.hostname) return false;
    if (url.protocol === "https:") return true;
    if (url.protocol !== "http:") return false;
    const isLocalHost = ["localhost", "127.0.0.1", "::1"].includes(url.hostname);
    return process.env.NODE_ENV !== "production" && isLocalHost;
  } catch {
    return false;
  }
}

export function parsePagination(query, { defaultLimit = 10, maxLimit = 100 } = {}) {
  const rawPage = Number.parseInt(query.page, 10);
  const rawLimit = Number.parseInt(query.limit, 10);
  const page = Number.isFinite(rawPage) && rawPage > 0 ? rawPage : 1;
  let limit = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : defaultLimit;
  limit = Math.min(Math.max(limit, 1), maxLimit);
  return { page, limit, skip: (page - 1) * limit };
}

export function paginationMeta(total, page, limit) {
  const totalPages = Math.max(1, Math.ceil(total / limit));
  return {
    total,
    page,
    limit,
    totalPages,
    hasNextPage: page < totalPages,
    hasPrevPage: page > 1,
  };
}

export function serializeUser(doc) {
  if (!doc) return null;
  const role = ROLES.includes(doc.role) ? doc.role : "customer";
  const plan = doc.subscriptionPlan === "premium" ? "premium" : "free";
  return {
    id: doc._id ? doc._id.toString() : String(doc.id || ""),
    name: doc.name || "",
    email: doc.email || "",
    emailVerified: Boolean(doc.emailVerified),
    image: doc.image || null,
    role,
    isBlocked: Boolean(doc.isBlocked),
    subscriptionPlan: plan,
    isPremium: plan === "premium",
    subscriptionExpiresAt: doc.subscriptionExpiresAt || null,
    premiumSince: doc.premiumSince || null,
    businessName: doc.businessName || "",
    restaurantDescription: doc.restaurantDescription || "",
    restaurantLocation: doc.restaurantLocation || "",
    restaurantCity: doc.restaurantCity || "",
    restaurantImage: doc.restaurantImage || "",
    restaurantContact: doc.restaurantContact || "",
    restaurantPhone: doc.restaurantPhone || "",
    createdAt: doc.createdAt || null,
    updatedAt: doc.updatedAt || null,
  };
}

export function serializePublicVendor(doc) {
  if (!doc) {
    return {
      id: "",
      name: "Unknown Restaurant",
      businessName: "",
      ownerName: "",
      image: null,
      location: "",
      city: "",
      description: "",
      contact: "",
      phone: "",
      isPremium: false,
      subscriptionPlan: "free",
    };
  }

  const plan = doc.subscriptionPlan === "premium" ? "premium" : "free";
  return {
    id: doc._id ? doc._id.toString() : String(doc.id || ""),
    name: doc.businessName || doc.name || "PizzaHub Vendor",
    businessName: doc.businessName || doc.name || "",
    ownerName: doc.name || "",
    image: doc.restaurantImage || doc.image || null,
    location: doc.restaurantLocation || doc.restaurantCity || "",
    city: doc.restaurantCity || "",
    description: doc.restaurantDescription || "",
    contact: doc.restaurantContact || "",
    phone: doc.restaurantPhone || "",
    isPremium: plan === "premium",
    subscriptionPlan: plan,
  };
}

export function serializeAdminVendor(doc) {
  if (!doc) return null;
  return {
    id: doc._id ? doc._id.toString() : String(doc.id || ""),
    name: doc.name || "",
    email: doc.email || "",
    image: doc.image || null,
    businessName: doc.businessName || "",
    restaurantImage: doc.restaurantImage || "",
    restaurantLocation: doc.restaurantLocation || "",
    restaurantCity: doc.restaurantCity || "",
    role: doc.role || "vendor",
    subscriptionPlan: doc.subscriptionPlan === "premium" ? "premium" : "free",
    isPremium: doc.subscriptionPlan === "premium",
    isBlocked: Boolean(doc.isBlocked),
    createdAt: doc.createdAt || null,
  };
}

export function serializeMenuItem(doc, vendor = null) {
  if (!doc) return null;
  return {
    id: doc._id ? doc._id.toString() : String(doc.id || ""),
    vendorId: doc.vendorId ? doc.vendorId.toString() : "",
    itemName: doc.itemName || "",
    category: doc.category || "",
    description: doc.description || "",
    price: Number(doc.price) || 0,
    location: doc.location || "",
    images: Array.isArray(doc.images) ? doc.images : [],
    image: Array.isArray(doc.images) && doc.images.length ? doc.images[0] : "",
    status: doc.status || "pending",
    isAvailable: doc.isAvailable !== false,
    rejectionReason: doc.rejectionReason || "",
    approvedAt: doc.approvedAt || null,
    createdAt: doc.createdAt || null,
    updatedAt: doc.updatedAt || null,
    vendor: vendor || null,
  };
}

export function serializeOrder(doc, { vendor = null, customer = null } = {}) {
  if (!doc) return null;
  const quantity = Number(doc.quantity) || 1;
  const price = Number(doc.priceSnapshot) || 0;
  return {
    id: doc._id ? doc._id.toString() : String(doc.id || ""),
    itemId: doc.itemId || "",
    vendorId: doc.vendorId || "",
    customerId: doc.customerId || "",
    itemName: doc.itemNameSnapshot || "",
    itemNameSnapshot: doc.itemNameSnapshot || "",
    itemImage: doc.itemImageSnapshot || "",
    itemImageSnapshot: doc.itemImageSnapshot || "",
    priceSnapshot: price,
    quantity,
    totalPrice: Number(doc.totalPrice) || price * quantity,
    deliveryDate: doc.deliveryDate || null,
    deliveryAddress: doc.deliveryAddress || "",
    message: doc.message || "",
    status: doc.status || "pending",
    createdAt: doc.createdAt || null,
    updatedAt: doc.updatedAt || null,
    vendor: vendor || null,
    customer: customer || null,
  };
}

export function serializeTransaction(doc) {
  if (!doc) return null;
  return {
    id: doc._id ? doc._id.toString() : String(doc.id || ""),
    vendorId: doc.vendorId || "",
    vendorName: doc.vendorName || "",
    vendorEmail: doc.vendorEmail || "",
    plan: doc.plan || "premium",
    amount: Number(doc.amount) || 0,
    currency: doc.currency || "usd",
    stripeSessionId: doc.stripeSessionId || "",
    stripePaymentIntentId: doc.stripePaymentIntentId || "",
    priceId: doc.priceId || "",
    status: doc.status || "verified",
    paymentStatus: doc.paymentStatus || "paid",
    createdAt: doc.createdAt || null,
    verifiedAt: doc.verifiedAt || null,
  };
}

export function normalizeEmail(value) {
  return String(value || "").trim().toLowerCase();
}

export function normalizeWhitespace(value) {
  return String(value || "").trim().replace(/\s+/g, " ");
}

export function validateMenuCategory(value) {
  if (!MENU_CATEGORIES.includes(value)) {
    throw new ApiError(400, `Invalid category. Allowed categories: ${MENU_CATEGORIES.join(", ")}.`);
  }
  return value;
}

export function validatePasswordStrength(password) {
  if (typeof password !== "string" || password.length < 6) {
    return "Password must be at least 6 characters long.";
  }
  if (!/[A-Z]/.test(password)) return "Password must contain at least one uppercase letter.";
  if (!/[a-z]/.test(password)) return "Password must contain at least one lowercase letter.";
  if (password.length > 128) return "Password must be 128 characters or fewer.";
  return null;
}

export function buildVendorMap(users, serialize = serializePublicVendor) {
  const map = new Map();
  for (const user of users) {
    map.set(user._id.toString(), serialize(user));
  }
  return map;
}

/**
 * Returns string IDs for vendor accounts that are allowed to have a public
 * storefront (role=vendor, not blocked, not deleted). Public menu queries use
 * this so orphaned or blocked-vendor items never leak into customer pages.
 */
export async function getActiveVendorIds(db) {
  const vendors = await db
    .collection("users")
    .find(
      { role: "vendor", isBlocked: { $ne: true } },
      { projection: { _id: 1 } }
    )
    .toArray();
  return vendors.map((vendor) => vendor._id.toString());
}

export async function fetchUsersByIds(db, ids, serialize = serializePublicVendor) {
  const uniqueIds = [...new Set(ids.filter(Boolean).map((id) => String(id)))];
  const objectIds = uniqueIds.map(toObjectId).filter(Boolean);
  if (!objectIds.length) return new Map();
  const users = await db.collection("users").find({ _id: { $in: objectIds } }).toArray();
  return buildVendorMap(users, serialize);
}

export async function getUserById(db, id) {
  const objectId = toObjectId(id);
  if (!objectId) return null;
  return db.collection("users").findOne({ _id: objectId });
}
