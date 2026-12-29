// Optional enrichment for incomplete legacy rows. A complete new D1 garment
// needs no allowlist entry. Never invent variant attributes or product IDs.
const excluded = new Set(['2456255027','2534590464','2534758964','2535433581','2994651269']);
const categories = new Set([
  'Мисливські костюми , Куртки та Жилети','Мисливські худі, пуловери, футболкі',
  'Мисливські штани. Нагрудники.','Мисливські шапки, кепки, бафи.',
  'Взуття для полювання, мисливські черевики','Тактичний одяг','Тактичне взуття',
  'Одяг для риболовлі','Мисливські сорочки'
]);
const clean = (s,n) => typeof s==='string' && !!s.trim() && [...s].length<=n &&
  !/[\u0000-\u001f\u007f\uD800-\uDFFF\uFFFE\uFFFF]/u.test(s);
const key = s => String(s??'').normalize('NFKC').trim().toLowerCase().replace(/\s+/gu,' ');
const positive = n => /^\d+$/.test(String(n)) && Number.isSafeInteger(+n) && +n>0;
const photo = /^https:\/\/allacontactical-bot\.allacontactical\.workers\.dev\/product-images\/[a-z0-9][a-z0-9-]*\.(?:webp|jpg|png)$/;
function validGtin(v) {
  if(typeof v!=='string'||!/^(?:\d{8}|\d{12}|\d{13}|\d{14})$/.test(v)||/^0+$/.test(v)) return false;
  return [...v].reverse().reduce((sum,c,i)=>sum+Number(c)*(i%2?3:1),0)%10===0;
}
function attributes(p, now) {
  // Confirmed catalogue model and size, matching single front image.
  // https://milrab.no/p/chevalier-devon-pro-pant-green
  // https://www.widforss.se/p/chevalier-devon-pro-pant-green
  if(String(p.id)==='2456137209' &&
     p.title==='Мисливські штани Devon Pro Chevalier | Еластичні, з шарнірними колінами та 6 кишенями для активного полювання' &&
     p.category==='Мисливські штани. Нагрудники.' &&
     p.image==='https://allacontactical-bot.allacontactical.workers.dev/product-images/chevalier-shtany-devon-pro-1.webp' &&
     /Розмір у наявності:\s*60\.(?:<|$)/u.test(p.description) &&
     !p.size_stock && Number(p.quantity)===1) {
    // 292 x 606 original. Re-evaluate once the new Google minimum applies.
    if(now>=Date.parse('2027-01-30T22:00:00Z')) return null;
    const facts={brand:'Chevalier',size:'60',color:'Зелений',gender:'male',age_group:'adult'};
    if(Object.entries(facts).some(([k,v])=>p[k] && key(v)!==key(p[k]))) return null;
    return facts;
  }
  return {brand:p.brand,size:p.size,color:p.color,gender:p.gender,age_group:p.age_group};
}
function eligibleSize(p,remaining,size) {
  const id=String(p.id);
  if(p.size_stock==null) return !Object.hasOwn(remaining,id) && positive(p.quantity);
  if(!Array.isArray(p.size_stock)||p.size_stock.length!==1) return false;
  const rows=remaining[id], raw=p.size_stock[0];
  if(!Array.isArray(rows)||rows.length!==1||!raw||!rows[0]) return false;
  return key(raw.size)===key(size)&&key(rows[0].size)===key(size)&&
    positive(raw.quantity)&&positive(rows[0].quantity)&&Number(rows[0].quantity)<=Number(raw.quantity);
}
function fingerprint(o) {
  return [o.brand,o.title,o.size,o.color].map(key).join('|');
}
export function additionalOffers(catalog,remaining,reviewedOffers,now=Date.now()) {
  if(!Array.isArray(catalog)||!remaining||typeof remaining!=='object'||Array.isArray(remaining)) throw Error('Invalid stock snapshot');
  const taken=new Set(reviewedOffers.flatMap(o=>[String(o.productId),String(o.offerId)]));
  const seen=new Set(), images=new Set(reviewedOffers.map(o=>o.mainImage));
  const identities=new Set(reviewedOffers.map(o=>fingerprint({...o,title:o.expectedTitle})));
  const gtins=new Set(reviewedOffers.map(o=>o.gtin).filter(Boolean));
  const result=[];
  for(const p of catalog) {
    const id=String(p.id);
    if(!/^\d{1,20}$/.test(id)) continue;
    if(seen.has(id)) throw Error('Duplicate D1 product ID');
    seen.add(id);
    if(excluded.has(id)||taken.has(id)||p.hidden||p.visible===false||p.availability_status!=='in_stock'||
      !categories.has(p.category)||!clean(p.title,150)||!clean(p.image,2000)||!photo.test(p.image)||
      images.has(p.image)||p.currency!=='UAH'||!/^\d+(?:\.\d{1,2})?$/.test(String(p.price))||
      !(+p.price>0 && +p.price<=1000000)||(p.condition && p.condition!=='new')||
      /tekari|комплект|набір/iu.test(p.title+' '+p.brand)||typeof p.description!=='string'||
      (p.gtin && (!validGtin(p.gtin)||gtins.has(p.gtin)))||(p.mpn && !clean(p.mpn,70))||
      (p.identifier_exists && p.identifier_exists!=='yes')) continue;
    const data=attributes(p,now);
    if(!data||!clean(data.brand,70)||!clean(data.size,100)||!clean(data.color,100)||
      !['male','female','unisex'].includes(data.gender)||
      !['newborn','infant','toddler','kids','adult'].includes(data.age_group)||
      !eligibleSize(p,remaining,data.size)||!key(p.title).includes(key(data.brand))||
      /(?:\s(?:або|та)\s|,|;|\s\/\s)/iu.test(data.size)) continue;
    const description=p.description.split(/<h[1-6]\b|Рекомендуємо до комплекту|Оберіть спорядження|Замовляйте/iu)[0]
      .replace(/<[^>]*>/gu,' ').replace(/&nbsp;/giu,' ').replace(/&amp;/giu,'&').replace(/\s+/gu,' ').trim();
    if(!clean(description,5000)||/tekari|https?:\/\//iu.test(description)) continue;
    const identity=fingerprint({...data,title:p.title});
    if(identities.has(identity)) continue;
    images.add(p.image);identities.add(identity);
    if(p.gtin) {data.gtin=p.gtin;gtins.add(p.gtin);}
    if(p.mpn) data.mpn=p.mpn;
    result.push({id,title:p.title,description,link:'https://allacontactical.com.ua/products/'+id+'/',
      image_link:p.image,availability:'in_stock',price:Number(p.price).toFixed(2)+' UAH',
      ...data,condition:'new',included_destination:'Free_listings'});
  }
  return result;
}
