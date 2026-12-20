const PREFIX = "marketing/reels/v1/";
const PUBLIC = "/marketing-videos/";
const ADMIN = "/admin/marketing-videos/";
const UPLOAD = "/internal/marketing-videos/upload";
const ID = /^[a-f0-9]{32}$/;
const SHA = /^[a-f0-9]{64}$/;
const MARKER = "acc-approved-reel-v1";
const DAY = 86400000;
const GRANT_TTL = 30 * 60000;
const MAX_SCHEDULE = 14 * DAY;
const RETAIN_AFTER = 7 * DAY;
const MAX_SIZE = 16 * 1024 * 1024;
const MIN_SIZE = 32;
const MAX_OBJECTS = 20;
const te = new TextEncoder();
const td = new TextDecoder();
const keyFor = id => PREFIX + id + ".mp4";
const publicPath = id => PUBLIC + id + ".mp4";
const safeHeaders = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex, nofollow"
};
const reply = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { ...safeHeaders, "Content-Type": "application/json; charset=utf-8" }
});
const error = (message, status) => reply({error:message}, status);
const notFound = () => new Response(null, {status:404,headers:safeHeaders});
const enabled = env => !!env.PRODUCT_IMAGES && typeof env.ACC_MARKETING_VIDEO_GRANT_KEY === "string" &&
  env.ACC_MARKETING_VIDEO_GRANT_KEY.length >= 32;
