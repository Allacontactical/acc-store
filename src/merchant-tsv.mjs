// Same column names and order as the existing Ukrainian file source.
const columns = 'id title description link image_link availability price brand condition size color gender age_group gtin mpn identifier_exists shipping included_destination'.split(' ');
export function merchantTsv(records) {
  if (!Array.isArray(records) || !records.length) throw Error('Empty source');
  const keys=[...columns];
  for (const extra of ['item_group_id','is_bundle']) {
    if(records.some(row => row[extra] != null)) keys.push(extra);
  }
  const lines=[keys.map(k=>k==='shipping'?'shipping(country:region:service:price)':k).join('\t')];
  const ids=new Set();
  for (const row of records) {
    if (!row.id || ids.has(String(row.id)) || row.included_destination!=='Free_listings' ||
        !row.title || !row.link || !row.price || !row.image_link || row.availability!=='in_stock') {
      throw Error('Invalid row or duplicate');
    }
    ids.add(String(row.id));
    lines.push(keys.map(k=>String(row[k]??'').replace(/[\t\r\n]+/g,' ').trim()).join('\t'));
  }
  return lines.join('\n')+'\n';
}
