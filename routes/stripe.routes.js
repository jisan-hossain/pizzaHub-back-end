import { Router } from "express";
import Stripe from "stripe";
import { ObjectId } from "mongodb";
import { getDb, getDbSync } from "../lib/db.js";
import { ApiError, asyncHandler, ok } from "../lib/errors.js";
import { FREE_ITEM_LIMIT, PREMIUM_PLAN_NAME } from "../lib/constants.js";
import {
  normalizeEmail,
  paginationMeta,
  parsePagination,
  requireObjectId,
  serializeTransaction,
  serializeUser,
} from "../lib/helpers.js";
import { requireRole } from "../middleware/auth.js";

const router = Router();

let stripeClient = null;

function getStripe() {
  const secretKey = process.env.STRIPE_SECRET_KEY;
  if (!secretKey) {
    throw new ApiError(500, "Stripe is not configured on the server. Missing STRIPE_SECRET_KEY.");
  }
  if (!stripeClient) {
    stripeClient = new Stripe(secretKey);
  }
  return stripeClient;
}

function getClientUrl() {
  const fallback = process.env.NODE_ENV === "production" ? "" : "http://localhost:3000";
  return (process.env.CLIENT_URL || fallback)
    .split(",")[0]
    .trim()
    .replace(/\/$/, "");
}

async function getPremiumPrice() {
  const priceId = process.env.STRIPE_PRICE_ID;
  if (!priceId) {
    throw new ApiError(
      500,
      "Stripe Price ID is not configured on the server. Set STRIPE_PRICE_ID to a one-time Price ID."
    );
  }

  let price;
  try {
    price = await getStripe().prices.retrieve(priceId);
  } catch (error) {
    throw mapStripeError(error);
  }

  if (!price.active) {
    throw new ApiError(500, "The configured Stripe Premium price is not active.");
  }
  if (price.type !== "one_time" || price.recurring) {
    throw new ApiError(
      500,
      "The configured STRIPE_PRICE_ID must be a one-time payment Price, not a recurring subscription."
    );
  }
  if (!Number.isInteger(price.unit_amount) || price.unit_amount <= 0) {
    throw new ApiError(500, "The configured Stripe Premium price has an invalid amount.");
  }
  return price;
}

function mapStripeError(error) {
  if (error instanceof ApiError) return error;
  const code = error?.code;
  if (code === "resource_missing") {
    return new ApiError(404, "Stripe payment session was not found.");
  }
  if (error?.type === "StripeAuthenticationError") {
    console.error("Stripe authentication error:", error.message);
    return new ApiError(500, "Stripe is not configured correctly on the server.");
  }
  console.error("Stripe error:", error?.message || error);
  return new ApiError(400, error?.message || "Stripe request could not be completed.");
}

function extractPaymentIntentId(session) {
  const paymentIntent = session.payment_intent;
  if (!paymentIntent) return "";
  return typeof paymentIntent === "string" ? paymentIntent : paymentIntent.id || "";
}

async function activateVendorPremium(db, vendorId, now) {
  const vendorObjectId = requireObjectId(vendorId, "vendor id");
  const users = db.collection("users");

  // Atomic pipeline update: preserves an existing premiumSince date if present.
  await users.updateOne({ _id: vendorObjectId }, [
    {
      $set: {
        subscriptionPlan: PREMIUM_PLAN_NAME,
        subscriptionExpiresAt: null,
        premiumSince: { $ifNull: ["$premiumSince", now] },
        updatedAt: now,
      },
    },
  ]);

  return users.findOne({ _id: vendorObjectId });
}

async function buildVendorUsage(db, userDoc) {
  const vendorId = userDoc._id.toString();
  const [limitUsed, activeItems] = await Promise.all([
    db.collection("menuItems").countDocuments({
      vendorId,
      status: { $in: ["pending", "approved"] },
    }),
    db.collection("menuItems").countDocuments({
      vendorId,
      status: "approved",
      isAvailable: true,
    }),
  ]);
  const isPremium = userDoc.subscriptionPlan === PREMIUM_PLAN_NAME;
  return {
    isPremium,
    subscriptionPlan: isPremium ? "premium" : "free",
    premiumSince: userDoc.premiumSince || null,
    limitUsed,
    activeItems,
    maxItems: isPremium ? null : FREE_ITEM_LIMIT,
    remaining: isPremium ? null : Math.max(FREE_ITEM_LIMIT - limitUsed, 0),
  };
}

