import { readFile } from "node:fs/promises";
import { orderPrice, PRODUCT_ID, quantityLimit } from "../checkout-rules.mjs";

async function readCatalog(path) {
  const products = JSON.parse(await readFile(path, "utf8"));
  if (!Array.isArray(products) || products.length === 0) throw new Error("Expected a non-empty product list");
  const result = new Map();
  for (const product of products) {
    const id = String(product?.id);
    if (!PRODUCT_ID.test(id) || result.has(id)) throw new Error("Invalid or duplicate catalog product ID");
    result.set(id, [
      product.title, product.currency, product.hidden === true,
      product.availability_status || "", product.availability || "",
      Number(product.price), String(product.quantity ?? ""), orderPrice(product), quantityLimit(product)
    ]);
  }
  return result;
}

const [expectedPath, servedPath] = process.argv.slice(2);
if (!expectedPath || !servedPath) throw new Error("Usage: compare-checkout-catalogs.mjs <candidate.json> <served.json>");
const [expected, served] = await Promise.all([readCatalog(expectedPath), readCatalog(servedPath)]);
const missing = [...expected.keys()].filter(id => !served.has(id));
const added = [...served.keys()].filter(id => !expected.has(id));
const changed = [...expected.keys()].filter(id =>
  served.has(id) && JSON.stringify(expected.get(id)) !== JSON.stringify(served.get(id))
);
for (const [label, ids] of Object.entries({ missing, added, changed })) {
  console.log(`${label}: ${ids.length}${ids.length ? ` (${ids.slice(0, 10).join(", ")})` : ""}`);
}
if (missing.length || added.length || changed.length) process.exitCode = 1;
else console.log(`Checkout catalog matches for ${expected.size} products.`);
