import express from "express";
import cors from "cors";
import "dotenv/config";
import { toNodeHandler } from "better-auth/node";

import { connectDB, isDbConnected } from "./lib/db.js";
import { auth } from "./lib/auth.js";
import { attachUser } from "./middleware/auth.js";
import { errorHandler, notFoundHandler, ok } from "./lib/errors.js";

import usersRoutes from "./routes/users.routes.js";
import restaurantsRoutes from "./routes/restaurants.routes.js";
import menuItemsRoutes from "./routes/menuItems.routes.js";
import ordersRoutes from "./routes/orders.routes.js";
import stripeRoutes from "./routes/stripe.routes.js";
import uploadRoutes from "./routes/upload.routes.js";
import dashboardRoutes from "./routes/dashboard.routes.js";
import adminRoutes from "./routes/admin.routes.js";

const app = express();
const port = process.env.PORT || 5001;

app.disable("x-powered-by");

const devClientFallback = process.env.NODE_ENV === "production" ? "" : "http://localhost:3000";
const allowedOrigins = (process.env.CLIENT_URL || devClientFallback)
  .split(",")
  .map((origin) => origin.trim().replace(/\/$/, ""))
  .filter(Boolean);

const corsOptions = {
  origin(origin, callback) {
    // Allow server-to-server / curl requests with no Origin header.
    if (!origin) return callback(null, true);
    const normalized = origin.replace(/\/$/, "");
    if (allowedOrigins.includes(normalized)) return callback(null, true);
    return callback(new Error("Not allowed by CORS"));
  },
  credentials: true,
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization", "X-Requested-With", "Accept"],
  optionsSuccessStatus: 204,
};

app.use(cors(corsOptions));

// Better Auth is mounted on the existing Express server BEFORE express.json(),
// because its node handler reads the raw request stream itself.
const authHandler = toNodeHandler(auth);
app.use(async (req, res, next) => {
  if (req.path === "/api/auth" || req.path.startsWith("/api/auth/")) {
    try {
      // Better Auth's adapter uses the synchronous Db handle, so make sure
      // the shared Mongo client is actually connected before it runs. This is
      // critical on serverless cold starts or after a transient DB outage.
      await connectDB();
      await authHandler(req, res);
      return;
    } catch (error) {
      return next(error);
    }
  }
  return next();
});

app.use(express.json({ limit: "1mb" }));

app.get("/", (req, res) => {
  res.json({
    status: "ok",
    message: "pizzaHub backend is running",
    dbConnected: isDbConnected(),
  });
});

app.get("/api/health", (req, res) => {
  return ok(res, {
    status: "ok",
    service: "PizzaHub Express API",
    dbConnected: isDbConnected(),
    timestamp: new Date().toISOString(),
  });
});

// Attaches Better Auth session + fresh MongoDB user for all custom routes.
app.use(attachUser);

app.use("/api/users", usersRoutes);
app.use("/api/restaurants", restaurantsRoutes);
app.use("/api/menu-items", menuItemsRoutes);
app.use("/api/orders", ordersRoutes);
app.use("/api/stripe", stripeRoutes);
app.use("/api/upload", uploadRoutes);
app.use("/api/dashboard", dashboardRoutes);
app.use("/api/admin", adminRoutes);

app.use(notFoundHandler);
app.use(errorHandler);

export { app };

export async function startServer() {
  // Start listening immediately (important on serverless cold starts) and
  // connect in parallel. Every auth/API request awaits connectDB() before
  // touching the database.
  const server = app.listen(port, () => {
    console.log(`Server listening on http://localhost:${port}`);
  });

  try {
    await connectDB();
  } catch (error) {
    console.error("MongoDB initial connection failed; will retry on next request:", error.message);
  }

  return server;
}

if (process.env.SKIP_LISTEN !== "1") {
  startServer();
}

export default app