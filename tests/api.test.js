/**
 * PizzaHub backend integration test.
 *
 * Usage:
 *   1. Start the Express server (npm start) with a working .env
 *   2. Run: npm test
 *
 * The script uses real HTTP requests, real Better Auth sessions/cookies,
 * the configured MongoDB database and configured ImgBB/Stripe test keys.
 * Test records are created with a unique prefix and removed at the end.
 */
import "dotenv/config";
import { connectDB, getDbSync, closeDB } from "../lib/db.js";
import { toObjectId } from "../lib/helpers.js";

const BASE = (process.env.TEST_API_URL || `http://localhost:${process.env.PORT || 5001}`).replace(/\/$/, "");
const CLIENT_URL = (process.env.CLIENT_URL || "http://localhost:3000").split(",")[0].trim();
const SUFFIX = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const PREFIX = `ph_test_${SUFFIX}_`;
const email = (label) => `${PREFIX}${label}@example.com`;

class ApiClient {
  constructor() {
    this.cookies = new Map();
  }

  cookieHeader() {
    return [...this.cookies.entries()].map(([key, value]) => `${key}=${value}`).join("; ");
  }

  storeCookies(response) {
    const setCookies = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [];
    for (const raw of setCookies) {
      const firstPart = raw.split(";")[0];
      const index = firstPart.indexOf("=");
      if (index <= 0) continue;
      const name = firstPart.slice(0, index).trim();
      const value = firstPart.slice(index + 1).trim();
      const expired = /max-age=0/i.test(raw) || /expires=thu, 01 jan 1970/i.test(raw);
      if (!value || expired) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }

  async request(method, path, { body, formData, headers = {} } = {}) {
    const requestHeaders = { Origin: CLIENT_URL, ...headers };
    if (this.cookies.size) requestHeaders.Cookie = this.cookieHeader();
    let payload;
    if (formData) {
      payload = formData;
    } else if (body !== undefined) {
      requestHeaders["Content-Type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const response = await fetch(`${BASE}${path}`, {
      method,
      headers: requestHeaders,
      body: payload,
      redirect: "manual",
    });
    this.storeCookies(response);
    const text = await response.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: response.status, json, text, headers: response.headers };
  }

  get(path, options) {
    return this.request("GET", path, options);
  }
  post(path, body, options = {}) {
    return this.request("POST", path, { ...options, body });
  }
  patch(path, body, options = {}) {
    return this.request("PATCH", path, { ...options, body });
  }
  put(path, body, options = {}) {
    return this.request("PUT", path, { ...options, body });
  }
  delete(path, options) {
    return this.request("DELETE", path, options);
  }
}

const results = [];
function check(condition, label, extra = "") {
  results.push({ label, ok: Boolean(condition), extra });
  if (condition) {
    console.log(`  PASS  ${label}`);
  } else {
    console.log(`  FAIL  ${label}${extra ? ` — ${extra}` : ""}`);
  }
  return Boolean(condition);
}

function expectStatus(res, expectedList, label) {
  const list = Array.isArray(expectedList) ? expectedList : [expectedList];
  const okStatus = list.includes(res.status);
  return check(
    okStatus,
    `${label} [${res.status}]`,
    okStatus ? "" : `expected ${list.join("/")}, body: ${String(res.text).slice(0, 220)}`
  );
}

async function signup(client, { name, email: userEmail, password = "Password1", role, image }) {
  return client.post("/api/auth/sign-up/email", {
    name,
    email: userEmail,
    password,
    ...(role ? { role } : {}),
    ...(image ? { image } : {}),
  });
}

async function signin(client, userEmail, password = "Password1") {
  return client.post("/api/auth/sign-in/email", { email: userEmail, password });
}

function futureDate(daysFromNow) {
  const now = new Date();
  const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + daysFromNow));
  return date.toISOString().slice(0, 10);
}

