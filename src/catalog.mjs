export function articleFor(value) {
  const id = String(value);
  if (!/^\d{1,20}$/.test(id)) return "";
  // A reversible encoding also keeps legacy IDs with leading zeroes distinct.
  const number = BigInt(id);
  const zeroes = id.length - number.toString().length;
  return "A" + (zeroes ? zeroes.toString(36) + "-" : "") + number.toString(36).toUpperCase();
}


export async function listCatalog(db) {
  const { results } = await db.prepare(
    "SELECT product_json, revision FROM catalog_products ORDER BY sort_order, id"
  ).all();
  if (!results.length) throw new Error("Каталог ещё не загружен");
  return results.map(row => ({ ...JSON.parse(row.product_json), catalog_revision: row.revision }));
}

export async function loadCatalog(env) {
  // Only test environments use an explicit fixture URL.
  if (env.GUEST_ORDER_CATALOG_URL) {
    const response = await fetch(env.GUEST_ORDER_CATALOG_URL, { redirect: "manual", signal: AbortSignal.timeout(6000) });
    const products = response.ok && await response.json();
    if (!Array.isArray(products)) throw new Error("Catalog unavailable");
    return products;
  }
  return listCatalog(env.DB);
}

export async function readCatalogCard(db, id) {
  const row = await db.prepare("SELECT product_json, revision FROM catalog_products WHERE id = ?").bind(id).first();
  return row ? { product: JSON.parse(row.product_json), revision: row.revision } : null;
}

export function catalogInsert(db, product) {
  return db.prepare(
    `INSERT INTO catalog_products(id, product_json, sort_order)
     VALUES (?, ?, COALESCE((SELECT MAX(sort_order) + 1 FROM catalog_products), 0))`
  ).bind(String(product.id), JSON.stringify(product));
}

export function catalogUpdate(db, product, revision) {
  return db.prepare(
    "UPDATE catalog_products SET product_json = ?, revision = revision + 1 WHERE id = ? AND revision = ?"
  ).bind(JSON.stringify(product), String(product.id), revision);
}

export function isCatalogImage(value) {
  if (typeof value !== "string" || value.length > 2000) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" && !parsed.username && !parsed.password &&
      parsed.hostname !== "prom.ua" && !parsed.hostname.endsWith(".prom.ua");
  } catch { return false; }
}

export function withoutCatalogRevision(product) {
  const { catalog_revision, ...card } = product;
  return card;
}
