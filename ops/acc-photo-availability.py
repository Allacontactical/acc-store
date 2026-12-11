"""Read-only HTTPS checks. Never download product photo bodies."""
import collections
import concurrent.futures
import json
import subprocess
from pathlib import Path
from urllib.parse import urlsplit

def probe(url):
    run = subprocess.run(["curl","--silent","--show-error","--head","--max-time","15",
                          "--retry","1","--output","/dev/null","--write-out","%{http_code}|%{content_type}",
                          "--proto","=https",url],capture_output=True,text=True)
    status, _, mime = run.stdout.partition("|")
    return status, mime.split(";", 1)[0].lower()

catalog = json.loads(Path("products.json").read_text())
history = json.loads(Path("ops/acc-photo-history-public.json").read_text())
urls = {u for p in catalog for u in [p.get("image"), *p.get("images", [])] if u}
urls.update(u for group in history.values() for u in group)
with concurrent.futures.ThreadPoolExecutor(max_workers=12) as pool:
    status = dict(zip(sorted(urls), pool.map(probe, sorted(urls))))
tallies = collections.defaultdict(collections.Counter)
for url,(code,mime) in status.items():
    tallies[urlsplit(url).hostname][code+"|"+mime] += 1
print("AVAILABILITY "+json.dumps(tallies,sort_keys=True))
verified = {a:[b for b in group if status[b]==("200","image/webp")] for a,group in history.items()}
print("HISTORICAL_LINK_CHECKS "+json.dumps({b:status[b] for group in history.values() for b in group}))
print("VERIFIED_MATCHES "+json.dumps({a:group for a,group in verified.items() if group}))
