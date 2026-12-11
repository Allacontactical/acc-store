import base64
import collections
import csv
import gzip
import hashlib
import io
import json
import os
import re
import subprocess
from pathlib import Path
from urllib.parse import urlencode

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from photo_r2_inventory import BUCKET, PUBLIC, client

def d1_import_keys():
    account = os.environ["R2_ACCOUNT"]
    url = f"https://api.cloudflare.com/client/v4/accounts/{account}/d1/database/506eb009-1462-4ff6-a781-1404e9aecf59/query"
    sql = """SELECT DISTINCT value AS url
             FROM import_items,
               json_each(CASE WHEN json_valid(image_urls_json) THEN image_urls_json ELSE '[]' END)
             WHERE type='text' AND value LIKE ? LIMIT 20001"""
    data = subprocess.run(["curl","-fsS","--max-time","30","--oauth2-bearer",os.environ["CLOUDFLARE_API_TOKEN"],
                           "-H","Content-Type: application/json","--data-binary","@-",url],
                          input=json.dumps({"sql":sql,"params":[PUBLIC+"%"]}),text=True,capture_output=True)
    if data.returncode:
        return None
    reply = json.loads(data.stdout)
    records = reply["result"][0]["results"] if reply.get("success") else []
    if not reply.get("success") or len(records)>=20001:
        return None
    return {record["url"][len(PUBLIC):] for record in records if record["url"].startswith(PUBLIC)}

def worker_import_keys():
    host = PUBLIC.split("/product-images/",1)[0]
    route = host + "/internal/photo-pipeline/"
    token = os.environ.get("ACC_CONTENTS_TOKEN")
    if not token:
        return None
    def fetch(path):
        request = subprocess.run(["curl","-fsS","--max-time","20","--oauth2-bearer",token,route+path],
                                 capture_output=True,text=True)
        return json.loads(request.stdout) if not request.returncode else None
    payload = fetch("batches")
    if not payload:
        return None
    keys = set()
    batches = payload["batches"]
    complete = len(batches) < 30
    for batch in batches:
        if not re.fullmatch(r"[a-f0-9]{24}",batch["id"]):
            complete = False
            continue
        result = fetch("items?"+urlencode({"batch_id":batch["id"]}))
        if not result:
            complete = False
            continue
        rows = result.get("items",[])
        if len(rows) >= 400:
            complete = False
        for row in rows:
            try:
                images = json.loads(row["image_urls_json"] or "[]")
            except (KeyError,TypeError,ValueError):
                complete = False
                continue
            keys.update(u[len(PUBLIC):] for u in images if isinstance(u,str) and u.startswith(PUBLIC))
    return keys,complete,len(batches)


def main():
    s3 = client()
    current = json.loads(Path("products.json").read_text())
    plan = json.loads(Path("ops/photo-r2-cleanup-plan.json").read_text())
    old = {url[len(PUBLIC):] for row in current for url in [row.get("image"),*row.get("images",[])]
           if isinstance(url,str) and url.startswith(PUBLIC)}
    new = old | {url[len(PUBLIC):] for url in plan.values()}
    archive_hashes = set(json.loads(Path("ops/photo-registry-d1-protected.json").read_text()))
    live = d1_import_keys()
    source = "direct_D1" if live is not None else "backup_only"
    if live is None:
        fallback = worker_import_keys()
        if fallback is not None:
            live, exact, count = fallback
            source = ("Worker_all_" if exact else "Worker_recent_") + str(count) + "_batches"
    protected = new | (live or set())
    buckets = collections.defaultdict(list)
    count = 0
    for page in s3.get_paginator("list_objects_v2").paginate(Bucket=BUCKET):
        for obj in page.get("Contents",[]):
            count += 1
            if re.fullmatch(r'"[a-f0-9]{32}"',obj["ETag"]) and obj["Size"] > 0:
                buckets[(obj["ETag"],obj["Size"])].append(obj)
    text = io.StringIO()
    writer = csv.writer(text)
    writer.writerow(["object_key","proposed_retained_peer","size_bytes","etag_md5","last_modified","classification"])
    totals = collections.Counter()
    for (etag,size),group in sorted(buckets.items()):
        if len(group)<2:
            continue
        def saved(obj):
            key=obj["Key"]
            return key in protected or hashlib.sha256(key.encode()).hexdigest() in archive_hashes
        groupsorted = sorted(group,key=lambda obj:(obj["Key"] not in new,not saved(obj),obj["Key"]))
        keeper = groupsorted[0]["Key"]
        for obj in groupsorted[1:]:
            status = "referenced_keep" if saved(obj) else "duplicate_candidate_review_external_references"
            writer.writerow([obj["Key"],keeper,size,etag.strip('"'),obj["LastModified"].isoformat(),status])
            totals[status]+=1
    public = serialization.load_pem_public_key(Path("ops/photo-cleanup-public.pem").read_bytes())
    key = AESGCM.generate_key(bit_length=256)
    nonce = os.urandom(12)
    encrypted_key = public.encrypt(key,padding.OAEP(mgf=padding.MGF1(algorithm=hashes.SHA256()),algorithm=hashes.SHA256(),label=None))
    encoded = base64.b64encode(encrypted_key+nonce+AESGCM(key).encrypt(nonce,gzip.compress(text.getvalue().encode("utf-8-sig")),b"ACC R2 registry")).decode()
    print("CLEANUP_SUMMARY",json.dumps({"r2_objects":count,"source_d1_live":source,
          "live_d1_references":len(live or []),"proposed_catalog_r2_keys":len(new),**totals}),flush=True)
    for ix in range(0,len(encoded),3000):
        print("CLEANUP_SEALED",encoded[ix:ix+3000])

if __name__=="__main__":
    main()
