import test from 'node:test';
import assert from 'node:assert/strict';
import {merchantTsv} from '../src/merchant-tsv.mjs';
const item={id:'9000000000000001',title:'Тест\tодяг',description:'А\nБ',link:'https://example.com/a',price:'33.00 UAH',image_link:'https://example.com/i',availability:'in_stock',included_destination:'Free_listings',shipping:'UA:::0.00 UAH'};
test('stable IDs, column count, shipping and no embedded tabs or newlines',()=>{
 const rows=merchantTsv([item]).trimEnd().split('\n');
 assert.equal(rows.length,2);
 for (const r of rows) assert.equal(r.split('\t').length,18);
 assert.equal(rows[1].split('\t')[0],item.id);
 assert.ok(rows[1].endsWith('UA:::0.00 UAH\tFree_listings'));
});
test('reject ambiguous source replacements',()=>{
 for(const rows of [[],[item,item],[{...item,included_destination:'Shopping_ads'}],[{...item,id:''}]]) assert.throws(()=>merchantTsv(rows));
});
