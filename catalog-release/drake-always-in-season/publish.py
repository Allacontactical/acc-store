import hashlib,json,os,re,sqlite3,subprocess,sys
from pathlib import Path
ROOT=Path(__file__).resolve().parent
PRODUCT=json.loads((ROOT/"product.json").read_text())
HASHES=["492715fb627cb81a0ba311d363f49a03cc481749a60b484955099a4dabb68d6b","3c224c2d8f0f423721cf21a03e41a46c8e45cf05969651caff194da87aca55fb","071172d104cd71bf1fa29f80d5532d993365156d6dc367622fbad1e8bbe6b1c3","c12eb378441329e32a2d1adedd64ab291cf23977f2cf59fc5a6a0703da886c13"]
BASE="https://allacontactical-bot.allacontactical.workers.dev"
ID=PRODUCT["id"]
PRED="id='"+ID+"' OR (lower(json_extract(product_json,'$.title')) LIKE '%drake%' AND lower(json_extract(product_json,'$.title')) LIKE '%always in season%')"
def q(s): return "'"+s.replace("'","''")+"'"
def matches(p): return str(p.get("id"))==ID or ("drake" in p.get("title","").lower() and "always in season" in p.get("title","").lower())
def sql():
    return "INSERT INTO catalog_products (id,product_json,sort_order) SELECT "+q(ID)+","+q(json.dumps(PRODUCT,ensure_ascii=False,separators=(",",":")))+",COALESCE((SELECT MAX(sort_order)+1 FROM catalog_products),0) WHERE NOT EXISTS (SELECT 1 FROM catalog_products WHERE "+PRED+");"
def photos():
    for i,h in enumerate(HASHES,1):
        f=ROOT/f"drake-{i}.webp"
        data=f.read_bytes()
        assert len(data)>0 and data[:4]==b"RIFF" and data[8:12]==b"WEBP"
        assert hashlib.sha256(data).hexdigest()==h
        assert PRODUCT["images"][i-1]==BASE+"/product-images/"+h[:24]+".webp"
        yield f,h
def test():
    assert PRODUCT["price"]==1780 and PRODUCT["quantity"]=="6" and PRODUCT["size_stock"]==[{"size":"XL","quantity":4},{"size":"XXL","quantity":2}]
    assert len(list(photos()))==4 and len(set(HASHES))==4 and PRODUCT["image"]==PRODUCT["images"][0]
    db=sqlite3.connect(":memory:")
    db.execute("CREATE TABLE catalog_products (id TEXT PRIMARY KEY, product_json TEXT, sort_order INTEGER)")
    db.execute("INSERT INTO catalog_products VALUES ('other','{}',0)")
    db.execute(sql()); db.execute(sql())
    assert db.execute("SELECT COUNT(*) FROM catalog_products").fetchone()[0]==2
    assert json.loads(db.execute("SELECT product_json FROM catalog_products WHERE id=?",(ID,)).fetchone()[0])==PRODUCT
    db.execute("DELETE FROM catalog_products WHERE id=?",(ID,))
    db.execute("INSERT INTO catalog_products VALUES ('hidden',?,2)",(json.dumps({"title":"Drake Always in Season"}),))
    db.execute(sql())
    assert db.execute("SELECT COUNT(*) FROM catalog_products WHERE id=?",(ID,)).fetchone()[0]==0
    print("PASS: 4 image hashes, exact stock, guarded insert, idempotence, duplicate protection")
def wrangler(*args):
    return subprocess.check_output(["npx","--yes","wrangler@4.160.0",*args],text=True)
def get(url,dest):
    return subprocess.check_output(["curl","-sS","--max-time","30","-o",str(dest),"-w","%{http_code}",url],text=True).strip()
def live(tmp,name,url):
    f=tmp/name
    assert get(url,f)=="200"
    return json.loads(f.read_text())
def publish():
    test()
    c=json.loads(Path("wrangler.jsonc").read_text())
    assert c["d1_databases"][0]["database_name"]=="acc-catalog-db" and c["r2_buckets"][0]["bucket_name"]=="acc-product-images"
    tmp=Path(os.environ["RUNNER_TEMP"])
    before=live(tmp,"drake-before.json",BASE+"/catalog/products")
    assert len(before)>100 and not any(matches(p) for p in before)
    result=json.loads(wrangler("d1","execute","acc-catalog-db","--remote","--config","wrangler.jsonc","--json","--command","SELECT COUNT(*) AS matches FROM catalog_products WHERE "+PRED))
    assert result[0]["results"][0]["matches"]==0
    for f,h in photos():
        key=h[:24]+".webp"
        url=BASE+"/product-images/"+key
        dest=tmp/key
        status=get(url,dest)
        if status=="404":
            wrangler("r2","object","put","acc-product-images/"+key,"--remote","--config","wrangler.jsonc","--file",str(f),"--content-type","image/webp","--cache-control","public, max-age=31536000, immutable")
        else:
            assert status=="200" and hashlib.sha256(dest.read_bytes()).hexdigest()==h
        assert get(url,dest)=="200" and hashlib.sha256(dest.read_bytes()).hexdigest()==h
    patch=tmp/"drake.sql";patch.write_text(sql())
    wrangler("d1","execute","acc-catalog-db","--remote","--config","wrangler.jsonc","--yes","--file",str(patch))
    after=live(tmp,"drake-after.json",BASE+"/catalog/products")
    matched=[p for p in after if matches(p)]
    assert len(matched)==1 and all(matched[0].get(k)==v for k,v in PRODUCT.items())
    assert all(q==next((a for a in after if str(a["id"])==str(q["id"])),None) for q in before)
    size=live(tmp,"drake-size.json",BASE+"/catalog/size-stock?ids="+ID)
    assert size.get("stock",{}).get(ID)==PRODUCT["size_stock"]
    print("PASS: published exactly one Drake product, six units, four verified R2 photos; all prior public rows unchanged")
if __name__=="__main__":
    (publish if sys.argv[1:]==["publish"] else test)()
