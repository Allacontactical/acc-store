import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { extname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import worker from "../src/index.js";
import { catalogInsert } from "../src/catalog.mjs";
import { createGuestOrder } from "../src/guest-orders.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const require = process.env.ACC_TEST_MODULES
  ? createRequire(join(process.env.ACC_TEST_MODULES, "../package.json"))
  : createRequire(import.meta.url);
const { Miniflare, convertV4MiniflareOptions } = require("miniflare");
const { chromium } = require("playwright-core");
const catalogURL = "https://catalog.acc-test.invalid/products.json";
const telegramURL = "https://api.telegram.org/botfake-test-only/sendMessage";
const adminToken = "a".repeat(64), customerToken = "b".repeat(64);
const catalog = [
  { id: "2901739399", title: "Тестова куртка", price: 1250.5, quantity: "6", category: "Мисливські шапки, кепки, бафи." },
  { id: "102", title: "Тестові рукавиці", price: 250, quantity: "6", category: "Мисливські шапки, кепки, бафи." },
  { id: "103", title: "Прихований товар", price: 100, hidden: true },
  { id: "104", title: "Недоступний товар", price: 100, availability_status: "out_of_stock" }
].map(product => ({
  ...product, image: "/assets/favicon.svg", images: ["/assets/favicon.svg"], currency: "UAH"
}));

let mf, db, server, origin, browser;
let telegramMode = "ok", telegramAttempts = [], unexpectedEgress = [];
const forwardPaths = new Set(["/orders/guest", "/admin/orders", "/admin/orders/notify", "/admin/me",
  "/catalog/products", "/admin/catalog/product", "/admin/catalog/photos", "/admin/catalog/visibility", "/internal/catalog-storage-check", "/admin/import/batches", "/admin/manual-product", "/admin/import/items", "/admin/import/item", "/admin/import/publish", "/catalog/size-stock", "/account/me", "/account/cart", "/admin.html", "/xlsx-reader.js", "/auth/start", "/auth/status"]);
const mime = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".mjs": "text/javascript",
  ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".jpg": "image/jpeg"
};
const livePolicy = [
  "default-src 'none'", "script-src 'self' 'unsafe-inline'", "style-src 'self' 'unsafe-inline'",
  "connect-src 'self'", "img-src 'self' data:", "font-src 'self'", "form-action 'self'"
].join("; ");

function payload(overrides = {}) {
  return {
    request_id: randomUUID(), first_name: "Тест", last_name: "Покупець", phone: "0500000000",
    city: "Тестове місто", warehouse: "Тестове відділення № 1", items: [{ id: "2901739399", size: "XL", quantity: 1 }],
    total_cents: 125050, ...overrides
  };
}

function headers(token) {
  return token ? { Authorization: "Bearer " + token } : {};
}

async function api(path, { method = "GET", token, data, requestHeaders } = {}) {
  return mf.dispatchFetch(origin + path, {
    method, headers: { ...headers(token), ...(data && { "Content-Type": "application/json" }), ...requestHeaders },
    body: data ? JSON.stringify(data) : undefined
  });
}

const submit = (data, requestHeaders) => api("/orders/guest", { method: "POST", data, requestHeaders });

async function until(check, assertion = "Timed out") {
  for (let attempts = 0; attempts < 60; attempts++) {
    if (await check()) return;
    await delay(40);
  }
  assert.fail(assertion);
}

async function orderStatus(number) {
  return (await db.prepare("SELECT notification_status FROM guest_orders WHERE order_number = ?").bind(number).first())?.notification_status;
}

before(async () => {
  mf = new Miniflare(convertV4MiniflareOptions({
    workers: [{
      name: "acc-guest-integration",
      compatibilityDate: "2026-10-16",
      modulesRoot: root,
      modules: ["src/index.js", "src/guest-orders.mjs", "src/catalog.mjs", "src/product-page.mjs", "src/merchant-feed.mjs", "src/merchant-additional.mjs", "src/merchant-tsv.mjs", "src/merchant-offers.mjs", "checkout-rules.mjs"].map(path => ({
        type: "ESModule", path: join(root, path)
      })),
      d1Databases: { DB: "acc-guest-in-memory" },
      r2Buckets: { PRODUCT_IMAGES: "acc-test-photos" },
      bindings: {
        GUEST_ORDER_ENABLED: "true", GUEST_ORDER_TELEGRAM_ENABLED: "true",
        ACC_CONTENTS_TOKEN: "fake-github-test-only", TELEGRAM_BOT_TOKEN: "fake-test-only", ADMIN_TELEGRAM_ID: "99001",
        TELEGRAM_BOT_USERNAME: "Allacontactical_bot", TELEGRAM_WEBHOOK_SECRET: "integration-test-webhook-secret"
      },
      serviceBindings: {
        ASSETS: async request => {
          const path = new URL(request.url).pathname;
          const content = await readFile(join(root, "admin-site", path), "utf8");
          return new Response(content.replace("API=location.origin;", 'API=location.origin + "/_api";'),
            { headers: { "Content-Type": mime[extname(path)] } });
        }
      },
      outboundService: async request => {
        if (request.url === catalogURL) return Response.json(catalog);
        if (request.url === telegramURL) {
          telegramAttempts.push(await request.json());
          if (telegramMode === "delayed") await delay(160);
          if (telegramMode === "timeout") await delay(5200);
          return Response.json({ ok: !["error", "api_error"].includes(telegramMode) },
            { status: telegramMode === "error" ? 502 : 200 });
        }
        unexpectedEgress.push(new URL(request.url).origin);
        return new Response(null, { status: 502 });
      }
    }]
  }));
  await mf.ready;
  db = await mf.getD1Database("DB");
  for (const name of (await readdir(join(root, "migrations"))).sort()) {
    const sql = (await readFile(join(root, "migrations", name), "utf8")).replace(/^\s*--.*$/gm, "");
    const statements = sql.match(/CREATE TRIGGER[\s\S]*?^END;|[^\s;][^;]*;/gm) || [];
    for (const sql of statements) await db.prepare(sql.trim()).run();
    if (name === "0006_customer_orders.sql") {
      await db.prepare("INSERT INTO customer_orders (id, name, phone, product, city) VALUES (?, ?, ?, ?, ?)")
        .bind("old-test-inquiry", "Тест", "0500000000", "Старий запит", "Київ").run();
    }
  }
  await db.batch(catalog.map(product => catalogInsert(db, product)));
  for (const [token, id] of [[adminToken, "99001"], [customerToken, "99002"]]) {
    const user = await db.prepare("INSERT INTO users(telegram_user_id) VALUES (?) RETURNING id").bind(id).first();
    const hash = createHash("sha256").update(token).digest("hex");
    await db.prepare("INSERT INTO sessions(user_id, token_hash, expires_at) VALUES (?, ?, ?)")
      .bind(user.id, hash, "2099-01-01").run();
  }
  await db.prepare("INSERT INTO user_carts(user_id, items_json) VALUES (2, ?)").bind('{"2901739399":2}').run();

  server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, origin);
      let result;
      if (url.pathname.startsWith("/_api/")) {
        const path = url.pathname.slice("/_api".length);
        if (!forwardPaths.has(path)) {
          response.writeHead(404).end();
          return;
        }
        const chunks = [];
        for await (const part of request) chunks.push(part);
        const headers = Object.fromEntries(Object.entries(request.headers).filter(([key]) =>
          ["content-type", "authorization", "origin"].includes(key)));
        result = await mf.dispatchFetch(origin + path + url.search, {
          method: request.method, headers, body: chunks.length ? Buffer.concat(chunks) : undefined
        });
      } else if (url.pathname === "/products.json") {
        result = Response.json(catalog);
      } else {
        const path = url.pathname === "/" ? "/index.html" : url.pathname;
        if (!/^\/(?:assets\/)?[a-z0-9][a-z0-9.-]*$/i.test(path) || !mime[extname(path)]) {
          response.writeHead(404).end();
          return;
        }
        const content = await readFile(join(root, path));
        result = new Response(content, { headers: { "Content-Type": mime[extname(path)] } });
      }
      const responseHeaders = Object.fromEntries(result.headers);
      responseHeaders["content-security-policy"] ??= livePolicy;
      response.writeHead(result.status, responseHeaders);
      response.end(Buffer.from(await result.arrayBuffer()));
    } catch {
      response.writeHead(404).end();
    }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  await browser?.close();
  if (server) await new Promise(resolve => server.close(resolve));
  await mf?.dispose();
  assert.deepEqual(unexpectedEgress, []);
});