// POST /api/stripe/create-checkout-session — vendor Premium one-time Checkout.
router.post(
  "/create-checkout-session",
  requireRole("vendor"),
  asyncHandler(async (req, res) => {
    if (req.user.subscriptionPlan === PREMIUM_PLAN_NAME) {
      throw new ApiError(
        400,
        "Your account already has lifetime Premium access. You do not need to purchase it again."
      );
    }

    const price = await getPremiumPrice();
    const clientUrl = getClientUrl();
    const metadata = {
      userId: req.user.id,
      email: req.user.email,
      plan: "premium",
    };

    let session;
    try {
      session = await getStripe().checkout.sessions.create({
        mode: "payment",
        customer_email: req.user.email,
        client_reference_id: req.user.id,
        line_items: [{ price: price.id, quantity: 1 }],
        metadata,
        payment_intent_data: {
          receipt_email: req.user.email,
          metadata,
        },
        success_url: `${clientUrl}/payment/success?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${clientUrl}/payment/cancel`,
        allow_promotion_codes: false,
      });
    } catch (error) {
      throw mapStripeError(error);
    }

    if (!session?.url) {
      throw new ApiError(502, "Stripe did not return a Checkout URL. Please try again.");
    }

    return ok(res, {
      sessionId: session.id,
      url: session.url,
      mode: session.mode,
      amount: price.unit_amount,
      currency: price.currency,
    });
  })
);

// POST /api/stripe/verify-payment — backend-only verification, idempotent, NO webhooks.
router.post(
  "/verify-payment",
  requireRole("vendor"),
  asyncHandler(async (req, res) => {
    const rawSessionId = req.body?.sessionId ?? req.body?.session_id;
    const sessionId = String(rawSessionId || "").trim();
    if (!/^cs_[A-Za-z0-9_]+$/.test(sessionId) || sessionId.length > 300) {
      throw new ApiError(400, "A valid Stripe Checkout session ID is required.");
    }

    const price = await getPremiumPrice();
    const stripe = getStripe();

    let session;
    let lineItems;
    try {
      session = await stripe.checkout.sessions.retrieve(sessionId, {
        expand: ["payment_intent"],
      });
      lineItems = await stripe.checkout.sessions.listLineItems(sessionId, {
        limit: 10,
        expand: ["data.price"],
      });
    } catch (error) {
      throw mapStripeError(error);
    }

    // 1. Session must belong to the currently authenticated vendor.
    const metadata = session.metadata || {};
    const metadataEmail = normalizeEmail(metadata.email);
    if (
      session.client_reference_id !== req.user.id ||
      metadata.userId !== req.user.id ||
      metadataEmail !== normalizeEmail(req.user.email)
    ) {
      throw new ApiError(403, "This payment session does not belong to your account.");
    }

    // 2. Mode / payment status checks.
    if (session.mode !== "payment") {
      throw new ApiError(400, "Invalid Checkout mode. Only one-time payments are accepted.");
    }
    if (session.status !== "complete") {
      throw new ApiError(400, "Checkout session is not complete yet. Please retry after payment finishes.");
    }
    if (session.payment_status !== "paid") {
      throw new ApiError(400, "Payment has not been completed. Premium cannot be activated.");
    }

    const paymentIntent = session.payment_intent;
    const paymentIntentId = extractPaymentIntentId(session);
    if (!paymentIntentId) {
      throw new ApiError(400, "Payment Intent reference is missing from this Checkout session.");
    }
    if (typeof paymentIntent === "object" && paymentIntent?.status && paymentIntent.status !== "succeeded") {
      throw new ApiError(400, "Payment has not succeeded yet. Premium cannot be activated.");
    }

    // 3. Verify exact Price ID, quantity 1, and amount/currency from Stripe.
    const items = Array.isArray(lineItems?.data) ? lineItems.data : [];
    if (items.length !== 1) {
      throw new ApiError(400, "Invalid Checkout line items. Exactly one Premium item is required.");
    }
    const lineItem = items[0];
    const linePriceId = typeof lineItem.price === "string" ? lineItem.price : lineItem.price?.id;
    const totalQuantity = items.reduce((sum, item) => sum + (Number(item.quantity) || 0), 0);
    if (linePriceId !== price.id) {
      throw new ApiError(400, "Checkout session used an incorrect Stripe Price ID.");
    }
    if (Number(lineItem.quantity) !== 1 || totalQuantity !== 1) {
      throw new ApiError(400, "Checkout quantity must be exactly 1.");
    }
    if (
      Number(session.amount_total) !== Number(price.unit_amount) ||
      String(session.currency || "").toLowerCase() !== String(price.currency || "").toLowerCase()
    ) {
      throw new ApiError(400, "Payment amount or currency does not match the configured Stripe Price.");
    }

    const db = await getDb();
    const transactions = db.collection("transactions");
    const now = new Date();
    const paymentCreatedAt = session.created ? new Date(session.created * 1000) : now;

    const transactionDoc = {
      _id: new ObjectId(),
      vendorId: req.user.id,
      vendorName: req.user.businessName || req.user.name || "",
      vendorEmail: req.user.email,
      plan: "premium",
      amount: Number(session.amount_total),
      currency: String(session.currency || price.currency).toLowerCase(),
      stripeSessionId: session.id,
      stripePaymentIntentId: paymentIntentId,
      priceId: price.id,
      status: "verified",
      paymentStatus: session.payment_status,
      checkoutStatus: session.status,
      createdAt: paymentCreatedAt,
      verifiedAt: now,
    };

    let savedTransaction = null;
    let alreadyVerified = false;

    const existingBySession = await transactions.findOne({ stripeSessionId: session.id });
    if (existingBySession) {
      if (existingBySession.vendorId !== req.user.id) {
        throw new ApiError(409, "This payment session is linked to another account.");
      }
      savedTransaction = existingBySession;
      alreadyVerified = true;
    } else {
      try {
        await transactions.insertOne(transactionDoc);
        savedTransaction = transactionDoc;
      } catch (error) {
        if (error?.code !== 11000) throw error;
        const duplicate = await transactions.findOne({
          $or: [{ stripeSessionId: session.id }, { stripePaymentIntentId: paymentIntentId }],
        });
        if (!duplicate) throw error;
        if (duplicate.vendorId !== req.user.id) {
          throw new ApiError(409, "This payment reference is already linked to another account.");
        }
        if (duplicate.stripeSessionId !== session.id) {
          throw new ApiError(409, "This payment has already been processed under another checkout session.");
        }
        savedTransaction = duplicate;
        alreadyVerified = true;
      }
    }

    // 4. Activate lifetime Premium atomically on the actual Better Auth user document.
    const updatedUserDoc = await activateVendorPremium(db, req.user.id, now);

    return ok(res, {
      premium: updatedUserDoc?.subscriptionPlan === PREMIUM_PLAN_NAME,
      alreadyVerified,
      message: alreadyVerified
        ? "Premium is already active on your account. No duplicate payment was recorded."
        : "Premium activated successfully. Enjoy unlimited menu items and featured placement!",
      user: serializeUser(updatedUserDoc),
      transaction: serializeTransaction(savedTransaction),
    });
  })
);