async function main() {
  await connectDB();
  const db = getDbSync();

  const createdUserIds = [];
  const createdItemIds = [];
  const createdOrderIds = [];
  const createdTransactionIds = [];

  const vendor1 = new ApiClient();
  const vendor2 = new ApiClient();
  const customer1 = new ApiClient();
  const customer2 = new ApiClient();
  const admin = new ApiClient();
  const anon = new ApiClient();

  const emails = {
    vendor1: email("vendor1"),
    vendor2: email("vendor2"),
    customer1: email("customer1"),
    customer2: email("customer2"),
    admin: email("admin"),
    weak: email("weak"),
  };

  const state = {};

  try {
    console.log("\n=== 1. Authentication, roles & password rules ===");
    let res = await signup(new ApiClient(), { name: "Weak User", email: emails.weak, password: "weakpass" });
    expectStatus(res, 400, "Weak password rejected");

    res = await signup(new ApiClient(), { name: "Weak User", email: emails.weak, password: "alllowercase" });
    expectStatus(res, 400, "Password without uppercase rejected");

    res = await signup(new ApiClient(), { name: "Weak User", email: emails.weak, password: "ALLUPPERCASE" });
    expectStatus(res, 400, "Password without lowercase rejected");

    // Admin role injection on public signup must be downgraded to customer.
    res = await signup(new ApiClient(), {
      name: "Injection Attempt",
      email: email("injection"),
      password: "Password1",
      role: "admin",
    });
    expectStatus(res, 200, "Signup with role=admin accepted as safe role");
    const injectionUser = await db.collection("users").findOne({ email: email("injection") });
    check(injectionUser?.role === "customer", "Public signup cannot create admin (stored as customer)");
    if (injectionUser) {
      createdUserIds.push(injectionUser._id);
      await db.collection("users").deleteOne({ _id: injectionUser._id });
      await db.collection("accounts").deleteMany({ userId: injectionUser._id });
      await db.collection("sessions").deleteMany({ userId: injectionUser._id });
    }

    res = await signup(vendor1, { name: "Vendor One", email: emails.vendor1, role: "vendor" });
    expectStatus(res, 200, "Vendor signup");
    check(res.json?.user?.role === "vendor", "Vendor signup stores role=vendor");

    res = await signup(vendor2, { name: "Vendor Two", email: emails.vendor2, role: "vendor" });
    expectStatus(res, 200, "Second vendor signup");

    res = await signup(customer1, { name: "Customer One", email: emails.customer1, role: "customer" });
    expectStatus(res, 200, "Customer signup");
    check(res.json?.user?.role === "customer", "Customer signup stores role=customer");

    res = await signup(customer2, { name: "Customer Two", email: emails.customer2, role: "customer" });
    expectStatus(res, 200, "Second customer signup");

    res = await signup(admin, { name: "Admin User", email: emails.admin, role: "customer" });
    expectStatus(res, 200, "Admin candidate signup");

    const adminDoc = await db.collection("users").findOne({ email: emails.admin });
    await db.collection("users").updateOne({ _id: adminDoc._id }, { $set: { role: "admin" } });
    res = await admin.get("/api/users/me");
    expectStatus(res, 200, "Promoted admin sees updated role immediately");
    check(res.json?.data?.user?.role === "admin", "Promoted admin /users/me returns role=admin");

    for (const client of [vendor1, vendor2, customer1, customer2, admin]) {
      const me = await client.get("/api/users/me");
      if (me.json?.data?.user?.id) createdUserIds.push(toObjectId(me.json.data.user.id));
    }

    res = await anon.get("/api/users/me");
    expectStatus(res, 401, "Unauthenticated /users/me rejected");

    // Logout + login + session persistence.
    res = await customer2.post("/api/auth/sign-out", {});
    expectStatus(res, 200, "Customer logout");
    res = await customer2.get("/api/users/me");
    expectStatus(res, 401, "Session invalid after logout");
    res = await signin(customer2, emails.customer2, "WrongPass1");
    expectStatus(res, [400, 401], "Login with wrong password rejected");
    res = await signin(customer2, emails.customer2, "Password1");
    expectStatus(res, 200, "Login with email/password succeeds");
    res = await customer2.get("/api/users/me");
    expectStatus(res, 200, "Session persists after login");
    check(res.json?.data?.user?.email === emails.customer2, "Logged-in user matches account");

    // Google OAuth configuration endpoint (full consent requires a browser/Google account).
    const googleClient = new ApiClient();
    res = await googleClient.post("/api/auth/sign-in/social", {
      provider: "google",
      callbackURL: `${CLIENT_URL}/dashboard`,
      errorCallbackURL: `${CLIENT_URL}/login?redirect=%2Fdashboard`,
    });
    expectStatus(res, 200, "Google social sign-in initializes");
    let googleAuthUrl = null;
    try {
      googleAuthUrl = new URL(res.json?.url || "");
    } catch {
      googleAuthUrl = null;
    }
    check(
      Boolean(googleAuthUrl) &&
        googleAuthUrl.origin === "https://accounts.google.com" &&
        googleAuthUrl.searchParams.get("redirect_uri") === `${BASE}/api/auth/callback/google`,
      "Google OAuth URL targets backend /api/auth/callback/google"
    );

    const googleState = googleAuthUrl?.searchParams.get("state") || "";
    res = await googleClient.get(
      `/api/auth/callback/google?error=access_denied&state=${encodeURIComponent(googleState)}`
    );
    expectStatus(res, 302, "Google OAuth callback error redirects");
    const googleErrorLocation = res.headers.get("location") || "";
    check(
      googleErrorLocation.startsWith(`${CLIENT_URL}/login?`) &&
        googleErrorLocation.includes("error=access_denied"),
      "Google OAuth errors return to frontend login with error code"
    );

    res = await new ApiClient().get("/api/auth/callback/google?error=access_denied&state=invalid-state");
    expectStatus(res, 302, "Invalid OAuth state redirects to login");
    const invalidStateLocation = res.headers.get("location") || "";
    check(
      invalidStateLocation.startsWith(`${CLIENT_URL}/login?`) &&
        invalidStateLocation.includes("error=state_mismatch"),
      "Invalid OAuth state uses safe frontend error redirect"
    );

    console.log("\n=== 2. Profile updates & privilege escalation protection ===");
    res = await customer1.patch("/api/users/me", { name: "Customer One Updated" });
    expectStatus(res, 200, "Customer updates name");
    check(res.json?.data?.user?.name === "Customer One Updated", "Updated name persisted");

    res = await customer1.patch("/api/users/me", {
      name: "Customer One Updated",
      role: "admin",
      subscriptionPlan: "premium",
      isBlocked: false,
    });
    expectStatus(res, 200, "Profile update ignores protected fields");
    check(res.json?.data?.user?.role === "customer", "Customer cannot self-promote to admin");
    check(res.json?.data?.user?.subscriptionPlan === "free", "Customer cannot self-activate premium");

    const forged = await db.collection("users").findOne({ email: emails.customer1 });
    check(forged?.role === "customer" && forged?.subscriptionPlan === "free", "DB confirms protected fields unchanged");

    res = await customer1.patch("/api/users/me", { role: "admin" });
    expectStatus(res, 400, "Profile update with only protected fields rejected");

    console.log("\n=== 3. ImgBB image upload ===");
    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAP0lEQVR42u3PMQEAAAgDoJnc6BpjDyQgd5ucFgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADgNQGAAAHg1hLgAAAAAElFTkSuQmCC",
      "base64"
    );
    const uploadPng = async (client) => {
      const form = new FormData();
      form.append("image", new Blob([pngBytes], { type: "image/png" }), "pizza.png");
      return client.request("POST", "/api/upload/image", { formData: form });
    };

    res = await uploadPng(customer1);
    expectStatus(res, 201, "Valid PNG uploads to ImgBB");
    check(
      typeof res.json?.data?.url === "string" && res.json.data.url.startsWith("https://"),
      "ImgBB returns hosted image URL"
    );
    const uploadedImageUrl = res.json?.data?.url || "https://i.ibb.co/placeholder.png";

    const badTypeForm = new FormData();
    badTypeForm.append("image", new Blob(["not an image"], { type: "text/plain" }), "note.txt");
    res = await customer1.request("POST", "/api/upload/image", { formData: badTypeForm });
    expectStatus(res, 400, "Invalid MIME type rejected");

    const bigForm = new FormData();
    bigForm.append("image", new Blob([Buffer.alloc(5 * 1024 * 1024 + 2048)], { type: "image/png" }), "large.png");
    res = await customer1.request("POST", "/api/upload/image", { formData: bigForm });
    expectStatus(res, 400, "Image larger than 5MB rejected");

    res = await customer1.patch("/api/users/me", { image: uploadedImageUrl });
    expectStatus(res, 200, "Profile image URL persisted");
    check(res.json?.data?.user?.image === uploadedImageUrl, "Profile image matches uploaded URL");

    console.log("\n=== 4. Restaurant profiles ===");
    const restaurantPayload = {
      businessName: "Vendor One Pizzeria",
      restaurantDescription: "Wood-fired pizza made with fresh local ingredients every day.",
      restaurantLocation: "Dhanmondi, Dhaka",
      restaurantCity: "Dhaka",
      restaurantImage: uploadedImageUrl,
      restaurantContact: "hello@vendor1.example.com",
      restaurantPhone: "+8801700000000",
    };
    res = await vendor1.put("/api/restaurants/me", restaurantPayload);
    expectStatus(res, 200, "Vendor creates restaurant profile");
    check(res.json?.data?.restaurant?.businessName === restaurantPayload.businessName, "Restaurant name saved");

    res = await vendor1.put("/api/restaurants/me", { ...restaurantPayload, businessName: "X" });
    expectStatus(res, 400, "Invalid restaurant payload rejected");

    res = await customer1.put("/api/restaurants/me", restaurantPayload);
    expectStatus(res, 403, "Customer cannot modify restaurant profile");

    res = await vendor2.put("/api/restaurants/me", { ...restaurantPayload, businessName: "Vendor Two Kitchen", restaurantLocation: "Agrabad, Chattogram", restaurantCity: "Chattogram" });
    expectStatus(res, 200, "Second vendor creates restaurant profile");

    res = await vendor1.get("/api/restaurants/me");
    expectStatus(res, 200, "Vendor reads own restaurant profile");
    const vendor1Id = res.json?.data?.restaurant?.id;

    res = await anon.get(`/api/restaurants/${vendor1Id}`);
    expectStatus(res, 200, "Public restaurant profile readable");
    check(res.json?.data?.restaurant?.businessName === "Vendor One Pizzeria", "Public restaurant info correct");
    check(!("email" in (res.json?.data?.restaurant || {})), "Public restaurant info hides vendor email");

    res = await anon.get("/api/restaurants/not-an-id");
    expectStatus(res, 404, "Invalid restaurant ID handled");

    console.log("\n=== 5. Menu items, Free plan limit, approval workflow, search ===");
    const menuBase = {
      itemName: "Margherita Classic",
      category: "Classic Pizzas",
      description: "Tomato, mozzarella and basil on a crisp hand-tossed crust.",
      price: 12.5,
      location: "Dhanmondi, Dhaka",
      images: [uploadedImageUrl],
    };

    res = await vendor1.post("/api/menu-items", { ...menuBase, status: "approved" });
    expectStatus(res, 201, "Vendor creates menu item 1");
    check(res.json?.data?.item?.status === "pending", "New item always starts pending (ignores status input)");
    state.item1 = res.json?.data?.item?.id;
    if (state.item1) createdItemIds.push(toObjectId(state.item1));

    res = await vendor1.post("/api/menu-items", { ...menuBase, itemName: "Meat Lovers Deluxe", category: "Meat Lovers", price: 18.75 });
    expectStatus(res, 201, "Free vendor creates menu item 2");
    state.item2 = res.json?.data?.item?.id;
    if (state.item2) createdItemIds.push(toObjectId(state.item2));

    res = await vendor1.post("/api/menu-items", { ...menuBase, itemName: "Veggie Garden", category: "Vegetarian Pizzas", price: 9.99, location: "Uttara, Dhaka" });
    expectStatus(res, 201, "Free vendor creates menu item 3");
    state.item3 = res.json?.data?.item?.id;
    if (state.item3) createdItemIds.push(toObjectId(state.item3));

    res = await vendor1.post("/api/menu-items", { ...menuBase, itemName: "Fourth Item Should Fail", category: "Specialty / Gourmet Pizzas", price: 15 });
    expectStatus(res, 403, "Free vendor blocked from creating 4th active item");

    res = await vendor1.post("/api/menu-items", { ...menuBase, itemName: "Bad Category", category: "Not A Category" });
    expectStatus(res, 400, "Invalid category rejected");

    res = await vendor1.post("/api/menu-items", { ...menuBase, itemName: "No Image Item", images: [] });
    expectStatus(res, 400, "Menu item without image rejected");

    res = await vendor1.post("/api/menu-items", {
      ...menuBase,
      itemName: "Insecure Image Item",
      images: ["http://example.com/pizza.jpg"],
    });
    expectStatus(res, 400, "Non-HTTPS menu image URL rejected");

    res = await vendor2.post("/api/menu-items", {
      itemName: "Chattogram Veggie Supreme",
      category: "Vegetarian Pizzas",
      description: "Loaded with seasonal vegetables, olives and feta cheese.",
      price: 11.25,
      location: "Agrabad, Chattogram",
      images: [uploadedImageUrl],
    });
    expectStatus(res, 201, "Second vendor creates menu item");
    state.item4 = res.json?.data?.item?.id;
    if (state.item4) createdItemIds.push(toObjectId(state.item4));

    res = await customer1.post("/api/menu-items", menuBase);
    expectStatus(res, 403, "Customer cannot create menu items");

    res = await vendor2.patch(`/api/menu-items/${state.item1}`, { price: 1 });
    expectStatus(res, 403, "Vendor cannot edit another vendor's item");
    res = await vendor2.delete(`/api/menu-items/${state.item1}`);
    expectStatus(res, 403, "Vendor cannot delete another vendor's item");

    res = await vendor1.get("/api/menu-items/vendor/mine");
    expectStatus(res, 200, "Vendor lists own items");
    check(res.json?.data?.items?.length === 3, "Vendor sees 3 own items");
    check(res.json?.data?.summary?.isPremium === false && res.json?.data?.summary?.limitUsed === 3, "Free plan usage summary correct");

    res = await anon.get("/api/menu-items?limit=50");
    expectStatus(res, 200, "Public menu list works");
    check(
      res.json?.data?.items?.every(
        (item) =>
          item.status === "approved" &&
          item.isAvailable !== false &&
          ![state.item1, state.item2, state.item3, state.item4].includes(item.id)
      ),
      "Pending items are not exposed publicly"
    );
    res = await anon.get(`/api/menu-items/${state.item1}`);
    expectStatus(res, 404, "Pending item detail is not publicly accessible");

    // Admin approval workflow
    res = await admin.get("/api/admin/menu-items?status=pending");
    expectStatus(res, 200, "Admin lists pending items");
    check(res.json?.data?.items?.length === 4, "Admin sees 4 pending items");

    res = await customer1.get("/api/admin/menu-items");
    expectStatus(res, 403, "Non-admin blocked from admin menu API");

    res = await admin.patch(`/api/admin/menu-items/${state.item1}/approve`, {});
    expectStatus(res, 200, "Admin approves item 1");
    res = await admin.patch(`/api/admin/menu-items/${state.item2}/approve`, {});
    expectStatus(res, 200, "Admin approves item 2");
    res = await admin.patch(`/api/admin/menu-items/${state.item4}/approve`, {});
    expectStatus(res, 200, "Admin approves item 4");
    res = await admin.patch(`/api/admin/menu-items/${state.item3}/reject`, { reason: "Photos unclear" });
    expectStatus(res, 200, "Admin rejects item 3");
    check(res.json?.data?.item?.status === "rejected", "Rejected item status saved");

    res = await anon.get("/api/menu-items?limit=50");
    expectStatus(res, 200, "Public menu lists approved items");
    const approvedPublicIds = (res.json?.data?.items || []).map((item) => item.id);
    check(
      res.json?.data?.items?.every(
        (item) => item.status === "approved" && item.isAvailable !== false
      ) &&
        [state.item1, state.item2, state.item4].every((id) => id && approvedPublicIds.includes(id)) &&
        !approvedPublicIds.includes(state.item3),
      "Only approved+available items appear publicly"
    );

    // Rejected item frees a slot: vendor1 can now create another item.
    res = await vendor1.post("/api/menu-items", { ...menuBase, itemName: "Spicy Pepperoni", category: "Meat Lovers", price: 16 });
    expectStatus(res, 201, "Rejected item does not count toward Free plan limit");
    state.item5 = res.json?.data?.item?.id;
    if (state.item5) createdItemIds.push(toObjectId(state.item5));
    res = await vendor1.post("/api/menu-items", { ...menuBase, itemName: "Blocked Again" });
    expectStatus(res, 403, "Free limit enforced again after new pending item");

    // Editing an approved item resets it to pending.
    res = await vendor1.patch(`/api/menu-items/${state.item1}`, { price: 13.5, description: "Updated description for customer review." });
    expectStatus(res, 200, "Vendor edits approved item");
    check(res.json?.data?.item?.status === "pending", "Approved item edit resets status to pending");
    res = await anon.get(`/api/menu-items/${state.item1}`);
    expectStatus(res, 404, "Edited item hidden from public until re-approved");
    res = await admin.patch(`/api/admin/menu-items/${state.item1}/approve`, {});
    expectStatus(res, 200, "Admin re-approves edited item");
    check(Number(res.json?.data?.item?.price) === 13.5, "Edited price persisted");

    // Free-plan slot limit is also enforced when resubmitting rejected/inactive items.
    res = await vendor1.patch(`/api/menu-items/${state.item3}`, {
      description: "Resubmitted while all free slots are occupied.",
    });
    expectStatus(res, 403, "Free vendor cannot resubmit rejected item when 3 active slots are used");

    // Availability toggling.
    res = await vendor1.patch(`/api/menu-items/${state.item1}/availability`, { isAvailable: false });
    expectStatus(res, 200, "Vendor marks item unavailable");
    res = await anon.get(`/api/menu-items/${state.item1}`);
    expectStatus(res, 404, "Unavailable approved item hidden publicly");
    res = await vendor1.patch(`/api/menu-items/${state.item1}/availability`, { isAvailable: true });
    expectStatus(res, 200, "Vendor marks item available again");

    // Public search/filter/sort/pagination.
    res = await anon.get("/api/menu-items?search=Margherita");
    expectStatus(res, 200, "Search by item name works");
    const margheritaResults = res.json?.data?.items || [];
    check(
      margheritaResults.some((item) => item.id === state.item1) &&
        margheritaResults.every((item) =>
          /margherita/i.test(`${item.itemName} ${item.description}`)
        ),
      "Search returns matching item"
    );

    res = await anon.get("/api/menu-items?search=seasonal%20vegetables");
    expectStatus(res, 200, "Search by description works");
    check(res.json?.data?.pagination?.total === 1, "Description search returns matching item");

    res = await anon.get("/api/menu-items/filters");
    expectStatus(res, 200, "Public filter metadata works");
    check(
      res.json?.data?.categories?.length === 6 &&
        res.json.data.locations.includes("Dhanmondi, Dhaka") &&
        res.json.data.locations.includes("Agrabad, Chattogram") &&
        !res.json.data.locations.includes("Uttara, Dhaka"),
      "Filter metadata lists active approved locations only"
    );

    res = await anon.get("/api/menu-items?search=Vendor%20One%20Pizzeria");
    expectStatus(res, 200, "Search by restaurant business name works");
    check(
      res.json?.data?.pagination?.total === 2 &&
        res.json.data.items.every((item) => item.vendor?.businessName === "Vendor One Pizzeria"),
      "Restaurant name search returns all approved available items from that kitchen"
    );

    res = await anon.get("/api/menu-items?category=Meat%20Lovers");
    expectStatus(res, 200, "Category filter works");
    const meatLoversItems = res.json?.data?.items || [];
    check(
      meatLoversItems.length > 0 &&
        meatLoversItems.every((item) => item.category === "Meat Lovers") &&
        meatLoversItems.some((item) => item.id === state.item2) &&
        res.json?.data?.pagination?.total === meatLoversItems.length,
      "Category filter total correct"
    );

    res = await anon.get("/api/menu-items?location=Chattogram");
    expectStatus(res, 200, "Location filter works");
    check(res.json?.data?.pagination?.total === 1 && res.json.data.items[0].id === state.item4, "Location filter correct");

    res = await anon.get("/api/menu-items?minPrice=12&maxPrice=20");
    expectStatus(res, 200, "Price range filter works");
    check(res.json?.data?.items?.every((item) => item.price >= 12 && item.price <= 20), "Price range results within bounds");

    res = await anon.get("/api/menu-items?sort=price_asc");
    expectStatus(res, 200, "Sort ascending works");
    const ascPrices = (res.json?.data?.items || []).map((item) => item.price);
    check(ascPrices.every((price, index) => index === 0 || ascPrices[index - 1] <= price), "Ascending prices sorted");

    res = await anon.get("/api/menu-items?sort=price_desc");
    expectStatus(res, 200, "Sort descending works");
    const descPrices = (res.json?.data?.items || []).map((item) => item.price);
    check(descPrices.every((price, index) => index === 0 || descPrices[index - 1] >= price), "Descending prices sorted");

    res = await anon.get("/api/menu-items?page=1&limit=2");
    expectStatus(res, 200, "Pagination page 1 works");
    const page1Meta = res.json?.data?.pagination || {};
    const page1Total = page1Meta.total || 0;
    check(
      res.json?.data?.items?.length === 2 &&
        page1Total >= 6 &&
        page1Meta.page === 1 &&
        page1Meta.totalPages === Math.ceil(page1Total / 2),
      "Pagination metadata correct"
    );
    res = await anon.get(`/api/menu-items?page=${page1Meta.totalPages}&limit=2`);
    expectStatus(res, 200, "Pagination last page works");
    check(
      res.json?.data?.items?.length === page1Total - (page1Meta.totalPages - 1) * 2,
      "Last page has remaining items"
    );

    res = await anon.get("/api/menu-items?sort=invalid");
    expectStatus(res, 400, "Invalid sort parameter rejected");
    res = await anon.get("/api/menu-items/not-a-valid-id");
    expectStatus(res, 404, "Invalid menu item ID handled");
    res = await anon.get(`/api/menu-items/${state.item1}`);
    expectStatus(res, 200, "Public approved item detail works");
    check(res.json?.data?.item?.vendor?.businessName === "Vendor One Pizzeria", "Detail includes restaurant profile info");
    check(res.json?.data?.item?.vendor?.isPremium === false, "Free vendor has no premium badge");

    res = await anon.get(`/api/restaurants/${vendor1Id}`);
    expectStatus(res, 200, "Public restaurant endpoint lists approved items");
    check(res.json?.data?.menuItems?.length === 2, "Restaurant shows only its approved available items");

    console.log("\n=== 6. Orders & ownership authorization ===");
    res = await anon.post("/api/orders", {
      itemId: state.item1,
      deliveryDate: futureDate(2),
      deliveryAddress: "House 10, Road 5, Dhanmondi, Dhaka",
      message: "Ring the bell twice",
    });
    expectStatus(res, 401, "Unauthenticated order rejected");

    res = await customer1.post("/api/orders", {
      itemId: state.item1,
      deliveryDate: futureDate(2),
      deliveryAddress: "House 10, Road 5, Dhanmondi, Dhaka",
      message: "Ring the bell twice",
      price: 0.01,
      totalPrice: 0.01,
    });
    expectStatus(res, 201, "Customer places order");
    state.order1 = res.json?.data?.order?.id;
    if (state.order1) createdOrderIds.push(toObjectId(state.order1));
    check(Number(res.json?.data?.order?.priceSnapshot) === 13.5, "Order price comes from MongoDB item, not frontend");
    check(res.json?.data?.order?.status === "pending", "New order status is pending");
    check(res.json?.data?.order?.totalPrice === 13.5, "Order total calculated by backend");

    res = await customer1.post("/api/orders", {
      itemId: state.item1,
      deliveryDate: futureDate(2),
      deliveryAddress: "House 10, Road 5, Dhanmondi, Dhaka",
    });
    expectStatus(res, 409, "Duplicate active order for same item/date blocked");

    res = await customer1.post("/api/orders", {
      itemId: state.item1,
      deliveryDate: "2020-01-01",
      deliveryAddress: "House 10, Road 5, Dhanmondi, Dhaka",
    });
    expectStatus(res, 400, "Past delivery date rejected");

    res = await customer1.post("/api/orders", {
      itemId: state.item3,
      deliveryDate: futureDate(2),
      deliveryAddress: "House 10, Road 5, Dhanmondi, Dhaka",
    });
    expectStatus(res, 400, "Rejected/unapproved item cannot be ordered");

    res = await vendor1.post("/api/orders", {
      itemId: state.item1,
      deliveryDate: futureDate(3),
      deliveryAddress: "House 10, Road 5, Dhanmondi, Dhaka",
    });
    expectStatus(res, 403, "Vendor cannot place/order own item");

    res = await admin.post("/api/orders", {
      itemId: state.item1,
      deliveryDate: futureDate(3),
      deliveryAddress: "House 10, Road 5, Dhanmondi, Dhaka",
    });
    expectStatus(res, 403, "Admin cannot place customer order");

    res = await customer2.get(`/api/orders/my/${state.order1}`);
    expectStatus(res, 403, "Other customer cannot view order");
    res = await customer2.patch(`/api/orders/my/${state.order1}/cancel`, {});
    expectStatus(res, 403, "Other customer cannot cancel order");

    res = await vendor2.get(`/api/orders/vendor/${state.order1}`);
    expectStatus(res, 403, "Other vendor cannot view order");
    res = await vendor2.patch(`/api/orders/vendor/${state.order1}/accept`, {});
    expectStatus(res, 403, "Other vendor cannot accept order");

    res = await vendor1.get("/api/orders/vendor");
    expectStatus(res, 200, "Vendor lists incoming orders");
    check(res.json?.data?.orders?.length === 1 && res.json?.data?.orders[0].customer?.email === emails.customer1, "Vendor sees customer info for own order");
    check(res.json?.data?.orders?.[0]?.status === "pending", "Vendor sees pending order");

    res = await vendor1.patch(`/api/orders/vendor/${state.order1}/accept`, {});
    expectStatus(res, 200, "Vendor accepts pending order");
    check(res.json?.data?.order?.status === "accepted", "Order status became accepted");

    res = await customer1.get(`/api/orders/my/${state.order1}`);
    expectStatus(res, 200, "Customer sees own order detail");
    check(res.json?.data?.order?.status === "accepted", "Customer sees updated accepted status");

    res = await customer1.patch(`/api/orders/my/${state.order1}/cancel`, {});
    expectStatus(res, 400, "Customer cannot cancel accepted order");

    res = await vendor1.patch(`/api/orders/vendor/${state.order1}/reject`, {});
    expectStatus(res, 400, "Vendor cannot reject non-pending accepted order");

    // Second order -> reject flow, third -> customer cancel flow.
    res = await customer1.post("/api/orders", {
      itemId: state.item2,
      deliveryDate: futureDate(4),
      deliveryAddress: "House 10, Road 5, Dhanmondi, Dhaka",
    });
    expectStatus(res, 201, "Customer creates second order");
    state.order2 = res.json?.data?.order?.id;
    if (state.order2) createdOrderIds.push(toObjectId(state.order2));

    res = await vendor1.patch(`/api/orders/vendor/${state.order2}/reject`, {});
    expectStatus(res, 200, "Vendor rejects pending order");
    check(res.json?.data?.order?.status === "rejected", "Order status became rejected");
    res = await customer1.patch(`/api/orders/my/${state.order2}/cancel`, {});
    expectStatus(res, 400, "Customer cannot cancel rejected order");

    res = await customer1.post("/api/orders", {
      itemId: state.item4,
      deliveryDate: futureDate(5),
      deliveryAddress: "House 10, Road 5, Dhanmondi, Dhaka",
    });
    expectStatus(res, 201, "Customer creates order with second vendor");
    state.order3 = res.json?.data?.order?.id;
    if (state.order3) createdOrderIds.push(toObjectId(state.order3));

    res = await customer1.patch(`/api/orders/my/${state.order3}/cancel`, {});
    expectStatus(res, 200, "Customer cancels own pending order");
    check(res.json?.data?.order?.status === "cancelled", "Order status became cancelled");
    res = await customer1.patch(`/api/orders/my/${state.order3}/cancel`, {});
    expectStatus(res, 400, "Customer cannot cancel already cancelled order");
    res = await vendor2.patch(`/api/orders/vendor/${state.order3}/accept`, {});
    expectStatus(res, 400, "Vendor cannot accept cancelled order");

    res = await customer2.get("/api/orders/my");
    expectStatus(res, 200, "Other customer order list scoped to self");
    check(res.json?.data?.orders?.length === 0, "Customer cannot see another customer's orders");

    res = await admin.get("/api/orders/admin?search=Customer%20One");
    expectStatus(res, 200, "Admin lists/searches all orders");
    check(res.json?.data?.orders?.length === 3, "Admin sees all 3 orders");
    res = await customer1.get("/api/orders/admin");
    expectStatus(res, 403, "Customer blocked from admin all orders");
    res = await vendor1.get("/api/orders/admin");
    expectStatus(res, 403, "Vendor blocked from admin all orders");

    res = await customer1.get("/api/orders/stats");
    expectStatus(res, 200, "Customer order stats works");
    check(res.json?.data?.stats?.total === 3 && res.json.data.stats.cancelled === 1, "Customer stats reflect orders");

    console.log("\n=== 7. Stripe Premium — checkout creation & unpaid verification (no webhooks) ===");
    res = await vendor1.post("/api/stripe/create-checkout-session", { userId: "fake", email: "fake@example.com" });
    expectStatus(res, 200, "Free vendor creates Stripe Checkout Session");
    check(typeof res.json?.data?.url === "string" && res.json.data.url.startsWith("https://checkout.stripe.com/"), "Checkout URL returned");
    check(typeof res.json?.data?.sessionId === "string" && res.json.data.sessionId.startsWith("cs_"), "Checkout session ID returned");
    state.stripeSessionId = res.json?.data?.sessionId;
    check(res.json?.data?.mode === "payment", "Checkout mode is one-time payment");

    res = await customer1.post("/api/stripe/create-checkout-session", {});
    expectStatus(res, 403, "Customer cannot create vendor Premium Checkout");

    res = await vendor2.post("/api/stripe/verify-payment", { sessionId: state.stripeSessionId });
    expectStatus(res, 403, "Another vendor cannot verify someone else's session");

    res = await vendor1.post("/api/stripe/verify-payment", { sessionId: "not-a-session" });
    expectStatus(res, 400, "Invalid session ID format rejected");

    res = await vendor1.post("/api/stripe/verify-payment", { sessionId: "cs_test_nonexistent_session_000" });
    expectStatus(res, 404, "Non-existent Stripe session rejected");

    res = await vendor1.post("/api/stripe/verify-payment", { sessionId: state.stripeSessionId });
    expectStatus(res, 400, "Unpaid Checkout Session never activates Premium");

    res = await vendor1.get("/api/stripe/status");
    expectStatus(res, 200, "Vendor payment status works");
    check(res.json?.data?.isPremium === false, "Vendor remains Free after unpaid verification");
    check(res.json?.data?.transactions?.length === 0, "No payment record created for unpaid session");
    check(res.json?.data?.maxItems === 3, "Free plan max items is 3");

    res = await vendor1.get(`/api/stripe/status?session_id=${state.stripeSessionId}`);
    expectStatus(res, 200, "Checkout session read-only status works");
    check(res.json?.data?.session?.paymentStatus === "unpaid" && res.json?.data?.session?.activated === false, "Session status reports unpaid and not activated");

    res = await anon.post("/api/stripe/webhook", { type: "checkout.session.completed" });
    expectStatus(res, 404, "No Stripe webhook endpoint exists");

    res = await vendor1.post("/api/auth/sign-up/email", {});
    // (sanity: auth path still handled by Better Auth, returns 400 not our API success wrapper)
    check(res.status === 400 || res.status === 422, "Better Auth routes remain mounted on Express");

    // Simulate only the already-premium guard (actual paid verification is tested separately).
    await db.collection("users").updateOne({ _id: toObjectId(vendor1Id) }, { $set: { subscriptionPlan: "premium" } });
    res = await vendor1.post("/api/stripe/create-checkout-session", {});
    expectStatus(res, 400, "Already-Premium vendor cannot create another Checkout Session");
    res = await vendor1.get("/api/stripe/status");
    check(res.json?.data?.isPremium === true && res.json?.data?.maxItems === null, "Premium vendor has unlimited items");
    await db.collection("users").updateOne({ _id: toObjectId(vendor1Id) }, { $set: { subscriptionPlan: "free", premiumSince: null } });

    console.log("\n=== 8. Admin users, block/unblock, menu management & dashboard stats ===");
    res = await customer1.get("/api/admin/users");
    expectStatus(res, 403, "Customer cannot list all users");
    res = await admin.get("/api/admin/users");
    expectStatus(res, 200, "Admin lists users");
    check(res.json?.data?.users?.every((user) => !("password" in user) && !("token" in user)), "User listing excludes sensitive auth fields");
    res = await admin.get("/api/admin/users?search=Vendor");
    expectStatus(res, 200, "Admin user search works");
    res = await admin.get("/api/admin/users?role=vendor&premium=false");
    expectStatus(res, 200, "Admin role + premium filters work");
    res = await admin.get("/api/admin/vendors");
    expectStatus(res, 200, "Admin vendors endpoint works");
    res = await admin.get("/api/admin/customers");
    expectStatus(res, 200, "Admin customers endpoint works");
    check(res.json?.data?.users?.every((user) => user.role === "customer"), "Customers endpoint returns only customers");

    const customer1Doc = await db.collection("users").findOne({ email: emails.customer1 });
    res = await admin.get(`/api/admin/users/${customer1Doc._id.toString()}`);
    expectStatus(res, 200, "Admin views user details");
    check(res.json?.data?.user?.email === emails.customer1 && !("accounts" in (res.json?.data || {})), "User details safe and scoped");

    res = await admin.patch(`/api/admin/users/${customer1Doc._id.toString()}/block`, {});
    expectStatus(res, 200, "Admin blocks customer");
    check(res.json?.data?.user?.isBlocked === true, "Blocked flag set");
    res = await customer1.get("/api/users/me");
    expectStatus(res, 403, "Blocked user's existing session denied on backend");
    res = await customer1.post("/api/orders", {
      itemId: state.item4,
      deliveryDate: futureDate(6),
      deliveryAddress: "House 10, Road 5, Dhanmondi, Dhaka",
    });
    expectStatus(res, 403, "Blocked user cannot place orders");
    res = await signin(new ApiClient(), emails.customer1, "Password1");
    expectStatus(res, 403, "Blocked user cannot sign in");
    res = await admin.patch(`/api/admin/users/${customer1Doc._id.toString()}/unblock`, {});
    expectStatus(res, 200, "Admin unblocks customer");
    res = await customer1.get("/api/users/me");
    expectStatus(res, 200, "Unblocked user's session works again");

    // Blocking a vendor must hide their storefront/items and block new orders and approvals.
    res = await vendor2.post("/api/menu-items", {
      ...menuBase,
      itemName: "Vendor Two Pending Special",
      category: "Classic Pizzas",
      price: 11.5,
      location: "Agrabad, Chattogram",
    });
    expectStatus(res, 201, "Vendor Two creates a pending item");
    state.item6 = res.json?.data?.item?.id;
    if (state.item6) createdItemIds.push(toObjectId(state.item6));

    const vendor2Doc = await db.collection("users").findOne({ email: emails.vendor2 });
    const vendor2Id = vendor2Doc._id.toString();
    res = await admin.patch(`/api/admin/users/${vendor2Id}/block`, {});
    expectStatus(res, 200, "Admin blocks vendor");
    res = await anon.get(`/api/menu-items/${state.item4}`);
    expectStatus(res, 404, "Blocked vendor's item detail hidden publicly");
    res = await anon.get("/api/menu-items?search=Chattogram%20Veggie%20Supreme");
    expectStatus(res, 200, "Public menu search works while vendor is blocked");
    check(res.json?.data?.pagination?.total === 0, "Blocked vendor's items excluded from public list");
    res = await anon.get(`/api/restaurants/${vendor2Id}`);
    expectStatus(res, 404, "Blocked vendor restaurant profile hidden publicly");
    res = await admin.patch(`/api/admin/menu-items/${state.item6}/approve`, {});
    expectStatus(res, 400, "Admin cannot approve item from blocked vendor");
    res = await customer1.post("/api/orders", {
      itemId: state.item4,
      deliveryDate: futureDate(7),
      deliveryAddress: "House 10, Road 5, Dhanmondi, Dhaka",
    });
    expectStatus(res, 400, "Customer cannot order from a blocked vendor");
    res = await admin.patch(`/api/admin/users/${vendor2Id}/unblock`, {});
    expectStatus(res, 200, "Admin unblocks vendor");
    res = await anon.get(`/api/menu-items/${state.item4}`);
    expectStatus(res, 200, "Unblocked vendor's item visible again");
    res = await admin.delete(`/api/admin/menu-items/${state.item6}`);
    expectStatus(res, 200, "Admin deletes pending vendor item");

    res = await admin.get("/api/admin/menu-items?category=Classic%20Pizzas");
    expectStatus(res, 200, "Admin filters menu items by category");
    check(res.json?.data?.items?.every((item) => item.category === "Classic Pizzas"), "Admin category filter correct");
    res = await admin.get("/api/admin/menu-items?search=Pepperoni");
    expectStatus(res, 200, "Admin searches menu items");
    res = await admin.patch(`/api/admin/menu-items/${state.item5}/status`, { status: "inactive" });
    expectStatus(res, 200, "Admin changes published item status to inactive");
    check(res.json?.data?.item?.status === "inactive", "Inactive status persisted");

    res = await vendor1.patch(`/api/menu-items/${state.item3}`, {
      description: "Fresh description after a slot opened up.",
    });
    expectStatus(res, 200, "Free vendor can resubmit rejected item after a slot opens");
    check(res.json?.data?.item?.status === "pending", "Resubmitted rejected item returns to pending review");

    res = await admin.delete(`/api/admin/menu-items/${state.item5}`);
    expectStatus(res, 200, "Admin deletes menu item");

    res = await admin.get("/api/admin/stats");
    expectStatus(res, 200, "Admin dashboard stats API works");
    const stats = res.json?.data || {};
    check(
      stats.users?.vendors >= 2 &&
        stats.users?.customers >= 2 &&
        stats.menuItems?.approved >= 2 &&
        stats.orders?.total >= 3 &&
        Array.isArray(stats.charts?.monthlyOrders) &&
        stats.charts.monthlyOrders.length === 6,
      "Admin stats and charts contain real aggregated data"
    );

    res = await vendor1.get("/api/dashboard/vendor");
    expectStatus(res, 200, "Vendor dashboard stats API works");
    check(res.json?.data?.stats?.totalMenuItems >= 2 && res.json?.data?.subscription?.plan === "free", "Vendor dashboard data scoped and real");
    res = await customer1.get("/api/dashboard/customer");
    expectStatus(res, 200, "Customer dashboard stats API works");
    check(res.json?.data?.stats?.totalOrders === 3 && res.json?.data?.recentOrders?.length === 3, "Customer dashboard data scoped and real");

    res = await admin.get("/api/stripe/transactions");
    expectStatus(res, 200, "Admin transaction listing works");
    const adminTransactions = res.json?.data?.transactions || [];
    check(
      !adminTransactions.some(
        (tx) => tx.stripeSessionId === state.stripeSessionId || tx.vendorId === vendor1Id
      ),
      "No fake transaction exists for the unpaid test vendor/session"
    );

    res = await admin.get("/api/admin/not-found");
    expectStatus(res, 404, "Unknown API route returns JSON 404");
  } finally {
    console.log("\n=== Cleanup test records ===");
    try {
      const testUsers = await db.collection("users").find({ email: { $regex: `^${PREFIX.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}` } }).toArray();
      const allIds = [...new Set([...createdUserIds.filter(Boolean).map((id) => id.toString()), ...testUsers.map((u) => u._id.toString())])];
      const objectIds = allIds.map(toObjectId).filter(Boolean);
      await db.collection("menuItems").deleteMany({
        $or: [
          { _id: { $in: createdItemIds.filter(Boolean) } },
          { vendorId: { $in: allIds } },
        ],
      });
      await db.collection("orders").deleteMany({
        $or: [
          { _id: { $in: createdOrderIds.filter(Boolean) } },
          { customerId: { $in: allIds } },
          { vendorId: { $in: allIds } },
        ],
      });
      await db.collection("transactions").deleteMany({
        $or: [
          { _id: { $in: createdTransactionIds.filter(Boolean) } },
          { vendorId: { $in: allIds } },
        ],
      });
      await db.collection("sessions").deleteMany({ userId: { $in: objectIds } });
      await db.collection("accounts").deleteMany({ userId: { $in: objectIds } });
      await db.collection("users").deleteMany({ email: { $regex: `^${PREFIX.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}` } });
      console.log("Test users, menu items, orders and transactions removed.");
    } catch (cleanupError) {
      console.error("Cleanup warning:", cleanupError.message);
    }
  }

  const failed = results.filter((result) => !result.ok);
  console.log(`\n===== TEST SUMMARY: ${results.length - failed.length}/${results.length} passed, ${failed.length} failed =====`);
  if (failed.length) {
    console.log("Failed checks:");
    for (const fail of failed) console.log(` - ${fail.label}${fail.extra ? `: ${fail.extra}` : ""}`);
  }
  await closeDB();
  process.exitCode = failed.length ? 1 : 0;
}

main().catch(async (error) => {
  console.error("Test runner crashed:", error);
  try {
    await closeDB();
  } catch {}
  process.exitCode = 1;
});
