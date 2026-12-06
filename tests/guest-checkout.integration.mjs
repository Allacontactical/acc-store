import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { extname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";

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
let telegramAvailable = true, telegramAttempts = [], unexpectedEgress = [];
const forwardPaths = new Set(["/orders/guest", "/admin/orders", "/admin/orders/notify", "/admin/me",
  "/admin/import/batches", "/account/me", "/account/cart", "/admin.html"]);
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
      modules: ["src/index.js", "src/guest-orders.mjs", "checkout-rules.mjs"].map(path => ({
        type: "ESModule", path: join(root, path)
      })),
      d1Databases: { DB: "acc-guest-in-memory" },
      bindings: {
        GUEST_ORDER_CATALOG_URL: catalogURL, TELEGRAM_BOT_TOKEN: "fake-test-only", ADMIN_TELEGRAM_ID: "99001"
      },
      serviceBindings: {
        ASSETS: async () => new Response((await readFile(join(root, "admin-site/admin.html"), "utf8"))
          .replace("API=location.origin;", 'API=location.origin + "/_api";'), { headers: { "Content-Type": mime[".html"] } })
      },
      outboundService: async request => {
        if (request.url === catalogURL) return Response.json(catalog);
        if (request.url === telegramURL) {
          telegramAttempts.push(await request.json());
          return Response.json({ ok: telegramAvailable }, { status: telegramAvailable ? 200 : 502 });
        }
        unexpectedEgress.push(new URL(request.url).origin);
        return new Response(null, { status: 502 });
      }
    }]
  }));
  await mf.ready;
  db = await mf.getD1Database("DB");
  for (const name of (await readdir(join(root, "migrations"))).sort()) {
    const statements = (await readFile(join(root, "migrations", name), "utf8"))
      .replace(/^\s*--.*$/gm, "").split(";").map(sql => sql.trim()).filter(Boolean);
    for (const sql of statements) await db.prepare(sql).run();
  }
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
      response.writeHead(result.status, { ...Object.fromEntries(result.headers), "Content-Security-Policy": livePolicy });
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
  assert.match(order_id, /^ACC-[0-9A-F]{24}$/);
  assert.equal(total_cents, 250100);
  await until(async () => await orderStatus(order_id) === "sent");
  const order = await db.prepare("SELECT * FROM guest_orders WHERE order_number = ?").bind(order_id).first();
  assert.equal(order.payment_method, "cash_on_delivery");
  assert.equal(order.phone, "+380500000000");
  assert.equal(order.warehouse, "Тестове відділення № 1");
  assert.deepEqual(JSON.parse(order.items_json), [
    { id: "2901739399", size: "XL", quantity: 2, title: "Тестова куртка", unit_price_cents: 125050, subtotal_cents: 250100 }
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
  telegramAvailable = false;
  try {
    const response = await submit(payload());
    assert.equal(response.status, 201);
    const { order_id } = await response.json();
    await until(async () => await orderStatus(order_id) === "failed");
    for (const token of [undefined, customerToken]) {
      assert.equal((await api("/admin/orders", { token })).status, 403);
      assert.equal((await api("/admin/orders/notify?order=" + order_id, { token, method: "POST" })).status, 403);
    }
    telegramAvailable = true;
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
    telegramAvailable = true;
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
});

test("rate limit rejects new orders and leaves confirmed retries readable", async () => {
  const simulation = new Miniflare(convertV4MiniflareOptions({ workers: [{
    name: "rate-limit", compatibilityDate: "2026-10-16", modulesRoot: root,
    modules: ["src/index.js", "src/guest-orders.mjs", "checkout-rules.mjs"].map(path => ({ type: "ESModule", path: join(root, path) })),
    d1Databases: { DB: "acc-rate-limit-test" },
    bindings: { GUEST_ORDER_CATALOG_URL: catalogURL },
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
    headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
  const context = await browser.newContext({ viewport: { width, height }, isMobile: true, hasTouch: true });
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

test("mobile 390px: home, category and catalog share the cart through guest checkout", async t => {
  const page = await mobile(t, 390, 844);
  await page.goto(origin + "/index.html");
  await page.locator('[data-acc-add="2901739399"]').click();
  await text(page, "[data-acc-count]", /^1$/);
  await page.goto(origin + "/hunting-headwear.html");
  await page.locator('[data-acc-add="102"]').click();
  await text(page, "[data-acc-count]", /^2$/);
  await page.goto(origin + "/catalog.html");
  await page.locator('[data-acc-add="2901739399"]').click();
  await text(page, "[data-acc-count]", /^3$/);
  await page.locator('header a[href="./checkout.html"]').click();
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
  await text(page, "#checkout-status", /ACC-[0-9A-F]{24}/);
  const number = (await page.locator("#checkout-status").textContent()).match(/ACC-[0-9A-F]{24}/)[0];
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
