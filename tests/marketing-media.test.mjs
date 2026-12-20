import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {marketingVideoRoute} from "../src/marketing-videos.mjs";

const ORIGIN = "https://acc-test.workers.dev";
const PREFIX = "marketing/media/v1/";
const ADMIN = "Bearer authenticated-owner";
const grantKey = "local-test-only".repeat(4);
const autoKey = "f".repeat(64);
const day = 86400000;
const make = (path,method="GET",headers={},body) => new Request(ORIGIN+path,{method,headers,body});
const owner = async r => r.headers.get("Authorization")===ADMIN;
function box(type,payload) {
  const b=new Uint8Array(8+payload.length);
  new DataView(b.buffer).setUint32(0,b.length);
  b.set(new TextEncoder().encode(type),4);
  b.set(payload,8);return b;
}
const file = process.env.ACC_TEST_MP4
  ? new Uint8Array(readFileSync(process.env.ACC_TEST_MP4))
  : Buffer.concat([
    box("ftyp",Buffer.from([0x69,0x73,0x6f,0x6d,0,0,0,0,0x6d,0x70,0x34,0x32])),
    box("moov",Buffer.from([1,2,3])),box("mdat",Buffer.from([4,5,6,7]))
  ]);
const sha = async bytes => Buffer.from(await crypto.subtle.digest("SHA-256",bytes)).toString("hex");
class FakeR2 {
  objects = new Map(); puts=0; deletes=[];
  async head(key){return this.objects.get(key)?.object??null;}
  async put(key,bytes,options) {
    assert.ok(key.startsWith(PREFIX));
    assert.equal(options.onlyIf.get("If-None-Match"),"*");
    assert.equal(options.storageClass,"Standard");
    assert.equal(options.sha256,await sha(bytes));
    if(this.objects.has(key))return null;
    const object={key,size:bytes.length,etag:"v1",httpEtag:'"v1"',httpMetadata:options.httpMetadata,customMetadata:options.customMetadata};
    this.objects.set(key,{object,bytes:Uint8Array.from(bytes)});this.puts++;return object;
  }
  async list(options){
    assert.equal(options.prefix,PREFIX);
    const entries=[...this.objects.values()].map(r=>r.object).filter(o=>o.key.startsWith(options.prefix));
    return {objects:entries.slice(0,options.limit),truncated:entries.length>options.limit};
  }
  async get(key,options){
    const row=this.objects.get(key);if(!row)return null;
    const range=options?.range;
    const body=range?row.bytes.slice(range.offset,range.offset+range.length):row.bytes;
    return {...row.object,body:new Blob([body]).stream()};
  }
  async delete(keys) { for(const key of keys){assert.ok(key.startsWith(PREFIX));this.deletes.push(key);this.objects.delete(key);} }
}
function harness(){
  const bucket=new FakeR2(),env={PRODUCT_IMAGES:bucket,ACC_MARKETING_VIDEO_GRANT_KEY:grantKey,ACC_MARKETING_UPLOAD_KEY:autoKey};
  const request=(path,method="GET",headers={},body)=>marketingVideoRoute(make(path,method,headers,body),env,owner);
  async function approve({bytes=file,publish=Date.now()+day,overrides={},auth=ADMIN,mime="video/mp4",automatic=false}={}){
    return request(automatic?"/internal/marketing-media/approve":"/admin/marketing-media/approve","POST",{"Authorization":auth,"Content-Type":"application/json"},
      JSON.stringify({approved:true,sha256:await sha(bytes),size:bytes.length,mime,publish_at:new Date(publish).toISOString(),...overrides}));
  }
  async function upload(grant,bytes=file,headers={}) {
    return request("/internal/marketing-media/upload","POST",{"Authorization":"Bearer "+grant,"Content-Type":"video/mp4",...headers},bytes);
  }
  async function successful(){
    const resp=await approve();assert.equal(resp.status,201);
    const approval=await resp.json();
    const uploadResp=await upload(approval.grant);assert.equal(uploadResp.status,201);
    return {approval,result:await uploadResp.json()};
  }
  return {env,bucket,request,approve,upload,successful};
}

