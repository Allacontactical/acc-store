const PREFIX = "marketing/media/v1/";
const PUBLIC = "/marketing-media/";
const ADMIN = "/admin/marketing-media/";
const UPLOAD = "/internal/marketing-media/upload";
const AUTO_APPROVE = "/internal/marketing-media/approve";
const ID = /^[a-f0-9]{32}$/;
const SHA = /^[a-f0-9]{64}$/;
const MARKER = "acc-approved-media-v1";
const DAY = 86400000;
const GRANT_TTL = 30 * 60000;
const MAX_SCHEDULE = 14 * DAY;
const RETAIN_AFTER = 7 * DAY;
const MAX_SIZE = 16 * 1024 * 1024;
const MIN_SIZE = 32;
const TYPES = Object.freeze({
  "video/mp4": {ext:"mp4",max:MAX_SIZE},
  "image/png": {ext:"png",max:8*1024*1024},
  "image/jpeg": {ext:"jpg",max:8*1024*1024},
  "image/webp": {ext:"webp",max:8*1024*1024}
});
const allowedType = value => typeof value==="string" && Object.hasOwn(TYPES,value);
const MAX_OBJECTS = 20;
const te = new TextEncoder();
const td = new TextDecoder();
const keyFor = (id,mime) => PREFIX + id + "." + TYPES[mime].ext;
const publicPath = (id,mime) => PUBLIC + id + "." + TYPES[mime].ext;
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
       !allowedType(grant.mime) || !Number.isSafeInteger(grant.size) || grant.size<MIN_SIZE || grant.size>TYPES[grant.mime].max ||
       !Number.isSafeInteger(grant.exp) || !Number.isSafeInteger(grant.publishAt) ||
       grant.exp<=Date.now() || grant.exp>grant.publishAt ||
       grant.retireAt!==grant.publishAt+RETAIN_AFTER) return null;
    return grant;
  } catch { return null; }
}
// The unattended uploader has no owner/admin/cleanup scope. It may only
// attest approval for a specific media hash and receive a short-lived grant.
async function automationUser(request,env) {
  const key=env.ACC_MARKETING_UPLOAD_KEY;
  const auth=request.headers.get("Authorization")||"";
  if(typeof key!=="string" || !/^[a-f0-9]{64}$/.test(key) ||
     !/^Bearer [a-f0-9]{64}$/.test(auth)) return false;
  const a=new Uint8Array(await crypto.subtle.digest("SHA-256",te.encode(key)));
  const b=new Uint8Array(await crypto.subtle.digest("SHA-256",te.encode(auth.slice(7))));
  let diff=0; for(let i=0;i<a.length;i++) diff|=a[i]^b[i];
  return diff===0;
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
function dimensions(w,h) {
  return w>0 && h>0 && w<=8192 && h<=8192 && w*h<=40000000;
}
function ascii(bytes,offset,length) {
  return String.fromCharCode(...bytes.subarray(offset,offset+length));
}
function validPng(bytes) {
  if(bytes.length<45 || hex(bytes.subarray(0,8))!=="89504e470d0a1a0a") return false;
  const v=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  let pos=8, chunks=0, image=false;
  while(pos+12<=bytes.length && chunks++<4096) {
    const length=v.getUint32(pos), type=ascii(bytes,pos+4,4);
    if(length>bytes.length-pos-12) return false;
    if(pos===8 && (type!=="IHDR" || length!==13 ||
      !dimensions(v.getUint32(pos+8),v.getUint32(pos+12)))) return false;
    if(type==="IDAT" && length>0) image=true;
    if(type==="IEND") return length===0 && pos+12===bytes.length && image;
    pos+=12+length;
  }
  return false;
}
function validJpeg(bytes) {
  if(bytes.length<MIN_SIZE || bytes[0]!==255 || bytes[1]!==216 ||
     bytes.at(-2)!==255 || bytes.at(-1)!==217) return false;
  const v=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  let pos=2, frame=false, segments=0;
  while(pos<bytes.length-2 && segments++<1024) {
    if(bytes[pos++]!==255) return false;
    while(bytes[pos]===255) pos++;
    const marker=bytes[pos++];
    if(pos+2>bytes.length) return false;
    const length=v.getUint16(pos);
    if(length<2 || length>bytes.length-pos) return false;
    if([0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf].includes(marker)) {
      if(length<8 || !dimensions(v.getUint16(pos+5),v.getUint16(pos+3))) return false;
      frame=true;
    }
    if(marker===0xda) return frame && pos+length<bytes.length-2;
    pos+=length;
  }
  return false;
}
function validWebp(bytes) {
  if(bytes.length<MIN_SIZE || ascii(bytes,0,4)!=="RIFF" || ascii(bytes,8,4)!=="WEBP")return false;
  const v=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  if(v.getUint32(4,true)+8!==bytes.length) return false;
  let pos=12, images=0, chunks=0;
  while(pos+8<=bytes.length && chunks++<4096) {
    const type=ascii(bytes,pos,4), len=v.getUint32(pos+4,true), start=pos+8;
    if(len>bytes.length-start) return false;
    if(type==="ANIM"||type==="ANMF")return false;
    if(type==="VP8X") {
      if(len!==10 || (bytes[start]&2))return false; // no animation
      const u24=o=>bytes[o]|bytes[o+1]<<8|bytes[o+2]<<16;
      if(!dimensions(1+u24(start+4),1+u24(start+7)))return false;
    } else if(type==="VP8 ") {
      if(len<10 || hex(bytes.subarray(start+3,start+6))!=="9d012a" ||
         !dimensions(v.getUint16(start+6,true)&0x3fff,v.getUint16(start+8,true)&0x3fff))return false;
      images++;
    } else if(type==="VP8L") {
      if(len<5 || bytes[start]!==0x2f)return false;
      const bits=v.getUint32(start+1,true);
      if(!dimensions(1+(bits&0x3fff),1+((bits>>14)&0x3fff)))return false;
      images++;
    }
    pos=start+len+(len%2);
  }
  return pos===bytes.length && images===1;
}
function validMedia(bytes,mime) {
  return mime==="video/mp4"?validMp4(bytes):mime==="image/png"?validPng(bytes):
    mime==="image/jpeg"?validJpeg(bytes):mime==="image/webp"?validWebp(bytes):false;
}
function approvedObject(object) {
  const m=object?.customMetadata;
  if(!m || m.kind!==MARKER || !SHA.test(m.sha256 || "") ||
    !/^\d+$/.test(m.retireAt || "") || !Number.isSafeInteger(Number(m.retireAt)) ||
    !/^\d+$/.test(m.publishAt || "") || Number(m.publishAt)+RETAIN_AFTER!==Number(m.retireAt) ||
    !allowedType(m.mime) || object.httpMetadata?.contentType!==m.mime || object.size<MIN_SIZE || object.size>TYPES[m.mime].max ||
    !validKey(object.key) || !object.key.endsWith("."+TYPES[m.mime].ext)) return false;
  return true;
}
function validKey(key) {
  return typeof key==="string" && key.startsWith(PREFIX) && /^[a-f0-9]{32}\.(?:mp4|png|jpg|webp)$/.test(key.slice(PREFIX.length));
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
    !allowedType(input?.mime) || !Number.isSafeInteger(input?.size) || input.size<MIN_SIZE || input.size>TYPES[input.mime].max ||
    typeof input?.publish_at!=="string" || !Number.isSafeInteger(publishAt) ||
    publishAt<=now || publishAt>now+MAX_SCHEDULE) return error("Confirm approved media, MIME, SHA-256, size and a publication time within 14 days",400);
  const grant={scope:MARKER,id:hex(crypto.getRandomValues(new Uint8Array(16))),digest:input.sha256,size:input.size,mime:input.mime,
    publishAt, retireAt:publishAt+RETAIN_AFTER,exp:Math.min(now+GRANT_TTL,publishAt)};
  return reply({grant:await signGrant(env,grant),upload_path:UPLOAD,expires_at:new Date(grant.exp).toISOString(),
    available_until:new Date(grant.retireAt).toISOString()},201);
}
function matches(object,grant) {
  return approvedObject(object) && object.customMetadata.sha256===grant.digest && object.size===grant.size && object.customMetadata.mime===grant.mime &&
    Number(object.customMetadata.publishAt)===grant.publishAt && Number(object.customMetadata.retireAt)===grant.retireAt;
}
function uploaded(request,grant,reused) {
  const url=new URL(publicPath(grant.id,grant.mime),request.url);
  if(url.protocol!=="https:") return error("HTTPS required",400);
  return reply({ok:true,url:url.href,sha256:grant.digest,size:grant.size,mime:grant.mime,reused,
    publish_at:new Date(grant.publishAt).toISOString(),available_until:new Date(grant.retireAt).toISOString()},reused?200:201);
}
async function upload(request,env) {
  const grant=await validateGrant(request,env);
  if(!grant) return error("Invalid or expired upload grant",403);
  if(new URL(request.url).protocol!=="https:") return error("HTTPS required",400);
  if((request.headers.get("Content-Type")||"").trim().toLowerCase()!==grant.mime) return error("Content-Type does not match approved format",415);
  let bytes;
  try { bytes=await readBounded(request,grant.size,true); }
  catch { return error("Body size does not match approval",413); }
  if(!validMedia(bytes,grant.mime)) return error("Invalid media structure",415);
  if(hex(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)))!==grant.digest) return error("Media does not match approved SHA-256",403);
  const bucket=env.PRODUCT_IMAGES, key=keyFor(grant.id,grant.mime), existing=await bucket.head(key);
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
    httpMetadata:{contentType:grant.mime,cacheControl:"no-store",contentDisposition:"inline"},
    customMetadata:{kind:MARKER,mime:grant.mime,sha256:grant.digest,publishAt:String(grant.publishAt),retireAt:String(grant.retireAt)}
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
async function serve(request,env,id,mime){
  const bucket=env.PRODUCT_IMAGES, key=keyFor(id,mime);
  const object=await bucket.head(key);
  if(!approvedObject(object)||object.customMetadata.mime!==mime||Number(object.customMetadata.retireAt)<=Date.now()) return notFound();
  const headers=new Headers({...safeHeaders,"Content-Type":mime,"Content-Disposition":"inline",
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
  if(!path.startsWith(ADMIN)&&!path.startsWith(PUBLIC)&&path!==UPLOAD&&path!==AUTO_APPROVE) return null;
  if(!enabled(env)) return notFound();
  try {
    if(path.startsWith(PUBLIC)){
      if(!["GET","HEAD"].includes(request.method)) return notFound();
      const match=/^([a-f0-9]{32})\.(mp4|png|jpg|webp)$/.exec(path.slice(PUBLIC.length));
      const mime=match&&Object.keys(TYPES).find(type=>TYPES[type].ext===match[2]);
      return mime?await serve(request,env,match[1],mime):notFound();
    }
    if(path===UPLOAD) return request.method==="POST"?await upload(request,env):notFound();
    if(path===AUTO_APPROVE) {
      if(request.method!=="POST")return notFound();
      return await automationUser(request,env)?await approve(request,env):error("Forbidden",403);
    }
    if(!await adminUser(request,env)) return error("Forbidden",403);
    if(path===ADMIN+"status"&&request.method==="GET") return reply({enabled:true,max_bytes:MAX_SIZE,max_image_bytes:8*1024*1024,max_objects:MAX_OBJECTS});
    if(path===ADMIN+"approve"&&request.method==="POST") return await approve(request,env);
    if(path===ADMIN+"cleanup"&&request.method==="POST") return await cleanup(env);
    return notFound();
  } catch { return error("Marketing media temporarily unavailable",503); }
}
