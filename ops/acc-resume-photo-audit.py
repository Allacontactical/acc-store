"""Inspect existing objects and correlate only URLs already in the public catalog."""
import collections
import concurrent.futures
import json
import os
import re
import subprocess
import urllib.parse
from pathlib import Path

WORKER = "https://allacontactical-bot.allacontactical.workers.dev"
PUBLIC = WORKER + "/product-images/"
PROM = "https://images.prom.ua/"
API = "https://api.cloudflare.com/client/v4"
BUCKET = "acc-product-images"

def request(label, url, token="", method="GET"):
    args = ["curl", "--silent", "--show-error", "--max-time", "20", "--proto", "=https",
            "--write-out", "\n%{http_code}|%{content_type}", url]
    if method == "HEAD":
        args.extend(["--head", "--output", "/dev/null"])
    if token:
        args.extend(["--oauth2-bearer", token, "--header", "Accept: application/json"])
    result = subprocess.run(args, capture_output=True)
    raw, _, response = result.stdout.rpartition(b"\n")
    code, _, mime = response.decode().partition("|")
    if result.returncode or code != "200":
        raise ValueError(f"{label}: HTTP {code or 'unavailable'}")
    if method == "GET":
        return raw
    return int(code), mime.split(";")[0].strip().lower(), None

def valid_key(key):
    return bool(re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?\.webp", key))

def probe(url):
    try:
        status, mime, size = request("image", url, method="HEAD")
        return status == 200 and mime == "image/webp" and (size is None or int(size) > 0)
    except ValueError:
        return False

def bucket_list():
    account = os.environ.get("CLOUDFLARE_ACCOUNT_ID", "")
    if not account:
        root = json.loads(request("account", API+"/accounts?per_page=2", os.environ["CLOUDFLARE_API_TOKEN"]))
        if not root.get("success") or len(root["result"]) != 1:
            raise ValueError("Cloudflare account unavailable")
        account = root["result"][0]["id"]
    if not re.fullmatch(r"[a-f0-9]{32}", account, re.I):
        raise ValueError("Invalid account identifier")
    cursor = ""
    seen = set()
    while True:
        params = {"per_page": 1000}
        if cursor:
            params["cursor"] = cursor
        url = f"{API}/accounts/{account}/r2/buckets/{BUCKET}/objects?" + urllib.parse.urlencode(params)
        payload = json.loads(request("R2 object list", url, os.environ["R2_READ_TOKEN"]))
        if not payload.get("success"):
            raise ValueError("R2 object list: response not successful")
        yield from payload["result"]
        info = payload.get("result_info", {})
        if not info.get("is_truncated"):
            break
        cursor = info.get("cursor")
        if not cursor or cursor in seen:
            raise ValueError("R2 object list: incomplete pagination")
        seen.add(cursor)

def imported():
    base = WORKER + "/internal/photo-pipeline"
    token = os.environ.get("ACC_CONTENTS_TOKEN")
    if not token:
        raise ValueError("Import read identity absent")
    data = json.loads(request("import batches", base + "/batches", token))
    batch = next((row for row in data["batches"] if row["source_name"] == "ACC_281_products_no_optics_admin_import.xlsx"
                  and row["total_items"] == row["imported_items"] == 281 and row["status"] == "ready"), None)
    if not batch or not re.fullmatch(r"[a-f0-9]{24}", batch["id"]):
        raise ValueError("Approved 281-item import batch not found")
    data = json.loads(request("approved import items", base + "/items?batch_id=" + batch["id"], token))
    if len(data["items"]) != 281:
        raise ValueError("Approved import snapshot incomplete")
    return {str(x["public_product_id"] or x["product_id"]):json.loads(x["image_urls_json"] or "[]") for x in data["items"]}

def main():
    catalog = json.loads(Path("products.json").read_text())
    prom = {u for row in catalog for u in [row.get("image"), *row.get("images", [])] if u and u.startswith(PROM)}
    expected_r2 = {u for row in catalog for u in [row.get("image"), *row.get("images", [])] if u and u.startswith(PUBLIC)}
    if len(prom) != 1072:
        raise ValueError("Unexpected catalog URL count")
    result = {"catalog_prom_urls":len(prom), "existing_catalog_worker_urls":len(expected_r2)}
    result["scoped_s3_profile_available"] = bool(os.environ.get("ACC_R2_S3_ID") and os.environ.get("ACC_R2_S3_SECRET"))
    targets = collections.defaultdict(set)
    try:
        items = list(bucket_list())
        result["bucket_objects"] = len(items)
        result["bucket_inventory_ok"] = True
        for obj in items:
            meta = {k.casefold():v for k,v in (obj.get("custom_metadata") or {}).items()}
            source = meta.get("sourceurl")
            if source in prom and valid_key(obj["key"]):
                targets[source].add(PUBLIC + obj["key"])
    except (OSError,KeyError,ValueError) as error:
        result.update(bucket_inventory_ok=False,bucket_error=str(error))
    positional = collections.defaultdict(set)
    conflicts = set()
    try:
        manifests = imported()
        result["approved_batch_read_ok"] = True
        for row in catalog:
            old = row.get("images", [])
            new = manifests.get(str(row["id"]), [])
            if not old or len(old) != len(new):
                continue
            if any(a.startswith(PUBLIC) and a != b for a,b in zip(old,new)):
                continue
            for a,b in zip(old,new):
                if a not in prom:
                    continue
                if b.startswith(PUBLIC) and valid_key(b[len(PUBLIC):]):
                    positional[a].add(b)
                else:
                    conflicts.add(a)
    except (OSError,KeyError,ValueError) as error:
        result.update(approved_batch_read_ok=False,import_error=str(error))
    candidates = set(expected_r2)
    candidates.update(u for group in targets.values() for u in group)
    candidates.update(u for group in positional.values() for u in group)
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        available = dict(zip(sorted(candidates),pool.map(probe,sorted(candidates))))
    confirmed = {a:sorted(u for u in group if available[u]) for a,group in targets.items()}
    confirmed = {a:b for a,b in confirmed.items() if b}
    possible = {a:sorted(u for u in group if available[u]) for a,group in positional.items()
                if a not in confirmed and a not in conflicts and len(group)==1}
    possible = {a:b for a,b in possible.items() if b}
    result.update(metadata_verified_sources=len(confirmed), positional_review_sources=len(possible),
                  without_verified_source=len(prom)-len(confirmed),
                  existing_catalog_worker_available=sum(available[u] for u in expected_r2),
                  candidate_worker_available=sum(available.values()),candidate_worker_total=len(available))
    print("INVENTORY " + json.dumps(result,ensure_ascii=False))
    for source, matches in sorted(confirmed.items()):
        print("EXACT_MATCH " + json.dumps([source, matches],ensure_ascii=False))
    out = Path("output")
    out.mkdir()
    (out/"photo-resume.json").write_text(json.dumps({"summary":result,"exact_metadata_matches":confirmed,
        "ordered_import_candidates":possible,"unavailable_catalog_images":sorted(u for u in expected_r2 if not available[u])},
        ensure_ascii=False,indent=2)+"\n",encoding="utf-8")
if __name__=="__main__":
    main()
