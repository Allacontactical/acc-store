import test from 'node:test';
import assert from 'node:assert/strict';
import {additionalOffers} from '../src/merchant-additional.mjs';
import {buildMerchantFeed, reviewSnapshot} from '../src/merchant-feed.mjs';

const image = 'https://allacontactical-bot.allacontactical.workers.dev/product-images/example.webp';
const item={id:'000992',title:'Куртка Example',description:'<p>Куртка &amp; утеплювач.</p><h3>Рекомендуємо до комплекту</h3>Інше',
  category:'Мисливські костюми , Куртки та Жилети',brand:'Example',image,price:1234,currency:'UAH',
  availability_status:'in_stock',quantity:1,size:'XL',gender:'female',age_group:'adult',color:'зелений'};
const rows=(patch={},stock={})=>additionalOffers([{...item,...patch}],stock,[]);
test('structured clothing does not require a static allowlist, plain text is XML-escaped',()=>{
  const {records,xml,offerCount}=buildMerchantFeed([item],{},[]);
  assert.equal(offerCount,1);
  assert.equal(records[0].id,'000992');
  assert.equal(records[0].description,'Куртка & утеплювач.');
  assert.equal(records[0].price,'1234.00 UAH');
  assert.equal(records[0].included_destination,'Free_listings');
  assert.match(xml,/Куртка &amp; утеплювач\./u);
  assert.doesNotMatch(xml,/Інше/u);
});
test('missing attributes, invalid currency, price, photos, hidden, unavailable or excluded rows cannot leak',()=>{
  for(const patch of [{size:''},{gender:''},{color:''},{age_group:''},{brand:''},{currency:'USD'},{quantity:0},
    {hidden:true},{visible:false},{availability_status:'unavailable'},{condition:'used'},{price:'0.001'},
    {title:'Example TEKARI'},{image:'https://example.org/cat.webp'},{id:'2456255027'},{category:'Other'}])
    assert.equal(rows(patch).length,0,JSON.stringify(patch));
});
test('managed quantity is reservation-adjusted; missing or ambiguous sizes skipped',()=>{
  const size_stock=[{size:'XL',quantity:1}];
  assert.equal(rows({size_stock}).length,0);
  assert.equal(rows({size_stock},{[item.id]:[{size:'XL',quantity:0}]}).length,0);
  assert.equal(rows({size_stock},{[item.id]:size_stock}).length,1);
  assert.equal(rows({size_stock:[...size_stock,{size:'L',quantity:1}]},{[item.id]:size_stock}).length,0);
});
test('reviewed rows own their IDs; duplicate ID is an error, duplicate images/identities collapse',()=>{
  assert.equal(additionalOffers([item],{},[{productId:item.id,offerId:item.id}]).length,0);
  assert.throws(()=>additionalOffers([item,item],{},[]),/Duplicate/);
  assert.equal(additionalOffers([item,{...item,id:'88'}],{},[]).length,1);
  assert.equal(additionalOffers([item,{...item,id:'88',image:image.replace('example','other')}],{},[]).length,1);
});
test('TSV records mirror reviewed shipping and do not invent free shipping on other rows',()=>{
  const offer={productId:item.id,offerId:item.id,approved:true,kind:'apparel',expectedTitle:item.title,expectedCategory:item.category,
    productImageVerified:true,landingVerified:true,sourceSnapshot:reviewSnapshot(item),description:item.title,brand:item.brand,
    condition:'new',size:item.size,stockSize:item.size,color:item.color,gender:item.gender,ageGroup:item.age_group,
    mainImage:image,singleSizeConfirmed:true};
  const {records}=buildMerchantFeed([item],{},[{...offer,shippingUAFree:true}]);
  assert.equal(records.length,1);
  assert.equal(records[0].shipping,'UA:::0.00 UAH');
  assert.equal(buildMerchantFeed([item],{},[offer]).records[0].shipping,undefined);
});
test('legacy Devon Pro enriches only the documented single size with the exact photo',()=>{
  const devon={id:'2456137209',title:'Мисливські штани Devon Pro Chevalier | Еластичні, з шарнірними колінами та 6 кишенями для активного полювання',
    category:'Мисливські штани. Нагрудники.',image:image.replace('example','chevalier-shtany-devon-pro-1'),
    price:4300,currency:'UAH',availability_status:'in_stock',quantity:1,description:'<p>Chevalier Devon Pro</p><p>Розмір у наявності: 60.</p>'};
  const get=(patch={},date='2026-12-29')=>additionalOffers([{...devon,...patch}],{},[],Date.parse(date));
  assert.equal(get()[0].size,'60');
  assert.equal(get({image}).length,0);
  assert.equal(get({gender:'female'}).length,0);
  assert.equal(get({description:'Інший розмір'}).length,0);
  assert.equal(get({},'2027-01-31').length,0);
});
test('valid unique GTIN/MPN copied, wrong check digit and duplicate GTIN excluded',()=>{
  const gtin='4006381333931';
  assert.equal(rows({gtin,mpn:'EX-42'})[0].gtin,gtin);
  assert.equal(rows({gtin:'4006381333932'}).length,0);
  assert.equal(additionalOffers([{...item,gtin}],{},[{gtin,offerId:'001',productId:'001'}]).length,0);
});
