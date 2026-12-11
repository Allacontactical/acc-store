import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";

const require = createRequire(process.env.ACC_TEST_MODULES
  ? join(process.env.ACC_TEST_MODULES, "../package.json") : import.meta.url);
const { chromium } = require("playwright-core");
const root = fileURLToPath(new URL("../", import.meta.url));
const pages = ["index.html", "catalog.html", "hunting-clothing.html", "hunting-footwear.html",
  "hunting-headwear.html", "hunting-accessories.html", "fishing-gear.html", "tactical-gear.html"];
const mime = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css",
  ".json": "application/json", ".svg": "image/svg+xml", ".mjs": "text/javascript" };
const marker = "Позначка повного опису";
const markdown = `### **Переваги**\n\n- **Захист** від вологи\n- Легка підкладка\n\n${"Деталі виробу та розміри. ".repeat(13)}${marker}`;
let browser, server, origin, catalog;

before(async () => {
  catalog = JSON.parse(await readFile(join(root, "products.json"), "utf8"));
  server = createServer(async (request, response) => {
    const path = new URL(request.url, "http://localhost").pathname;
    try {
      const bytes = await readFile(join(root, path));
      response.writeHead(200, { "Content-Type": mime[extname(path)] || "application/octet-stream" });
      response.end(bytes);
    } catch {
      response.writeHead(404).end();
    }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ executablePath: process.env.ACC_CHROMIUM, args: ["--no-sandbox"] });
});

after(async () => {
  await browser?.close();
  if (server) await new Promise(resolve => server.close(resolve));
});

async function newContext(mobile) {
  const context = await browser.newContext(mobile
    ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }
    : { viewport: { width: 1280, height: 900 } });
  await context.route("**/*", route => route.request().url().startsWith(origin + "/") ? route.continue() : route.abort());
  return context;
}

async function sampleFor(path) {
  const html = await readFile(join(root, path), "utf8");
  const match = html.match(/var allowedCategories=(\[[^\n]+\]);/);
  const allowed = match ? JSON.parse(match[1]) : null;
  const featured = path === "index.html" ? JSON.parse(html.match(/var featuredIds = (\[[\s\S]+?\]);/)[1]) : null;
  const row = catalog.find(product => !product.hidden && (!allowed || allowed.includes(product.category))
    && (!featured || featured.includes(String(product.id))));
  assert.ok(row, path);
  return { ...row, description: markdown, title: `Перевірка ${path}` };
}

for (const mobile of [false, true]) {
  for (const path of pages) {
    test(`${mobile ? "mobile" : "desktop"} ${path} renders one standard description and keeps add-to-cart`, async () => {
      const context = await newContext(mobile);
      try {
        const page = await context.newPage();
        const row = await sampleFor(path);
        await page.route("**/products.json*", route => route.fulfill({ json: [row] }));
        await page.goto(`${origin}/${path}`, { waitUntil: "domcontentloaded" });
        const card = page.locator("article.card").filter({ hasText: row.title });
        const preview = await card.locator(".product-description").innerText({ timeout: 6000 });
        assert.match(preview, /^Переваги Захист від вологи Легка підкладка /);
        assert.ok(Array.from(preview).length <= 240);
        assert.ok(preview.endsWith("…"));
        assert.doesNotMatch(preview, /\*\*|###/);
        assert.ok(!preview.includes(marker));

        const details = card.locator("details.product-full-description");
        assert.equal(await details.getAttribute("open"), null);
        const summary = details.locator("summary");
        assert.equal(await summary.textContent(), "Повний опис");
        await summary.click();
        assert.equal(await details.getAttribute("open"), "");
        assert.equal(await details.locator("h4 strong").innerText(), "Переваги");
        assert.ok(await details.locator("li strong").evaluate(element =>
          Number(getComputedStyle(element).fontWeight) > Number(getComputedStyle(element.parentElement).fontWeight)));
        assert.equal(await details.locator("ul li").count(), 2);
        assert.match(await details.locator(".product-full-description-text").innerText(), new RegExp(marker));
        await summary.click();
        assert.equal(await details.getAttribute("open"), null);

        await card.locator("[data-acc-add]").click();
        await page.waitForFunction(() => Array.from(document.querySelectorAll("[data-acc-count]")).some(n => n.textContent.trim() === "1"));
        await page.goto(`${origin}/index.html`, { waitUntil: "domcontentloaded" });
        await page.waitForFunction(() => Array.from(document.querySelectorAll("[data-acc-count]")).some(n => n.textContent.trim() === "1"));
      } finally {
        await context.close();
      }
    });
  }
}

test("keeps short and HTML descriptions, safe links, and Unicode text", async () => {
  const context = await newContext(true);
  try {
    const page = await context.newPage();
    const entry = await sampleFor("catalog.html");
    await page.route("**/products.json*", route => route.fulfill({ json: [
      { ...entry, title: "Простий HTML", description: '<p>Перший <em>рядок</em></p><p>Другий<br>рядок</p><table><tr><td>Розмір</td><td>XL</td></tr></table><script>невидимий код</script><a href="javascript:void(0)">Посилання</a><a href="https://example.com/">Еталон</a>' },
      { ...entry, id: "9001", title: "Символи Unicode", description: "🌲".repeat(241) }
    ] }));
    await page.goto(`${origin}/catalog.html`, { waitUntil: "domcontentloaded" });
    const card = page.locator("article.card").filter({ hasText: "Простий HTML" });
    assert.equal(await card.locator(".product-description").innerText(), "Перший рядок Другий рядок Розмір XL ПосиланняЕталон");
    const contents = card.locator(".product-full-description-text");
    assert.equal(await contents.locator("em").textContent(), "рядок");
    assert.equal(await contents.locator("td").count(), 2);
    assert.equal(await contents.locator("script").count(), 0);
    assert.deepEqual(await contents.locator("a").evaluateAll(nodes => nodes.map(node => node.href)), ["https://example.com/"]);
    const unicode = page.locator("article.card").filter({ hasText: "Символи Unicode" });
    assert.equal(await unicode.locator(".product-description").innerText(), "🌲".repeat(239) + "…");
  } finally {
    await context.close();
  }
});

test("shortens every real catalog description while retaining full text", async () => {
  const context = await newContext(true);
  try {
    const page = await context.newPage();
    await page.goto(`${origin}/catalog.html`, { waitUntil: "domcontentloaded" });
    const cards = page.locator("article.card");
    await cards.last().waitFor({ state: "attached" });
    assert.equal(await cards.count(), catalog.filter(row => !row.hidden).length);
    const descriptions = await cards.evaluateAll(nodes => nodes.map(card => ({
      preview: card.querySelector(".product-description")?.textContent,
      heading: card.querySelector(".product-full-description summary")?.textContent,
      full: card.querySelector(".product-full-description-text")?.textContent
    })));
    for (const { preview, heading, full } of descriptions) {
      if (!preview) continue;
      assert.ok(Array.from(preview).length <= 240);
      assert.equal(heading, "Повний опис");
      assert.ok(full.trim());
      assert.doesNotMatch(full, /\*\*|(?:^|\n)#{1,6} /);
    }
    assert.ok(descriptions.filter(row => row.preview?.endsWith("…")).length > 100);
  } finally {
    await context.close();
  }
});