test("D1 saves server-priced COD order and notifies the owner without contact data", async () => {
  const response = await submit(payload({ items: [{ id: "2901739399", size: " xl ", quantity: 2 }], total_cents: 250100 }));
  assert.equal(response.status, 201, await response.clone().text());
  const { order_id, total_cents } = await response.json();
  assert.match(order_id, /^ACC-[0-9A-HJKMNP-TV-Z]{7}$/);
  assert.equal(total_cents, 250100);
  await until(async () => await orderStatus(order_id) === "sent");
  const order = await db.prepare("SELECT * FROM guest_orders WHERE order_number = ?").bind(order_id).first();
  assert.equal(order.payment_method, "cash_on_delivery");
  assert.equal(order.phone, "+380500000000");
  assert.equal(order.warehouse, "Тестове відділення № 1");
  assert.deepEqual(JSON.parse(order.items_json), [
    { id: "2901739399", size: "XL", quantity: 2, title: "Тестова куртка", unit_price_cents: 125050, subtotal_cents: 250100, catalog_revision: 1 }
  ]);
  const message = telegramAttempts.find(item => item.text.includes(order_id));
  assert.equal(message.chat_id, "99001");
  assert.doesNotMatch(message.text, /500000000|Покупець/);
});

test("concurrent identical submissions save and notify once, altered replay conflicts", async () => {
  const request = payload();
  const responses = await Promise.all([submit(request), submit(request), submit(request)]);
  assert.deepEqual(responses.map(response => response.status).sort(), [200, 200, 201]);
  const orders = await Promise.all(responses.map(response => response.json()));
  const number = orders[0].order_id;
  assert.equal(new Set(orders.map(order => order.order_id)).size, 1);
  assert.equal((await submit({ ...request, city: "Інше місто" })).status, 409);
  await until(async () => await orderStatus(number) === "sent");
  assert.equal(telegramAttempts.filter(item => item.text.includes(number)).length, 1);
});

test("a forced short-number collision retries atomically and exhaustion saves nothing", async t => {
  const first = await submit(payload());
  const { order_id: existing } = await first.json();
  await until(async () => await orderStatus(existing) === "sent");
  const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  const bytesOf = number => [...number.slice(4)].map(ch => alphabet.indexOf(ch).toString(16).padStart(2, "0")).join("");
  const available = ["ACC-7654321", "ACC-1234567"].find(number => number !== existing);
  const numbers = [existing, available];
  const env = { DB: db, ADMIN_TELEGRAM_ID: "99001", GUEST_ORDER_ENABLED: "true", GUEST_ORDER_CATALOG_URL: catalogURL };
  t.mock.method(globalThis, "fetch", async url => {
    assert.equal(url, catalogURL);
    return Response.json(catalog);
  });
  const request = data => new Request(origin + "/orders/guest", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data)
  });
  const deps = {
    json: (data, status) => Response.json(data, { status }),
    sha256: value => createHash("sha256").update(value).digest("hex"),
    allowedOrigins: new Set(),
    randomToken: length => { assert.equal(length, 7); return bytesOf(numbers.shift()); }
  };
  const recovered = await createGuestOrder(request(payload()), env, null, deps);
  assert.equal(recovered.status, 201);
  assert.equal((await recovered.json()).order_id, available);
  assert.equal(await orderStatus(available), "pending");
  const pausedNotify = await worker.fetch(new Request(origin + "/admin/orders/notify?order=" + available, {
    method: "POST", headers: headers(adminToken)
  }), env);
  assert.equal(pausedNotify.status, 503);
  assert.equal(await orderStatus(available), "pending");
  assert.equal(numbers.length, 0);

  const exhausted = payload();
  let attempts = 0;
  const unavailable = await createGuestOrder(request(exhausted), env, null, {
    ...deps, randomToken: () => { attempts++; return bytesOf(existing); }
  });
  assert.equal(unavailable.status, 503);
  assert.equal(attempts, 5);
  assert.equal(await db.prepare("SELECT order_number FROM guest_orders WHERE request_id = ?").bind(exhausted.request_id).first(), null);
});

