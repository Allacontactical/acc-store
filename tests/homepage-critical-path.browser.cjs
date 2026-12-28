const { chromium } = require('playwright');
const { createServer } = require('node:http');
const { readFile } = require('node:fs/promises');
const { join, extname, resolve } = require('node:path');
const assert = require('node:assert/strict');
const rootDirs = {candidate: resolve(__dirname, '..')};
if (process.env.ACC_BASELINE_ROOT) rootDirs.original = resolve(process.env.ACC_BASELINE_ROOT);
const roots = Object.keys(rootDirs).reverse();
const mime = {'.html':'text/html; charset=utf-8','.js':'text/javascript','.mjs':'text/javascript','.webp':'image/webp','.svg':'image/svg+xml','.css':'text/css','.xml':'application/xml'};
const inventory=[{id:"2901739399",title:"Fixture test product",brand:"Test Brand",category:"Тест",description:"### **Переваги**\n\n- **Підкладка**\n\n"+("Тестовий текст. ".repeat(30)),price:1200,currency:"UAH",quantity:2,availability_status:"in_stock",size_stock:[{size:"XL",quantity:2}],images:["/assets/acc-hunting-clothing-360-v1.webp","/assets/acc-hunting-clothing-720-v1.webp"],image:"/assets/acc-hunting-clothing-360-v1.webp"},{id:"2456282918",title:"Preorder fixture",description:"Тест",price:900,currency:"UAH",availability_status:"preorder",image:"/assets/acc-hunting-clothing-360-v1.webp"}];
let mode='candidate';
const server=createServer(async (req,res)=>{
 const url=new URL(req.url,"http://localhost");
 if(url.pathname==='/_api/catalog/products') return res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify(inventory));
 if(url.pathname==='/_api/catalog/size-stock') return res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({stock:{"2901739399":[{size:"XL",quantity:2}]}}));
 try {const path=url.pathname==='/'?'/index.html':url.pathname; const body=await readFile(join(rootDirs[mode], path));res.writeHead(200,{'Content-Type':mime[extname(path)]||'application/octet-stream','Cache-Control':'no-store','Content-Length':body.length});res.end(body);}catch(e){res.writeHead(404).end();}
});
(async()=>{
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const origin='http://127.0.0.1:'+server.address().port;
 const browser=await chromium.launch({executablePath:process.env.ACC_CHROMIUM || undefined,args:['--no-sandbox']});
 // These delayed local fixture runs measure browser timings, NOT PageSpeed Insights.
 const performance=[];
 try {
 for(let i=0;i<3;i++) for(const name of i%2 ? [...roots].reverse():roots) {
  mode=name;
  const context=await browser.newContext({viewport:{width:412,height:823},deviceScaleFactor:1.75,isMobile:true,hasTouch:true});
  const page=await context.newPage();
  await page.route('**/*',route=>route.request().url().startsWith(origin)?route.continue():route.fulfill({status:200,contentType:'text/javascript',body:''}));
  await page.addInitScript(()=>{
    window.lcpEntries=[];
    new PerformanceObserver(list=>{for (const item of list.getEntries())window.lcpEntries.push({t:item.startTime,el:item.element?.tagName,cl:item.element?.className,url:item.url})}).observe({type:'largest-contentful-paint',buffered:true});
  });
  const session=await context.newCDPSession(page);
  await session.send('Network.enable');
  await session.send('Network.emulateNetworkConditions',{offline:false,latency:150,downloadThroughput:200000,uploadThroughput:100000,connectionType:'cellular4g'});
  await page.goto(origin+'/',{waitUntil:'load'});
  await page.waitForTimeout(350);
  const result=await page.evaluate(()=>({fcp:performance.getEntriesByName('first-contentful-paint')[0]?.startTime,lcp:window.lcpEntries.at(-1),hero:performance.getEntriesByType('resource').filter(r=>r.name.includes('acc-hero')).map(r=>({name:r.name.split('/').at(-1),start:r.startTime,end:r.responseEnd,bytes:r.transferSize})),scripts:performance.getEntriesByType('resource').filter(r=>/product-description\.js|catalog-data\.js|product-actions\.js/.test(r.name)).map(r=>({name:r.name.split('/').at(-1),start:r.startTime,end:r.responseEnd})),heroGeometry:{w:document.querySelector('#home').clientWidth,h:document.querySelector('#home').clientHeight},dcl:performance.getEntriesByType('navigation')[0].domContentLoadedEventEnd,heroLoaded:document.querySelector('.hero-photo').naturalWidth>0}));
  assert.ok(result.heroLoaded);assert.equal(result.hero.length,1);
  performance.push({name,...result});console.log(JSON.stringify({name,...result}));
  await context.close();
 }
 for(const mobile of [true,false]){
   mode='candidate';
   const context=await browser.newContext(mobile?{viewport:{width:412,height:823},deviceScaleFactor:1.75,isMobile:true,hasTouch:true}:{viewport:{width:1280,height:900},deviceScaleFactor:1});
   const page=await context.newPage();
   const errors=[];page.on('pageerror',e=>errors.push(e.message));
   await page.route('**/*',route=>route.request().url().startsWith(origin)?route.continue():route.fulfill({status:200,contentType:'text/javascript',body:''}));
   await page.goto(origin+'/',{waitUntil:'domcontentloaded'});
   assert.equal(await page.locator('link[rel=canonical]').getAttribute('href'),'https://allacontactical.com.ua/');
   assert.equal(await page.locator('.header-search').getAttribute('action'),'./catalog.html');
   assert.equal(await page.locator('[data-language=uk]').getAttribute('aria-pressed'),'true');
   assert.ok(await page.evaluate(()=>Array.isArray(window.dataLayer)&&window.dataLayer.length>=2));
   await page.locator('#products').scrollIntoViewIfNeeded();
   const card=page.locator('#productGrid .card').filter({hasText:'Fixture test product'});
   await card.waitFor({timeout:7000});
   assert.equal(await card.locator('.availability-badge').textContent(),'В наявності');
   assert.match(await card.locator('.acc-sizes').textContent(),/XL/);
   assert.ok((await card.locator('.product-description').textContent()).length<=240);
   await card.locator('.product-full-description summary').click();
   assert.ok(await card.locator('.product-full-description-text strong').count());
   const fav=card.locator('[data-favorite-id]');await fav.click();
   assert.equal(await page.locator('[data-acc-favorite-count]').textContent(),'1');
   assert.equal(await card.locator('.product-photo-thumbs img').count(),2);
   const add=card.locator('[data-acc-add]');await add.click();
   await page.waitForFunction(()=>document.querySelector('[data-acc-count]').textContent==='1');
   assert.deepEqual(await page.evaluate(()=>JSON.parse(localStorage.getItem('acc_cart_v2'))),[{id:"2901739399",size:"XL",quantity:1}]);
   const preorder=page.locator('#productGrid .card').filter({hasText:'Preorder fixture'});
   assert.equal(await preorder.locator('[data-acc-add]').count(),0);
   assert.match(await preorder.locator('.availability-action').getAttribute('href'),/^https:\/\/t\.me\//);
   assert.deepEqual(errors,[]);
   console.log('REGRESSION OK',mobile?'mobile':'desktop');
   await context.close();
 }
 } finally{await browser.close();await new Promise(resolve=>server.close(resolve))}
})().catch(e=>{console.error(e);process.exitCode=1});
