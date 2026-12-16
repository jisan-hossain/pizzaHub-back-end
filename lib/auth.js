import { betterAuth } from "better-auth";
import { mongodbAdapter } from "@better-auth/mongo-adapter";
import { createAuthMiddleware, APIError } from "better-auth/api";
import { getDbSync, getMongoClient } from "./db.js";
import { normalizeEmail, validatePasswordStrength } from "./helpers.js";

const isProduction = process.env.NODE_ENV === "production";
const clientUrlEnv = process.env.CLIENT_URL || (isProduction ? "" : "http://localhost:3000");
const clientOrigins = clientUrlEnv
  .split(",")
  .map((value) => value.trim().replace(/\/$/, ""))
  .filter(Boolean);

if (isProduction && !clientOrigins.length) {
  throw new Error("CLIENT_URL is required in production.");
}

const port = process.env.PORT || 5001;
const baseURL = (
  process.env.BETTER_AUTH_URL || (isProduction ? "" : `http://localhost:${port}`)
)
  .trim()
  .replace(/\/$/, "");

if (isProduction && !baseURL) {
  throw new Error("BETTER_AUTH_URL is required in production.");
}

function firstNonEmpty(...values) {
  return values.find((value) => typeof value === "string" && value.trim().length > 0)?.trim();
}

const googleClientId = firstNonEmpty(process.env.OAUTH_CLIENT_ID_GOOGLE, process.env.GOOGLE_CLIENT_ID);
const googleClientSecret = firstNonEmpty(
  process.env.BETTER_AUTH_CLIENT_SECRET_GOOGLE,
  process.env.GOOGLE_CLIENT_SECRET
);

const socialProviders =
  googleClientId && googleClientSecret
    ? {
        google: {
          clientId: googleClientId,
          clientSecret: googleClientSecret,
        },
      }
    : undefined;

let baseOrigin = "";
try {
  baseOrigin = baseURL ? new URL(baseURL).origin : "";
} catch {
  baseOrigin = "";
}

const trustedOrigins = [
  ...new Set([...clientOrigins, baseURL, baseOrigin].filter(Boolean).map((o) => o.replace(/\/$/, ""))),
];

// OAuth failures (cancelled consent, expired state, Google callback errors, …)
// must land back on the frontend login page rather than a raw backend URL.
const errorRedirectURL = `${clientOrigins[0] || baseOrigin}/login`;

/**
 * Better Auth runs inside the existing Express server.
 * Both Better Auth and custom APIs share the same reusable MongoClient/Db.
 */
export const auth = betterAuth({
  appName: "PizzaHub",
  baseURL,
  secret: process.env.BETTER_AUTH_SECRET,
  trustedOrigins,
  onAPIError: {
    errorURL: errorRedirectURL,
  },
  database: mongodbAdapter(getDbSync(), {
    client: getMongoClient(),
    usePlural: true,
  }),
  emailAndPassword: {
    enabled: true,
    minPasswordLength: 6,
    maxPasswordLength: 128,
  },
  socialProviders,
  advanced: {
    useSecureCookies: isProduction,
    defaultCookieAttributes: {
      httpOnly: true,
      sameSite: isProduction ? "none" : "lax",
      secure: isProduction,
      path: "/",
    },
  },
  user: {
    additionalFields: {
      role: {
        type: "string",
        required: false,
        defaultValue: "customer",
        // Client may submit the requested role, but the create hook below
        // strictly limits it to customer or vendor. Never admin.
        input: true,
      },
      isBlocked: {
        type: "boolean",
        required: false,
        defaultValue: false,
        input: false,
      },
      subscriptionPlan: {
        type: "string",
        required: false,
        defaultValue: "free",
        input: false,
      },
      subscriptionExpiresAt: {
        type: "date",
        required: false,
        input: false,
      },
      premiumSince: {
        type: "date",
        required: false,
        input: false,
      },
      businessName: {
        type: "string",
        required: false,
        input: false,
      },
      restaurantDescription: {
        type: "string",
        required: false,
        input: false,
      },
      restaurantLocation: {
        type: "string",
        required: false,
        input: false,
      },
      restaurantCity: {
        type: "string",
        required: false,
        input: false,
      },
      restaurantImage: {
        type: "string",
        required: false,
        input: false,
      },
      restaurantContact: {
        type: "string",
        required: false,
        input: false,
      },
      restaurantPhone: {
        type: "string",
        required: false,
        input: false,
      },
    },
  },
  databaseHooks: {
    user: {
      create: {
        before: async (user, context) => {
          const requested = String(user?.role ?? context?.body?.role ?? "customer").toLowerCase();
          const safeRole = requested === "vendor" ? "vendor" : "customer";
          return {
            data: {
              ...user,
              role: safeRole,
              isBlocked: false,
              subscriptionPlan: "free",
              subscriptionExpiresAt: null,
              premiumSince: null,
            },
          };
        },
      },
      update: {
        before: async (user) => {
          // Defence in depth: generic user updates must never change protected fields.
          const safe = { ...user };
          delete safe.role;
          delete safe.isBlocked;
          delete safe.subscriptionPlan;
          delete safe.subscriptionExpiresAt;
          delete safe.premiumSince;
          delete safe.email;
          delete safe.emailVerified;
          delete safe.businessName;
          delete safe.restaurantDescription;
          delete safe.restaurantLocation;
          delete safe.restaurantCity;
          delete safe.restaurantImage;
          delete safe.restaurantContact;
          delete safe.restaurantPhone;
          return { data: safe };
        },
      },
    },
  },
  hooks: {
    before: createAuthMiddleware(async (ctx) => {
      if (ctx.path === "/sign-up/email") {
        const password = ctx.body?.password;
        const passwordError = validatePasswordStrength(password);
        if (passwordError) {
          throw new APIError("BAD_REQUEST", { message: passwordError });
        }

        const name = String(ctx.body?.name || "").trim();
        if (name.length < 2 || name.length > 80) {
          throw new APIError("BAD_REQUEST", { message: "Full name must be between 2 and 80 characters." });
        }
      }

      if (ctx.path === "/sign-in/email") {
        const email = normalizeEmail(ctx.body?.email);
        if (email) {
          const user = await getDbSync().collection("users").findOne({ email });
          if (user?.isBlocked) {
            throw new APIError("FORBIDDEN", {
              message: "Your account has been blocked. Please contact PizzaHub support.",
            });
          }
        }
      }
    }),
  },
});