test("rollout gate pauses new orders but preserves old numbers, admin access and existing requests", async () => {
  const data = payload();
  const response = await submit(data);
  const { order_id } = await response.json();
  await until(async () => await orderStatus(order_id) === "sent");
  const legacy = "ACC-" + "AB12".repeat(6);
  await db.prepare("UPDATE guest_orders SET order_number = ? WHERE order_number = ?").bind(legacy, order_id).run();
  const paused = { DB: db, ADMIN_TELEGRAM_ID: "99001", GUEST_ORDER_TELEGRAM_ENABLED: "true" };
  const send = (path, method, body, token) => worker.fetch(new Request(origin + path, {
    method, headers: { "Content-Type": "application/json", ...headers(token) }, body: body && JSON.stringify(body)
  }), paused);
  const blocked = await send("/orders/guest", "POST", payload());
  assert.equal(blocked.status, 503);
  assert.deepEqual(await blocked.json(), { error: "checkout_paused" });
  assert.equal((await (await send("/orders/guest", "POST", data)).json()).order_id, legacy);
  const status = await send("/admin/orders?order=" + legacy, "PATCH", { previous_status: "new", status: "confirmed" }, adminToken);
  assert.deepEqual(await status.json(), { status: "confirmed" });
  const notification = await send("/admin/orders/notify?order=" + legacy, "POST", null, adminToken);
  assert.deepEqual(await notification.json(), { notification_status: "sent" });
  const oldInquiry = await db.prepare("SELECT product FROM customer_orders WHERE id = ?").bind("old-test-inquiry").first();
  assert.equal(oldInquiry.product, "Старий запит");
});

test("rejects altered quotes, hidden products, excessive quantities, bad contacts and unknown origins", async () => {
  const start = await db.prepare("SELECT COUNT(*) AS count FROM guest_orders").first();
  for (const [overrides, status, error, requestHeaders] of [
    [{ total_cents: 1 }, 409, "price_changed"],
    [{ items: [{ id: "103", quantity: 1, size: "" }] }, 409, "item_unavailable"],
    [{ items: [{ id: "104", quantity: 1, size: "" }] }, 409, "item_unavailable"],
    [{ items: [{ id: "2901739399", quantity: 7, size: "" }] }, 409, "item_unavailable"],
    [{ warehouse: "" }, 400, "invalid_order"],
    [{}, 403, "origin_not_allowed", { Origin: "https://acc-preview.vercel.app" }]
  ]) {
    const response = await submit(payload(overrides), requestHeaders);
    assert.equal(response.status, status);
    assert.equal((await response.json()).error, error);
  }
  const oversized = await mf.dispatchFetch(origin + "/orders/guest", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...payload(), unused: "x".repeat(25000) })
  });
  assert.equal(oversized.status, 400);
  assert.deepEqual(await db.prepare("SELECT COUNT(*) AS count FROM guest_orders").first(), start);
});

test("order survives Telegram failure and only the owner can retry or read orders", async () => {
  telegramMode = "error";
  try {
    const response = await submit(payload());
    assert.equal(response.status, 201);
    const { order_id } = await response.json();
    await until(async () => await orderStatus(order_id) === "failed");
    for (const token of [undefined, customerToken]) {
      assert.equal((await api("/admin/orders", { token })).status, 403);
      assert.equal((await api("/admin/orders/notify?order=" + order_id, { token, method: "POST" })).status, 403);
    }
    telegramMode = "ok";
    const retried = await api("/admin/orders/notify?order=" + order_id, { token: adminToken, method: "POST" });
    assert.deepEqual(await retried.json(), { notification_status: "sent" });
    const listed = await api("/admin/orders", { token: adminToken });
    assert.equal(listed.headers.get("Cache-Control"), "no-store");
    const body = await listed.json();
    assert.equal(body.orders[0].order_number, order_id);
    assert.equal(body.orders[0].last_name, "Покупець");
    assert.equal(body.orders[0].request_id, undefined);
    assert.equal((await api("/admin/orders?before=-1", { token: adminToken })).status, 400);
  } finally {
    telegramMode = "ok";
  }
});

test("Telegram HTTP 200 with ok:false fails, and simultaneous retries recover a stale claim once", async () => {
  telegramMode = "api_error";
  try {
    const response = await submit(payload());
    const { order_id } = await response.json();
    assert.equal(response.status, 201);
    await until(async () => await orderStatus(order_id) === "failed");
    await db.prepare("UPDATE guest_orders SET notification_status = 'sending', notification_attempt_at = unixepoch() - 61 WHERE order_number = ?")
      .bind(order_id).run();
    const retry = () => api("/admin/orders/notify?order=" + order_id, { token: adminToken, method: "POST" });
    telegramMode = "delayed";
    const replies = await Promise.all([retry(), retry()]);
    assert.deepEqual(replies.map(reply => reply.status), [200, 200]);
    await until(async () => await orderStatus(order_id) === "sent");
    assert.equal(telegramAttempts.filter(attempt => attempt.text.includes(order_id)).length, 2);
    assert.deepEqual(await (await retry()).json(), { notification_status: "sent" });
    assert.equal(telegramAttempts.filter(attempt => attempt.text.includes(order_id)).length, 2);
  } finally {
    telegramMode = "ok";
  }
});

test("Telegram timeout marks the notification failed without losing the saved order", async () => {
  telegramMode = "timeout";
  try {
    const response = await submit(payload());
    assert.equal(response.status, 201);
    const { order_id } = await response.json();
    assert.ok(await db.prepare("SELECT order_number FROM guest_orders WHERE order_number = ?").bind(order_id).first());
    let status;
    for (let attempt = 0; attempt < 65; attempt++) {
      status = await orderStatus(order_id);
      if (status === "failed") break;
      await delay(100);
    }
    assert.equal(status, "failed");
  } finally {
    telegramMode = "ok";
  }
});

