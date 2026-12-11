const assert = require("node:assert/strict");
const { createRequire } = require("node:module");
const { chromium } = createRequire(process.env.CHROME_TOOLS + "/package.json")("playwright-core");
const shop = "https://allacontactical.com.ua";
const worker = "https://allacontactical-bot.allacontactical.workers.dev";
const id = "9000000000000294";
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BINARY, args:["--no-sandbox"] });
  try {
    const context = await browser.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
    let submittedOrders = 0;
    await context.route("**/*", route => {
      const request = route.request();
      const url = new URL(request.url());
      if (request.method() !== "GET" && request.method() !== "HEAD" && request.method() !== "OPTIONS") {
        if (url.pathname.startsWith("/orders")) submittedOrders++;
        return route.abort();
      }
      return [shop,worker].includes(url.origin) ? route.continue() : route.abort();
    });
    const page = await context.newPage();
    const catalog = page.waitForResponse(response => response.url() === worker+"/catalog/products" && response.ok());
    await page.goto(shop + "/catalog.html?acc-release=20261211",{waitUntil:"domcontentloaded"});
    assert.ok((await catalog).ok());
    const add = page.locator('[data-acc-add="'+id+'"]');
    await add.waitFor({timeout:12000});
    const card = add.locator("xpath=ancestor::article");
    assert.match(await card.textContent(), /FINNHUNT Pure Hunt/);
    await add.click();
    await page.waitForFunction(() => document.querySelector("[data-acc-count]")?.textContent === "1");
    await page.goto(shop + "/checkout.html?acc-release=20261211",{waitUntil:"domcontentloaded"});
    const line = page.locator(".checkout-row").filter({hasText:"FINNHUNT Pure Hunt"});
    await line.waitFor();
    assert.equal(await line.locator("select").inputValue(),"XL");
    assert.equal(await line.getByRole("button",{name:/Збільшити/}).isDisabled(),true);
    assert.match(await page.locator("#checkout-total").textContent(), /13\s?700/);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),true);
    await page.goto(worker + "/admin.html?acc-release=20261211",{waitUntil:"domcontentloaded"});
    assert.equal(await page.locator("#loginBtn").isVisible(),true);
    assert.equal(await page.locator("#catalogEditDescription").getAttribute("contenteditable"),"true");
    assert.equal(await page.locator("#catalogEditSizes").count(),1);
    assert.equal(await page.locator("#manualSizes").count(),1);
    assert.equal((await context.request.get(worker+"/admin/me")).status(),403);
    assert.equal(submittedOrders,0);
    console.log("Production mobile catalog, FINNHUNT XL availability, order-free cart and deployed admin controls verified.");
  } finally {
    await browser.close();
  }
})().catch(error=>{ console.error(error);process.exit(1); });
