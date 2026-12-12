const assert=require("node:assert/strict");
const {createRequire}=require("node:module");
const {chromium}=createRequire(process.env.CHROME_TOOLS+"/package.json")("playwright-core");
const site="https://allacontactical.com.ua";
const worker="https://allacontactical-bot.allacontactical.workers.dev";
const id="9000000000000294", direct=worker+"/product/"+id;
(async()=>{
  const browser=await chromium.launch({executablePath:process.env.CHROME_BINARY,args:["--no-sandbox"]});
  try {
    for (const width of [390,1366]) {
      const context=await browser.newContext({viewport:{width,height:900},isMobile:width===390,hasTouch:width===390});
      let orderPosts=0;
      await context.route("**/*",route=>{
        const req=route.request(), u=new URL(req.url());
        if(req.method()==="POST"&&u.pathname.startsWith("/orders"))orderPosts++;
        return ["GET","HEAD","OPTIONS"].includes(req.method())&&[site,worker].includes(u.origin)?route.continue():route.abort();
      });
      const catalogue=await (await context.request.get(worker+"/catalog/products")).json();
      const product=catalogue.find(p=>String(p.id)===id);
      const page=await context.newPage();
      await page.addInitScript(()=>{
        Object.defineProperty(navigator,"share",{configurable:true,value:undefined});
        Object.defineProperty(navigator,"clipboard",{configurable:true,value:{writeText:()=>Promise.reject(new Error("Denied"))}});
      });
      await page.goto(site+"/catalog.html?product="+id+"&acc-accept=dec12",{waitUntil:"domcontentloaded"});
      const card=page.locator("article.card").filter({hasText:"FINNHUNT Pure Hunt"});
      await card.getByRole("button",{name:/В обране/}).click();
      const others=catalogue.filter(p=>String(p.id)!==id).slice(0,10);
      for(const row of others){
        await page.goto(site+"/catalog.html?product="+row.id,{waitUntil:"domcontentloaded"});
        await page.locator('article.card [data-acc-add="'+row.id+'"]').waitFor();
      }
      await page.locator('header a[href="./catalog.html?favorites=1"]').click();
      await card.waitFor();
      await page.reload({waitUntil:"domcontentloaded"});
      await card.getByRole("button",{name:/В обраному/}).waitFor();
      await card.getByRole("button",{name:"Поділитися",exact:true}).click();
      const dialog=page.getByRole("dialog",{name:"Скопіюйте посилання"});
      assert.equal(await dialog.locator("input").inputValue(),direct);
      await dialog.getByRole("button",{name:"Закрити"}).click();
      await page.evaluate(()=>Object.defineProperty(navigator,"share",{configurable:true,
        value:async data=>{window.accShared=data;}}));
      await card.getByRole("button",{name:"Поділитися",exact:true}).click();
      assert.equal(await page.evaluate(()=>window.accShared.url),direct);
      const stock=(await (await context.request.get(worker+"/catalog/size-stock?ids="+id)).json()).stock[id];
      if(stock?.some(v=>v.size==="XL"&&v.quantity>0)){
        await card.locator("[data-acc-add]").click();
        await page.waitForFunction(()=>document.querySelector("[data-acc-count]")?.textContent==="1");
        await page.goto(site+"/checkout.html",{waitUntil:"domcontentloaded"});
        const row=page.locator(".checkout-row").filter({hasText:"FINNHUNT Pure Hunt"});
        await row.waitFor();
        assert.equal(await row.locator("select").inputValue(),"XL");
        await page.goBack({waitUntil:"domcontentloaded"});
      }
      await card.getByRole("button",{name:/В обраному/}).click();
      await page.getByText("В обраному поки немає доступних товарів.").waitFor();
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
      await page.goto(site+"/hunting-clothing.html?acc-accept=dec12",{waitUntil:"domcontentloaded"});
      await page.locator("article.card [data-favorite-id]").first().waitFor();
      await page.getByRole("link",{name:"Обране",exact:true}).waitFor();
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
      assert.equal(orderPosts,0);
      await context.close();

      const fresh=await browser.newContext({viewport:{width,height:900},userAgent:"facebookexternalhit/1.1"});
      await fresh.route("**/*",route=>route.request().url().startsWith(worker+"/")?route.continue():route.abort());
      const recipient=await fresh.newPage();
      const response=await recipient.goto(direct,{waitUntil:"domcontentloaded"});
      assert.equal(response.status(),200);
      assert.match(await recipient.locator("h1").textContent(),/FINNHUNT Pure Hunt/);
      assert.equal(await recipient.locator('link[rel="canonical"]').getAttribute("href"),direct);
      assert.equal(await recipient.locator('meta[property="og:url"]').getAttribute("content"),direct);
      assert.equal(await recipient.locator('meta[property="og:image"]').getAttribute("content"),product.image);
      assert.match(await recipient.locator('meta[property="og:title"]').getAttribute("content"),/FINNHUNT Pure Hunt/);
      assert.ok(await recipient.locator('meta[property="og:description"]').getAttribute("content"));
      assert.equal((await fresh.request.head(product.image)).status(),200);
      await recipient.reload({waitUntil:"domcontentloaded"});
      await recipient.getByRole("heading",{name:/FINNHUNT Pure Hunt/}).waitFor();
      assert.equal((await fresh.request.get(worker+"/product/99999999999999999999")).status(),404);
      await fresh.close();
      const blocked=await browser.newContext({viewport:{width,height:900}});
      await blocked.route("**/*",route=>{
        const u=new URL(route.request().url());
        return [site,worker].includes(u.origin)?route.continue():route.abort();
      });
      await blocked.addInitScript(()=>{
        const write=Storage.prototype.setItem;
        Storage.prototype.setItem=function(key,value){
          if(key==="accFavorites")throw new Error("Storage unavailable");
          return write.call(this,key,value);
        };
      });
      const withoutStorage=await blocked.newPage();
      await withoutStorage.goto(site+"/catalog.html?product="+id,{waitUntil:"domcontentloaded"});
      await withoutStorage.getByRole("button",{name:/В обране/}).click();
      await withoutStorage.getByText(/Браузер блокує збереження/).waitFor();
      await blocked.close();
      console.log(width+"px: live persistence, ten product visits, manual sharing, fresh recipient, OG cover and no orders verified");
    }
  } finally { await browser.close(); }
})().catch(error=>{console.error(error);process.exit(1);});