test("only the owner can update order status and concurrent edits cannot overwrite it", async () => {
  const created = await submit(payload());
  const { order_id } = await created.json();
  const path = "/admin/orders?order=" + order_id;
  const patch = (token, previous_status, status) => api(path, { token, method: "PATCH", data: { previous_status, status } });
  assert.equal((await patch(customerToken, "new", "confirmed")).status, 403);
  assert.equal((await patch(adminToken, "new", "unknown")).status, 400);
  assert.deepEqual(await (await patch(adminToken, "new", "confirmed")).json(), { status: "confirmed" });
  assert.equal((await patch(adminToken, "new", "cancelled")).status, 409);
  assert.deepEqual(await (await patch(adminToken, "confirmed", "shipped")).json(), { status: "shipped" });

  const migratedId = "ACC-test-1";
  await db.prepare("UPDATE guest_orders SET order_number = ? WHERE order_number = ?").bind(migratedId, order_id).run();
  const migrated = await api("/admin/orders?order=" + migratedId, {
    token: adminToken, method: "PATCH", data: { previous_status: "shipped", status: "completed" }
  });
  assert.deepEqual(await migrated.json(), { status: "completed" });
});

test("admin panel uses a recent owner session and a restrictive browser policy", async () => {
  const owner = await api("/admin/me", { token: adminToken });
  assert.equal(owner.status, 200);
  assert.equal(owner.headers.get("Cache-Control"), "no-store");
  assert.equal((await api("/admin/me", { token: adminToken, requestHeaders: { Origin: "https://allacontactical.com.ua" } })).status, 403);
  assert.equal((await api("/admin/me", { token: customerToken })).status, 403);

  const hash = createHash("sha256").update(adminToken).digest("hex");
  const session = await db.prepare("SELECT created_at FROM sessions WHERE token_hash = ?").bind(hash).first();
  try {
    await db.prepare("UPDATE sessions SET created_at = ? WHERE token_hash = ?").bind("2020-01-01T00:00:00.000Z", hash).run();
    assert.equal((await api("/admin/me", { token: adminToken })).status, 403);
    assert.equal((await api("/account/me", { token: adminToken })).status, 200);
  } finally {
    await db.prepare("UPDATE sessions SET created_at = ? WHERE token_hash = ?").bind(session.created_at, hash).run();
  }

  const page = await api("/admin.html");
  const policy = page.headers.get("Content-Security-Policy");
  assert.equal(page.headers.get("X-Frame-Options"), "DENY");
  assert.equal(page.headers.get("Cache-Control"), "no-store");
  assert.match(policy, /script-src 'sha256-[^']+'/);
  assert.match(policy, /frame-ancestors 'none'/);
  assert.match(policy, /worker-src 'self'/);
  assert.equal(policy.includes("cdn.sheetjs.com"), false);
  const reader = await api("/xlsx-reader.js");
  assert.match(reader.headers.get("Content-Security-Policy"), /default-src 'none'.*xlsx-0\.20\.3/);
});

test("rate limit rejects new orders and leaves confirmed retries readable", async () => {
  const simulation = new Miniflare(convertV4MiniflareOptions({ workers: [{
    name: "rate-limit", compatibilityDate: "2026-10-16", modulesRoot: root,
    modules: ["src/index.js", "src/guest-orders.mjs", "src/catalog.mjs", "src/product-page.mjs", "src/merchant-feed.mjs", "src/merchant-additional.mjs", "src/merchant-tsv.mjs", "src/merchant-offers.mjs", "checkout-rules.mjs"].map(path => ({ type: "ESModule", path: join(root, path) })),
    d1Databases: { DB: "acc-rate-limit-test" },
    bindings: { GUEST_ORDER_ENABLED: "true", GUEST_ORDER_CATALOG_URL: catalogURL },
    ratelimits: { GUEST_ORDER_RATE: { namespace_id: "1001", simple: { limit: 1, period: 60 } } },
    outboundService: request => {
      assert.equal(request.url, catalogURL);
      return Response.json(catalog);
    }
  }] }));
  try {
    const database = await simulation.getD1Database("DB");
    for (const sql of (await readFile(join(root, "migrations/0007_guest_orders.sql"), "utf8")).split(";").filter(sql => sql.trim())) {
      await database.prepare(sql).run();
    }
    const send = data => simulation.dispatchFetch(origin + "/orders/guest", {
      method: "POST", headers: { "Content-Type": "application/json", "CF-Connecting-IP": "192.0.2.1" },
      body: JSON.stringify(data)
    });
    const data = payload();
    assert.equal((await send(data)).status, 201);
    assert.equal((await send(payload())).status, 429);
    assert.equal((await send(data)).status, 200);
  } finally {
    await simulation.dispose();
  }
});

