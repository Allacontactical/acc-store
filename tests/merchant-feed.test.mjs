import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import reviewed from '../src/merchant-offers.mjs';
import {reviewSnapshot,merchantFeedResponse} from '../src/merchant-feed.mjs';
const image='https://allacontactical-bot.allacontactical.workers.dev/product-images/example.webp';
const p={id:'123',title:'Куртка Example',category:'Мисливські костюми , Куртки та Жилети',brand:'Example',image,price:1234,currency:'UAH',availability_status:'in_stock',size_stock:[{size:'L',quantity:1}]};
const o={productId:'123',offerId:'123',approved:true,kind:'apparel',expectedTitle:p.title,expectedCategory:p.category,productImageVerified:true,landingVerified:true,reviewSource:'live-d1',snapshotSha256:createHash('sha256').update(reviewSnapshot(p)).digest('hex'),description:'Куртка Example',brand:p.brand,condition:'new',size:'L',stockSize:'L',color:'green',gender:'male',ageGroup:'adult',mainImage:image};
const req=(method='GET',catalog=[p],stock={'123':[{size:'L',quantity:1}]},offers=[o])=>merchantFeedResponse(new Request('https://example.com/catalog/merchant.xml',{method}),{}, {enabled:true,listCatalog:async()=>catalog,remainingStock:async()=>stock,reviewedOffers:offers});
test('public assortment has unique verified products without private source fields',()=>{
 assert.equal(new Set(reviewed.map(v=>v.offerId)).size,reviewed.length);
 for(const v of reviewed){assert.match(v.snapshotSha256,/^[a-f0-9]{64}$/);assert.equal(v.approved,true);assert.equal(v.sourceSnapshot,undefined);assert.equal(v.attributeEvidenceSource,undefined);assert.equal(v.identifierEvidenceSource,undefined);}
});
test('verified D1 product produces free listing XML',async()=>{const r=await req();assert.equal(r.status,200);assert.match(await r.text(),/<g:included_destination>Free_listings<\/g:included_destination>/);});
test('price remains dynamic',async()=>{const r=await req('GET',[{...p,price:1300}]);assert.equal(r.status,200);assert.match(await r.text(),/<g:price>1300.00 UAH<\/g:price>/);});
test('changed metadata, missing row, invalid price fail closed',async()=>{for(const cat of [[{...p,title:'Changed'}],[],[{...p,price:'invalid'}]])assert.equal((await req('GET',cat)).status,503);});
test('reserved inventory never appears',async()=>{assert.equal((await req('GET',[p],{'123':[{size:'L',quantity:0}]})).status,503);});
test('HEAD and POST are handled safely',async()=>{const h=await req('HEAD');assert.equal(h.status,200);assert.equal(await h.text(),'');assert.equal((await req('POST')).status,405);});
test('unverified product never added',async()=>{const r=await req('GET',[p,{...p,id:'124'}]);assert.equal(r.status,200);assert.doesNotMatch(await r.text(),/<g:id>124<\/g:id>/)});

const baseline = '2457968461 2457742222 2461122172 2877870438 2463543586 2478123478 2857689571 8858444471370143 2885627938 2457986883 2858060368 2456820664 2456141324 2464718827 2458001061 2686838273 2547637038 9000000000000296 2555146861 2691729732 2806605938 3197432595 2456137209 2456823187 2460988815 2461082888 2690674296'.split(' ');

test('accepted IDs survive expansion and reservations; XML and TSV agree above 50 new rows',async()=>{
  // Synthetic D1 rows exercise the production builders, without pinning live stock in Git.
  const offers=reviewed.map(v=>({...v}));
  const catalog=offers.map(v=>{
    const row={id:v.productId,title:v.expectedTitle,category:v.expectedCategory,
      brand:v.brand,image:v.mainImage,images:[v.mainImage],price:100,currency:'UAH',
      availability_status:'in_stock',quantity:1,size_stock:v.singleSizeConfirmed?undefined:[{size:v.stockSize,quantity:1}]};
    v.snapshotSha256=createHash('sha256').update(reviewSnapshot(row)).digest('hex');
    return row;
  });
  catalog.push({id:'2456137209',title:'Мисливські штани Devon Pro Chevalier | Еластичні, з шарнірними колінами та 6 кишенями для активного полювання',
    category:'Мисливські штани. Нагрудники.',description:'Chevalier Devon Pro. Розмір у наявності: 60.',
    image:'https://allacontactical-bot.allacontactical.workers.dev/product-images/chevalier-shtany-devon-pro-1.webp',availability_status:'in_stock',price:4300,currency:'UAH',quantity:1});
  for(let i=0;i<51;i++) catalog.push({...p,id:String(1000+i),title:'Example '+i,
    image:image.replace('example','example-'+i),description:'Example',size:'L',quantity:1,
    color:'Green',gender:'male',age_group:'adult'});
  const stock=Object.fromEntries(catalog.filter(v=>v.size_stock).map(v=>[v.id,v.size_stock]));
  const call=format=>merchantFeedResponse(new Request('https://example.com/catalog/merchant.xml?format='+format),{},
    {enabled:true,listCatalog:async()=>catalog,remainingStock:async()=>stock,reviewedOffers:offers});
  const realNow=Date.now;
  Date.now=()=>Date.UTC(2027,0,1);
  try {
    const xml=await (await call('xml')).text();
    const tsv=await (await call('tsv')).text();
    const ids=[...xml.matchAll(/<g:id>([^<]+)</g)].map(m=>m[1]);
    const [header,...lines]=tsv.trimEnd().split('\n');
    assert.deepEqual(ids,lines.map(line=>line.split('\t')[0]));
    assert.equal(ids.length,new Set(ids).size);
    assert.ok(ids.length>=baseline.length+51);
    for(const id of [...baseline,'9000000000000288','9000000000000295']) assert.ok(ids.includes(id),id);
    assert.doesNotMatch(xml+tsv,/TEKARI|Shopping_ads/i);
    const col=header.split('\t').indexOf('included_destination');
    for(const line of lines) assert.equal(line.split('\t')[col],'Free_listings');
    stock['9000000000000295']=[{size:'XL',quantity:0}];
    const next=await (await call('tsv')).text();
    assert.ok(!next.includes('9000000000000295'));
    for(const id of baseline) assert.ok(next.includes(id),id);
  } finally { Date.now=realNow; }
});