const hex = bytes => Array.from(bytes,b=>b.toString(16).padStart(2,"0")).join("");
const b64url = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"");
function unb64url(value) {
  if (!/^[a-zA-Z0-9_-]+$/.test(value)) throw Error("encoding");
  return Uint8Array.from(atob(value.replace(/-/g,"+").replace(/_/g,"/")),c=>c.charCodeAt(0));
}
async function hmacKey(env) {
  return crypto.subtle.importKey("raw",te.encode(env.ACC_MARKETING_VIDEO_GRANT_KEY),
    {name:"HMAC",hash:"SHA-256"},false,["sign","verify"]);
}
async function signGrant(env, data) {
  const payload = b64url(te.encode(JSON.stringify(data)));
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC",await hmacKey(env),te.encode(payload)));
  return payload+"."+b64url(signature);
}
async function validateGrant(request, env) {
  const auth=request.headers.get("Authorization") || "";
  if (!auth.startsWith("Bearer ") || auth.length>1500) return null;
  try {
    const parts=auth.slice(7).split(".");
    if(parts.length !== 2) return null;
    const [payload,signature] = parts;
    if(!await crypto.subtle.verify("HMAC",await hmacKey(env),unb64url(signature),te.encode(payload))) return null;
    const grant=JSON.parse(td.decode(unb64url(payload)));
    if(grant.scope!==MARKER || !ID.test(grant.id) || !SHA.test(grant.digest) ||
       !Number.isSafeInteger(grant.size) || grant.size<MIN_SIZE || grant.size>MAX_SIZE ||
       !Number.isSafeInteger(grant.exp) || !Number.isSafeInteger(grant.publishAt) ||
       grant.exp<=Date.now() || grant.exp>grant.publishAt ||
       grant.retireAt!==grant.publishAt+RETAIN_AFTER) return null;
    return grant;
  } catch { return null; }
}
async function readBounded(request, limit, exact) {
  const header=request.headers.get("Content-Length");
  if(header!==null && (!/^\d+$/.test(header) || Number(header)>limit || (exact && Number(header)!==limit))) throw Error("size");
  if (!request.body) throw Error("empty");
  const reader=request.body.getReader();
  const bytes=new Uint8Array(limit);
  let used=0;
  try {
    while(true){
      const {done,value}=await reader.read();
      if(done) break;
      if(used+value.byteLength>limit) { await reader.cancel();throw Error("size"); }
      bytes.set(value,used); used+=value.byteLength;
    }
    if(exact && used!==limit) throw Error("size");
    return bytes.subarray(0,used);
  } finally { reader.releaseLock(); }
}
// Bounded ISO base media box validation, not video decoding or codec inspection.
function validMp4(bytes) {
  if(bytes.byteLength<MIN_SIZE) return false;
  const v=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  const name=offset=>String.fromCharCode(...bytes.subarray(offset,offset+4));
  let pos=0, first=true, moov=false, mdat=false, boxes=0;
  while(pos<bytes.length && boxes++<4096) {
    if(bytes.length-pos<8) return false;
    let length=v.getUint32(pos), header=8;
    const type=name(pos+4);
    if(length===1){
      if(bytes.length-pos<16 || v.getUint32(pos+8)!==0) return false;
      length=v.getUint32(pos+12);header=16;
    } else if(length===0) length=bytes.length-pos;
    if(length<header || length>bytes.length-pos) return false;
    if(first) {
      if(type!=="ftyp" || length<header+8 || length>4096 || (length-header-8)%4!==0) return false;
      const brands=[name(pos+header)];
      for(let b=pos+header+8;b<pos+length;b+=4) brands.push(name(b));
      if(!brands.some(b=>/^(isom|iso[2-9]|mp4[12]|avc1|M4V |mp4v)$/.test(b))) return false;
      first=false;
    }
    if(type==="moov"&&length>header) moov=true;
    if(type==="mdat"&&length>header) mdat=true;
    pos+=length;
  }
  return pos===bytes.length && moov && mdat;
}
function approvedObject(object) {
  const m=object?.customMetadata;
  if(!m || m.kind!==MARKER || !SHA.test(m.sha256 || "") ||
    !/^\d+$/.test(m.retireAt || "") || !Number.isSafeInteger(Number(m.retireAt)) ||
    !/^\d+$/.test(m.publishAt || "") || Number(m.publishAt)+RETAIN_AFTER!==Number(m.retireAt) ||
    object.httpMetadata?.contentType!=="video/mp4" || object.size<MIN_SIZE || object.size>MAX_SIZE) return false;
  return true;
}
function validKey(key) {
  return typeof key==="string" && key.startsWith(PREFIX) && /^[a-f0-9]{32}\.mp4$/.test(key.slice(PREFIX.length));
}
async function inventory(bucket) {
  return bucket.list({prefix:PREFIX, limit:MAX_OBJECTS+1, include:["customMetadata","httpMetadata"]});
}
async function approve(request, env) {
  let input;
  try { input=JSON.parse(td.decode(await readBounded(request,2048,false))); }
  catch { return error("Invalid approval",400); }
  const now=Date.now(), publishAt=Date.parse(input?.publish_at);
  if(input?.approved!==true || typeof input?.sha256!=="string" || !SHA.test(input.sha256) ||
    !Number.isSafeInteger(input?.size) || input.size<MIN_SIZE || input.size>MAX_SIZE ||
    typeof input?.publish_at!=="string" || !Number.isSafeInteger(publishAt) ||
    publishAt<=now || publishAt>now+MAX_SCHEDULE) return error("Confirm approved MP4, its SHA-256, size and a publication time within 14 days",400);
  const grant={scope:MARKER,id:hex(crypto.getRandomValues(new Uint8Array(16))),digest:input.sha256,size:input.size,
    publishAt, retireAt:publishAt+RETAIN_AFTER,exp:Math.min(now+GRANT_TTL,publishAt)};
  return reply({grant:await signGrant(env,grant),upload_path:UPLOAD,expires_at:new Date(grant.exp).toISOString(),
    available_until:new Date(grant.retireAt).toISOString()},201);
}
function matches(object,grant) {
  return approvedObject(object) && object.customMetadata.sha256===grant.digest && object.size===grant.size &&
    Number(object.customMetadata.publishAt)===grant.publishAt && Number(object.customMetadata.retireAt)===grant.retireAt;
}
function uploaded(request,grant,reused) {
  const url=new URL(publicPath(grant.id),request.url);
  if(url.protocol!=="https:") return error("HTTPS required",400);
  return reply({ok:true,url:url.href,sha256:grant.digest,size:grant.size,reused,
    publish_at:new Date(grant.publishAt).toISOString(),available_until:new Date(grant.retireAt).toISOString()},reused?200:201);
}
async function upload(request,env) {
  const grant=await validateGrant(request,env);
  if(!grant) return error("Invalid or expired upload grant",403);
  if(new URL(request.url).protocol!=="https:") return error("HTTPS required",400);
  if((request.headers.get("Content-Type")||"").trim().toLowerCase()!=="video/mp4") return error("Content-Type must be video/mp4",415);
  let bytes;
  try { bytes=await readBounded(request,grant.size,true); }
  catch { return error("Body size does not match approval",413); }
  if(!validMp4(bytes)) return error("Invalid MP4 container",415);
  if(hex(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)))!==grant.digest) return error("Video does not match approved SHA-256",403);
  const bucket=env.PRODUCT_IMAGES, key=keyFor(grant.id), existing=await bucket.head(key);
  if(existing) return matches(existing,grant) ? uploaded(request,grant,true) : error("Upload key collision",409);
  const list=await inventory(bucket);
  // Soft prefix guard. Concurrent grants are not a centralized account quota.
  if(list.truncated || list.objects.length>=MAX_OBJECTS ||
     list.objects.reduce((n,o)=>n+o.size,0)+bytes.length>MAX_OBJECTS*MAX_SIZE)
    return error("Marketing media storage limit reached; remove expired media first",409);
  const object = await bucket.put(key,bytes,{
    onlyIf:new Headers({"If-None-Match":"*"}),
    storageClass:"Standard",
    sha256:grant.digest,
    httpMetadata:{contentType:"video/mp4",cacheControl:"no-store",contentDisposition:"inline"},
    customMetadata:{kind:MARKER,sha256:grant.digest,publishAt:String(grant.publishAt),retireAt:String(grant.retireAt)}
  });
  if(!object) {
    const race=await bucket.head(key);
    if(!matches(race,grant)) return error("Upload key collision",409);
    return uploaded(request,grant,true);
  }
  return uploaded(request,grant,false);
}
function parseRange(value,size){
  if(value===null) return null;
  const match=/^bytes=(\d{0,16})-(\d{0,16})$/.exec(value);
  if(!match || (!match[1]&&!match[2])) return false;
  let offset,end;
  if(!match[1]){
    const suffix=Number(match[2]);
    if(!Number.isSafeInteger(suffix)||suffix<=0) return false;
    offset=Math.max(0,size-suffix);end=size-1;
  } else {
    offset=Number(match[1]);end=match[2]?Math.min(size-1,Number(match[2])):size-1;
    if(!Number.isSafeInteger(offset)||!Number.isSafeInteger(end)||offset>=size||offset>end) return false;
  }
  return {offset,length:end-offset+1};
}
async function serve(request,env,id){
  const bucket=env.PRODUCT_IMAGES, key=keyFor(id);
  const object=await bucket.head(key);
  if(!approvedObject(object)||Number(object.customMetadata.retireAt)<=Date.now()) return notFound();
  const headers=new Headers({...safeHeaders,"Content-Type":"video/mp4","Content-Disposition":"inline",
    "Accept-Ranges":"bytes","Content-Length":String(object.size),ETag:object.httpEtag});
  if(request.method==="HEAD") return new Response(null,{headers});
  const range=parseRange(request.headers.get("Range"),object.size);
  if(range===false) {
    headers.set("Content-Range","bytes */"+object.size);headers.set("Content-Length","0");
    return new Response(null,{status:416,headers});
  }
  const data=await bucket.get(key,range?{range}:undefined);
  if(!data || !approvedObject(data) || Number(data.customMetadata.retireAt)<=Date.now() || data.etag!==object.etag) return notFound();
  if(range) {
    headers.set("Content-Length",String(range.length));
    headers.set("Content-Range",`bytes ${range.offset}-${range.offset+range.length-1}/${object.size}`);
  }
  return new Response(data.body,{status:range?206:200,headers});
}
async function cleanup(env){
  const bucket=env.PRODUCT_IMAGES, removed=[];
  let cursor;
  // Bound cleanup even if an unexpected number of objects exists. Repeat manually.
  for(let page=0;page<5;page++){
    const list=await bucket.list({prefix:PREFIX,limit:100,include:["customMetadata","httpMetadata"],...(cursor?{cursor}:{})});
    const expired=list.objects.filter(o=>validKey(o.key)&&approvedObject(o)&&Number(o.customMetadata.retireAt)<=Date.now()).map(o=>o.key);
    if(expired.length){await bucket.delete(expired);removed.push(...expired);}
    if(!list.truncated) return reply({ok:true,deleted:removed.length,more:false});
    cursor=list.cursor;
    if(!cursor) break;
  }
  return reply({ok:true,deleted:removed.length,more:true});
}
export async function marketingVideoRoute(request, env, adminUser){
  const path=new URL(request.url).pathname;
  if(!path.startsWith(ADMIN)&&!path.startsWith(PUBLIC)&&path!==UPLOAD) return null;
  if(!enabled(env)) return notFound();
  try {
    if(path.startsWith(PUBLIC)){
      if(!["GET","HEAD"].includes(request.method)) return notFound();
      const match=/^([a-f0-9]{32})\.mp4$/.exec(path.slice(PUBLIC.length));
      return match?await serve(request,env,match[1]):notFound();
    }
    if(path===UPLOAD) return request.method==="POST"?await upload(request,env):notFound();
    if(!await adminUser(request,env)) return error("Forbidden",403);
    if(path===ADMIN+"status"&&request.method==="GET") return reply({enabled:true,max_bytes:MAX_SIZE,max_objects:MAX_OBJECTS});
    if(path===ADMIN+"approve"&&request.method==="POST") return await approve(request,env);
    if(path===ADMIN+"cleanup"&&request.method==="POST") return await cleanup(env);
    return notFound();
  } catch { return error("Marketing media temporarily unavailable",503); }
}