// GET /api/stripe/status — vendor plan status, usage and payment history.
// Optional ?session_id=cs_... returns read-only status of a Checkout session.
router.get(
  "/status",
  requireRole("vendor"),
  asyncHandler(async (req, res) => {
    const db = await getDb();
    const usage = await buildVendorUsage(db, req.userDoc);
    const transactions = await db
      .collection("transactions")
      .find({ vendorId: req.user.id })
      .sort({ createdAt: -1 })
      .limit(50)
      .toArray();

    const response = {
      ...usage,
      transactions: transactions.map(serializeTransaction),
    };

    const sessionId = String(req.query.session_id || req.query.sessionId || "").trim();
    if (sessionId) {
      if (!/^cs_[A-Za-z0-9_]+$/.test(sessionId) || sessionId.length > 300) {
        throw new ApiError(400, "Invalid Stripe Checkout session ID.");
      }
      let session;
      try {
        session = await getStripe().checkout.sessions.retrieve(sessionId);
      } catch (error) {
        throw mapStripeError(error);
      }
      if (
        session.client_reference_id !== req.user.id ||
        session.metadata?.userId !== req.user.id
      ) {
        throw new ApiError(403, "This payment session does not belong to your account.");
      }
      response.session = {
        id: session.id,
        checkoutStatus: session.status,
        paymentStatus: session.payment_status,
        mode: session.mode,
        amountTotal: session.amount_total,
        currency: session.currency,
        created: session.created || null,
        activated: usage.isPremium,
      };
    }

    return ok(res, response);
  })
);

// GET /api/stripe/transactions — admin payment records with search/filter/pagination.
router.get(
  "/transactions",
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const db = await getDb();
    const transactions = db.collection("transactions");
    const { page, limit, skip } = parsePagination(req.query, { defaultLimit: 10, maxLimit: 100 });
    const filter = {};

    const status = String(req.query.status || "").trim();
    if (status) {
      if (!["verified", "pending", "failed"].includes(status)) {
        throw new ApiError(400, "Invalid transaction status filter.");
      }
      filter.status = status;
    }

    const vendorId = String(req.query.vendorId || "").trim();
    if (vendorId) filter.vendorId = vendorId;

    const search = String(req.query.search || "").trim();
    if (search) {
      const regex = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      filter.$or = [
        { vendorName: regex },
        { vendorEmail: regex },
        { stripeSessionId: regex },
        { stripePaymentIntentId: regex },
      ];
    }

    const [total, docs, summaryRows] = await Promise.all([
      transactions.countDocuments(filter),
      transactions
        .find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
        .toArray(),
      transactions
        .aggregate([
          {
            $group: {
              _id: null,
              count: { $sum: 1 },
              totalAmount: { $sum: "$amount" },
              verifiedCount: { $sum: { $cond: [{ $eq: ["$status", "verified"] }, 1, 0] } },
            },
          },
        ])
        .toArray(),
    ]);

    const summaryRow = summaryRows[0] || { count: 0, totalAmount: 0, verifiedCount: 0 };
    return ok(res, {
      transactions: docs.map(serializeTransaction),
      pagination: paginationMeta(total, page, limit),
      summary: {
        totalTransactions: summaryRow.count,
        verifiedTransactions: summaryRow.verifiedCount,
        totalAmount: summaryRow.totalAmount,
        currency: "usd",
      },
    });
  })
);

export default router;
