import {
  MAX_LINES, MAX_QUANTITY, MAX_SIZE, PRODUCT_ID, normalizePhone, normalizeSize, orderPrice, parseSizeStock, sizeQuantityLimit, stockKey
} from "../checkout-rules.mjs";

const DEFAULT_CATALOG = "https://allacontactical.com.ua/products.json";
const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ORDER_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const ADMIN_ORDER_ID = /^[A-Za-z0-9_-]{1,100}$/;
const ORDER_NUMBER_ATTEMPTS = 5;
const MAX_BODY_BYTES = 24 * 1024;
const PAGE_SIZE = 25;
const PAYMENT = "cash_on_delivery";
const ORDER_STATUSES = new Set(["new", "confirmed", "shipped", "completed", "cancelled"]);

function field(value, length) {
  if (typeof value !== "string" || /[\p{Cc}\p{Cf}]/u.test(value)) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= length ? trimmed : null;
}

export function validateOrder(data) {
  if (!data || typeof data.request_id !== "string" || !REQUEST_ID.test(data.request_id)) return null;
  const contact = {
    first_name: field(data.first_name, 80),
    last_name: field(data.last_name, 80),
    phone: normalizePhone(data.phone),
    city: field(data.city, 120),
    warehouse: field(data.warehouse, 160)
  };
  if (Object.values(contact).some(value => value === null)) return null;
  if (!Number.isSafeInteger(data.total_cents) || data.total_cents < 1) return null;
  if (!Array.isArray(data.items) || data.items.length === 0 || data.items.length > MAX_LINES) return null;
  const items = [], keys = new Set();
  for (const item of data.items) {
    if (!item || typeof item.id !== "string" || !PRODUCT_ID.test(item.id)) return null;
    if (item.size !== "" && !field(item.size, MAX_SIZE)) return null;
    const size = normalizeSize(item.size);
    const key = JSON.stringify([item.id, size]);
    if (keys.has(key) || !Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > MAX_QUANTITY) return null;
    keys.add(key);
    items.push({ id: item.id, size, quantity: item.quantity });
  }
  items.sort((a, b) => a.id.localeCompare(b.id) || a.size.localeCompare(b.size, "uk"));
  return { requestId: data.request_id.toLowerCase(), contact, items, quotedTotal: data.total_cents };
}

export function priceOrder(items, catalog) {
  const products = new Map(catalog.map(product => [String(product.id), product]));
  const quantities = new Map();
  const lines = [];
  let total = 0;
  for (const item of items) {
    const product = products.get(item.id), price = orderPrice(product);
    const key = stockKey(product, item);
    const quantity = (quantities.get(key) || 0) + item.quantity;
    if (price === null || quantity > sizeQuantityLimit(product, item.size)) return null;
    quantities.set(key, quantity);
    const subtotal_cents = price * item.quantity;
    const variant = parseSizeStock(product.size_stock)?.find(entry => entry.size === item.size);
    lines.push({ ...item, title: product.title, unit_price_cents: price, subtotal_cents,
      ...(variant ? { stock_limit: variant.quantity } : {}) });
    total += subtotal_cents;
  }
  return { lines, total };
}

export async function remainingStock(db, products) {
  const managed = products.filter(product => Array.isArray(product.size_stock));
  if (!managed.length) return {};
  const { results } = await db.prepare(
    `SELECT stock.product_id, stock.size, SUM(stock.quantity) AS used
     FROM guest_order_size_stock AS stock JOIN guest_orders AS orders USING(order_number)
     WHERE orders.status <> 'cancelled' AND stock.product_id IN (SELECT value FROM json_each(?))
     GROUP BY stock.product_id,stock.size`
  ).bind(JSON.stringify(managed.map(product => String(product.id)))).all();
  const used = new Map(results.map(row => [stockKey({ size_stock: [] }, { id: row.product_id, size: row.size }), row.used]));
  return Object.fromEntries(managed.map(product => [
    String(product.id),
    (parseSizeStock(product.size_stock) || []).map(variant => ({
      size: variant.size, quantity: Math.max(0, variant.quantity - (used.get(stockKey(product, { id: String(product.id), size: variant.size })) || 0))
    }))
  ]));
}

export async function catalogSizeStock(env, url, json) {
  const ids = [...new Set((url.searchParams.get("ids") || "").split(","))];
  if (ids.length > MAX_LINES || ids.some(id => !PRODUCT_ID.test(id))) return json({ error: "invalid_products" }, 400);
  try {
    const response = await fetch(env.GUEST_ORDER_CATALOG_URL || DEFAULT_CATALOG, {
      redirect: "manual", signal: AbortSignal.timeout(6000), headers: { "Cache-Control": "no-cache" }
    });
    if (!response.ok) throw new Error("Catalog unavailable");
    const catalog = await response.json();
    return json({ stock: await remainingStock(env.DB, catalog.filter(product => ids.includes(String(product.id)) && !product.hidden)) });
  } catch {
    return json({ error: "stock_unavailable" }, 503);
  }
}

