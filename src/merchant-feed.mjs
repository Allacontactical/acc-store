/**
 * Read-only Merchant XML. Reviewed offers plus eligible structured D1 rows.
 * Feed is derived on GET from D1, not a persisted catalog/static spreadsheet.
 */
import {additionalOffers} from './merchant-additional.mjs';
import {merchantTsv} from './merchant-tsv.mjs';
const STORE = 'https://allacontactical.com.ua';
const PHOTO_HOST = 'allacontactical-bot.allacontactical.workers.dev';
const CATEGORIES = new Set([
  'Мисливські костюми , Куртки та Жилети',
  'Мисливські худі, пуловери, футболкі',
  'Мисливські штани. Нагрудники.',
  'Мисливські шапки, кепки, бафи.',
  'Взуття для полювання, мисливські черевики',
  'Тактичний одяг', 'Тактичне взуття', 'Одяг для риболовлі',
  'Мисливські сорочки'
]);
// Generic tactical gear and hunting accessory categories fail closed. Their
// ordinary, non-weapon items require explicit additional policy review.
// Item-level review is mandatory even for ordinary non-weapon accessories.
const APPAREL_ACCESSORY_IDS = new Set(['9000000000000296']);
const ORDINARY_ACCESSORY_IDS = new Set();
const ACCESSORY_CATEGORIES = new Set(['Аксесуари для полювання','Тактичне спорядження та аксесуари']);
const ID = /^\d{1,20}$/;
const OFFER_ID = /^[A-Za-z0-9_-]{1,50}$/;
const text = (v, max) => typeof v === 'string' && !!v.trim() &&
  [...v.trim()].length<=max &&
  !/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uD800-\uDFFF\uFFFE\uFFFF]/u.test(v);
const norm = v => typeof v==='string' ? v.trim().replace(/\s+/gu,' ').toLocaleUpperCase('uk') : '';
const esc = value => String(value).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'})[c]);
const tag = (name,value)=> '<'+name+'>'+esc(value)+'</'+name+'>';
function positive(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return false;
  if (!/^\d+$/.test(String(value))) return false;
  return Number.isSafeInteger(Number(value)) && Number(value)>0;
}
function priceInUAH(p) {
  if (p.currency !== 'UAH' || !/^(?:\d+)(?:\.\d{1,2})?$/.test(String(p.price))) return null;
  const cents=Math.round(Number(p.price)*100);
  if (!Number.isSafeInteger(cents)||cents<=0||cents>100_000_000) return null;
  return (cents/100).toFixed(2)+' UAH';
}
function productPhoto(p,offer) {
  const url=offer.mainImage;
  // Feed image is independent of storefront theme/cover. Preserve every gallery asset.
  // A reviewer must explicitly confirm the chosen existing image shows the offered product.
  if (!text(url,2000) || offer.productImageVerified!==true) return false;
  const gallery=[p.image,...(Array.isArray(p.images)?p.images:[])];
  if (!gallery.includes(url)) {
    // Independently uploaded, user-authorized derivative, exact per-SKU binding.
    // No broad allowance for arbitrary non-gallery R2 URLs; approval still depends
    // on the reviewed full source snapshot and the original gallery membership.
    const d=offer.cleanImageEvidence;
    const reviewedDerivatives=Object.freeze({
      '2806605938': {
        original:'https://allacontactical-bot.allacontactical.workers.dev/product-images/deerhunter-kurtka-excape-datskoho-brendu-2.webp',
        publicUrl:'https://allacontactical-bot.allacontactical.workers.dev/product-images/3f8355b750f3773c6951a17f.webp',
        originalSha256:'c734b2cdccd2259b99a03262384958ed1500d7d25af914b9e974cfe75d1bf72d',
        publicSha256:'9a5b30a98e35dd55ce5dae9cbba9f5baa37225ce851cf10694bb8278795be24f'
      },
      '3197432595': {
        original:'https://allacontactical-bot.allacontactical.workers.dev/product-images/6a6c249ca7ecd3b311263e09.webp',
        publicUrl:'https://allacontactical-bot.allacontactical.workers.dev/product-images/7c466aea0716f3b73e6a48c4.webp',
        originalSha256:'aea6220de7fce84e28de0d951f60fca0f80156537f6682d39aded7e4e79936bd',
        publicSha256:'36e1e2dfbafeef66d1b62cf6cba0d8e323ec594c71b58d90760523ccc2d56712'
      }
    });
    const exact=Object.hasOwn(reviewedDerivatives,p.id)?reviewedDerivatives[p.id]:null;
    if (!(exact && offer.offerId===p.id &&
        d?.original===exact.original && gallery.includes(d.original) &&
        d?.publicUrl===url && url===exact.publicUrl &&
        d.originalSha256===exact.originalSha256 && d.publicSha256===exact.publicSha256 &&
        d.ownerWatermarkOnly===true && d.verified===true)) return false;
  }
  try {
    const u=new URL(url);
    return u.protocol==='https:' && !u.username && !u.password &&
      u.hostname===PHOTO_HOST && !u.port && !u.search && !u.hash &&
      /^\/product-images\/[a-z0-9][a-z0-9-]*\.(?:webp|jpg|png)$/.test(u.pathname);
  } catch { return false; }
}
function validLanding(offer,productId) {
  const base=STORE+'/products/'+productId+'/';
  if (offer.offerId===productId) {
    if (offer.landingVerified !== true) return null;
    if (Object.hasOwn(offer,'dynamicLandingVerified') || Object.hasOwn(offer,'landingLink') || Object.hasOwn(offer,'canonicalLandingVerified')) {
      // A previously verified dynamic route cannot silently become a canonical route.
      if (offer.dynamicLandingVerified===true && offer.canonicalLandingVerified!==true) {
        const approved=STORE+'/catalog.html?product='+productId;
        return offer.landingLink===approved ? approved : null;
      }
      if (offer.dynamicLandingVerified!==true && offer.canonicalLandingVerified===true && offer.landingLink===base) return base;
      return null;
    }
    return base;
  }
  // Variant links are intentionally blocked until Codex implements and
  // verifies explicit variant selection in the actual storefront.
  if (!offer.variantLandingVerified || !offer.offerId.startsWith(productId+'-')) return null;
  try {
    const u=new URL(offer.landingLink);
    if (u.origin!==STORE || u.pathname!==new URL(base).pathname || u.hash ||
        u.username || u.password || u.searchParams.get('size')!==offer.stockSize ||
        Array.from(u.searchParams.keys()).join(',')!=='size') return null;
    return u.href;
  } catch { return null; }
}
// Bind approval to the reviewed public product characteristics, not price or quantity.
const REVIEW_FIELDS = ['title','category','brand','condition','description','size','sizes','color','gender','age_group','attributes','parameters','characteristics','gtin','mpn','image','images'];
const canonical = value => Array.isArray(value) ? value.map(canonical) :
  value && typeof value==='object' ? Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])])) : value;