async function mobile(t, width, height) {
  browser ??= await chromium.launch({ executablePath: process.env.ACC_CHROMIUM || "/usr/bin/chromium",
    headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-features=Translate"] });
  const context = await browser.newContext({ viewport: { width, height }, locale: "en-US", isMobile: true, hasTouch: true });
  t.after(() => context.close());
  await context.route("**/*", route => route.request().url().startsWith(origin + "/") ? route.continue() : route.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  return page;
}

async function text(page, selector, regex) {
  await page.waitForFunction(({ selector, source }) => new RegExp(source).test(document.querySelector(selector)?.textContent),
    { selector, source: regex.source });
}

async function noOverflow(page) {
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
}

async function checkUkrainianCart(page) {
  assert.equal(await page.locator("html").getAttribute("lang"), "uk");
  assert.equal(await page.locator('meta[name="google"]').getAttribute("content"), "notranslate");
  const icon = page.locator('header a[href="./checkout.html"] .acc-cart-icon');
  await icon.waitFor({ state: "visible" });
  await page.waitForFunction(() => document.querySelector(".acc-cart-icon")?.naturalWidth > 0);
  assert.match(await icon.locator("..").textContent(), /Кошик/);
}

test("mobile 390px: home, category and catalog share the cart through guest checkout", async t => {
  const page = await mobile(t, 390, 844);
  await page.goto(origin + "/index.html");
  await checkUkrainianCart(page);
  await page.locator('[data-acc-add="2901739399"]').click();
  await text(page, "[data-acc-count]", /^1$/);
  await page.goto(origin + "/hunting-headwear.html");
  await checkUkrainianCart(page);
  await page.locator('[data-acc-add="102"]').click();
  await text(page, "[data-acc-count]", /^2$/);
  await page.goto(origin + "/catalog.html");
  await checkUkrainianCart(page);
  await page.locator('[data-acc-add="2901739399"]').click();
  await text(page, "[data-acc-count]", /^3$/);
  await page.locator('header a[href="./checkout.html"]').click();
  assert.equal(await page.locator("html").getAttribute("translate"), "no");
  await page.getByRole("heading", { name: "Кошик", exact: true }).waitFor();
  await page.locator(".checkout-row").nth(1).waitFor();
  assert.equal(await page.locator(".checkout-row").count(), 2);
  await noOverflow(page);
  await page.waitForFunction(() => [...document.querySelectorAll(".checkout-row img")].every(image => image.complete && image.naturalWidth));
  const jacket = page.locator(".checkout-row").filter({ hasText: "Тестова куртка" });
  await jacket.locator("input").fill("l");
  await jacket.locator("input").press("Tab");
  await jacket.getByRole("button", { name: /Збільшити/ }).click();
  await text(page, "#checkout-total", /4\s?001[,.]50/);
  await page.locator(".checkout-row").filter({ hasText: "Тестові рукавиці" }).getByRole("button", { name: /Видалити/ }).click();
  await text(page, "#checkout-total", /3\s?751[,.]50/);
  await page.locator('input[name="first_name"]').fill("Мобільний");
  await page.locator('input[name="last_name"]').fill("Тест");
  await page.locator('input[name="phone"]').fill("0000000");
  await page.locator('input[name="city"]').fill("Тестове місто");
  await page.locator('input[name="warehouse"]').fill("Тестове відділення №5");
  const submitButton = page.getByRole("button", { name: "Підтвердити замовлення" });
  await submitButton.click();
  await text(page, "#checkout-status", /український номер/);
  await page.locator('input[name="phone"]').fill("0500000000");
  assert.equal(await page.evaluate(() => localStorage.getItem("acc_account_session_v1")), null);
  const orderRoute = origin + "/_api/orders/guest";
  let firstId;
  await page.route(orderRoute, async route => {
    const data = route.request().postDataJSON();
    firstId = data.request_id;
    assert.equal((await route.fetch()).status(), 201);
    await route.abort();
  }, { times: 1 });
  await submitButton.click();
  await text(page, "#checkout-status", /Повторіть спробу/);
  assert.equal(await page.locator(".checkout-row").count(), 1);
  const replay = page.waitForResponse(response => response.url() === orderRoute);
  await submitButton.click();
  const confirmed = await replay;
  assert.equal(confirmed.status(), 200);
  assert.equal(confirmed.request().postDataJSON().request_id, firstId);
  await text(page, "#checkout-status", /ACC-[0-9A-HJKMNP-TV-Z]{7}/);
  const number = (await page.locator("#checkout-status").textContent()).match(/ACC-[0-9A-HJKMNP-TV-Z]{7}/)[0];
  await text(page, "#checkout-items", /Кошик порожній/);
  const row = await db.prepare("SELECT items_json FROM guest_orders WHERE order_number = ?").bind(number).first();
  assert.equal(JSON.parse(row.items_json)[0].size, "L");
  assert.equal(JSON.parse(row.items_json)[0].quantity, 3);
});

test("mobile 320px: previous guest and account carts merge once, with a visible compact layout", async t => {
  const page = await mobile(t, 320, 640);
  await page.addInitScript(({ token }) => {
    if (!localStorage.getItem("seeded")) {
      localStorage.setItem("accCart", '["2901739399","102"]');
      localStorage.setItem("acc_account_session_v1", token);
      localStorage.setItem("seeded", "1");
    }
  }, { token: customerToken });
  await page.goto(origin + "/account.html");
  await text(page, "[data-acc-count]", /^3$/);
  await page.locator('header a[href="./checkout.html"]').click();
  await text(page, "#checkout-total", /2\s?751[,.]00/);
  await noOverflow(page);
  await page.locator(".checkout-row").filter({ hasText: "Тестова куртка" }).getByRole("button", { name: /Видалити/ }).click();
  await page.goto(origin + "/account.html");
  await page.locator("#cabinetCatalog .shop-card").first().waitFor();
  await text(page, "[data-acc-count]", /^1$/);
});

test("mobile 412px: owner sees order details and preview origin cannot submit", async t => {
  const page = await mobile(t, 412, 915);
  await page.addInitScript(({ token }) => sessionStorage.setItem("acc_admin_session", token), { token: adminToken });
  await page.goto(origin + "/_api/admin.html");
  await page.locator("details.order-card").first().locator("summary").click();
  assert.match(await page.locator("details.order-card").first().textContent(), /Новая почта.*Оплата при получении/);
  const order = page.locator("details.order-card").first();
  await order.getByLabel("Статус", { exact: true }).selectOption("confirmed");
  await order.getByRole("button", { name: "Сохранить статус" }).click();
  await order.getByText("Статус сохранён.").waitFor();
  assert.match(await order.locator("summary").textContent(), /Подтверждён/);
  await noOverflow(page);

  const previewOrigin = "https://feature-preview.vercel.app";
  let posted = false;
  await page.context().route(previewOrigin + "/**", async route => {
    const url = new URL(route.request().url());
    if (route.request().method() === "POST") { posted = true; return route.abort(); }
    const result = await fetch(origin + url.pathname);
    await route.fulfill({ status: result.status, headers: Object.fromEntries(result.headers), body: Buffer.from(await result.arrayBuffer()) });
  });
  await page.addInitScript(() => {
    if (location.hostname.endsWith("vercel.app")) localStorage.setItem("accCart", '["2901739399"]');
  });
  await page.goto(previewOrigin + "/checkout.html");
  await text(page, "#checkout-preview", /недоступне/);
  assert.equal(await page.getByRole("button", { name: "Підтвердити замовлення" }).isDisabled(), true);
  assert.equal(posted, false);
});

test("one physical XL unit is reserved once, a different size remains independent, and cancellation releases stock", async () => {
  const sku = { id: "701", title: "Тестовий костюм", currency: "UAH", price: 20,
    size_stock: [{ size: "XL", quantity: 1 }, { size: "M", quantity: 1 }] };
  await catalogInsert(db,sku).run();
  const order = size => payload({ items: [{ id: sku.id, size, quantity: 1 }], total_cents: 2000 });
  const first = order("xl"), second = order("XL");
  const before = await (await api("/catalog/size-stock?ids=701")).json();
  assert.equal(before.stock[sku.id][0].quantity, 1);
  const responses = await Promise.all([submit(first), submit(second)]);
  assert.deepEqual(responses.map(response => response.status).sort(), [201, 409]);
  const winner = responses.findIndex(response => response.status === 201);
  assert.deepEqual(await responses[1 - winner].json(), { error: "item_unavailable" });
  const { order_id } = await responses[winner].json();
  assert.equal((await submit(winner ? second : first)).status, 200);
  assert.ok((await db.prepare("SELECT items_json FROM guest_orders WHERE order_number = ?").bind(order_id).first()).items_json.includes('"size":"XL"'));
  await until(() => telegramAttempts.some(message => message.text.includes(order_id) && message.text.includes("XL × 1")));
  assert.deepEqual((await (await api("/catalog/size-stock?ids=701")).json()).stock[sku.id],
    [{ size: "XL", quantity: 0 }, { size: "M", quantity: 1 }]);
  assert.equal((await submit(order("XS"))).status, 409);
  assert.equal((await submit(order("M"))).status, 201);
  assert.equal((await api("/admin/orders?order=" + order_id, {
    method: "PATCH", token: adminToken, data: { previous_status: "new", status: "cancelled" }
  })).status, 200);
  assert.equal((await submit(order("XL"))).status, 201);
  assert.equal((await api("/admin/orders?order=" + order_id, {
    method: "PATCH", token: adminToken, data: { previous_status: "cancelled", status: "new" }
  })).status, 409);
});

test("mobile selection keeps M and XL separate in the cart and enforces available units", async t => {
  await catalogInsert(db,{ id: "702", title: "Розмірний комплект", currency: "UAH", price: 225,
    category: "Мисливські шапки, кепки, бафи.", size_stock: [{ size: "M", quantity: 2 }, { size: "XL", quantity: 1 }] }).run();
  const page = await mobile(t, 390, 844);
  await page.goto(origin + "/catalog.html");
  const add = page.locator('[data-acc-add="702"]');
  for (const size of ["XL", "M"]) {
    await add.click();
    await page.getByRole("dialog").getByRole("combobox").selectOption(size);
    await page.getByRole("dialog").getByRole("button", { name: "Додати до кошика" }).click();
    await page.getByRole("dialog").waitFor({ state: "hidden" });
    await text(page, "[data-acc-count]", size === "XL" ? /^1$/ : /^2$/);
  }
  await page.goto(origin + "/checkout.html");
  const rows = page.locator(".checkout-row");
  await rows.nth(1).waitFor();
  assert.deepEqual(await rows.locator("select").evaluateAll(selects => selects.map(x => x.value)), ["XL", "M"]);
  assert.equal(await rows.nth(0).getByRole("button", { name: /Збільшити/ }).isDisabled(), true);
  assert.equal(await rows.nth(1).getByRole("button", { name: /Збільшити/ }).isEnabled(), true);
  await noOverflow(page);
});

test("the existing admin creates, publishes, edits and hides a sized product without any GitHub calls", async t => {
  const page = await mobile(t, 412, 915);
  await page.addInitScript(({ token }) => sessionStorage.setItem("acc_admin_session", token), { token: adminToken });
  await page.goto(origin + "/_api/admin.html");
  await page.locator("#manualTitle").fill("Новый тестовый товар");
  await page.locator("#manualPrice").fill("225");
  const availableCategories = page.locator("#manualCategory option");
  await page.locator("#manualCategory").selectOption(await availableCategories.nth(1).getAttribute("value"));
  await page.locator("#manualAvailability").selectOption("В наявності");
  await page.locator("#manualSizes").getByRole("button", { name: "Добавить размер" }).click();
  await page.locator("#manualSizes").getByLabel("Размер", { exact: true }).fill("xl");
  await page.locator("#manualSizes").getByLabel("Остаток, шт.").fill("1");
  const visual = page.locator("#manualDescription");
  await visual.fill("Текст описания");
  await visual.press("Control+a");
  await page.locator("#manualForm").getByRole("button", { name: "Жирный" }).click();
  await page.locator("#manualSubmit").click();
  await text(page, "#manualMsg", /Товар добавлен в очередь/);
  const row = await db.prepare("SELECT id, raw_json FROM import_items WHERE title = ?").bind("Новый тестовый товар").first();
  assert.ok(row);
  assert.match(JSON.parse(row.raw_json)["Опис"], /<(b|strong)>Текст описания<\/(b|strong)>/);
  const item = page.locator("#items tr").filter({ hasText: "Новый тестовый товар" });
  await item.getByRole("button", { name: "Одобрить", exact:true }).click();
  page.once("dialog", dialog => dialog.accept());
  await item.getByRole("button", { name: "Опубликовать на сайте" }).click();
  await item.getByText("На сайте", {exact:true}).waitFor();
  const initial = (await (await api("/catalog/products")).json()).find(product => product.title === "Новый тестовый товар");
  assert.deepEqual(initial.size_stock, [{ size:"XL", quantity:1 }]);
  assert.equal(initial.availability_status,"in_stock");
  const state = await db.prepare("SELECT publish_status,is_published FROM import_items WHERE id = ?").bind(row.id).first();
  assert.deepEqual(state,{publish_status:"published",is_published:1});

  await page.locator("#loadCatalogBtn").click();
  const published = page.locator(".catalog-product").filter({hasText:"Новый тестовый товар"});
  assert.match(await published.textContent(), /Артикул A[0-9A-Z-]+/);
  await published.getByRole("button",{name:"Редактировать"}).click();
  await page.locator("#catalogEditTitle").fill("Изменённый тестовый товар");
  page.once("dialog",dialog=>dialog.accept());
  await page.locator("#catalogEditSave").click();
  await text(page,"#catalogStatus",/Изменения опубликованы/);
  assert.ok((await (await api("/catalog/products")).json()).some(product=>product.title==="Изменённый тестовый товар"));
  const edited = page.locator(".catalog-product").filter({hasText:"Изменённый тестовый товар"});
  page.once("dialog",dialog=>dialog.accept());
  await edited.getByRole("button",{name:/Снять с сайта/}).click();
  await text(page,"#catalogStatus",/Товар снят с продажи/);
  assert.ok(!(await (await api("/catalog/products")).json()).some(product=>String(product.id)===String(initial.id)));
  const cartResponse = await submit(payload({items:[{id:String(initial.id),size:"XL",quantity:1}],total_cents:22500}));
  assert.equal(cartResponse.status,409);
});

test("favorites survive ten product visits, reload and a manual-copy fallback on mobile", async t => {
  const cover="https://allacontactical-bot.allacontactical.workers.dev/product-images/front.webp";
  const products=Array.from({length:11},(_,i)=>({id:String(910+i),title:"Товар для перевірки "+i,
    price:500+i,currency:"UAH",quantity:1,image:cover,images:[cover],description:"<p>Надійний комплект.</p>"}));
  await db.batch(products.map(p=>catalogInsert(db,p)));
  const page=await mobile(t,390,844);
  await page.addInitScript(()=>{
    Object.defineProperty(navigator,"share",{configurable:true,value:undefined});
    Object.defineProperty(navigator,"clipboard",{configurable:true,value:{writeText:()=>Promise.reject(new Error("Denied"))}});
  });
  const catalog=origin+"/catalog.html";
  const card=()=>page.locator("article.card").filter({hasText:/Товар для перевірки 0/});
  await page.goto(catalog+"?product=910");
  await card().getByRole("button",{name:/В обране/}).click();
  assert.equal(await card().getByRole("button",{name:/В обраному/}).getAttribute("aria-pressed"),"true");
  for(let i=1;i<=10;i++){
    await page.goto(catalog+"?product="+(910+i));
    await page.getByRole("heading",{name:"Товар для перевірки "+i,exact:true}).waitFor();
  }
  await page.locator('header a[href="./catalog.html?favorites=1"]').click();
  await card().waitFor();
  await page.reload();
  await card().getByRole("button",{name:/В обраному/}).waitFor();
  await card().getByRole("button",{name:"Поділитися",exact:true}).click();
  const copy=page.getByRole("dialog",{name:"Скопіюйте посилання"});
  const url="https://allacontactical-bot.allacontactical.workers.dev/product/910";
  assert.equal(await copy.locator("input").inputValue(),url);
  await copy.getByRole("button",{name:"Закрити"}).click();
  await card().getByRole("button",{name:"Копіювати посилання"}).click();
  assert.equal(await copy.locator("input").inputValue(),url);
  await copy.getByRole("button",{name:"Закрити"}).click();
  const serverPage=await mf.dispatchFetch(url,{headers:{"User-Agent":"facebookexternalhit/1.1"}});
  const markup=await serverPage.text();
  assert.equal(serverPage.status,200);
  assert.ok(markup.includes('property="og:image" content="'+cover+'"'));
  assert.ok(markup.includes('rel="canonical" href="'+url+'"'));
  assert.ok(markup.includes("catalog.html?product=910"));
  await card().getByRole("button",{name:/В обраному/}).click();
  await page.getByText("В обраному поки немає доступних товарів.").waitFor();
  const hidden=await api("/admin/catalog/visibility",{method:"PUT",token:adminToken,data:{id:"910",hidden:true}});
  assert.equal(hidden.status,200);
  assert.equal((await mf.dispatchFetch(url)).status,404);
  await page.goto(catalog+"?product=910");
  await page.getByText("Цей товар недоступний.").waitFor();
});

test("desktop product deep link preserves the cart and share falls back to Clipboard", async t => {
  const page=await mobile(t,1366,900);
  await page.addInitScript(()=>{
    Object.defineProperty(navigator,"share",{configurable:true,value:undefined});
    Object.defineProperty(navigator,"clipboard",{configurable:true,value:{writeText:async value=>{window.copiedProduct=value;}}});
  });
  await page.goto(origin+"/catalog.html?product=2901739399");
  const product=page.locator("article.card").filter({hasText:"Тестова куртка"});
  await product.getByRole("button",{name:"Поділитися"}).click();
  assert.equal(await page.evaluate(()=>window.copiedProduct),"https://allacontactical-bot.allacontactical.workers.dev/product/2901739399");
  await product.locator("[data-acc-add]").click();
  await text(page,"[data-acc-count]",/^1$/);
  await noOverflow(page);
});

for (const width of [390,1366]) test(`gallery at ${width}px preserves original banner bytes and existing R2 objects`, async t => {
  const sample=["https://example.test/img1.webp","https://example.test/img2.webp","https://example.test/img3.webp"];
  const product={id:width===390?"809":"810",title:"Галерея ACC "+width,price:333,currency:"UAH",quantity:"2",category:"Одяг",
    description:"Початковий опис",size_stock:[{size:"XL",quantity:2}],image:sample[0],images:sample};
  await catalogInsert(db, product).run();
  const page=await mobile(t,width,844);
  const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jXioAAAAASUVORK5CYII=","base64");
  let uploads=0;
  await page.route(origin+"/_api/admin/images",async route=>{
    uploads++;
    const req=route.request();
    const answer=await mf.dispatchFetch("https://photo-fixture.invalid/admin/images",{
      method:"POST",headers:{Authorization:"Bearer "+adminToken,"Content-Type":req.headers()["content-type"]},body:req.postDataBuffer()
    });
    await route.fulfill({status:answer.status,contentType:"application/json",body:await answer.text()});
  });
  await page.addInitScript(token=>sessionStorage.setItem("acc_admin_session",token),adminToken);
  await page.goto(origin+"/_api/admin.html");
  await page.locator("#loadCatalogBtn").click();
  const card=page.locator(".catalog-product").filter({hasText:product.title});
  const save=async()=>{
    page.once("dialog",dialog=>dialog.accept());
    const finished=page.waitForResponse(r=>r.url().endsWith("/admin/catalog/photos")&&r.request().method()==="PUT");
    await page.locator("#catalogEditSave").click();
    assert.equal((await finished).status(),200);
    await page.locator("#catalogEditDialog").waitFor({state:"hidden"});
    await text(page,"#catalogStatus",/Изменения опубликованы/);
  };
  await card.getByRole("button",{name:"Редактировать"}).click();
  await page.locator("#catalogEditDialog").waitFor({state:"visible"});
  await page.locator("#catalogPhotoEditor li").nth(2).getByRole("button",{name:"Зробити головним"}).click();
  await save();
  assert.equal(uploads,0);
  await card.getByRole("button",{name:"Редактировать"}).click();
  await page.locator("#catalogEditDialog").waitFor({state:"visible"});
  assert.equal(await page.locator("#catalogPhotoEditor li img").first().getAttribute("src"),sample[2]);
  await page.locator("#catalogPhotoFiles").setInputFiles({name:"banner.png",mimeType:"image/png",buffer:png});
  await page.locator("#catalogPhotoEditor li").nth(3).waitFor();
  await page.locator("#catalogPhotoEditor li").last().getByRole("button",{name:"Зробити головним"}).click();
  await save();
  assert.equal(uploads,1);
  const report=await (await api("/admin/catalog/product?id="+product.id,{token:adminToken})).json();
  const {article,image,images,...details}=report.product;
  const {image:beforeCover,images:beforeImages,...before}=product;
  assert.deepEqual(details,before);
  assert.deepEqual(images,[image,sample[2],sample[0],sample[1]]);
  const photo=await mf.dispatchFetch(image);
  assert.equal(photo.headers.get("Content-Type"),"image/png");
  assert.deepEqual(Buffer.from(await photo.arrayBuffer()),png);
  await card.getByRole("button",{name:"Редактировать"}).click();
  await page.locator("#catalogEditDialog").waitFor({state:"visible"});
  await page.locator("#catalogPhotoEditor li").first().getByRole("button",{name:"Прибрати з картки"}).click();
  await save();
  assert.equal((await mf.dispatchFetch(image)).status,200);
  const stale=await api("/admin/catalog/photos",{method:"PUT",token:adminToken,data:{id:product.id,revision:report.revision,images:[image]}});
  assert.equal(stale.status,409);
  assert.equal((await api("/admin/catalog/photos",{method:"PUT",token:customerToken,data:{id:product.id,revision:9,images:[image]}})).status,403);
});


// Device approval is exercised using a private fake Telegram webhook and isolated D1.
async function adminDeviceRequest() {
  const result = await api("/auth/start", { method: "POST", data: { mode: "admin" } });
  assert.equal(result.status, 201);
  const body = await result.json();
  assert.match(body.token, /^[a-f0-9]{64}$/);
  assert.match(body.approval_command, /^\/start admin_[a-f0-9]{56}$/);
  assert.equal(new URL(body.telegram_url).searchParams.get("start"), body.approval_command.split(" ")[1]);
  assert.ok(!body.telegram_url.includes(body.token));
  return body;
}
const devicePoll = token => api("/auth/status", { method: "POST", data: { token } });
const deviceApprove = (command, id, secret = "integration-test-webhook-secret") => api("/webhook", {
  method: "POST",
  requestHeaders: { "X-Telegram-Bot-Api-Secret-Token": secret },
  data: { message: { from: { id }, chat: { id, type: "private" }, text: command } }
});
test("admin device login separates proof from approval, limits identity, and consumes once", async () => {
  const d = await adminDeviceRequest();
  const publicCode = d.approval_command.split("_")[1];
  assert.equal((await (await devicePoll(d.token)).json()).status, "pending");
  assert.equal((await deviceApprove(d.approval_command, 99001, "wrong-secret")).status, 403);
  assert.equal((await deviceApprove(d.approval_command, 99002)).status, 200);
  assert.equal((await (await devicePoll(d.token)).json()).status, "pending");
  assert.equal((await devicePoll(publicCode)).status, 404);
  assert.equal((await deviceApprove(d.approval_command.replace("admin_", "login_"), 99001)).status, 200);
  assert.equal((await (await devicePoll(d.token)).json()).status, "pending");
  assert.equal((await deviceApprove(d.approval_command, 99001)).status, 200);
  assert.equal((await devicePoll(publicCode)).status, 404);
  const responses = await Promise.all([devicePoll(d.token), devicePoll(d.token)]);
  const states = await Promise.all(responses.map(r => r.json()));
  assert.equal(states.filter(state => state.status === "authenticated").length, 1);
  const session = states.find(state => state.status === "authenticated").session_token;
  assert.equal((await api("/admin/me", { token: session })).status, 200);
  assert.equal((await (await devicePoll(d.token)).json()).status, "consumed");
  const expired = await adminDeviceRequest();
  const expiredHash = createHash("sha256").update("acc-admin-challenge-v1:" + expired.approval_command.split("_")[1]).digest("hex");
  await db.prepare("UPDATE login_challenges SET expires_at = ? WHERE token_hash = ?").bind("2000-01-01", expiredHash).run();
  await deviceApprove(expired.approval_command, 99001);
  assert.equal((await (await devicePoll(expired.token)).json()).status, "expired");
});
test("legacy customer login remains compatible", async () => {
  const started = await api("/auth/start", { method: "POST" });
  const legacy = await started.json();
  assert.match(legacy.token, /^[a-f0-9]{56}$/);
  assert.equal((await deviceApprove("/start login_" + legacy.token, 99002)).status, 200);
  const result = await (await devicePoll(legacy.token)).json();
  assert.equal(result.status, "authenticated");
  assert.equal((await api("/admin/me", { token: result.session_token })).status, 403);
});
test("admin UI resumes device approval after reload and signs in without a popup", async t => {
  const page = await mobile(t, 412, 915);
  await page.goto(origin + "/_api/admin.html");
  await page.getByRole("button", { name: "Войти через Telegram" }).click();
  const field = page.locator("#loginCommand");
  await field.waitFor({ state: "visible" });
  const command = await field.inputValue();
  assert.match(command, /^\/start admin_[a-f0-9]{56}$/);
  await page.reload();
  await field.waitFor({ state: "visible" });
  assert.equal(await field.inputValue(), command);
  await deviceApprove(command, 99001);
  await page.locator("#workspace").waitFor({ state: "visible", timeout: 10000 });
  assert.equal(await page.locator("#login").isVisible(), false);
});

