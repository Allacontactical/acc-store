import collections
import concurrent.futures
import hashlib
import json
import subprocess
import sys
import time
from pathlib import Path
from urllib.parse import urlsplit

PUBLIC = "https://allacontactical-bot.allacontactical.workers.dev/product-images/"
URL = "https://allacontactical.com.ua/products.json"

def refs(products):
    return {u for p in products for u in [p.get("image"),*p.get("images",[])] if isinstance(u,str)}

def prom(url):
    return (urlsplit(url).hostname or "").endswith(".prom.ua")

def probe(url):
    result = subprocess.run(["curl","-sS","--head","--max-time","12","--retry","2","-o","/dev/null",
                             "-w","%{http_code}|%{content_type}","--proto","=https",url],capture_output=True,text=True)
    if result.returncode:
        return "error"
    return result.stdout

def preview():
    original = json.loads(Path("products.json").read_text())
    plan = json.loads(Path("ops/photo-r2-cleanup-plan.json").read_text())
    urls = refs(original)
    assert {u for u in urls if prom(u)} == set(plan)
    assert set(plan.values()) and all(url.startswith(PUBLIC) for url in plan.values())
    urls = {plan.get(u,u) for u in urls}
    with concurrent.futures.ThreadPoolExecutor(max_workers=18) as pool:
        status = dict(zip(sorted(urls),pool.map(probe,sorted(urls))))
    print("STOREFRONT_IMAGE_CHECK",json.dumps(collections.Counter(status.values())),flush=True)
    assert all(value.startswith("200|image/") and (not u.startswith(PUBLIC) or value=="200|image/webp")
               for u,value in status.items())
    assert not any(prom(u) for u in status)

def live():
    expected = Path("ops/acc-zero-prom-catalog.sha256").read_text().strip()
    for _ in range(105):
        fetched = subprocess.run(["curl","-fsS","--max-time","15","-H","Cache-Control: no-cache",URL],capture_output=True)
        http = hashlib.sha256(fetched.stdout).hexdigest()
        if not fetched.returncode and http == expected:
            data = json.loads(fetched.stdout)
            assert len(data)==276
            assert "prom.ua" not in fetched.stdout.decode().lower()
            print("LIVE_ZERO_PROM",json.dumps({"url":URL,"sha256":http,"products":len(data),"unique_images":len(refs(data)),"prom":0}),flush=True)
            return
        time.sleep(8)
    raise SystemExit("Live catalog did not reach the verified SHA-256")

if __name__=="__main__":
    (preview if sys.argv[1]=="preview" else live)()
