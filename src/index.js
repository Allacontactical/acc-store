import { productPage } from "./product-page.mjs";
import { articleFor, catalogInsert, catalogUpdate, isCatalogImage, listCatalog, loadCatalog, readCatalogCard, withoutCatalogRevision } from "./catalog.mjs";
import { parseSizeStock } from "../checkout-rules.mjs";
import { createGuestOrder, adminGuestOrders, catalogSizeStock, remainingStock } from "./guest-orders.mjs";
import { merchantFeedResponse } from "./merchant-feed.mjs";
import reviewedOffers from "./merchant-offers.mjs";

const SITE_ORIGINS = new Set([
  "https://allacontactical.com.ua",
  "https://www.allacontactical.com.ua",
  "https://allacontactical.github.io"
]);
const CHALLENGE_TTL_SECONDS = 5 * 60;
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
const ADMIN_SESSION_TTL_SECONDS = 12 * 60 * 60;

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers }
  });
}
function corsHeaders(request) {
  const origin = request.headers.get("Origin");
  const allowed = origin && (SITE_ORIGINS.has(origin));
  return {
    "Access-Control-Allow-Origin": allowed ? origin : "https://allacontactical.com.ua",
    "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
}
function withCors(response, request) {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(corsHeaders(request))) headers.set(key, value);
  return new Response(response.body, { status: response.status, headers });
}
function randomToken(bytes = 32) {
  const data = crypto.getRandomValues(new Uint8Array(bytes));
  return Array.from(data, b => b.toString(16).padStart(2, "0")).join("");
}
// Accept both legacy opaque keys (24 hex chars) and new SEO slugs (brand-model-N).
// Keeping both in one pattern preserves old R2 links while allowing descriptive names.
const IMAGE_KEY_RE = /^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?\.(?:webp|jpg|png)$/;
function isImageKey(key) {
  return typeof key === "string" && IMAGE_KEY_RE.test(key);
}
function slugifyImageKey(name) {
  const base = String(name || "").toLowerCase().replace(/\.webp$/, "");
  const slug = base.normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "").slice(0, 80).replace(/-+$/, "");
  return slug ? slug + ".webp" : "";
}
function isProductImageUrl(value, request) {
  let parsed;
  try { parsed = new URL(value); } catch { return false; }
  return parsed.origin === new URL(request.url).origin &&
    parsed.pathname.startsWith("/product-images/") &&
    isImageKey(parsed.pathname.slice("/product-images/".length));
}
async function sha256(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}
async function telegramSend(env, chatId, text, replyMarkup) {
  const response = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text, ...(replyMarkup ? { reply_markup: replyMarkup } : {}) })
  });
  return response.ok;
}
// The admin device flow keeps the polling secret in the originating browser.
async function adminApprovalCode(secret) {
  return (await sha256("acc-admin-approval-v1:" + secret)).slice(0, 56);
}
async function adminChallengeHash(code) {
  return sha256("acc-admin-challenge-v1:" + code);
}
async function handleAuthStart(request, env) {
  if (!env.DB) return json({ error: "D1 binding DB is not configured" }, 503);
  if (!env.TELEGRAM_BOT_USERNAME) return json({ error: "Telegram bot username is not configured" }, 503);
  const body = await request.json().catch(() => ({}));
  const isAdmin = body?.mode === "admin";
  if (isAdmin && !env.ADMIN_TELEGRAM_ID) return json({ error: "Admin login is not configured" }, 503);
  const raw = randomToken(isAdmin ? 32 : 28);
  const approvalCode = isAdmin ? await adminApprovalCode(raw) : raw;
  const tokenHash = isAdmin ? await adminChallengeHash(approvalCode) : await sha256(raw);
  const expiresAt = new Date(Date.now() + CHALLENGE_TTL_SECONDS * 1000).toISOString();
  await env.DB.prepare(
    "INSERT INTO login_challenges (token_hash, status, expires_at) VALUES (?, 'pending', ?)"
  ).bind(tokenHash, expiresAt).run();
  return json({
    token: raw,
    expires_in: CHALLENGE_TTL_SECONDS,
    telegram_url: `https://t.me/${env.TELEGRAM_BOT_USERNAME.replace(/^@/, "")}?start=${isAdmin ? "admin_" : "login_"}${approvalCode}`,
    ...(isAdmin ? { approval_command: "/start admin_" + approvalCode } : {})
  }, 201);
}
async function handleAuthStatus(request, env) {
  if (!env.DB) return json({ error: "D1 binding DB is not configured" }, 503);
  let payload;
  try { payload = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
  const raw = typeof payload.token === "string" ? payload.token : "";
  const isAdmin = /^[a-f0-9]{64}$/.test(raw);
  if (!isAdmin && !/^[a-f0-9]{56}$/.test(raw)) return json({ error: "Invalid login token" }, 400);
  const tokenHash = isAdmin ? await adminChallengeHash(await adminApprovalCode(raw)) : await sha256(raw);
  const challenge = await env.DB.prepare(
    "SELECT status, expires_at, telegram_user_id FROM login_challenges WHERE token_hash = ?"
  ).bind(tokenHash).first();
  if (!challenge) return json({ status: "not_found" }, 404);
  if (Date.parse(challenge.expires_at) <= Date.now()) {
    await env.DB.prepare("UPDATE login_challenges SET status = 'expired' WHERE token_hash = ? AND status = 'pending'")
      .bind(tokenHash).run();
    return json({ status: "expired" });
  }
  if (challenge.status !== "approved") return json({ status: challenge.status });
  if (isAdmin && (!env.ADMIN_TELEGRAM_ID || String(challenge.telegram_user_id) !== String(env.ADMIN_TELEGRAM_ID))) {
    return json({ error: "Forbidden" }, 403);
  }

  const claimed = await env.DB.prepare(
    "UPDATE login_challenges SET status = 'consumed' WHERE token_hash = ? AND status = 'approved' AND expires_at > ? RETURNING telegram_user_id"
  ).bind(tokenHash, new Date().toISOString()).first();
  if (!claimed?.telegram_user_id) return json({ status: "consumed" }, 409);

  const user = await env.DB.prepare(
    `INSERT INTO users (telegram_user_id)
     VALUES (?)
     ON CONFLICT(telegram_user_id) DO UPDATE SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
     RETURNING id`
  ).bind(String(claimed.telegram_user_id)).first();
  const sessionToken = randomToken();
  const sessionHash = await sha256(sessionToken);
  const sessionExpires = new Date(Date.now() + SESSION_TTL_SECONDS * 1000).toISOString();
  await env.DB.prepare(
    "INSERT INTO sessions (user_id, token_hash, expires_at) VALUES (?, ?, ?)"
  ).bind(user.id, sessionHash, sessionExpires).run();
  return json({ status: "authenticated", session_token: sessionToken, expires_at: sessionExpires });
}
async function authenticatedUser(request, env, issuedAfter = "") {
  const header = request.headers.get("Authorization") || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!/^[a-f0-9]{64}$/.test(token)) return null;
  const hash = await sha256(token);
  return env.DB.prepare(
    `SELECT u.id, u.telegram_user_id, u.telegram_username, u.first_name, u.last_name, u.created_at
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ? AND s.created_at > ?`
  ).bind(hash, new Date().toISOString(), issuedAfter).first();
}
async function handleAccount(request, env, url) {
  if (!env.DB) return json({ error: "D1 binding DB is not configured" }, 503);
  const user = await authenticatedUser(request, env);
  if (!user) return json({ error: "Unauthorized" }, 401);
  if (url.pathname === "/account/cart" && request.method === "GET") {
    const row = await env.DB.prepare("SELECT items_json, updated_at FROM user_carts WHERE user_id = ?").bind(user.id).first();
    let cart = {};
    try { cart = row?.items_json ? JSON.parse(row.items_json) : {}; } catch { cart = {}; }
    return json({ cart, updated_at: row?.updated_at || null });
  }
  if (url.pathname === "/account/cart" && request.method === "PUT") {
    let payload;
    try { payload = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
    const input = payload?.cart;
    if (!input || typeof input !== "object" || Array.isArray(input)) return json({ error: "Cart must be an object" }, 400);
    const entries = Object.entries(input);
    if (entries.length > 100) return json({ error: "Cart contains too many products" }, 400);
    const cart = {};
    for (const [productId, quantity] of entries) {
      if (!/^\d{1,20}$/.test(productId) || !Number.isInteger(quantity) || quantity < 1 || quantity > 99) {
        return json({ error: "Invalid cart item" }, 400);
      }
      cart[productId] = quantity;
    }
    const serialized = JSON.stringify(cart);
    if (serialized.length > 12000) return json({ error: "Cart is too large" }, 413);
    await env.DB.prepare(
      `INSERT INTO user_carts (user_id, items_json, updated_at)
       VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
       ON CONFLICT(user_id) DO UPDATE SET
         items_json = excluded.items_json,
         updated_at = excluded.updated_at`
    ).bind(user.id, serialized).run();
    return json({ ok: true, cart });
  }
  if (url.pathname === "/account/me" && request.method === "GET") {
    return json({ user: {
      id: user.id,
      telegram_username: user.telegram_username,
      first_name: user.first_name,
      last_name: user.last_name,
      created_at: user.created_at
    }});
  }
  if (url.pathname === "/auth/logout" && request.method === "POST") {
    const token = (request.headers.get("Authorization") || "").slice(7);
    await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256(token)).run();
    return json({ ok: true });
  }
  return json({ error: "Not found" }, 404);
}
async function adminUser(request, env) {
  if (!env.DB || !env.ADMIN_TELEGRAM_ID) return null;
  const issuedAfter = new Date(Date.now() - ADMIN_SESSION_TTL_SECONDS * 1000).toISOString();
  const user = await authenticatedUser(request, env, issuedAfter);
  if (!user || String(user.telegram_user_id) !== String(env.ADMIN_TELEGRAM_ID)) return null;
  return user;
}
async function handleAdminImport(request, env, user) {
  let payload;
  try { payload = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
  const rows = payload?.rows;
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > 400) return json({ error: "Expected 1–400 CSV rows" }, 400);
  const batchId = randomToken(12);
  const sourceName = String(payload.source_name || "Prom CSV").slice(0, 180);
  await env.DB.prepare("INSERT INTO import_batches (id, source_name, total_items, imported_by, status) VALUES (?, ?, ?, ?, 'processing')")
    .bind(batchId, sourceName, rows.length, user.id).run();
  let inserted = 0;
  try {
    for (let offset = 0; offset < rows.length; offset += 40) {
      const statements = rows.slice(offset, offset + 40).map((row) => {
        if (!row || typeof row !== "object" || Array.isArray(row)) throw new Error("Invalid CSV row");
        const raw = JSON.stringify(row);
        if (raw.length > 180000) throw new Error("A CSV row is too large");
        const title = String(row["Назва_позиції_укр"] || row["Назва_позиції"] || "").slice(0, 500);
        const productId = String(row["Ідентифікатор_товару"] || row["Унікальний_ідентифікатор"] || "").slice(0, 80);
        const promUrl = String(row["Продукт_на_сайті"] || "").slice(0, 2000);
        const price = String(row["Ціна"] || "").slice(0, 40);
        const currency = String(row["Валюта"] || "").slice(0, 12);
        const quantity = row["Кількість"] == null ? "" : String(row["Кількість"]).slice(0, 40);
        const availability = String(row["Наявність"] || "").slice(0, 40);
        const imageText = String(row["Посилання_зображення"] || "");
        const images = imageText.split(/\s*,\s*/).map(x => x.trim()).filter(x => /^https?:\/\//i.test(x)).slice(0, 30);
        return env.DB.prepare("INSERT INTO import_items (batch_id, product_id, title, prom_url, price, currency, quantity, raw_availability, image_urls_json, raw_json, review_status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')")
          .bind(batchId, productId, title, promUrl, price, currency, quantity, availability, JSON.stringify(images), raw);
      });
      // D1 batch is transactional for this chunk; count only after it succeeds.
      await env.DB.batch(statements);
      inserted += statements.length;
    }
    await env.DB.prepare("UPDATE import_batches SET status = 'ready', imported_items = ? WHERE id = ? AND status = 'processing'")
      .bind(inserted, batchId).run();
    return json({ ok: true, batch_id: batchId, imported_items: inserted, review_status: "pending" }, 201);
  } catch (error) {
    // Never leave a partially imported batch available for review.
    // Mark it failed and remove its rows together in one D1 transaction.
    try {
      await env.DB.batch([
        env.DB.prepare("UPDATE import_batches SET status = 'failed', imported_items = 0 WHERE id = ?").bind(batchId),
        env.DB.prepare("DELETE FROM import_items WHERE batch_id = ?").bind(batchId)
      ]);
    } catch (cleanupError) {
      return json({
        error: "Import failed and cleanup could not be confirmed",
        batch_id: batchId,
        detail: String(error.message || error),
        cleanup_detail: String(cleanupError.message || cleanupError)
      }, 500);
    }
    return json({
      error: "Import failed; partial rows were removed and the batch was marked failed",
      batch_id: batchId,
      detail: String(error.message || error)
    }, 400);
  }
}


function buildPublishedProduct(item) {
  let raw = {}; let images = [];
  try { raw = JSON.parse(item.raw_json || "{}"); } catch { raw = {}; }
  try { images = JSON.parse(item.image_urls_json || "[]"); } catch { images = []; }
  const priceText = String(item.price || "").trim().replace(/\s/g, "").replace(",", ".");
  const parsedPrice = priceText ? Number(priceText) : NaN;
  const availability = String(item.raw_availability || "").trim();
  const availabilityLower = availability.toLocaleLowerCase("uk-UA");
  const category = raw["Назва_групи"] || raw["Назва_групи_укр"] || raw["Група_товару"] || raw["Категорія"] || raw["Група"] || "";
  const publicId = item.public_product_id || item.product_id || String(9000000000000000n + BigInt(item.id));
  const product = {
    id: publicId, title: item.title || "",
    currency: item.currency || "UAH"
  };
  if (Number.isFinite(parsedPrice)) product.price = parsedPrice;
  if (category) product.category = category;
  if (images.length) { product.image = images[0]; product.images = images; }
  if (availability) product.availability = availability;
  // Prom exports use Опис_укр for Ukrainian text and Опис for Russian text.
  // Keep legacy aliases for older/manual imports without overwriting source values.
  const description = raw["Опис_укр"] || raw["Опис_позиції_укр"] || raw["Опис"] || "";
  const descriptionRu = raw["Опис"] || raw["Опис_позиції"] || raw["Опис_позиції_рос"] || "";
  if (description) product.description = description;
  if (descriptionRu) product.description_ru = descriptionRu;
  const brand = raw["Виробник"] || raw["Бренд"] || "";
  if (brand) product.brand = brand;
  // Quantity is retained as supplied; blank stays blank and is not converted to zero.
  if (item.quantity !== "" && item.quantity != null) product.quantity = String(item.quantity);
  if (/очіку|ожида|expected/.test(availabilityLower)) product.availability_status = "expected";
  else if (/під замовлення|под заказ|preorder/.test(availabilityLower)) product.availability_status = "preorder";
  else if (/^(?:в наявності|в наличии)$/.test(availabilityLower)) product.availability_status = "in_stock";
  else product.availability_status = "";
  const sizes = parseSizeStock(raw.acc_size_stock ?? []);
  if (sizes?.length) {
    product.size_stock = sizes;
    product.quantity = String(sizes.reduce((total, variant) => total + variant.quantity, 0));
  }
  return product;
}


function isSafe281ImportBatch(batch, itemCount) {
  return Boolean(batch &&
    batch.source_name === "ACC_281_products_no_optics_admin_import.xlsx" &&
    Number(batch.total_items) === 281 &&
    Number(batch.imported_items) === 281 &&
    Number(itemCount) === 281 &&
    batch.status === "ready");
}

function setCatalogPhotos(product, images) {
  product.images = images;
  if (images.length) product.image = images[0];
  else delete product.image;
}

async function handleCatalogProduct(request, env, url) {
 try {
  if (request.method === "GET") {
   const id = url.searchParams.get("id") || "";
   if (!/^[0-9]{1,20}$/.test(id)) return json({error:"Некорректный ID"},400);
   const row = await readCatalogCard(env.DB, id);
   if (!row) return json({error:"Товар не найден"},404);
   const remaining = await remainingStock(env.DB, [row.product]);
   return json({ revision: row.revision, product:{ ...row.product, article: articleFor(id) }, remaining: remaining[id] || [] });
  }
  const payload = await request.json().catch(()=>null);
  const id = payload?.id;
  if (typeof id !== "string" || !/^[0-9]{1,20}$/.test(id) || !Number.isSafeInteger(payload?.revision) || payload.revision < 1) return json({error:"Некорректный ID или версия"},400);
  const textFields = {title:500,brand:120,category:160,description:12000,quantity:40,expected_arrival:100};
  for (const [field,max] of Object.entries(textFields)) {
   if (typeof payload[field] !== "string" || payload[field].length > max) return json({error:"Некорректное поле "+field},400);
  }
  if (!payload.title.trim() || !payload.category.trim()) return json({error:"Название и категория обязательны"},400);
  if ([payload.title,payload.description].some(text => /prom\.ua/i.test(text))) return json({error:"Удалите ссылки Prom из карточки."},400);
  const price = Number(payload.price);
  if (payload.price === "" || !Number.isFinite(price) || price < 0 || price > 100000000) return json({error:"Некорректная цена"},400);
  if (!["","in_stock","expected","preorder","out_of_stock"].includes(payload.availability_status)) return json({error:"Некорректный статус наличия"},400);
  if (typeof payload.images_changed !== "boolean") return json({error:"Некорректное состояние фото"},400);
  if (!Array.isArray(payload.images) || payload.images.length > 30 || payload.images.some(x => !isCatalogImage(x))) return json({error:"Некорректные ссылки на фото"},400);
  const row = await readCatalogCard(env.DB,id);
  if (!row) return json({error:"Товар не найден"},404);
  if (row.revision !== payload.revision) return json({error:"Карточка изменилась. Откройте её снова."},409);
  const { product } = row;
  for (const field of ["title","brand","category","description","quantity","expected_arrival"]) product[field]=payload[field];
  product.price=price;
  product.availability_status=payload.availability_status;
  if (payload.images_changed) setCatalogPhotos(product,payload.images);
  const sizes = parseSizeStock(payload.size_stock ?? []);
  if (!sizes || product.size_stock?.some(previous => !sizes.some(size => size.size === previous.size))) return json({error:"Укажите уникальные размеры и целые остатки. Для снятия размера установите 0."},400);
  if (sizes.length) {
    product.size_stock = sizes;
    product.quantity = String(sizes.reduce((total, variant) => total + variant.quantity, 0));
  }
  const saved = await catalogUpdate(env.DB, product, row.revision).run();
  if (!saved.meta?.changes) return json({error:"Карточка изменилась. Откройте её снова."},409);
  return json({ok:true,id,revision:row.revision+1});
 } catch(error) {return json({error:String(error.message||error).slice(0,240)},error.status === 409 ? 409 : 502);}
}

async function handleCatalogVisibility(request, env) {
  try {
    if (request.method === "GET") {
      const products = await listCatalog(env.DB);
      return json({ products: products.map(product => ({
        id: String(product.id), title: product.title, article: articleFor(product.id), category: product.category, hidden: product.hidden === true
      })) });
    }

    const payload = await request.json().catch(() => null);
    const { id, hidden } = payload || {};
    if (typeof id !== "string" || !/^[0-9]{1,20}$/.test(id) || typeof hidden !== "boolean") {
      return json({ error: "Некорректный товар или действие" }, 400);
    }

    const row = await readCatalogCard(env.DB, id);
    if (!row) return json({ error: "Товар не найден в каталоге ACC" }, 404);
    const { product } = row;
    if ((product.hidden === true) === hidden) return json({ id, hidden });
    if (hidden) product.hidden = true;
    else delete product.hidden;
    const result = await catalogUpdate(env.DB, product, row.revision).run();
    if (!result.meta?.changes) return json({ error: "Карточка изменилась. Обновите список." }, 409);
    return json({ id, hidden });
  } catch (error) {
    return json({ error: String(error.message || error).slice(0, 240) }, error.status === 409 ? 409 : 502);
  }
}

async function handleAdmin(request, env, url) {
  const origin = request.headers.get("Origin");
  if (origin && origin !== url.origin) return json({ error: "Forbidden" }, 403);
  const user = await adminUser(request, env);
  if (!user) return json({ error: "Forbidden" }, 403);

  if (url.pathname === "/admin/orders" || url.pathname === "/admin/orders/notify") {
    return adminGuestOrders(request, env, url, json);
  }

  // Safe workflow_dispatch probe. Diagnostic mode is explicitly excluded from product publishing.
  if (url.pathname === "/admin/github-dispatch-check" && request.method === "POST") {
    const token = env.ACC_CONTENTS_TOKEN;
    if (!token) return json({ configured: false, error: "ACC_CONTENTS_TOKEN is missing" }, 503);
    const response = await fetch("https://api.github.com/repos/Allacontactical/acc-store/actions/workflows/publish-acc-product.yml/dispatches", {
      method: "POST",
      headers: { "Accept": "application/vnd.github+json", "Authorization": "Bearer " + token, "User-Agent": "AllaconTactical-ACC-Catalog-Publisher", "X-GitHub-Api-Version": "2022-11-28", "Content-Type": "application/json" },
      body: JSON.stringify({ ref: "main", inputs: { diagnostic: "true", item_id: "", product_json: "{}" } })
    });
    const responseText = await response.text().catch(() => "");
    let detail = {};
    try { detail = responseText ? JSON.parse(responseText) : {}; } catch {}
    return json({ configured: true, github_status: response.status, accepted_permissions: response.headers.get("x-accepted-github-permissions"), request_id: response.headers.get("x-github-request-id"), message: response.status === 204 ? "GitHub принял безопасный запуск диагностического режима; товар не публиковался." : String(detail.message || responseText || "empty response").replace(/\s+/g, " ").slice(0, 400), event_type: "workflow_dispatch diagnostic", product_workflow_triggered: false }, response.status === 204 ? 200 : 502);
  }

  // Read-only diagnostics for the exact GitHub token used by catalog publishing.
  // This endpoint never returns the token and never triggers a repository dispatch.
  if (url.pathname === "/admin/github-token-check" && request.method === "GET") {
    const token = env.ACC_CONTENTS_TOKEN;
    if (!token) return json({ configured: false, error: "ACC_CONTENTS_TOKEN is missing" }, 503);
    const headers = {
      "Accept": "application/vnd.github+json",
      "Authorization": "Bearer " + token,
      "User-Agent": "AllaconTactical-ACC-Catalog-Publisher",
      "X-GitHub-Api-Version": "2022-11-28"
    };
    const [userResponse, repoResponse] = await Promise.all([
      fetch("https://api.github.com/user", { headers }),
      fetch("https://api.github.com/repos/Allacontactical/acc-store", { headers })
    ]);
    const userData = await userResponse.json().catch(() => ({}));
    const repoData = await repoResponse.json().catch(() => ({}));
    return json({
      configured: true,
      github_user_status: userResponse.status,
      github_login: userResponse.ok ? (userData.login || null) : null,
      repository_status: repoResponse.status,
      repository_full_name: repoResponse.ok ? (repoData.full_name || null) : null,
      repository_permissions: repoResponse.ok ? (repoData.permissions || null) : null,
      github_user_error: userResponse.ok ? null : String(userData.message || "GitHub user check failed").slice(0, 180),
      repository_error: repoResponse.ok ? null : String(repoData.message || "GitHub repository check failed").slice(0, 180)
    });
  }
  if (url.pathname === "/admin/me" && request.method === "GET") return json({ admin: true, telegram_user_id: user.telegram_user_id });
  if (url.pathname === "/admin/catalog/photos" && request.method === "PUT") {
    const data = await request.json().catch(() => null);
    if (typeof data?.id !== "string" || !/^\d{1,20}$/.test(data.id) ||
        !Number.isSafeInteger(data.revision) || data.revision < 1 ||
        !Array.isArray(data.images) || data.images.length > 30 || data.images.some(u => !isCatalogImage(u))) {
      return json({ error: "Некоректний список фотографій або версія товару" }, 400);
    }
    const row = await readCatalogCard(env.DB, data.id);
    if (!row) return json({ error: "Товар не знайдено" }, 404);
    if (row.revision !== data.revision) return json({ error: "Картку змінено, відкрийте її повторно" }, 409);
    const product = row.product;
    setCatalogPhotos(product,data.images);
    const result = await catalogUpdate(env.DB, product, data.revision).run();
    if (!result.meta?.changes) return json({ error: "Картку змінено, відкрийте її повторно" }, 409);
    return json({ ok: true, revision: data.revision + 1 });
  }
  if (url.pathname === "/admin/catalog/product" && ["GET", "PUT"].includes(request.method)) return handleCatalogProduct(request, env, url);
  if (url.pathname === "/admin/catalog/visibility" && ["GET", "PUT"].includes(request.method)) {
    return handleCatalogVisibility(request, env);
  }


  if (url.pathname === "/admin/import/batch/approve" && request.method === "POST") {
    let payload;
    try { payload = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
    const batchId = String(payload?.batch_id || "");
    if (!/^[a-f0-9]{24}$/.test(batchId)) return json({ error: "Invalid batch_id" }, 400);
    const batch = await env.DB.prepare("SELECT id, source_name, total_items, imported_items, status FROM import_batches WHERE id = ?").bind(batchId).first();
    const counts = await env.DB.prepare(
      "SELECT COUNT(*) AS total, COUNT(DISTINCT product_id) AS unique_ids, SUM(CASE WHEN review_status = 'rejected' THEN 1 ELSE 0 END) AS rejected, SUM(CASE WHEN product_id IS NULL OR TRIM(product_id) = '' THEN 1 ELSE 0 END) AS missing_ids FROM import_items WHERE batch_id = ?"
    ).bind(batchId).first();
    if (!isSafe281ImportBatch(batch, counts?.total)) return json({ error: "Массовая операция разрешена только для полного пакета ACC из 281 товара." }, 409);
    if (Number(counts.unique_ids) !== 281 || Number(counts.rejected || 0) > 0 || Number(counts.missing_ids || 0) > 0) {
      return json({ error: "Проверка пакета не пройдена: найдены отклонённые товары или проблемы с ID." }, 409);
    }
    await env.DB.prepare(
      "UPDATE import_items SET review_status = 'approved', review_note = NULL, reviewed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), reviewed_by = ? WHERE batch_id = ? AND review_status = 'pending'"
    ).bind(user.id, batchId).run();
    const approved = await env.DB.prepare("SELECT COUNT(*) AS total FROM import_items WHERE batch_id = ? AND review_status = 'approved'").bind(batchId).first();
    if (Number(approved?.total) !== 281) return json({ error: "Не удалось подтвердить все 281 позиции", approved: Number(approved?.total || 0) }, 409);
    return json({ ok: true, batch_id: batchId, approved: 281 });
  }

  if (url.pathname === "/admin/import/batch/reconcile" && request.method === "POST") {
    let payload;
    try { payload = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
    const batchId = String(payload?.batch_id || "");
    if (!/^[a-f0-9]{24}$/.test(batchId)) return json({ error: "Invalid batch_id" }, 400);
    const batch = await env.DB.prepare("SELECT id, source_name, total_items, imported_items, status FROM import_batches WHERE id = ?").bind(batchId).first();
    const counts = await env.DB.prepare("SELECT COUNT(*) AS total FROM import_items WHERE batch_id = ?").bind(batchId).first();
    if (!isSafe281ImportBatch(batch, counts?.total)) return json({ error: "Сверка разрешена только для полного пакета ACC из 281 товара." }, 409);
    const token = env.ACC_CONTENTS_TOKEN;
    if (!token) return json({ error: "ACC_CONTENTS_TOKEN is missing" }, 503);
    const response = await fetch("https://api.github.com/repos/Allacontactical/acc-store/actions/workflows/publish-acc-product.yml/runs?per_page=100", {
      headers: { "Accept": "application/vnd.github+json", "Authorization": "Bearer " + token, "User-Agent": "AllaconTactical-ACC-Catalog-Publisher", "X-GitHub-Api-Version": "2022-11-28" }
    });
    if (!response.ok) return json({ error: "Не удалось проверить активные запуски GitHub", status: response.status }, 502);
    const data = await response.json();
    const active = (data.workflow_runs || []).filter(run => ["queued", "in_progress", "waiting", "requested", "pending"].includes(run.status));
    if (active.length) return json({ ok: false, active_runs: active.length, message: "Есть активные запуски публикации. Сверка отложена, чтобы не затронуть выполняющиеся товары." }, 409);
    const reset = await env.DB.prepare("UPDATE import_items SET publish_status = 'failed' WHERE batch_id = ? AND review_status = 'approved' AND publish_status = 'queued' AND (publish_commit_sha IS NULL OR publish_commit_sha = '') AND is_published = 0").bind(batchId).run();
    return json({ ok: true, reset: Number(reset.meta?.changes || 0), message: "Зависшие статусы восстановлены; опубликованные товары не затронуты." });
  }

  if (url.pathname === "/admin/import/publish" && request.method === "POST") {
    let payload;
    try { payload = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
    const id = Number(payload?.id);
    if (!Number.isInteger(id) || id < 1) return json({ error: "Invalid item id" }, 400);
    const item = await env.DB.prepare("SELECT id, product_id, public_product_id, title, prom_url, price, currency, quantity, raw_availability, image_urls_json, raw_json, review_status, is_published, publish_status FROM import_items WHERE id = ?").bind(id).first();
    if (!item) return json({ error: "Item not found" }, 404);
    if (item.review_status !== "approved") return json({ error: "Сначала одобрите товар" }, 409);
    if (item.publish_status === "queued") return json({ error: "Публикация этой позиции уже выполняется" }, 409);
    const allocate = !item.public_product_id && !item.product_id;
    let publicId = item.public_product_id || item.product_id;
    if (allocate) {
      if (item.is_published) return json({error:"Не удалось подтвердить ID опубликованной карточки."},409);
      // Legacy and hidden cards may have no corresponding import row.
      try {
        const { results } = await env.DB.prepare(
          `SELECT id FROM catalog_products
           UNION SELECT public_product_id AS id FROM import_items WHERE public_product_id IS NOT NULL
           UNION SELECT product_id AS id FROM import_items WHERE product_id IS NOT NULL`
        ).all();
        const reserved = new Set(results.map(row => String(row.id)));
        let candidate = 9000000000000000n + BigInt(item.id);
        while (reserved.has(String(candidate))) candidate++;
        publicId = String(candidate);
      } catch {
        return json({error:"Не удалось проверить свободный ID товара."},502);
      }
    }
    const duplicate = await env.DB.prepare("SELECT id FROM import_items WHERE id <> ? AND COALESCE(NULLIF(public_product_id, ''), product_id) = ? LIMIT 1").bind(id, publicId).first();
    if (duplicate) return json({ error: "Этот ID уже закреплён за позицией №" + duplicate.id }, 409);
    const product = buildPublishedProduct({ ...item, public_product_id: publicId });
    if (typeof product.title !== "string" || !product.title.trim() || !product.category ||
        !Number.isFinite(product.price) || product.price <= 0 || /prom\.ua/i.test(JSON.stringify(product)) ||
        (product.images || []).some(url => !isCatalogImage(url))) {
      return json({error:"Укажите название, категорию, цену и загрузите фотографии без ссылок на Prom."},400);
    }
    try {
      const row = await readCatalogCard(env.DB, String(publicId));
      // A concurrent insert must never turn a new publication into an update.
      if (allocate && row) return json({error:"ID уже занят. Повторите публикацию."},409);
      if (row?.product.size_stock?.length && product.size_stock &&
          row.product.size_stock.some(previous => !product.size_stock.some(variant => variant.size === previous.size))) {
        return json({error:"Для снятия существующего размера установите остаток 0."},409);
      }
      if (row?.product.size_stock?.length && !product.size_stock) delete product.quantity;
      const next = { ...row?.product, ...product, id: row?.product.id ?? product.id };

      // Both the catalog write and import status transition are conditional and atomic.
      const revision = row?.revision ?? 0;
      const imported = env.DB.prepare(
        `UPDATE import_items SET public_product_id = ?, is_published = 1,
                  publish_status = 'published', publish_commit_sha = NULL
         WHERE id = ? AND review_status = 'approved' AND publish_status <> 'queued'
           AND public_product_id IS ? AND product_id IS ? AND is_published = ?
           AND title IS ? AND price IS ? AND currency IS ? AND quantity IS ?
           AND raw_availability IS ? AND image_urls_json IS ? AND raw_json IS ?
           AND NOT EXISTS (
             SELECT 1 FROM import_items WHERE id <> ? AND COALESCE(NULLIF(public_product_id, ''), product_id) = ?
           )
           AND COALESCE((SELECT revision FROM catalog_products WHERE id = ?), 0) = ?`
      ).bind(publicId,id,item.public_product_id,item.product_id,item.is_published,item.title,item.price,item.currency,item.quantity,item.raw_availability,
        item.image_urls_json,item.raw_json,id,publicId,String(publicId),revision);
      // changes() reads the prior UPDATE inside the same D1 batch/connection.
      const save = row
        ? env.DB.prepare("UPDATE catalog_products SET product_json = ?, revision = revision + 1 WHERE id = ? AND revision = ? AND changes() = 1")
          .bind(JSON.stringify(next),String(publicId),revision)
        : env.DB.prepare(`INSERT INTO catalog_products(id, product_json, sort_order)
             SELECT ?, ?, COALESCE((SELECT MAX(sort_order) + 1 FROM catalog_products), 0) WHERE changes() = 1`)
          .bind(String(publicId),JSON.stringify(next));
      const [updated, published] = await env.DB.batch([imported, save]);
      if (!updated.meta?.changes || !published.meta?.changes) return json({error:"Карточка изменилась. Обновите список."},409);
      return json({ ok: true, id, public_product_id: publicId, publish_status: "published" });
    } catch {
      return json({ error: "Не удалось сохранить товар в каталоге" }, 502);
    }
  }

  if (url.pathname === "/admin/images" && request.method === "POST") {
    if (!env.PRODUCT_IMAGES) return json({ error: "Image storage binding is not configured" }, 503);
    let form;
    try { form = await request.formData(); } catch { return json({ error: "Invalid multipart upload" }, 400); }
    const files = form.getAll("files").filter(x => x && typeof x === "object" && typeof x.stream === "function");
    if (!files.length || files.length > 10) return json({ error: "Загрузите от 1 до 10 фотографий" }, 400);
    const types = { "image/webp":"webp", "image/jpeg":"jpg", "image/png":"png" };
    const originals = form.get("originals") === "true";
    for (const file of files) {
      if (!Object.hasOwn(types,file.type) || (!originals && file.type !== "image/webp") || file.size < 12 || file.size > 8 * 1024 * 1024) {
        return json({error:"Допустимі WebP, JPEG або PNG до 8 МБ."},400);
      }
      const head = new Uint8Array(await file.slice(0,12).arrayBuffer());
      const hex = Array.from(head,b=>b.toString(16).padStart(2,"0")).join("");
      if (file.type === "image/png" ? !hex.startsWith("89504e470d0a1a0a")
        : file.type === "image/jpeg" ? !hex.startsWith("ffd8ff")
        : !/^52494646[0-9a-f]{8}57454250$/.test(hex)) {
        return json({error:"Вміст файлу не відповідає формату зображення."},400);
      }
    }
    const keys = [];
    try {
      for (const file of files) {
        // Honor a provided descriptive name when it is a valid slug; otherwise fall back to an opaque key.
        const ext = types[file.type];
        const requested = !originals && slugifyImageKey(form.get("name_" + file.name) || "");
        const key = requested && !await env.PRODUCT_IMAGES.head(requested) ? requested : randomToken(12) + "." + ext;
        await env.PRODUCT_IMAGES.put(key, file.stream(), {
          httpMetadata: { contentType: file.type, cacheControl: "public, max-age=31536000, immutable" }
        });
        keys.push(key);
      }
      return json({ ok: true, images: keys.map(key => new URL("/product-images/" + key, request.url).toString()) }, 201);
    } catch (error) {
      if (keys.length) await env.PRODUCT_IMAGES.delete(keys).catch(() => {});
      return json({ error: "Не удалось сохранить фотографии", detail: String(error.message || error) }, 500);
    }
  }
  if (url.pathname === "/admin/images" && request.method === "DELETE") {
    if (!env.PRODUCT_IMAGES) return json({ error: "Image storage binding is not configured" }, 503);
    let payload;
    try { payload = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
    const keys = Array.isArray(payload?.keys) ? payload.keys : [];
    if (!keys.length || keys.length > 10 || keys.some(key => !isImageKey(key))) return json({ error: "Invalid image keys" }, 400);
    await env.PRODUCT_IMAGES.delete(keys);
    return json({ ok: true });
  }
  if (url.pathname === "/admin/manual-product" && request.method === "POST") {
    let payload;
    try { payload = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
    const title = String(payload?.title || "").trim().slice(0, 500);
    const brand = String(payload?.brand || "").trim().slice(0, 120);
    const category = String(payload?.category || "").trim().slice(0, 160);
    const description = String(payload?.description || "").trim().slice(0, 12000);
    const price = String(payload?.price ?? "").trim().slice(0, 40);
    const currency = String(payload?.currency || "UAH").trim().slice(0, 12);
    const quantity = String(payload?.quantity ?? "").trim().slice(0, 40);
    const availability = String(payload?.availability || "Під замовлення").trim().slice(0, 40);
    const images = payload?.images;
    const sizes = parseSizeStock(payload?.size_stock ?? []);
    if (!sizes) return json({ error: "Проверьте размеры и целые остатки" }, 400);
    if (!title || !category || !price || !Number.isFinite(Number(price.replace(/\s/g, "").replace(",", "."))) || Number(price.replace(/\s/g, "").replace(",", ".")) <= 0) return json({ error: "Укажите название, категорию и положительную цену товара" }, 400);
    if (!Array.isArray(images) || images.length > 10 || images.some(x => typeof x !== "string" || !isProductImageUrl(x, request))) {
      return json({ error: "Некорректный список фотографий" }, 400);
    }
    const batchId = randomToken(12);
    const raw = {
      "Назва_позиції": title, "Назва_позиції_укр": title, "Бренд": brand,
      "Категорія": category, "Опис": description, "Опис_позиції_укр": description,
      "Ціна": price, "Валюта": currency, "Кількість": quantity,
      "Наявність": availability, "Посилання_зображення": images.join(","), acc_size_stock: sizes
    };
    try {
      await env.DB.prepare("INSERT INTO import_batches (id, source_name, total_items, imported_items, status, imported_by) VALUES (?, 'Ручное добавление', 1, 1, 'ready', ?)").bind(batchId, user.id).run();
      await env.DB.prepare("INSERT INTO import_items (batch_id, product_id, title, prom_url, price, currency, quantity, raw_availability, image_urls_json, raw_json, review_status) VALUES (?, NULL, ?, '', ?, ?, ?, ?, ?, ?, 'pending')")
        .bind(batchId, title, price, currency, quantity, availability, JSON.stringify(images), JSON.stringify(raw)).run();
      return json({ ok: true, batch_id: batchId, created: true, review_status: "pending" }, 201);
    } catch (error) {
      await env.DB.prepare("DELETE FROM import_batches WHERE id = ?").bind(batchId).run().catch(() => {});
      return json({ error: "Не удалось добавить товар в очередь", detail: String(error.message || error) }, 500);
    }
  }
  if (url.pathname === "/admin/import" && request.method === "POST") {
    try { return await handleAdminImport(request, env, user); }
    catch (error) { return json({ error: "Import failed", detail: String(error.message || error) }, 400); }
  }
  if (url.pathname === "/admin/import/batches" && request.method === "GET") {
    const result = await env.DB.prepare("SELECT id, source_name, total_items, imported_items, status, created_at FROM import_batches ORDER BY created_at DESC LIMIT 30").all();
    return json({ batches: result.results || [] });
  }
  if (url.pathname === "/admin/import/items" && request.method === "GET") {
    const batchId = url.searchParams.get("batch_id") || "";
    if (!/^[a-f0-9]{24}$/.test(batchId)) return json({ error: "Invalid batch_id" }, 400);
    const result = await env.DB.prepare("SELECT id, product_id, title, prom_url, price, currency, quantity, raw_availability, image_urls_json, raw_json, review_status, review_note, created_at, is_published, public_product_id, publish_status, publish_commit_sha FROM import_items WHERE batch_id = ? ORDER BY id LIMIT 400").bind(batchId).all();
    return json({ items: (result.results || []).map(({raw_json, ...row}) => {
      let size_stock = [];
      try { size_stock = parseSizeStock(JSON.parse(raw_json || "{}").acc_size_stock ?? []) || []; } catch {}
      return { ...row, size_stock };
    }) });
  }
  if (url.pathname === "/admin/import/item" && request.method === "PATCH") {
    let payload;
    try { payload = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
    const id = Number(payload?.id), status = String(payload?.review_status || ""), note = String(payload?.review_note || "").slice(0, 1000);
    if (!Number.isInteger(id) || id < 1 || !["pending", "approved", "rejected"].includes(status)) return json({ error: "Invalid item or review status" }, 400);
    const result = await env.DB.prepare("UPDATE import_items SET review_status = ?, review_note = ?, reviewed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), reviewed_by = ? WHERE id = ? AND publish_status <> 'queued'").bind(status, note, user.id, id).run();
    if (!result.meta?.changes) return json({ error: "Item not found" }, 404);
    return json({ ok: true, id, review_status: status });
  }
  if (url.pathname === "/admin/import/item" && request.method === "PUT") {
    let payload;
    try { payload = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
    const id = Number(payload?.id);
    const title = String(payload?.title || "").trim().slice(0, 500);
    const brand = String(payload?.brand || "").trim().slice(0, 120);
    const category = String(payload?.category || "").trim().slice(0, 160);
    const description = String(payload?.description || "").trim().slice(0, 12000);
    const price = String(payload?.price ?? "").trim().slice(0, 40);
    const currency = String(payload?.currency || "").trim().slice(0, 12);
    const quantity = String(payload?.quantity ?? "").trim().slice(0, 40);
    const availability = String(payload?.raw_availability || "").trim().slice(0, 40);
    const promUrl = String(payload?.prom_url || "").trim().slice(0, 2000);
    const images = payload?.images;
    if (!Number.isInteger(id) || id < 1 || !title) return json({ error: "Укажите корректный товар и название" }, 400);
    if (!Array.isArray(images) || images.length > 30 || images.some(x => typeof x !== "string" || x.length > 2000 || !/^https?:\/\//i.test(x))) {
      return json({ error: "Проверьте ссылки на фотографии (до 30 ссылок http/https)" }, 400);
    }
    if (promUrl && !/^https?:\/\//i.test(promUrl)) return json({ error: "Некорректная ссылка Prom" }, 400);
    const existing = await env.DB.prepare("SELECT raw_json FROM import_items WHERE id = ?").bind(id).first();
    if (!existing) return json({ error: "Item not found" }, 404);
    let raw = {};
    try { raw = JSON.parse(existing.raw_json || "{}"); } catch { raw = {}; }
    if (Object.hasOwn(payload, "size_stock")) {
      const sizes = parseSizeStock(payload.size_stock);
      if (!sizes) return json({ error: "Проверьте размеры и остатки" }, 400);
      raw.acc_size_stock = sizes;
    }
    raw["Назва_позиції"] = title;
    raw["Назва_позиції_укр"] = title;
    raw["Бренд"] = brand;
    raw["Виробник"] = brand;
    raw["Категорія"] = category;
    if (category) {
      raw["Назва_групи"] = category;
      raw["Назва_групи_укр"] = category;
    }
    // The editor changes the Ukrainian description only; preserve the Russian source text.
    raw["Опис_укр"] = description;
    raw["Опис_позиції_укр"] = description;
    raw["Ціна"] = price;
    raw["Валюта"] = currency;
    raw["Кількість"] = quantity;
    raw["Наявність"] = availability;
    raw["Продукт_на_сайті"] = promUrl;
    raw["Посилання_зображення"] = images.join(",");
    const changed = await env.DB.prepare(
      "UPDATE import_items SET title = ?, price = ?, currency = ?, quantity = ?, raw_availability = ?, prom_url = ?, image_urls_json = ?, raw_json = ?, review_status = 'pending', review_note = NULL, reviewed_by = NULL, reviewed_at = NULL WHERE id = ? AND publish_status <> 'queued'"
    ).bind(title, price, currency, quantity, availability, promUrl, JSON.stringify(images), JSON.stringify(raw), id).run();
    if (!changed.meta?.changes) return json({ error: "Позиция ожидает решения по публикации" }, 409);
    return json({ ok: true, id, review_status: "pending" });
  }
  if (url.pathname === "/admin/import/item" && request.method === "DELETE") {
    let payload;
    try { payload = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
    const id = Number(payload?.id);
    if (!Number.isInteger(id) || id < 1) return json({ error: "Invalid item id" }, 400);
    const result = await env.DB.prepare("DELETE FROM import_items WHERE id = ? AND publish_status <> 'queued'").bind(id).run();
    if (!result.meta?.changes) return json({ error: "Item not found" }, 404);
    return json({ ok: true, id, deleted: true });
  }
  return json({ error: "Not found" }, 404);
}

async function handleWebhook(request, env) {
  // Fail closed: never accept public webhook updates without Telegram's secret header.
  if (!env.TELEGRAM_WEBHOOK_SECRET) return new Response("Webhook secret is not configured", { status: 503 });
  const supplied = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
  if (supplied !== env.TELEGRAM_WEBHOOK_SECRET) return new Response("Forbidden", { status: 403 });
  let update;
  try { update = await request.json(); } catch { return new Response("Invalid JSON", { status: 400 }); }
  const message = update.message;
  if (!message?.chat?.id || !message?.text) return new Response("OK");
  const chatId = message.chat.id;
  const fullText = message.text.trim();
  const command = fullText.split(/\s+/, 1)[0].split("@")[0];

  const catalogKeyboard = {
    inline_keyboard: [
      [{ text: "Відкрити каталог AllaconTactical", url: "https://allacontactical.com.ua/catalog.html" }],
      [{ text: "Одяг для полювання", url: "https://allacontactical.com.ua/hunting-clothing.html" }],
      [{ text: "Взуття для полювання", url: "https://allacontactical.com.ua/hunting-footwear.html" }],
      [{ text: "Шапки та кепки", url: "https://allacontactical.com.ua/hunting-headwear.html" }],
      [{ text: "Аксесуари", url: "https://allacontactical.com.ua/hunting-accessories.html" }],
      [{ text: "Тактичне спорядження", url: "https://allacontactical.com.ua/tactical-gear.html" }],
      [{ text: "Товари для риболовлі", url: "https://allacontactical.com.ua/fishing-gear.html" }]
    ]
  };

  if (command === "/start") {
    const payload = fullText.split(/\s+/)[1] || "";
    const match = payload.match(/^(login|admin)_([a-f0-9]{56})$/);
    if (match && env.DB) {
      if (String(message.from?.id) !== String(chatId) || (message.chat.type && message.chat.type !== "private")) {
        return new Response("OK");
      }
      const isAdmin = match[1] === "admin";
      if (isAdmin && (!env.ADMIN_TELEGRAM_ID || String(message.from.id) !== String(env.ADMIN_TELEGRAM_ID))) {
        await telegramSend(env, chatId, "Вхід адміністратора недоступний.");
        return new Response("OK");
      }
      const hash = isAdmin ? await adminChallengeHash(match[2]) : await sha256(match[2]);
      const result = await env.DB.prepare(
        `UPDATE login_challenges
         SET status = 'approved', telegram_user_id = ?
         WHERE token_hash = ? AND status = 'pending' AND expires_at > ?`
      ).bind(String(message.from.id), hash, new Date().toISOString()).run();
      if (result.meta?.changes) {
        await env.DB.prepare(
          `INSERT INTO users (telegram_user_id, telegram_username, first_name, last_name)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(telegram_user_id) DO UPDATE SET
             telegram_username = excluded.telegram_username,
             first_name = excluded.first_name,
             last_name = excluded.last_name,
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`
        ).bind(String(message.from.id), message.from.username || null, message.from.first_name || null, message.from.last_name || null).run();
        if (env.ADMIN_TELEGRAM_ID && String(message.from.id) === String(env.ADMIN_TELEGRAM_ID)) {
          await telegramSend(env, chatId, "Вхід адміністратора підтверджено. Поверніться до ТОГО САМОГО вікна браузера, у якому був створений запит. Нову адмін-панель відкривати не потрібно.");
        } else {
          await telegramSend(env, chatId, "Вхід підтверджено. Поверніться до особистого кабінету AllaconTactical за посиланням:\nhttps://allacontactical.com.ua/account.html", { inline_keyboard: [[{ text: "Відкрити особистий кабінет", url: "https://allacontactical.com.ua/account.html" }]] });
        }
      } else {
        await telegramSend(env, chatId, "Посилання для входу вже використано або його термін дії минув. Поверніться на сайт і створіть новий запит на вхід.");
      }
    } else if (env.ADMIN_TELEGRAM_ID && String(message.from.id) === String(env.ADMIN_TELEGRAM_ID)) {
      await telegramSend(env, chatId, "Вітаю, адміністраторе ACC. Для керування товарами та імпортом відкрийте адміністративну панель:", { inline_keyboard: [[{ text: "Відкрити адмін-панель ACC", url: "https://allacontactical-bot.allacontactical.workers.dev/admin.html" }]] });
    } else {
      await telegramSend(env, chatId,
        "Вітаємо в AllaconTactical!\n\n" +
        "Допоможемо підібрати екіпірування для полювання.\n\n" +
        "Оберіть категорію товарів або відкрийте особистий кабінет:", { inline_keyboard: [...catalogKeyboard.inline_keyboard, [{ text: "Особистий кабінет", url: "https://allacontactical.com.ua/account.html" }]] });
    }
    return new Response("OK");
  }

  let reply = "Вітаємо в AllaconTactical!\n\nНапишіть, що шукаєте, і ми допоможемо з вибором.";
  let replyMarkup;
  const textCommand = fullText.toLocaleLowerCase("uk-UA").replace(/\s+/g, " ").trim();
  if (command === "/catalog" || ["каталог", "каталог товарів", "відкрити каталог", "товари"].includes(textCommand)) {
    reply = "Каталог AllaconTactical\n\nОберіть потрібну категорію:";
    replyMarkup = catalogKeyboard;
  } else if (command === "/account" || ["особистий кабінет", "кабінет"].includes(textCommand)) {
    if (env.ADMIN_TELEGRAM_ID && String(message.from.id) === String(env.ADMIN_TELEGRAM_ID)) {
      reply = "Для адміністратора ACC доступна адміністративна панель:";
      replyMarkup = { inline_keyboard: [[{ text: "Відкрити адмін-панель ACC", url: "https://allacontactical-bot.allacontactical.workers.dev/admin.html" }]] };
    } else {
      reply = "Особистий кабінет AllaconTactical:";
      replyMarkup = { inline_keyboard: [[{ text: "Відкрити особистий кабінет", url: "https://allacontactical.com.ua/account.html" }]] };
    }
  } else if (command === "/help") {
    reply = "Допоможемо підібрати екіпірування!\n\nНапишіть сезон, розмір і бажаний бюджет — підкажемо з вибором.";
  } else if (command === "/contact") {
    reply = "Напишіть у цей чат, який товар вас цікавить. Допоможемо уточнити наявність, розмір і термін відправлення.";
  }
  const telegramResponse = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text: reply, ...(replyMarkup ? { reply_markup: replyMarkup } : {}) })
  });
  if (!telegramResponse.ok) return new Response("Telegram API error", { status: 502 });
  return new Response("OK");
}

async function handleCustomerOrder(request, env) {
  if (!env.DB) return json({ error: "Order storage unavailable" }, 503);
  let data;
  try { data = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
  const fields = {};
  for (const key of ["name", "phone", "product", "city", "details"]) {
    fields[key] = typeof data?.[key] === "string" ? data[key].trim() : "";
  }
  if (!fields.name || fields.name.length > 120 || !fields.phone || fields.phone.length > 40 ||
      !/^[+0-9() .-]{7,40}$/.test(fields.phone) || !fields.product || fields.product.length > 400 ||
      !fields.city || fields.city.length > 200 || fields.details.length > 1500) {
    return json({ error: "Invalid order fields" }, 400);
  }
  const id = randomToken(12);
  try {
    await env.DB.prepare("INSERT INTO customer_orders (id, name, phone, product, city, details) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(id, fields.name, fields.phone, fields.product, fields.city, fields.details).run();
  } catch (error) {
    console.error("Customer order persistence failed", error);
    return json({ error: "Order storage unavailable" }, 503);
  }
  // Storage is the source of truth; Telegram notification is best effort.
  if (env.TELEGRAM_BOT_TOKEN && env.ADMIN_TELEGRAM_ID) {
    try {
      await telegramSend(env, env.ADMIN_TELEGRAM_ID,
        "Нове замовлення ACC #" + id + "\\nТовар: " + fields.product +
        "\\nІм'я: " + fields.name + "\\nТелефон: " + fields.phone +
        "\\nМісто: " + fields.city + (fields.details ? "\\nДеталі: " + fields.details : ""));
    } catch (error) { console.error("Order notification failed", error); }
  }
  return json({ ok: true, order_id: id }, 201);
}

async function adminAsset(request, env, path) {
  const asset = await env.ASSETS.fetch(new Request(new URL(path, request.url), { method: "GET" }));
  if (!asset.ok) return asset;
  const headers = new Headers(asset.headers);
  headers.delete("Content-Length");
  headers.delete("Content-Encoding");
  headers.delete("ETag");
  headers.set("Cache-Control", "no-store");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Robots-Tag", "noindex, nofollow");
  const body = await asset.text();
  let policy = [
    "default-src 'none'", "base-uri 'none'", "frame-ancestors 'none'"
  ];
  if (path === "/admin.html") {
    const scripts = [...body.matchAll(/<script>([\s\S]*?)<\/script>/gi)];
    if (scripts.length !== 1) return new Response("Admin page unavailable", { status: 503 });
    const script = scripts[0][1].replace(/\r\n?/g, "\n");
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(script));
    const hash = btoa(String.fromCharCode(...new Uint8Array(digest)));
    policy = policy.concat([
      `script-src 'sha256-${hash}'`, "style-src 'unsafe-inline'", "connect-src 'self'",
      "img-src 'self' https: data: blob:", "form-action 'self'", "worker-src 'self'"
    ]);
  } else {
    policy.push("script-src https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js");
  }
  headers.set("Content-Security-Policy", policy.join("; "));
  return new Response(request.method === "HEAD" ? null : body, { headers });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/webhook" && request.method === "POST") return handleWebhook(request, env);
    if (url.pathname === "/orders" && request.method === "POST") return withCors(await handleCustomerOrder(request, env), request);

    if (url.pathname === "/internal/catalog-storage-check" && request.method === "POST") {
      const supplied = request.headers.get("Authorization") || "";
      if (!env.ACC_CONTENTS_TOKEN || supplied !== "Bearer " + env.ACC_CONTENTS_TOKEN) return json({error:"Forbidden"},403);
      // A fixed diagnostic has no user parameters or orders. A D1 batch is atomic,
      // so the synthetic row cannot appear in the public catalog during the check.
      const id = "catalog-probe-" + crypto.randomUUID();
      const initial = { id, title: "ACC release probe", price: 1 };
      const modified = { ...initial, title: "ACC updated probe" };
      const probeCover = "https://example.invalid/acc-probe-cover.webp";
      const probeGallery = [probeCover, "https://example.invalid/acc-probe-original.webp"];
      setCatalogPhotos(initial, [...probeGallery].reverse());
      setCatalogPhotos(modified, probeGallery);
      try {
        const results = await env.DB.batch([
          catalogInsert(env.DB, initial),
          catalogUpdate(env.DB, modified, 1),
          catalogUpdate(env.DB, { ...modified, hidden: true }, 2),
          env.DB.prepare("SELECT revision, json_extract(product_json, '$.title') AS title, json_extract(product_json, '$.hidden') AS hidden, json_extract(product_json, '$.image') AS cover, json_extract(product_json, '$.images') AS images, json_extract(product_json, '$.price') AS price FROM catalog_products WHERE id = ?").bind(id),
          env.DB.prepare("DELETE FROM catalog_products WHERE id = ?").bind(id),
          env.DB.prepare("SELECT id FROM catalog_products WHERE id = ?").bind(id)
        ]);
        const row = results[3].results?.[0];
        const ok = [0,1,2,4].every(i => results[i].meta?.changes === 1) &&
          row?.revision === 3 && row.title === modified.title && row.hidden === 1 && row.price === initial.price &&
          row.cover === probeCover && row.images === JSON.stringify(probeGallery) && !results[5].results?.length;
        return json({ok}, ok ? 200 : 503);
      } catch { return json({ok:false},503); }
    }
    if (["GET","HEAD"].includes(request.method) && url.pathname.startsWith("/product/")) {
      try { return await productPage(request,env,url.pathname.slice("/product/".length)); }
      catch { return new Response("Каталог тимчасово недоступний",{status:503}); }
    }
    // Read-only, verified assortment; checkout and catalog writes are unchanged.
    if (url.pathname === "/catalog/merchant.xml") {
      return merchantFeedResponse(request, env, { listCatalog, remainingStock, reviewedOffers, enabled: true });
    }
    if (url.pathname === "/catalog/products" && request.method === "GET") {
      try {
        const products = (await loadCatalog(env)).filter(product => product.hidden !== true).map(withoutCatalogRevision);
        return withCors(json(products), request);
      } catch {
        return withCors(json({error:"catalog_unavailable"},503), request);
      }
    }
    if (url.pathname === "/catalog/size-stock" && request.method === "GET") {
      return withCors(await catalogSizeStock(env, url, json), request);
    }
    if (url.pathname === "/orders/guest" && request.method === "POST") {
      return withCors(await createGuestOrder(request, env, ctx, { json, sha256, randomToken, allowedOrigins: SITE_ORIGINS }), request);
    }

    const cors = corsHeaders(request);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (["GET", "HEAD"].includes(request.method) && env.ASSETS &&
        ["/admin.html", "/xlsx-reader.js"].includes(url.pathname)) {
      return adminAsset(request, env, url.pathname);
    }
    if ((request.method === "GET" || request.method === "HEAD") && url.pathname.startsWith("/product-images/") && env.PRODUCT_IMAGES) {
      const key = url.pathname.slice("/product-images/".length);
      if (!isImageKey(key)) return new Response("Not found", { status: 404 });
      const object = request.method === "HEAD"
        ? await env.PRODUCT_IMAGES.head(key)
        : await env.PRODUCT_IMAGES.get(key);
      if (!object) return new Response("Not found", { status: 404 });
      return new Response(request.method === "HEAD" ? null : object.body, { headers: {
        "Content-Type": object.httpMetadata?.contentType || "image/webp",
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": object.httpMetadata?.cacheControl || "public, max-age=31536000, immutable",
        "ETag": object.httpEtag
      }});
    }
    if (request.method === "POST" && url.pathname === "/auth/start") return withCors(await handleAuthStart(request, env), request);
    if (request.method === "POST" && url.pathname === "/auth/status") return withCors(await handleAuthStatus(request, env), request);

    // Read-only inventory endpoints let the photo workflow use the approved 281-item import batch as its source of truth.
    if (url.pathname === "/internal/photo-pipeline/batches" && request.method === "GET") {
      const supplied = (request.headers.get("Authorization") || "").replace(/^Bearer /, "");
      if (!env.ACC_CONTENTS_TOKEN || supplied !== env.ACC_CONTENTS_TOKEN) return json({ error: "Forbidden" }, 403);
      const result = await env.DB.prepare("SELECT id, source_name, total_items, imported_items, status, created_at FROM import_batches ORDER BY created_at DESC LIMIT 30").all();
      return json({ batches: result.results || [] });
    }
    if (url.pathname === "/internal/photo-pipeline/items" && request.method === "GET") {
      const supplied = (request.headers.get("Authorization") || "").replace(/^Bearer /, "");
      if (!env.ACC_CONTENTS_TOKEN || supplied !== env.ACC_CONTENTS_TOKEN) return json({ error: "Forbidden" }, 403);
      const batchId = url.searchParams.get("batch_id") || "";
      if (!/^[a-f0-9]{24}$/.test(batchId)) return json({ error: "Invalid batch_id" }, 400);
      const result = await env.DB.prepare("SELECT id, product_id, title, quantity, image_urls_json, public_product_id, is_published, publish_status FROM import_items WHERE batch_id = ? ORDER BY id LIMIT 400").bind(batchId).all();
      return json({ items: result.results || [] });
    }

    if (url.pathname === "/internal/photo-pipeline/save" && request.method === "POST") {
      const supplied = (request.headers.get("Authorization") || "").replace(/^Bearer /, "");
      if (!env.ACC_CONTENTS_TOKEN || supplied !== env.ACC_CONTENTS_TOKEN) return json({ error: "Forbidden" }, 403);
      let payload;
      try { payload = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
      const batchId = String(payload?.batch_id || "");
      const updates = payload?.updates;
      if (!/^[a-f0-9]{24}$/.test(batchId) || !Array.isArray(updates) || updates.length < 1 || updates.length > 400) {
        return json({ error: "Invalid batch or photo updates" }, 400);
      }
      const ids = new Set();
      for (const item of updates) {
        if (!Number.isInteger(item?.id) || item.id < 1 || ids.has(item.id) || !Array.isArray(item.images) || item.images.length > 30) {
          return json({ error: "Invalid item photo update" }, 400);
        }
        ids.add(item.id);
        for (const image of item.images) {
          if (typeof image !== "string" || image.length > 2000) return json({ error: "Invalid image URL" }, 400);
          let parsed;
          try { parsed = new URL(image); } catch { return json({ error: "Invalid image URL" }, 400); }
          const ownImage = isProductImageUrl(image, request);
          const sourceImage = parsed.protocol === "https:" && parsed.hostname === "images.prom.ua";
          if (!ownImage && !sourceImage) return json({ error: "Image URL is outside the allowed sources" }, 400);
        }
      }
      const statements = updates.map(item => env.DB.prepare(
        "UPDATE import_items SET image_urls_json = ? WHERE id = ? AND batch_id = ?"
      ).bind(JSON.stringify(item.images), item.id, batchId));
      let updated = 0;
      try {
        for (let offset = 0; offset < statements.length; offset += 40) {
          const result = await env.DB.batch(statements.slice(offset, offset + 40));
          updated += result.reduce((sum, row) => sum + (row.meta?.changes || 0), 0);
        }
      } catch (error) {
        return json({ error: "Photo references were only partially saved; retry is safe", updated, detail: String(error.message || error).slice(0, 300) }, 500);
      }
      if (updated !== updates.length) return json({ error: "Some import items were not found in the selected batch", updated, expected: updates.length }, 409);
      return json({ ok: true, batch_id: batchId, updated });
    }

    // Authenticated fallback upload: GitHub Actions converts stubborn JPEG sources to
    // real WebP bytes using sharp. Keep this separate from the public admin upload.
    if (url.pathname === "/internal/photo-pipeline/upload-webp" && request.method === "POST") {
      const supplied = (request.headers.get("Authorization") || "").replace(/^Bearer /, "");
      if (!env.ACC_CONTENTS_TOKEN || supplied !== env.ACC_CONTENTS_TOKEN) return json({ error: "Forbidden" }, 403);
      if (!env.PRODUCT_IMAGES) return json({ error: "Image storage binding is not configured" }, 503);
      let payload;
      try { payload = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
      const source = payload?.source;
      const name = payload?.name;
      if (typeof source !== "string" || source.length > 2000 ||
          typeof name !== "string" || !name.endsWith(".webp") ||
          typeof payload?.webp_base64 !== "string" || payload.webp_base64.length > 11_200_000) {
        return json({ error: "Invalid WebP upload payload" }, 400);
      }
      let parsed;
      try { parsed = new URL(source); } catch { return json({ error: "Invalid source URL" }, 400); }
      if (parsed.protocol !== "https:" || parsed.hostname !== "images.prom.ua") return json({ error: "Invalid source host" }, 400);
      const key = slugifyImageKey(name);
      if (!key || key !== name) return json({ error: "Invalid image key" }, 400);
      const binary = atob(payload.webp_base64);
      const bytes = Uint8Array.from(binary, c => c.charCodeAt(0));
      if (!bytes.length || bytes.length > 8 * 1024 * 1024 ||
          bytes.length < 12 ||
          String.fromCharCode(...bytes.slice(0, 4)) !== "RIFF" ||
          String.fromCharCode(...bytes.slice(8, 12)) !== "WEBP") {
        return json({ error: "Not valid WebP bytes" }, 400);
      }
      const existing = await env.PRODUCT_IMAGES.head(key);
      if (existing) {
        if (existing.customMetadata?.sourceUrl !== source) return json({ error: "Image key collision" }, 409);
      } else {
        await env.PRODUCT_IMAGES.put(key, bytes, {
          httpMetadata: { contentType: "image/webp", cacheControl: "public, max-age=31536000, immutable" },
          customMetadata: { sourceUrl: source }
        });
      }
      return json({ ok: true, source, url: new URL("/product-images/" + key, request.url).toString(), reused: !!existing }, 201);
    }

    // Internal photo pipeline: fetch trusted Prom images, convert to WebP at the edge, and store in R2.
    if (url.pathname === "/internal/photo-pipeline" && request.method === "POST") {
      const supplied = (request.headers.get("Authorization") || "").replace(/^Bearer /, "");
      if (!env.ACC_CONTENTS_TOKEN || supplied !== env.ACC_CONTENTS_TOKEN) return json({ error: "Forbidden" }, 403);
      if (!env.PRODUCT_IMAGES) return json({ error: "Image storage binding is not configured" }, 503);
      let payload;
      try { payload = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
      // Accept either { sources: [url] } or { items: [{ source, name }] }. A provided
      // name becomes the R2 key (brand-model-N.webp); an existing object is reused so a
      // repeated run does not create duplicate copies.
      const items = Array.isArray(payload?.items)
        ? payload.items
        : (Array.isArray(payload?.sources) ? payload.sources.map(source => ({ source })) : []);
      if (items.length < 1 || items.length > 10 ||
          items.some(item => !item || typeof item.source !== "string" || item.source.length > 2000 ||
            (item.name !== undefined && typeof item.name !== "string"))) {
        return json({ error: "Expected 1–10 image sources" }, 400);
      }
      const outcomes = await Promise.all(items.map(async ({ source, name }) => {
        try {
          const parsed = new URL(source);
          const ownSource = isProductImageUrl(source, request);
          if (!ownSource && (parsed.protocol !== "https:" || parsed.hostname !== "images.prom.ua")) {
            throw new Error("Only HTTPS images.prom.ua sources are allowed");
          }
          const named = name ? slugifyImageKey(name) : "";
          if (name && !named) throw new Error("Invalid image name: " + String(name).slice(0, 80));
          if (named) {
            const existing = await env.PRODUCT_IMAGES.head(named);
            if (existing) {
              const isSameNamedObject = ownSource && parsed.pathname === "/product-images/" + named;
              if (existing.customMetadata?.sourceUrl !== source && !isSameNamedObject) {
                throw new Error("Named image key already belongs to a different or unverified source: " + named);
              }
              return { source, url: new URL("/product-images/" + named, request.url).toString(), key: named, reused: true };
            }
          }
          // A photo already stored in R2 is copied to its new key (server-side),
          // without deleting the original object, so old links keep working.
          if (ownSource) {
            const oldKey = parsed.pathname.slice("/product-images/".length);
            const object = await env.PRODUCT_IMAGES.get(oldKey);
            if (!object) throw new Error("Source image not found in R2: " + oldKey);
            const bytes = await object.arrayBuffer();
            const key = named || oldKey;
            await env.PRODUCT_IMAGES.put(key, bytes, {
              httpMetadata: object.httpMetadata || { contentType: "image/webp", cacheControl: "public, max-age=31536000, immutable" },
              customMetadata: { sourceUrl: source }
            });
            return { source, url: new URL("/product-images/" + key, request.url).toString(), key, bytes: bytes.byteLength, reused: false };
          }
          const response = await fetch(parsed.toString(), {
            headers: { "Accept": "image/webp" },
            cf: { image: { format: "webp", quality: 86, width: 2200, fit: "scale-down" } },
            signal: AbortSignal.timeout(25000)
          });
          if (!response.ok) throw new Error("Source image returned HTTP " + response.status);
          const type = (response.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
          if (type !== "image/webp") throw new Error("WebP conversion unavailable; received " + (type || "unknown content type"));
          const bytes = await response.arrayBuffer();
          if (!bytes.byteLength || bytes.byteLength > 8 * 1024 * 1024) throw new Error("Converted image size is invalid or exceeds 8 MB");
          const view = new Uint8Array(bytes);
          if (view.length < 12 || String.fromCharCode(...view.slice(0, 4)) !== "RIFF" ||
              String.fromCharCode(...view.slice(8, 12)) !== "WEBP") throw new Error("Converted file is not a valid WebP image");
          const key = named || (randomToken(12) + ".webp");
          await env.PRODUCT_IMAGES.put(key, bytes, {
            httpMetadata: { contentType: "image/webp", cacheControl: "public, max-age=31536000, immutable" },
            customMetadata: { sourceUrl: source }
          });
          return { source, url: new URL("/product-images/" + key, request.url).toString(), key, bytes: bytes.byteLength, reused: false };
        } catch (error) {
          return { source, error: String(error.message || error).slice(0, 220) };
        }
      }));
      const results = outcomes.filter(item => item.url);
      const failures = outcomes.filter(item => !item.url);
      return json({ ok: true, images: results, failures }, 201);
    }

    // Keep this Worker callback deployment in sync with the ACC_CONTENTS_TOKEN repository secret.
    if (url.pathname === "/internal/publish-callback" && request.method === "POST") {
      const supplied = (request.headers.get("Authorization") || "").replace(/^Bearer /, "");
      if (!env.ACC_CONTENTS_TOKEN || supplied !== env.ACC_CONTENTS_TOKEN) return json({ error: "Forbidden" }, 403);
      let payload;
      try { payload = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
      const id = Number(payload?.id);
      if (!Number.isInteger(id) || id < 1 || typeof payload.success !== "boolean") return json({ error: "Invalid callback payload" }, 400);
      const status = payload.success ? "published" : "failed";
      const branch = String(payload.branch || "");
      if (!new RegExp("^acc-catalog/import-" + id + "-[0-9a-f-]{36}$").test(branch)) {
        return json({ error: "Invalid publication branch" }, 400);
      }
      const result = await env.DB.prepare("UPDATE import_items SET is_published = CASE WHEN ? = 1 THEN 1 ELSE is_published END, publish_status = ?, publish_commit_sha = ? WHERE id = ? AND publish_status = 'queued' AND publish_commit_sha = ?")
        .bind(payload.success ? 1 : 0, status, String(payload.commit_sha || "").slice(0, 80), id, branch).run();
      if (!result.meta?.changes) return json({ ok: true, ignored: true });
      return json({ ok: true, id, publish_status: status });
    }

    if (url.pathname.startsWith("/admin/")) return handleAdmin(request, env, url);
    if ((request.method === "GET" && (url.pathname === "/account/me" || url.pathname === "/account/cart")) ||
        (request.method === "PUT" && url.pathname === "/account/cart") ||
        (request.method === "POST" && url.pathname === "/auth/logout")) {
      return withCors(await handleAccount(request, env, url), request);
    }
    if (request.method === "GET" && (url.pathname === "/account.html" || url.pathname === "/account")) {
      return Response.redirect("https://allacontactical.com.ua/account.html", 302);
    }
    return withCors(new Response("Not found", { status: 404 }), request);
  }
};
