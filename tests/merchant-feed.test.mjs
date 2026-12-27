import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import reviewed from '../src/merchant-offers.mjs';
import {reviewSnapshot,merchantFeedResponse} from '../src/merchant-feed.mjs';
const image='https://allacontactical-bot.allacontactical.workers.dev/product-images/example.webp';
const p={id:'123',title:'Куртка Example',category:'Мисливські костюми , Куртки та Жилети',brand:'Example',image,price:1234,currency:'UAH',availability_status:'in_stock',size_stock:[{size:'L',quantity:1}]};
const o={productId:'123',offerId:'123',approved:true,kind:'apparel',expectedTitle:p.title,expectedCategory:p.category,productImageVerified:true,landingVerified:true,reviewSource:'live-d1',snapshotSha256:createHash('sha256').update(reviewSnapshot(p)).digest('hex'),description:'Куртка Example',brand:p.brand,condition:'new',size:'L',stockSize:'L',color:'green',gender:'male',ageGroup:'adult',mainImage:image};
const req=(method='GET',catalog=[p],stock={'123':[{size:'L',quantity:1}]},offers=[o])=>merchantFeedResponse(new Request('https://example.com/catalog/merchant.xml',{method}),{}, {enabled:true,listCatalog:async()=>catalog,remainingStock:async()=>stock,reviewedOffers:offers});
test('public assortment is 22 unique verified products without private source fields',()=>{
 assert.equal(reviewed.length,22);assert.equal(new Set(reviewed.map(v=>v.offerId)).size,22);
 for(const v of reviewed){assert.match(v.snapshotSha256,/^[a-f0-9]{64}$/);assert.equal(v.approved,true);assert.equal(v.sourceSnapshot,undefined);assert.equal(v.attributeEvidenceSource,undefined);assert.equal(v.identifierEvidenceSource,undefined);}
});
test('verified D1 product produces free listing XML',async()=>{const r=await req();assert.equal(r.status,200);assert.match(await r.text(),/<g:included_destination>Free_listings<\/g:included_destination>/);});
test('price remains dynamic',async()=>{const r=await req('GET',[{...p,price:1300}]);assert.equal(r.status,200);assert.match(await r.text(),/<g:price>1300.00 UAH<\/g:price>/);});
test('changed metadata, missing row, invalid price fail closed',async()=>{for(const cat of [[{...p,title:'Changed'}],[],[{...p,price:'invalid'}]])assert.equal((await req('GET',cat)).status,503);});
test('reserved inventory never appears',async()=>{assert.equal((await req('GET',[p],{'123':[{size:'L',quantity:0}]})).status,503);});
test('HEAD and POST are handled safely',async()=>{const h=await req('HEAD');assert.equal(h.status,200);assert.equal(await h.text(),'');assert.equal((await req('POST')).status,405);});
test('unverified product never added',async()=>{const r=await req('GET',[p,{...p,id:'124'}]);assert.equal(r.status,200);assert.doesNotMatch(await r.text(),/<g:id>124<\/g:id>/)});
