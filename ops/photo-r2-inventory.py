import collections
import concurrent.futures
import json
import os
import re
from pathlib import Path
from urllib.parse import urlsplit

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError

BUCKET = "acc-product-images"
PUBLIC = "https://allacontactical-bot.allacontactical.workers.dev/product-images/"
PROM = "images.prom.ua"
KEY = re.compile(r"[a-z0-9][a-z0-9-]{0,78}\.webp\Z")

def client():
    account = os.environ.get("R2_ACCOUNT", "")
    if not re.fullmatch(r"[a-f0-9]{32}", account) or not os.environ.get("AWS_ACCESS_KEY_ID") or not os.environ.get("AWS_SECRET_ACCESS_KEY"):
        raise ValueError("R2 configuration incomplete")
    return boto3.client("s3", endpoint_url=f"https://{account}.r2.cloudflarestorage.com", region_name="auto",
                        config=Config(signature_version="s3v4", max_pool_connections=28, retries={"max_attempts": 4}))

def prom_id(url):
    parsed = urlsplit(url)
    if parsed.scheme != "https" or parsed.netloc != PROM:
        return None
    hit = re.fullmatch(r"/([0-9]+)_[^/]+", parsed.path)
    return hit[1] if hit else None

def inventory(s3):
    objects = {item["Key"]:item for page in s3.get_paginator("list_objects_v2").paginate(Bucket=BUCKET)
               for item in page.get("Contents", []) if item["Size"] > 0}
    def get_metadata(key):
        data = s3.head_object(Bucket=BUCKET, Key=key)
        return {
            "source": data.get("Metadata", {}).get("sourceurl", ""),
            "type": data.get("ContentType", ""),
            "etag": data.get("ETag", ""),
            "sha": data.get("Metadata", {}).get("sha256", ""),
            "size": data["ContentLength"]
        }
    with concurrent.futures.ThreadPoolExecutor(max_workers=20) as pool:
        return dict(zip(objects, pool.map(get_metadata, objects)))

def resolve(source, objects):
    visited = set()
    while source.startswith(PUBLIC):
        key = source[len(PUBLIC):]
        if key in visited:
            return None
        visited.add(key)
        source = objects.get(key, {}).get("source", "")
    return prom_id(source)

def main():
    catalog = json.loads(Path("products.json").read_text())
    references = [u for p in catalog for u in [p.get("image"), *p.get("images", [])] if isinstance(u,str)]
    sources = {u for u in references if urlsplit(u).netloc == PROM}
    linked = {u[len(PUBLIC):] for u in references if u.startswith(PUBLIC)}
    s3 = client()
    objects = inventory(s3)
    by_id = collections.defaultdict(list)
    for key, obj in objects.items():
        if KEY.fullmatch(key) and obj["type"] == "image/webp":
            identifier = resolve(obj["source"], objects)
            if identifier:
                by_id[identifier].append(key)
    matches = {}
    for source in sorted(sources):
        keys = by_id.get(prom_id(source), [])
        if keys:
            ranked = sorted(keys, key=lambda key: (objects[key]["source"] != source, key not in linked,
                                                   -objects[key]["size"], key))
            matches[source] = ranked
    duplicate_groups = collections.Counter((obj["etag"],obj["size"]) for obj in objects.values() if obj["etag"])
    print("PHOTO_SUMMARY",json.dumps({
        "products":len(catalog), "unique_prom":len(sources), "prom_slots":sum(u in sources for u in references),
        "r2_objects":len(objects), "source_metadata":sum(bool(obj["source"]) for obj in objects.values()),
        "r2_prom_ids":len(by_id), "mapped_prom":len(matches), "unmapped_prom":len(sources)-len(matches),
        "byte_identity_candidates":sum(n>1 for n in duplicate_groups.values())
    }),flush=True)
    for source,keys in matches.items():
        print("PHOTO_MAP",json.dumps([source,PUBLIC+keys[0],len(keys)]))
    for source in sorted(sources-matches.keys()):
        print("PHOTO_MISSING",json.dumps(source))
    Path("photo-inventory.json").write_text(json.dumps({"matches":matches, "missing":sorted(sources-matches.keys())}))
if __name__=="__main__":
    try:
        main()
    except ClientError as error:
        raise SystemExit("Cloudflare R2 " + error.operation_name + ": " + error.response["Error"]["Code"]) from None
