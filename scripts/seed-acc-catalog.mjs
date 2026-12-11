import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const text = readFileSync("products.json", "utf8");
const approvedHash = "4052abf2ccffc7bd72b2e069b27ce1ba7e811fcc936f91b2a170f0639f20e29c";
const products = JSON.parse(text);
const photos = new Set(products.flatMap(product => [product.image, ...(product.images || [])]).filter(Boolean));
assert.equal(products.length,276);
assert.equal(photos.size,1204);
assert.ok(!text.toLowerCase().includes("prom.ua"));
const finnhunt = products.find(product => String(product.id) === "9000000000000294");
assert.deepEqual(finnhunt.size_stock,[{size:"XL",quantity:1}]);
assert.equal(finnhunt.price,13700);
assert.equal(String(finnhunt.quantity),"1");
const previousSnapshot = products.map(product => {
  if (product !== finnhunt) return product;
  const { size_stock, ...original } = product;
  return original;
});
assert.equal(createHash("sha256").update(JSON.stringify(previousSnapshot,null,2)+"\n").digest("hex"),approvedHash);

const quote = value => "'" + String(value).replaceAll("'","''") + "'";
const ids = new Set();
for (const [position,product] of products.entries()) {
  const id = String(product.id);
  assert.ok(/^\d{1,20}$/.test(id) && !ids.has(id));
  ids.add(id);
  // A retry never resets admin edits.
  console.log(`INSERT INTO catalog_products(id,product_json,sort_order) VALUES (${quote(id)},${quote(JSON.stringify(product))},${position}) ON CONFLICT(id) DO NOTHING;`);
}