test("unrelated routes unchanged and feature fails closed without signing key",async()=>{
  const h=harness();
  assert.equal(await h.request("/catalog/products"),null);
  assert.equal(await h.request("/product-images/photo.webp"),null);
  assert.equal(await h.request("/orders","POST"),null);
  delete h.env.ACC_MARKETING_VIDEO_GRANT_KEY;
  assert.equal((await h.request("/admin/marketing-media/status","GET",{Authorization:ADMIN})).status,404);
  assert.equal((await h.request("/marketing-media/"+"a".repeat(32)+".mp4")).status,404);
});
test("only owner can approve, cleanup or get admin status; unsigned/tampered grants cannot write",async()=>{
  const h=harness();
  assert.equal((await h.approve({auth:"Bearer other"})).status,403);
  assert.equal((await h.request("/admin/marketing-media/cleanup","POST")).status,403);
  assert.equal((await h.request("/admin/marketing-media/status")).status,403);
  assert.equal((await h.upload("invalid")).status,403);
  let a=await (await h.approve()).json();
  assert.equal((await h.upload("x"+a.grant)).status,403);
  assert.equal(h.bucket.puts,0);
});
test("approval requires confirmed date, valid SHA and bounded size",async()=>{
  const h=harness();
  for(const overrides of [{approved:false},{size:17*1024*1024},{size:1},{sha256:"bad"}]){
    assert.equal((await h.approve({overrides})).status,400);
  }
  assert.equal((await h.approve({publish:Date.now()-1000})).status,400);
  assert.equal((await h.approve({publish:Date.now()+15*day})).status,400);
});
test("approved bytes upload idempotently; changed file, wrong MIME and wrong length refused",async()=>{
  const h=harness();
  let response=await h.approve(), a=await response.json();
  assert.equal(response.status,201);
  assert.equal((await h.upload(a.grant,file,{"Content-Type":"image/png"})).status,415);
  assert.equal((await h.upload(a.grant,file.slice(0,-1))).status,413);
  const changed=Uint8Array.from(file);changed[changed.length-1]^=1;
  assert.equal((await h.upload(a.grant,changed)).status,403);
  const invalid=Buffer.alloc(100,65), invalidGrant=await (await h.approve({bytes:invalid})).json();
  assert.equal((await h.upload(invalidGrant.grant,invalid)).status,415);
  const upload=await h.upload(a.grant);
  assert.equal(upload.status,201);
  const data=await upload.json();
  assert.equal(data.sha256,await sha(file));assert.equal(data.size,file.length);
  assert.match(data.url,/^https:\/\/acc-test\.workers\.dev\/marketing-media\/[a-f0-9]{32}\.mp4$/);
  assert.equal(Date.parse(data.available_until)-Date.parse(data.publish_at),7*day);
  const retry=await h.upload(a.grant);assert.equal(retry.status,200);assert.equal((await retry.json()).url,data.url);
  assert.equal(h.bucket.puts,1);
});
test("public anonymous HEAD, GET, range, suffix and invalid Range are served correctly",async()=>{
  const h=harness(),{result}=await h.successful(),path=new URL(result.url).pathname;
  const head=await h.request(path,"HEAD");
  assert.equal(head.status,200);assert.equal(head.headers.get("Content-Type"),"video/mp4");
  assert.equal(head.headers.get("Content-Length"),String(file.length));assert.equal(head.headers.get("Accept-Ranges"),"bytes");
  assert.equal(head.headers.get("X-Robots-Tag"),"noindex, nofollow");assert.equal(head.body,null);
  const get=await h.request(path);
  assert.deepEqual(Buffer.from(await get.arrayBuffer()),Buffer.from(file));
  const ranged=await h.request(path,"GET",{Range:"bytes=0-7"});
  assert.equal(ranged.status,206);assert.equal(ranged.headers.get("Content-Range"),"bytes 0-7/"+file.length);
  assert.deepEqual(Buffer.from(await ranged.arrayBuffer()),Buffer.from(file.slice(0,8)));
  const suffix=await h.request(path,"GET",{Range:"bytes=-4"});
  assert.equal(suffix.status,206);assert.deepEqual(Buffer.from(await suffix.arrayBuffer()),Buffer.from(file.slice(-4)));
  const bad=await h.request(path,"GET",{Range:"bytes="+file.length+"-"});
  assert.equal(bad.status,416);
  assert.equal((await h.request(path,"POST")).status,404);
  assert.equal((await h.request("/marketing-media/photo.webp")).status,404);
});
test("expired URLs become inaccessible; cleanup removes only expired approved prefix objects",async()=>{
  const h=harness(),{result}=await h.successful(),path=new URL(result.url).pathname;
  const [{object}]=h.bucket.objects.values();
  const old=Date.now()-8*day;
  object.customMetadata.publishAt=String(old);
  object.customMetadata.retireAt=String(old+7*day);
  const unrelated="product-brand.webp";
  h.bucket.objects.set(unrelated,{object:{key:unrelated,size:100,httpMetadata:{contentType:"image/webp"}}});
  const unapproved=PREFIX+"b".repeat(32)+".mp4";
  h.bucket.objects.set(unapproved,{object:{key:unapproved,size:100,httpMetadata:{contentType:"video/mp4"}}});
  const h2=await h.successful();
  assert.equal((await h.request(path)).status,404);
  assert.equal((await h.request("/marketing-media/"+"b".repeat(32)+".mp4")).status,404);
  const cleanup=await h.request("/admin/marketing-media/cleanup","POST",{Authorization:ADMIN});
  assert.equal(cleanup.status,200);assert.equal((await cleanup.json()).deleted,1);
  assert.equal(h.bucket.objects.has(unrelated),true);assert.equal(h.bucket.objects.has(unapproved),true);
  assert.equal((await h.request(new URL(h2.result.url).pathname,"HEAD")).status,200);
});
test("prefix guard prevents more than 20 sequential video objects",async()=>{
  const h=harness();
  for(let i=0;i<20;i++){
    const key=PREFIX+i.toString(16).padStart(32,"0")+".mp4";
    h.bucket.objects.set(key,{object:{key,size:file.length}});
  }
  const a=await (await h.approve()).json();
  assert.equal((await h.upload(a.grant)).status,409);
  assert.equal(h.bucket.puts,0);
});
test("expired scoped upload grant cannot write even before publication",async t=>{
  const h=harness(),approval=await (await h.approve()).json();
  t.mock.method(Date,"now",()=>Date.parse(approval.expires_at)+1000);
  assert.equal((await h.upload(approval.grant)).status,403);
  assert.equal(h.bucket.puts,0);
});