async function readOrder(request) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get("Content-Type") || "")) return null;
  const reader = request.body?.getReader();
  if (!reader) return null;
  let bytes = 0, body = "";
  const decoder = new TextDecoder("utf-8", { fatal: true });
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BODY_BYTES) {
        await reader.cancel();
        return null;
      }
      body += decoder.decode(value, { stream: true });
    }
    return validateOrder(JSON.parse(body + decoder.decode()));
  } catch {
    return null;
  }
}

async function notifyOwner(env, orderNumber) {
  if (env.GUEST_ORDER_TELEGRAM_ENABLED !== "true") return;
  const order = await env.DB.prepare(
    `UPDATE guest_orders SET notification_status = 'sending', notification_attempt_at = unixepoch()
     WHERE order_number = ? AND (notification_status IN ('pending', 'failed')
       OR (notification_status = 'sending' AND notification_attempt_at < unixepoch() - 60))
     RETURNING order_number, items_json, total_cents, notification_attempt_at`
  ).bind(orderNumber).first();
  if (!order) return;
  let sent = false;
  try {
    if (env.TELEGRAM_BOT_TOKEN && env.ADMIN_TELEGRAM_ID) {
      const items = JSON.parse(order.items_json);
      const sized = items.map((item, index) => ({ ...item, index })).filter(item => item.size);
      const detailed = sized.map(item => `${item.title.slice(0,60)} · ${item.size} × ${item.quantity}`).join("\n");
      const sizeSummary = detailed.length <= 3500 ? detailed : sized.map(item =>
        `#${item.index + 1} · ${item.size} × ${item.quantity}`).join("\n");
      const response = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        redirect: "manual",
        signal: AbortSignal.timeout(5000),
        body: JSON.stringify({
          chat_id: env.ADMIN_TELEGRAM_ID,
          text: `Нове замовлення ${orderNumber}\nТовари: ${(order.total_cents / 100).toFixed(2)} грн${sizeSummary ? "\n" + sizeSummary : ""}\nОплата при отриманні. Деталі в адмін-панелі ACC.`
        })
      });
      sent = response.ok && (await response.json()).ok === true;
    }
  } catch {
    console.warn("Guest order notification request failed");
  }
  await env.DB.prepare(
    "UPDATE guest_orders SET notification_status = ? WHERE order_number = ? AND notification_attempt_at = ?"
  ).bind(sent ? "sent" : "failed", orderNumber, order.notification_attempt_at).run();
}

function queueNotification(ctx, env, number) {
  const job = notifyOwner(env, number).catch(() => console.warn("Guest order notification state unavailable"));
  if (ctx?.waitUntil) ctx.waitUntil(job);
  else return job;
}

export async function createGuestOrder(request, env, ctx, { json, sha256, randomToken, allowedOrigins }) {
  const origin = request.headers.get("Origin");
  if (origin && origin !== new URL(request.url).origin && !allowedOrigins.has(origin)) {
    return json({ error: "origin_not_allowed" }, 403);
  }
  if (!env.DB) return json({ error: "order_unavailable" }, 503);
  const data = await readOrder(request);
  if (!data) return json({ error: "invalid_order" }, 400);
  const hash = await sha256(JSON.stringify([data.contact, data.items, data.quotedTotal]));
  const completed = (row, status) => row.request_hash === hash
    ? json({ order_id: row.order_number, total_cents: row.total_cents }, status)
    : json({ error: "request_conflict" }, 409);

  try {
    const lookup = env.DB.prepare("SELECT order_number, request_hash, total_cents FROM guest_orders WHERE request_id = ?").bind(data.requestId);
    const previous = await lookup.first();
    if (previous) return completed(previous, 200);
    if (env.GUEST_ORDER_ENABLED !== "true") return json({ error: "checkout_paused" }, 503);
    if (env.GUEST_ORDER_RATE) {
      const { success } = await env.GUEST_ORDER_RATE.limit({ key: request.headers.get("CF-Connecting-IP") || "guest" });
      if (!success) return json({ error: "too_many_orders" }, 429);
    }

    const response = await fetch(env.GUEST_ORDER_CATALOG_URL || DEFAULT_CATALOG, {
      redirect: "manual", signal: AbortSignal.timeout(6000), headers: { "Cache-Control": "no-cache" }
    });
    if (!response.ok) return json({ error: "catalog_unavailable" }, 503);
    const catalog = await response.json();
    if (!Array.isArray(catalog)) return json({ error: "catalog_unavailable" }, 503);
    const quote = priceOrder(data.items, catalog);
    if (!quote) return json({ error: "item_unavailable" }, 409);
    if (quote.total !== data.quotedTotal) return json({ error: "price_changed" }, 409);

    if (quote.lines.some(line => line.stock_limit !== undefined)) {
      // Managed stock must fail closed until the release migration is installed.
      await env.DB.prepare("SELECT 1 FROM guest_order_size_stock LIMIT 1").first();
      const guard = await env.DB.prepare("SELECT 1 AS present FROM sqlite_schema WHERE type = 'trigger' AND name = 'guest_orders_reserve_size_stock'").first();
      if (!guard) return json({ error: "order_unavailable" }, 503);
    }
    const { first_name, last_name, phone, city, warehouse } = data.contact;
    const itemsJSON = JSON.stringify(quote.lines);
    const insert = env.DB.prepare(
      `INSERT INTO guest_orders
        (order_number, request_id, request_hash, first_name, last_name, phone, city, warehouse, payment_method, items_json, total_cents)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT DO NOTHING
       RETURNING order_number, request_hash, total_cents`
    );
    for (let attempt = 0; attempt < ORDER_NUMBER_ATTEMPTS; attempt++) {
      // Each random byte supplies five uniformly distributed bits for one printed character.
      const suffix = randomToken(7).match(/../g).map(byte => ORDER_ALPHABET[parseInt(byte, 16) & 31]).join("");
      const number = "ACC-" + suffix;
      const row = await insert.bind(number, data.requestId, hash, first_name, last_name, phone, city, warehouse,
        PAYMENT, itemsJSON, quote.total).first();
      if (row) {
        await queueNotification(ctx, env, number);
        return completed(row, 201);
      }

      // A simultaneous retry already owns its request ID. Otherwise only the public number collided.
      const existing = await lookup.first();
      if (existing) return completed(existing, 200);
    }
    console.error("Guest order number could not be allocated");
    return json({ error: "order_unavailable" }, 503);
  } catch (error) {
    if (String(error.message).includes("ACC_SIZE_STOCK_EXCEEDED")) return json({ error: "item_unavailable" }, 409);
    console.error("Guest order could not be processed");
    return json({ error: "order_unavailable" }, 503);
  }
}

