import assert from "node:assert/strict";
import test from "node:test";
import { submitGuestOrder } from "../src/guest-order-service.mjs";

async function serviceCases(assert) {
  const input={request_id:"fixture-1",first_name:"Test",items:[{product_id:"1"}]};
  function setup(overrides={}) {
    const records=new Map(), notifications=[], states=[];
    let next=0;
    const deps={validate:x=>x,hash:async x=>x,loadCatalog:async()=>[],price:()=>({items:[{title:"Fixture"}],total_minor:12345}),makeId:()=>`ACC-test-${++next}`,store:{find:async k=>records.get(k),insert:async row=>{if(records.has(row.request_id))return false;records.set(row.request_id,row);return true;},markNotification:async(id,status)=>states.push(status)},notify:async row=>{notifications.push(row.id);return true;},...overrides};
    return {deps,records,notifications,states};
  }
  let passed=0;
  let f=setup();
  let a=await submitGuestOrder(input,f.deps);
  assert(a.status===201&&f.records.size===1&&f.notifications.length===1&&f.states[0]==="sent","insert before notification");passed++;
  let b=await submitGuestOrder(input,f.deps);
  assert(b.status===200&&a.body.order_id===b.body.order_id&&f.notifications.length===1,"retry returns same order");passed++;
  b=await submitGuestOrder({...input,first_name:"Different"},f.deps);
  assert(b.status===409&&f.records.size===1,"changed payload conflict");passed++;
  f=setup({notify:async()=>{throw Error("fixture");}});
  a=await submitGuestOrder(input,f.deps);
  assert(a.status===201&&f.records.size===1&&f.states[0]==="failed","notification failure preserves order");passed++;
  f=setup();f.deps.store.insert=async()=>{throw Error("fixture");};
  a=await submitGuestOrder(input,f.deps);
  assert(a.status===503&&f.notifications.length===0,"storage failure never confirms");passed++;
  f=setup({loadCatalog:async()=>{throw Error("fixture");}});
  a=await submitGuestOrder(input,f.deps);
  assert(a.status===503&&f.records.size===0,"catalog failure never confirms");passed++;
  f=setup();
  [a,b]=await Promise.all([submitGuestOrder(input,f.deps),submitGuestOrder(input,f.deps)]);
  assert([a.status,b.status].sort().join(",")==="200,201"&&a.body.order_id===b.body.order_id&&f.notifications.length===1,"concurrent retry deduplicated");passed++;
  f=setup({validate:()=>{throw new TypeError("fixture");}});
  a=await submitGuestOrder(input,f.deps);
  assert(a.status===400&&f.records.size===0,"validation failure never writes");passed++;
  return passed;
}

test("guest checkout persistence and retry handling", async () => { assert.equal(await serviceCases((ok,label)=>assert.ok(ok,label)),8); });
