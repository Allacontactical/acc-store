import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import test from "node:test";

import worker from "../src/index.js";
import { catalogInsert } from "../src/catalog.mjs";

const root = "https://allacontactical-bot.allacontactical.workers.dev";
const session = "a".repeat(64);

test("catalog changes are immediate, scoped, and reject stale card edits", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE guest_orders(order_number TEXT,items_json TEXT);");
  db.exec(readFileSync(new URL("../migrations/0009_catalog_products.sql",import.meta.url),"utf8"));
  const adapter = { prepare(sql) {
    if (sql.includes("FROM sessions")) return { bind:()=>({first:async()=>({id:1,telegram_user_id:"100"})}) };
    const stmt = db.prepare(sql);
    const bound = (...args) => ({
      first:async()=>stmt.get(...args) ?? null, all:async()=>({results:stmt.all(...args)}),
      run:async()=>({meta:stmt.run(...args)})
    });
    return { ...bound(), bind: bound };
  } };
  const product = { id:"7001",title:"Початковий товар",category:"Одяг",price:99,images:["https://test.invalid/photo.webp"] };
  await catalogInsert(adapter,product).run();
  await catalogInsert(adapter,{id:"7002",title:"Інший товар"}).run();
  const env = { ADMIN_TELEGRAM_ID:"100",DB:adapter };
  const headers = { Authorization:"Bearer " + session,"Content-Type":"application/json" };
  const request = (path,method,body,authorized=true) => worker.fetch(new Request(root+path,{
    method,headers:authorized?headers:{},body:body&&JSON.stringify(body)
  }),env);
  const card = "/admin/catalog/product";
  const visible = "/admin/catalog/visibility";
  assert.equal((await request(visible,"GET",null,false)).status,403);
  const opened = await (await request(card+"?id=7001","GET")).json();
  assert.equal(opened.revision,1);
  const edit = { id:product.id,revision:opened.revision,title:"Оновлений",brand:"",category:product.category,
    description:"Тест",quantity:"1",price:99,availability_status:"in_stock",expected_arrival:"",
    images:product.images,images_changed:false,size_stock:[] };
  assert.equal((await request(card,"PUT",edit)).status,200);
  assert.equal((await request(card,"PUT",edit)).status,409);
  assert.equal((await request(card,"PUT",{...edit,revision:2,images:["https://images.prom.ua/image.jpg"]})).status,400);
  assert.equal((await request(visible,"PUT",{id:product.id,hidden:true})).status,200);
  assert.deepEqual(await (await request("/catalog/products","GET")).json(),[{id:"7002",title:"Інший товар"}]);
  assert.equal((await request(visible,"PUT",{id:product.id,hidden:false})).status,200);
  const catalog = await (await request("/catalog/products","GET")).json();
  assert.equal(catalog[0].title,"Оновлений");
  assert.deepEqual(catalog[0].images,product.images);
});