export function reviewSnapshot(p) {
  return JSON.stringify(canonical(Object.fromEntries(REVIEW_FIELDS.map(k=>[k,p[k]??null]))));
}
function validGtin(v) {
  if (typeof v !== 'string' || !/^(?:\d{8}|\d{12}|\d{13}|\d{14})$/.test(v)) return false;
  const ds=[...v].map(Number);
  const sum=ds.slice(0,-1).reverse().reduce((a,d,i)=>a+d*(i%2===0?3:1),0);
  return (10-sum%10)%10===ds.at(-1);
}
function identifiersValid(o) {
  if (o.gtin!==undefined && (!validGtin(o.gtin)||o.identifierEvidenceVerified!==true)) return false;
  if (o.mpn!==undefined && (!text(o.mpn,70)||o.identifierEvidenceVerified!==true)) return false;
  if (o.identifierExists!==undefined && (o.identifierExists!=='no'||o.identifierEvidenceVerified!==true||o.gtin||o.mpn)) return false;
  return true;
}
// Narrow, item-level reconciliation. YKK is the zipper supplier, not the
// garment brand. Official product page and live storefront title corroborate KUIU.
// The approval remains bound to the complete unmodified D1 review snapshot.
function brandMatches(offer,p) {
  if (!p.brand || norm(p.brand)===norm(offer.brand)) return true;
  return (p.id==='2458001061' && p.brand==='Gateway' && offer.brand==='Gateway1' &&
    p.title==='Мисливські чоботи Gateway1 Pheasant Game — Dark Olive' &&
    offer.brandConflictVerified===true &&
    offer.brandConflictSource==='https://npgbrands.com/shop/163-tall/1954-pheasant-game-18-5mm/') ||
    (p.id==='2456820664' && p.brand==='YKK' && offer.brand==='KUIU' &&
    p.title==='Водонепроникні мисливські штани KUIU Kutana Storm Shell' &&
    offer.brandConflictVerified===true &&
    offer.brandConflictSource==='https://www.kuiu.com/products/kutana-storm-shell-pant-verde-camouflage') ||
    (p.id==='2456141324' && p.brand==='Attack' && offer.brand==='KUIU' &&
    p.title==='Мисливські штани KUIU Attack Pant | Primeflex, Vias Camo, розмір 38, США' &&
    offer.brandConflictVerified===true &&
    offer.brandConflictSource==='https://www.kuiu.com/products/attack-pant-vias-camouflage');
}
function reviewed(offer,p) {
  const apparel=offer.kind==='apparel', ordinary=offer.kind==='ordinary_accessory';
  const accessory=ACCESSORY_CATEGORIES.has(p.category) &&
    (apparel ? APPAREL_ACCESSORY_IDS : ORDINARY_ACCESSORY_IDS).has(String(p.id)) && offer.policyVerified===true;
  const categoryOK=(apparel&&CATEGORIES.has(p.category))||((apparel||ordinary)&&accessory);
  const wearable=apparel;
  const shoes = ['Взуття для полювання, мисливські черевики','Тактичне взуття'].includes(p.category);
  const bundleCue = /(?:комплект|набір)/iu.test(p.title);
  return offer.approved===true && categoryOK && identifiersValid(offer) &&
    (!shoes || (offer.identifierEvidenceVerified===true && !!(offer.gtin||offer.mpn||offer.identifierExists==='no'))) &&
    (!bundleCue || (offer.bundleEvidenceVerified===true && ['yes','no'].includes(offer.isBundle))) &&
    (offer.isBundle===undefined || (['yes','no'].includes(offer.isBundle)&&offer.bundleEvidenceVerified===true)) &&
    typeof offer.sourceSnapshot==='string' && offer.sourceSnapshot===reviewSnapshot(p) &&
    brandMatches(offer,p) &&
    p.title===offer.expectedTitle && p.category===offer.expectedCategory &&
    !/TEKARI/i.test(p.title+' '+p.brand+' '+offer.brand) &&
    text(p.title,150) && (offer.feedTitle===undefined || (text(offer.feedTitle,150) && offer.feedTitle===p.title+', '+offer.size)) && text(offer.description,5000) &&
    text(offer.brand,70) && offer.condition==='new' &&
    (p.condition==null || p.condition==='' || p.condition==='new') &&
    (!wearable || (text(offer.size,100) && text(offer.color,100) &&
    ['male','female','unisex'].includes(offer.gender) &&
    ['newborn','infant','toddler','kids','adult'].includes(offer.ageGroup))) &&
    productPhoto(p,offer);
}
function remainingFor(p,offer,remaining) {
  const id=String(p.id);
  if (!remaining || typeof remaining!=='object' || Array.isArray(remaining)) throw new Error('Invalid stock response');
  if (p.size_stock!=null && !Array.isArray(p.size_stock)) throw new Error('Invalid catalog size stock');
  if (Array.isArray(p.size_stock)) {
    const variants=remaining[id];
    if (!Array.isArray(variants)) throw new Error('Managed stock could not be read');
    // Match the same size in the raw and reservation-adjusted snapshots.
    // Never use a positive remaining result for a size not actually in the catalog.
    if (variants.some(v=>!v || typeof v.size!=='string') || p.size_stock.some(v=>!v || typeof v.size!=='string')) throw new Error('Invalid size stock row');
    const matched=variants.filter(v=>norm(v.size)===norm(offer.stockSize));
    const raw=p.size_stock.filter(v=>norm(v.size)===norm(offer.stockSize));
    if(matched.length!==1 || raw.length!==1 || !positive(raw[0].quantity) || !positive(matched[0].quantity) || Number(matched[0].quantity)>Number(raw[0].quantity)) return false;
    // Do not silently repurpose pilot ID if previously single-size
    // card becomes multiple sizes; require reviewed variant metadata.
    if(offer.offerId===id && p.size_stock.length!==1) return false;
    return true;
  }
  // If the stock service now reports managed size data but the catalog has no
  // corresponding size_stock, the two reads disagree; never fall back to raw stock.
  if (Object.hasOwn(remaining,id)) throw new Error('Conflicting managed stock snapshots');
  return offer.offerId===id && offer.singleSizeConfirmed===true && positive(p.quantity);
}
export function buildMerchantFeed(catalog,remaining,approved) {
  if (!Array.isArray(catalog)||!catalog.length||!Array.isArray(approved)) throw new Error('Catalog unavailable');
  const byId=new Map(), ids=new Set(), issues=Object.create(null), rows=[], records=[];
  const note=reason=>issues[reason]=(issues[reason]||0)+1;
  for(const p of catalog) {
    const id=String(p.id);
    if(!ID.test(id)) continue;
    if(byId.has(id)) throw new Error('Duplicate D1 product ID');
    byId.set(id,p);
  }
  const extra=additionalOffers(catalog,remaining,approved);
  const approvedProductIds = new Set([...approved.map(o=>o.productId),...extra.map(o=>o.id)]);
  for(const [id,p] of byId) {
    if(!approvedProductIds.has(id) && !p.hidden && p.visible!==false && p.availability_status==='in_stock' &&
       (Array.isArray(p.size_stock) ? p.size_stock.some(v=>positive(v.quantity)) : positive(p.quantity))) note('unreviewed_positive_raw_product');
  }
  for(const o of approved) {
    if(!ID.test(o.productId)||!OFFER_ID.test(o.offerId)) throw new Error('Invalid reviewed offer ID');
    if(ids.has(o.offerId)) throw new Error('Duplicate offer ID');
    ids.add(o.offerId);
    const p=byId.get(o.productId);
    if(!p || !!p.hidden || p.visible===false || p.availability_status!=='in_stock') {note('not_available');continue;}
    if(!reviewed(o,p)) {note('needs_review');continue;}
    const price=priceInUAH(p), link=validLanding(o,o.productId);
    if(!price||!link) {note('invalid_price_or_landing');continue;}
    if(!remainingFor(p,o,remaining)) {note('no_confirmed_stock');continue;}
    const attributes={
      id:o.offerId,title:o.feedTitle??p.title,description:o.description,link,
      image_link:o.mainImage,availability:'in_stock',price,
      brand:o.brand,condition:o.condition,included_destination:'Free_listings'
    };
    if(o.offerId!==o.productId) attributes.item_group_id=o.productId;
    if(o.kind==='apparel') Object.assign(attributes,{size:o.size,color:o.color,gender:o.gender,age_group:o.ageGroup});
    for(const [key,value] of [['gtin',o.gtin],['mpn',o.mpn],['identifier_exists',o.identifierExists],['is_bundle',o.isBundle]]) if(value!==undefined) attributes[key]=value;
    // Identifier and bundle attributes require separate verified evidence.
    const shipping=o.shippingUAFree===true ? '<g:shipping>'+tag('g:country','UA')+tag('g:price','0.00 UAH')+'</g:shipping>' : '';
    records.push(shipping ? {...attributes,shipping:'UA:::0.00 UAH'} : attributes);
    rows.push('<item>'+Object.entries(attributes).map(([k,v])=>tag('g:'+k,v)).join('')+shipping+'</item>');
  }
  for (const attrs of extra) {
    records.push(attrs);
    rows.push('<item>'+Object.entries(attrs).map(([k,v])=>tag('g:'+k,v)).join('')+'</item>');
  }
  const xml='<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0"><channel>'+
    tag('title','AllaconTactical')+tag('link',STORE)+tag('description','Одяг у наявності')+
    rows.join('\n')+'</channel></rss>';
  return {xml,records,offerCount:rows.length,issues};
}
export async function merchantFeedResponse(request,env,{listCatalog,remainingStock,reviewedOffers,enabled=false}) {
  if (!enabled && env.MERCHANT_FEED_ENABLED!=='true') return new Response('Not found',{status:404});
  if(!['GET','HEAD'].includes(request.method)) return new Response(null,{status:405,headers:{Allow:'GET, HEAD'}});
  try {
    if(!Array.isArray(reviewedOffers)||!reviewedOffers.length ||
       reviewedOffers.some(o=>o.reviewSource!=='live-d1')) throw Error('Live D1 metadata review required');
    const catalog=await listCatalog(env.DB);
    const remaining=await remainingStock(env.DB,catalog.filter(p=>!p.hidden && p.visible!==false && p.availability_status==='in_stock'));
    const byId=new Map(catalog.map(p=>[String(p.id),p]));
    const checked=await Promise.all(reviewedOffers.map(async o=>{
      const p=byId.get(o.productId);
      if(!p) throw Error('Previously verified product missing');
      if(!!p.hidden || p.visible===false || p.availability_status!=='in_stock') return o;
      const sourceSnapshot=reviewSnapshot(p);
      const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(sourceSnapshot));
      const digest=Array.from(new Uint8Array(bytes),v=>v.toString(16).padStart(2,'0')).join('');
      if(!/^[a-f0-9]{64}$/.test(o.snapshotSha256) || digest!==o.snapshotSha256) throw Error('Product metadata changed');
      return {...o,sourceSnapshot};
    }));
    const {xml,records,offerCount,issues}=buildMerchantFeed(catalog,remaining,checked);
    if(!offerCount || issues.needs_review || issues.invalid_price_or_landing) throw Error('Feed requires verification');
    if (new URL(request.url).searchParams.get('format')==='tsv') {
      const body=merchantTsv(records);
      return new Response(request.method==='HEAD'?null:body,{
        headers:{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}
      });
    }
    return new Response(request.method==='HEAD'?null:xml,{
      headers:{'Content-Type':'application/rss+xml; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}
    });
  } catch {
    // A D1 outage must not be misrepresented as an empty inventory feed.
    return new Response('Feed temporarily unavailable',{status:503,headers:{'Cache-Control':'no-store','Retry-After':'300'}});
  }
}

