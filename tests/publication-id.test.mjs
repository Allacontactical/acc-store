import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import vm from "node:vm";
import { readCatalogCard, isCatalogImage } from "../src/catalog.mjs";
import { parseSizeStock } from "../checkout-rules.mjs";

const read = path => readFileSync(new URL("../"+path, import.meta.url), "utf8");
const source = read("src/index.js");
const mapper = source.slice(source.indexOf("function buildPublishedProduct(item)"), source.indexOf("function isSafe281ImportBatch"));
const route = source.slice(source.indexOf('if (url.pathname === "/admin/import/publish"'), source.indexOf('if (url.pathname === "/admin/images"'));
const publish = vm.runInNewContext(mapper + "\n(async (env,request,url)=>{" + route + "})", {
  readCatalogCard, isCatalogImage, parseSizeStock, json: (data,status=200)=>({...data,status})
});

test("manual publish skips occupied, hidden and reserved IDs and keeps its own ID on repeat", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(()=>db.close());
  for (const file of readdirSync(new URL("../migrations/",import.meta.url)).sort()) {
    if (file.endsWith(".sql")) db.exec(read("migrations/"+file));
  }
  db.exec(`INSERT INTO users (telegram_user_id) VALUES ('test');
    INSERT INTO import_batches(id,source_name,total_items,imported_items,status,imported_by)
      VALUES ('b','test',2,2,'ready',1);
    INSERT INTO import_items(id,batch_id,title,price,raw_json,review_status,product_id)
      VALUES (293,'b','NEW','11870','{"Категорія":"Test"}','approved',NULL),
             (294,'b','Reserved','1','{}','pending','9000000000000295');`);
  for (const id of ["9000000000000293","9000000000000294"]) {
    db.prepare("INSERT INTO catalog_products(id, product_json, sort_order) VALUES (?, ?, 0)")
      .run(id,JSON.stringify({id,title:"Original",hidden:id.endsWith("4")}));
  }
  const DB = {
    prepare: sql => ({all: ()=>({results:db.prepare(sql).all()}), bind: (...args) => ({
      first: ()=>db.prepare(sql).get(...args),
      all: ()=>({results:db.prepare(sql).all(...args)}),
      run: ()=>({meta:db.prepare(sql).run(...args)})
    })}),
    batch: statements => statements.map(stmt=>stmt.run())
  };
  const send = ()=>publish({DB},{method:"POST",json:()=>({id:293})},{pathname:"/admin/import/publish"});
  const saved = await send();
  assert.equal(saved.status,200);
  assert.equal(saved.public_product_id,"9000000000000296");
  assert.equal((await send()).public_product_id,saved.public_product_id);
  assert.equal(db.prepare("SELECT count(*) AS n FROM catalog_products").get().n,3);
  for (const id of ["9000000000000293","9000000000000294"]) {
    const row = await readCatalogCard(DB,id);
    assert.equal(row.product.title,"Original");
    assert.equal(row.revision,1);
  }
});