const images = [
  ["image/png","png","iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAGUlEQVR4nGM08NJlIAUwkaR6VMOohiGlAQAyUwDH3Nqo6gAAAABJRU5ErkJggg=="],
  ["image/jpeg","jpg","/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAAQABADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDz6iiiuY5T/9k="],
  ["image/webp","webp","UklGRjAAAABXRUJQVlA4ICQAAABwAQCdASoQABAAAUAmJYwCdAFAAAD+9uYGuLmyIo5ZnCvPgAA="]
];
test("real PNG, JPEG and WebP banners get immutable type-correct public links",async()=>{
  const h=harness();
  for(const [mime,ext,base64] of images){
    const bytes=Buffer.from(base64,"base64");
    const a=await h.approve({bytes,mime});
    assert.equal(a.status,201,mime);
    const grant=(await a.json()).grant;
    assert.equal((await h.upload(grant,bytes,{"Content-Type":"video/mp4"})).status,415);
    const result=await h.upload(grant,bytes,{"Content-Type":mime});
    assert.equal(result.status,201,mime);
    const data=await result.json();
    assert.equal(data.mime,mime);
    assert.ok(data.url.endsWith("."+ext),mime);
    const path=new URL(data.url).pathname;
    const head=await h.request(path,"HEAD");
    assert.equal(head.status,200);
    assert.equal(head.headers.get("Content-Type"),mime);
    assert.equal(head.headers.get("Content-Length"),String(bytes.length));
    assert.deepEqual(Buffer.from(await (await h.request(path)).arrayBuffer()),bytes);
    assert.equal((await h.request(path.replace(/\.[^.]+$/,".mp4"))).status,404);
  }
});
test("image approval blocks invalid structure, unsupported formats, image oversize",async()=>{
  const h=harness();
  assert.equal((await h.approve({mime:"image/svg+xml"})).status,400);
  assert.equal((await h.approve({mime:"image/png",overrides:{size:9*1024*1024}})).status,400);
  for(const [mime] of images){
    const bytes=Buffer.alloc(64,65);
    const a=await (await h.approve({bytes,mime})).json();
    assert.equal((await h.upload(a.grant,bytes,{"Content-Type":mime})).status,415);
  }
  assert.equal(h.bucket.puts,0);
});
test("automation token only attests approved media; cannot authorize admin cleanup or status",async()=>{
  const h=harness();
  const auth="Bearer "+autoKey;
  assert.equal((await h.approve({automatic:true,auth:"Bearer invalid"})).status,403);
  assert.equal((await h.approve({automatic:true,auth,overrides:{approved:false}})).status,400);
  assert.equal((await h.approve({automatic:true,auth:ADMIN})).status,403);
  const response=await h.approve({automatic:true,auth});
  assert.equal(response.status,201);
  assert.equal((await h.approve({auth})).status,403);
  assert.equal((await h.request("/admin/marketing-media/cleanup","POST",{Authorization:auth})).status,403);
  assert.equal((await h.request("/admin/marketing-media/status","GET",{Authorization:auth})).status,403);
  assert.equal((await h.upload(autoKey)).status,403);
  const grant=(await response.json()).grant;
  assert.equal((await h.upload(grant)).status,201);
  delete h.env.ACC_MARKETING_UPLOAD_KEY;
  assert.equal((await h.approve({automatic:true,auth})).status,403);
  assert.equal((await h.approve()).status,201); // owner still supported
});
