const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { chromium } = require(process.env.ACC_PLAYWRIGHT_PATH);
const site = "https://allacontactical.com.ua";
const worker = "https://allacontactical-bot.allacontactical.workers.dev";

async function verify() {
  const found = spawnSync("bash", ["-c", "command -v google-chrome || command -v chromium"], { encoding: "utf8" });
  assert.equal(found.status, 0, "installed Chromium");
  const browser = await chromium.launch({ executablePath: found.stdout.trim(), args: ["--no-sandbox","--disable-features=Translate"] });
  try {
    const context = await browser.newContext({viewport:{width:390,height:844},locale:"en-US",isMobile:true,hasTouch:true});
    const unexpectedWrites = new Set();
    let blockedTelemetry = 0;
    await context.route("**/*", route => {
      if (["GET","HEAD","OPTIONS"].includes(route.request().method())) return route.continue();
      const url = new URL(route.request().url());
      const isGoogleAnalytics = (
        url.hostname === "google-analytics.com" || url.hostname.endsWith(".google-analytics.com")
      ) && ["/collect", "/g/collect", "/j/collect"].includes(url.pathname);
      const isGoogleTagCollect = url.origin === "https://www.google.com" && url.pathname === "/g/collect";
      const isVercelAnalytics = url.origin === site && [
        "/_vercel/insights/view", "/_vercel/insights/event",
        "/_vercel/speed-insights/vitals"
      ].includes(url.pathname);
      if (isGoogleAnalytics || isGoogleTagCollect || isVercelAnalytics) blockedTelemetry++;
      else unexpectedWrites.add(route.request().method() + " " + url.origin + url.pathname);
      return route.abort();
    });
    const page = await context.newPage();
    const possible = await page.goto(site + "/catalog.html?q=Barbour", {waitUntil:"domcontentloaded"});
    assert.equal(possible.status(), 200);
    await page.locator('[data-acc-add="3205199215"]').click({timeout:15000});
    await page.waitForFunction(() => document.querySelector("[data-acc-count]")?.textContent === "1");
    await page.locator('header a[href="./checkout.html"]').click();
    await page.locator(".checkout-row img").waitFor();
    await page.waitForFunction(() => document.querySelector(".checkout-row img")?.naturalWidth > 0);
    assert.equal(await page.locator("html").getAttribute("lang"), "uk");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.locator(".checkout-row input").fill("XL");
    await page.locator(".checkout-row input").press("Tab");
    await page.getByRole("button",{name:/Збільшити/}).click();
    await page.waitForFunction(() => /10\s*200/.test(document.querySelector("#checkout-total").textContent));
    for (const field of ["first_name","last_name","phone","city","warehouse"]) {
      assert.equal(await page.locator('input[name="'+field+'"]').isVisible(), true);
    }
    assert.equal(await page.getByRole("button",{name:"Підтвердити замовлення"}).isEnabled(), true);
    assert.equal(await page.evaluate(() => localStorage.getItem("acc_account_session_v1")), null);
    await page.goto(worker + "/admin.html",{waitUntil:"domcontentloaded"});
    await page.locator("#loginBtn").waitFor({state:"visible"});
    assert.deepEqual([...unexpectedWrites], [], "Unexpected write attempts were blocked");
    console.log("Blocked analytics writes: " + blockedTelemetry);
    console.log("Production mobile checkout: catalog, cart, photo, size, quantity and total confirmed. Guest form and admin login displayed. No write request sent.");
  } finally {
    await browser.close();
  }
}
verify().catch(error=>{console.error(error);process.exitCode=1;});
