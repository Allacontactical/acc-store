import assert from "node:assert/strict";
import test from "node:test";
import { validateGuestOrder, priceGuestOrder } from "../src/guest-order.mjs";

function runCases(assert) {
  const input={request_id:"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",first_name:"Test",last_name:"Buyer",phone:"067 123 45 67",city:"Test city",branch:"Test branch",payment:"cash_on_delivery",items:[{product_id:"123",size:"M",quantity:2},{product_id:"123",size:"L",quantity:1}]};
  const products=[{id:"123",title:"Fixture",currency:"UAH",price:123.45,sizes:["M","L"]}];
  let passed=0;
  function check(fn){fn();passed++;}
  const order=validateGuestOrder(input);
  check(()=>assert(order.phone==="+380671234567","phone normalization"));
  check(()=>assert(order.items.length===2,"size variants kept separate"));
  check(()=>assert(priceGuestOrder(order,products).total_minor===37035,"minor-unit total"));
  check(()=>assert(priceGuestOrder(validateGuestOrder({...input,items:[{...input.items[0],unit_price_minor:1}]}),products).total_minor===24690,"client price ignored"));
  const throws = (fn,label)=>{let caught=false;try{fn()}catch{caught=true}assert(caught,label)};
  check(()=>throws(()=>validateGuestOrder({...input,phone:"+++++++"}),"invalid phone"));
  check(()=>throws(()=>validateGuestOrder({...input,last_name:" "}),"required surname"));
  check(()=>throws(()=>validateGuestOrder({...input,branch:""}),"required branch"));
  check(()=>throws(()=>validateGuestOrder({...input,payment:"card"}),"COD only"));
  check(()=>throws(()=>validateGuestOrder({...input,items:[input.items[0],input.items[0]]}),"duplicate variant"));
  check(()=>throws(()=>validateGuestOrder({...input,items:[{...input.items[0],quantity:0}]}),"quantity validation"));
  check(()=>throws(()=>priceGuestOrder(order,[{...products[0],hidden:true}]),"hidden item"));
  check(()=>throws(()=>priceGuestOrder(order,[{...products[0],sizes:["XL"]}]),"size validation"));
  check(()=>throws(()=>priceGuestOrder(order,[{...products[0],price:null}]),"unknown price"));
  check(()=>throws(()=>priceGuestOrder(order,[]),"missing product"));
  check(()=>assert(priceGuestOrder(order,[{...products[0],sizes:undefined}]).items.every(x=>!x.size_verified),"unverified sizes remain marked"));
  return passed;
}

test("guest checkout validation and server pricing", () => { assert.equal(runCases((ok,label)=>assert.ok(ok,label)),15); });