export async function adminGuestOrders(request, env, url, json) {
  try {
    if (request.method === "PATCH" && url.pathname === "/admin/orders") {
      const number = url.searchParams.get("order");
      if (!number || !ADMIN_ORDER_ID.test(number)) return json({ error: "Invalid order number" }, 400);
      let data;
      try { data = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
      if (!ORDER_STATUSES.has(data?.status) || !ORDER_STATUSES.has(data?.previous_status)) {
        return json({ error: "Invalid order status" }, 400);
      }
      const changed = await env.DB.prepare(
        "UPDATE guest_orders SET status = ? WHERE order_number = ? AND status = ? RETURNING status"
      ).bind(data.status, number, data.previous_status).first();
      if (changed) return json(changed);
      const current = await env.DB.prepare("SELECT status FROM guest_orders WHERE order_number = ?").bind(number).first();
      if (!current) return json({ error: "Order not found" }, 404);
      if (current.status === data.status) return json(current);
      return json({ error: "Order status changed. Refresh the list." }, 409);
    }
    if (request.method === "POST" && url.pathname === "/admin/orders/notify") {
      if (env.GUEST_ORDER_TELEGRAM_ENABLED !== "true") return json({ error: "Notifications paused" }, 503);
      const number = url.searchParams.get("order");
      if (!number || !ADMIN_ORDER_ID.test(number)) return json({ error: "Invalid order number" }, 400);
      const order = await env.DB.prepare("SELECT notification_status FROM guest_orders WHERE order_number = ?").bind(number).first();
      if (!order) return json({ error: "Order not found" }, 404);
      await notifyOwner(env, number);
      const result = await env.DB.prepare("SELECT notification_status FROM guest_orders WHERE order_number = ?").bind(number).first();
      return json(result);
    }
    if (request.method === "GET" && url.pathname === "/admin/orders") {
      const before = url.searchParams.get("before");
      if (before !== null && (!/^[1-9]\d*$/.test(before) || !Number.isSafeInteger(Number(before)))) {
        return json({ error: "Invalid page cursor" }, 400);
      }
      const { results } = await env.DB.prepare(
        `SELECT sequence, order_number, first_name, last_name, phone, city, warehouse,
                payment_method, items_json, total_cents, status, notification_status, created_at
         FROM guest_orders WHERE sequence < ? ORDER BY sequence DESC LIMIT ?`
      ).bind(before === null ? Number.MAX_SAFE_INTEGER : Number(before), PAGE_SIZE + 1).all();
      const page = results.slice(0, PAGE_SIZE);
      return json({
        orders: page.map(({ sequence, items_json, ...order }) => ({ ...order, items: JSON.parse(items_json) })),
        next: results.length > PAGE_SIZE ? page.at(-1).sequence : null
      });
    }
    return json({ error: "Not found" }, 404);
  } catch (error) {
    if (String(error.message).includes("ACC_SIZE_STOCK_CANCELLED")) return json({ error: "Запасы освобождены при отмене. Оформите новый заказ." }, 409);
    console.error("Guest orders admin operation failed");
    return json({ error: "Orders unavailable" }, 503);
  }
}
