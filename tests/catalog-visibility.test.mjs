import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import worker from "../src/index.js";
const route = "https://allacontactical-bot.allacontactical.workers.dev/admin/catalog/visibility";
const session = "a".repeat(64);

test("admin visibility and edits use a topic branch and a PR and preserve other cards", async t => {
  const product = { id: "9000000000000287", title: "Мисливська куртка", category: "Одяг", price: 1, images: ["https://test.invalid/original.webp"] };
  let products = [product, { id: "2700", title: "Інший товар" }];
  let conflict = true;
  const writes = new Map();
  let proposal, denyPull = false;
  const sha = () => createHash("sha1").update(JSON.stringify(products)).digest("hex");
  const base = "a".repeat(40);
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(options.headers.Authorization, "Bearer github-test");
    if (url.endsWith("?ref=main")) return Response.json({ sha: sha() });
    if (url.includes("/git/blobs/")) return Response.json(products);
    if (url.endsWith("/git/ref/heads/main")) return Response.json({ object: { sha: base } });
    if (url.endsWith("?ref=" + base)) {
      if (conflict) {
        conflict = false;
        products[1] = { ...products[1], title: "Паралельне оновлення" };
      }
      return Response.json({ sha: sha() });
    }
    const body = JSON.parse(options.body);
    if (url.endsWith("/git/refs")) {
      assert.equal(options.method, "POST");
      assert.equal(body.sha, base);
      assert.match(body.ref, /^refs\/heads\/acc-catalog\/edit-/);
      writes.set(body.ref.replace("refs/heads/", ""), null);
    } else if (url.endsWith("/contents/products.json")) {
      assert.equal(options.method, "PUT");
      assert.ok(writes.has(body.branch));
      assert.equal(body.sha, sha());
      writes.set(body.branch, JSON.parse(Buffer.from(body.content, "base64").toString("utf8")));
    } else {
      assert.ok(url.endsWith("/pulls"));
      assert.equal(options.method, "POST");
      assert.equal(body.base, "main");
      proposal = writes.get(body.head);
      if (denyPull) return Response.json({ message: "Resource not accessible by integration" }, { status: 403 });
      return Response.json({ number: 42, html_url: "https://github.com/Allacontactical/acc-store/pull/42" });
    }
    return Response.json({});
  });
  const env = {
    ADMIN_TELEGRAM_ID: "100", ACC_CONTENTS_TOKEN: "github-test",
    DB: { prepare: () => ({ bind: () => ({ first: async () => ({ id: 1, telegram_user_id: "100" }) }) }) }
  };
  const headers = { Authorization: "Bearer " + session, "Content-Type": "application/json" };
  const setHidden = (id, hidden) =>
    worker.fetch(new Request(route, { method: "PUT", headers, body: JSON.stringify({ id, hidden }) }), env);

  assert.equal((await worker.fetch(new Request(route), env)).status, 403);
  assert.equal((await setHidden("2700", "true")).status, 400);
  assert.equal((await setHidden("123", true)).status, 404);
  assert.equal((await setHidden(product.id, true)).status, 409);
  assert.equal(writes.size, 0);
  assert.equal((await setHidden(product.id, true)).status, 202);
  assert.deepEqual(proposal[0], { ...product, hidden: true });
  assert.equal(proposal[1].title, "Паралельне оновлення");
  assert.deepEqual(products[0], product);
  products = proposal; // Simulate GitHub merging the proposal.
  const listing = await worker.fetch(new Request(route, { headers }), env);
  const listed = (await listing.json()).products[0];
  assert.equal(listed.hidden, true);
  assert.ok(listed.article.length < product.id.length);
  assert.equal((await setHidden(product.id, false)).status, 202);
  assert.deepEqual(proposal[0], product);
  products = proposal;

  denyPull = true;
  const edit = { id: product.id, sha: sha(), title: product.title, brand: "", category: product.category,
    description: "Нова інформація", quantity: "1", price: 1, availability_status: "in_stock",
    expected_arrival: "", images: product.images, images_changed: false,
    size_stock: [{ size: " xl ", quantity: 1 }] };
  const response = await worker.fetch(new Request(route.replace("visibility", "product"), {
    headers, method: "PUT", body: JSON.stringify(edit)
  }), env);
  assert.equal(response.status, 202);
  const draft = await response.json();
  assert.equal(draft.review_required, true);
  assert.match(draft.branch, /^acc-catalog\/edit-/);
  assert.deepEqual(proposal[0].size_stock, [{ size: "XL", quantity: 1 }]);
  assert.deepEqual(proposal[0].images, product.images);
  assert.deepEqual(proposal[1], products[1]);
});
