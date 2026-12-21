// Run from repository root: node --test _tools/check_canonical_product_links.cjs
// Integration-level fixture: branch's actual static links plus mocked browser DOM.
// Does not replace live browser/checkout or Google Search Console verification.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const {test} = require("node:test");
const root = process.env.ACC_REPO_ROOT || process.cwd();
const read = name => fs.readFileSync(require("node:path").join(root, name), "utf8");
const htmlFiles = ["hunting-clothing.html","hunting-headwear.html","hunting-footwear.html","hunting-accessories.html","tactical-gear.html","fishing-gear.html"];
const sitemap = read("sitemap.xml");
const source = read("product-actions.js");
const site = "https://allacontactical.com.ua";
const fallback = "https://allacontactical-bot.allacontactical.workers.dev/product/";
const productIds = [...sitemap.matchAll(/<loc>https:\/\/allacontactical\.com\.ua\/products\/(\d+)\/<\/loc>/g)].map(m => m[1]);
const linksByCategory = htmlFiles.map(name => [...read(name).matchAll(/href="(\/products\/(\d+)\/)"/g)].map(m => ({path:m[1], id:m[2]})));
const allLinkedIds = linksByCategory.flat().map(link=>link.id);
const actual = id => site + "/products/" + id + "/";
const fakeNode = tag => ({
  tagName: tag.toUpperCase(), children: [], dataset: {}, attributes: {}, events: {},
  append(...nodes) { this.children.push(...nodes); },
  addEventListener(name, fn) { this.events[name] = fn; },
  setAttribute(name,value) { this.attributes[name] = value; },
  querySelector() { return null; }
});
function browser({links=[],sitemapResponse=sitemap,fail=false}={}) {
  const state = {requests:0,copy:[],shared:[]};
  const document = {
    querySelectorAll(selector) {
      return selector === 'a[href^="/products/"]' ? links.map(link=>({getAttribute: () => link.path})) : [];
    },
    createElement: fakeNode,
    addEventListener: () => {}
  };
  const window = {addEventListener:()=>{}};
  const navigator = {share:async r=>{state.shared.push(r.url);},clipboard:{writeText:async r=>{state.copy.push(r)}}};
  // Only share is exercised here because clipboard feedback is separate legacy UI.
  vm.runInNewContext(source,{
    document,window,navigator,
    localStorage:{getItem:()=>null},
    fetch:async url=>{assert.equal(url,"/sitemap.xml");state.requests++;
      if(fail) throw Error("offline");return {ok:true,text: async()=>sitemapResponse};},
    DOMParser:class {parseFromString(input) {
      return {getElementsByTagNameNS:()=>[...input.matchAll(/<loc>([^<]*)<\/loc>/g)].map(m=>({textContent:m[1]}))};
    }}
  });
  function card(id) {
    const parent = fakeNode("div");
    window.ACCProductActions.attach(parent,{id,title:"Test"});
    const actions=parent.children[0];
    const link=actions.children.find(node=>node.tagName==="A");
    const share=actions.children.find(node=>node.textContent==="Поділитися");
    return {link,share};
  }
  return {state,card};
}
const settle=()=>new Promise(resolve=>setImmediate(resolve));
test("all sitemap product IDs have one static category link",()=>{
  assert.ok(productIds.length > 0);
  assert.equal(new Set(productIds).size,productIds.length);
  assert.equal(new Set(allLinkedIds).size,allLinkedIds.length);
  assert.deepEqual([...allLinkedIds].sort(),[...productIds].sort());
});
test("visible cards link and share canonical URLs for every static category product",async()=>{
  for(const links of linksByCategory){
    const b=browser({links});
    for(const {id} of links){
      const c=b.card(id);
      assert.equal(c.link.href,actual(id));
      await c.share.events.click();
      assert.equal(b.state.shared.at(-1),actual(id));
    }
    assert.equal(b.state.requests,0);
  }
});
test("catalog with dynamic cards resolves all published product URLs with a single sitemap fetch",async()=>{
  const b=browser();
  const cards=productIds.map(id=>({id,...b.card(id)}));
  await settle();
  for(const {id,link,share} of cards){
    assert.equal(link.href,actual(id));
    await share.events.click();
    assert.equal(b.state.shared.at(-1),actual(id));
  }
  assert.equal(b.state.requests,1);
});
test("unpublished IDs, invalid IDs and unavailable sitemap do not create broken canonical links",async()=>{
  let unpublished="99999999999999999999";
  assert.ok(!productIds.includes(unpublished));
  let b=browser();
  const c=b.card(unpublished);
  await settle();
  assert.equal(c.link.href,fallback+unpublished);
  assert.throws(()=>b.card("x/<script>"));
  b=browser({fail:true});
  const offline=b.card(productIds[0]);
  await settle();
  assert.equal(offline.link.href,fallback+productIds[0]);
});
test("all six category pages and catalog use the new version of shared script",()=>{
  for(const file of [...htmlFiles,"catalog.html"])
    assert.match(read(file),/product-actions\.js\?v=canonical-20261220/);
});
