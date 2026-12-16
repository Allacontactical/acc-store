"""Publish the approved 16 Dec marketing copy without changing stock or prices."""
import json,sys
from pathlib import Path
IDS=set(["2456156737","2456158037","2456320198","2456331503","2456613002","2456616282","2456618880","2456640554","2456642570","2456647415","2456652299","2456655823","2456665056","2456816837","2456822002","2456823187","2456826097","2456831369","2456844589","2456848220","2456863259","2457731519","2457734352","2457742222","2457753044","2457755053","2457757969","2457760590","2457768213","2457771302","2457774625","2457779666","2457785407","2457796278","2457799893","2457959491","2457968461","2457976790","2457986883","2458001061","2458008716","2458013504","2458021029","2458023786","2458026132","2458029782","2458045713","2458420709","2460937881","2460970722","2460981983","2460984974","2460985653","2460988815","2461003522","2461008649","2461011126","2461041307","2461082888","2462838248","2462894200","2463543586","2463750071","2463757287","2463760901","2463789946","2463811723","2464138487","2464169691","2464199715","2464718827","2467618030","2467631209","2471174133","2475712190","2479190614","2524503068","2527128096","2534035062","2534046239","2534072030","2534082123","2534105199","2534123522","2534156650","2534585200","2534587914","2534598126","2534675011","2534683247","2534749557","2534782940","2535411627","2535425845","2535433581","2535442462","2535452112","2535568786","2537710638","2543035773","2544749385","2547288102","2547459281","2547637038","2548443982","2550894752","2550907585","2553893444","2555089667","2555100183","2555146861","2555154784","2555164341","2594339901","2608875313","2611042060","2616845188","2623306826","2624023875","2658531719","2658555201","2658559833","2663296962","2675277298","2681303424","2686838273","2690613149","2690674296","2691729732","2692711940","2692771403","2696710562","2726028399","2726035530","2800604744","2806562222","2806592121","2806605938","2847482075","2847579764","2854687728","2856823582","2858060368","2865568908","2875446129","2876252996","2885627938","2885646494","2888243567","2893872691","2895979560","2901739399","2936189823","2941689156","2957530195","2972425004","2986563422","2988223686","2994651269","2998515405","3001758340","3024507052","3024524537","3140736394","3140760916","3167890214","3167955294","3169627889","3187324014","3190777513","3191791066","3196078192","3197242923","3197432595","3204302357","3205199215","3211784656","3219649893","3219769886","3220915185","3220944366","3223650416","3225579997","3228020849","3229918553","3231781127","3232063028","3237642118","2457811325","2635581351","3259489794","9000000000000287"])
def read(path):
    rows=json.loads(Path(path).read_text())
    result={str(r["id"]):r for r in rows}
    assert len(result)==len(rows) and len(rows)>=250
    return result
def lit(s):
    assert isinstance(s,str) and "\0" not in s
    return "'"+s.replace("'","''")+"'"
def pair(r): return r["title"],r["description"]
def eligible(o,n,c):
    return c is not None and not c.get("hidden") and c.get("visible") is not False and c.get("price")==o["price"] and c.get("image")==o["image"] and pair(c) in (pair(o),pair(n)) and (c.get("quantity") in (None,"") or int(c["quantity"])>0) and str(c.get("availability_status","")).lower() not in ("out_of_stock","sold","hidden","unavailable")
def statement(k,o,n):
    return f"""UPDATE catalog_products SET product_json=json_set(product_json,'$.title',{lit(n['title'])},'$.description',{lit(n['description'])}), revision=revision+1
WHERE id={lit(k)} AND json_extract(product_json,'$.title')={lit(o['title'])} AND json_extract(product_json,'$.description')={lit(o['description'])}
AND json_extract(product_json,'$.price')={o['price']} AND json_extract(product_json,'$.image')={lit(o['image'])}
AND COALESCE(json_extract(product_json,'$.hidden'),0)=0 AND COALESCE(json_extract(product_json,'$.visible'),1)<>0
AND (json_extract(product_json,'$.quantity') IS NULL OR json_extract(product_json,'$.quantity')='' OR CAST(json_extract(product_json,'$.quantity') AS INTEGER)>0)
AND lower(COALESCE(json_extract(product_json,'$.availability_status'),'')) NOT IN ('out_of_stock','sold','hidden','unavailable');"""
def prepare(before,after,public):
    assert before.keys()==after.keys()
    assert {k for k in before if before[k]!=after[k]}==IDS
    valid=[]; skipped=[]; sql=[]
    for k in sorted(IDS):
        o,n=before[k],after[k]
        assert {**o,"title":n["title"],"description":n["description"]}==n
        assert "tekari" not in o["title"].lower()
        assert int(o["price"])==o["price"] and o["price"]>0
        assert "prom.ua" not in n["description"].lower() and "грн" not in n["description"].lower()
        c=public.get(k)
        if not eligible(o,n,c):
            skipped.append(k);continue
        valid.append(k)
        if pair(c)!=pair(n):
            q=statement(k,o,n); assert len(q.encode())<95000
            sql.append(q)
    return valid,skipped,sql
def main():
    before,after,public,manifest,mode=sys.argv[1:]
    b,a,c=read(before),read(after),read(public)
    if mode=="verify":
        m=json.loads(Path(manifest).read_text())
        wrong=[k for k in m["valid"] if k not in c or pair(c[k])!=pair(a[k]) or c[k]["price"]!=b[k]["price"] or c[k]["image"]!=b[k]["image"]]
        print("Verified:",len(m["valid"])-len(wrong),"Skipped:",m["skipped"],"Unverified:",wrong)
        assert not wrong
    else:
        valid,skipped,sql=prepare(b,a,c)
        assert valid
        Path(manifest).write_text(json.dumps({"valid":valid,"skipped":skipped}))
        Path(mode).write_text("\n".join(sql))
        print("Eligible:",len(valid),"Skipped:",skipped,"Pending:",len(sql))
if __name__=="__main__": main()
