import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("../index.html", import.meta.url), "utf8");

test("homepage product helpers are ordered and parser-nonblocking", () => {
  const tags = [...source.matchAll(/<script\b([^>]*)>/g)].map(x => x[1]);
  const scripts = ["product-description.js", "catalog-data.js", "product-actions.js"];
  for (const name of scripts) {
    const tag = tags.find(x => x.includes('src="./' + name));
    assert.ok(tag, name);
    assert.match(tag, /\bdefer\b/, name);
    assert.doesNotMatch(tag, /\basync\b/, name);
  }
  const catalog = tags.findIndex(x => x.includes('src="./catalog-data.js'));
  const checkout = tags.findIndex(x => x.includes('src="./checkout.mjs'));
  assert.ok(catalog >= 0 && checkout > catalog);
  assert.match(source, /document\.addEventListener\("DOMContentLoaded", function \(\) \{\s*var grid = document\.getElementById\("productGrid"\)/);
  assert.match(source, /reveal\.observe\(document\.getElementById\("products"\)\);/);
});

test("preload requests exactly the hero image selected by responsive markup", () => {
  const preload = source.match(/<link\b[^>]*rel="preload"[^>]*as="image"[^>]*>/)?.[0];
  const image = source.match(/<img\b[^>]*class="hero-photo"[^>]*>/)?.[0];
  assert.ok(preload && image);
  assert.equal(preload.match(/imagesrcset="([^"]+)"/)[1], image.match(/srcset="([^"]+)"/)[1]);
  assert.equal(preload.match(/imagesizes="([^"]+)"/)[1], image.match(/sizes="([^"]+)"/)[1]);
  assert.match(preload, /fetchpriority="high"/);
  assert.match(image, /fetchpriority="high"/);
  assert.doesNotMatch(image, /loading="lazy"/);
});

test("inline JavaScript syntax, GA4 and SEO metadata remain valid", () => {
  const scripts = [...source.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
  for (const [, attributes, script] of scripts) {
    if (/application\/ld\+json/.test(attributes)) JSON.parse(script);
    else if (!/\bsrc=/.test(attributes)) new vm.Script(script);
  }
  assert.match(source, /googletagmanager\.com\/gtag\/js\?id=G-S6BSTRD117/);
  assert.match(source, /gtag\('config', 'G-S6BSTRD117'\)/);
  assert.match(source, /rel="canonical" href="https:\/\/allacontactical\.com\.ua\/"/);
});
