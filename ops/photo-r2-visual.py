import collections
import concurrent.futures
import hashlib
import io
import json
import subprocess
from pathlib import Path

import numpy as np
from PIL import Image, ImageOps

from photo_r2_inventory import BUCKET, KEY, PUBLIC, client, prom_id

D = 64
Image.MAX_IMAGE_PIXELS = 45_000_000

def signature(data):
    with Image.open(io.BytesIO(data)) as source:
        if getattr(source, "n_frames", 1) != 1:
            raise ValueError("animated picture")
        pic = ImageOps.exif_transpose(source).convert("RGB")
        ratio = pic.width / pic.height
        small = np.asarray(pic.resize((D, D), Image.Resampling.LANCZOS), dtype=np.int16)
        return ratio, small

def thumbnail(url):
    name = url.split("/")[-1]
    identifier, suffix = name.split("_", 1)
    return "https://images.prom.ua/" + identifier + "_w640_h640_" + suffix

def fetch(url, head=False):
    command = ["curl", "--silent", "--show-error", "--fail", "--max-time", "25",
               "--retry", "2", "--max-filesize", "17000000", "--proto", "=https"]
    if head:
        command.append("--head")
    output = subprocess.run([*command, url], capture_output=True)
    if output.returncode or not output.stdout:
        raise ValueError("HTTPS image unavailable")
    return output.stdout

def r2_fingerprints(s3, protected):
    groups = collections.defaultdict(list)
    objects = {}
    for page in s3.get_paginator("list_objects_v2").paginate(Bucket=BUCKET):
        for item in page.get("Contents", []):
            key = item["Key"]
            if not key.lower().endswith((".webp",".png",".jpg",".jpeg",".gif",".avif")) or not 0 < item["Size"] <= 17000000:
                continue
            objects[key] = item
            groups[(item["ETag"], item["Size"])].append(key)
    representatives = [sorted(keys, key=lambda key: (not KEY.fullmatch(key), key not in protected, key))[0]
                       for keys in groups.values()]
    def one(key):
        try:
            result = s3.get_object(Bucket=BUCKET, Key=key, IfMatch=objects[key]["ETag"])
            with result["Body"] as body:
                data = body.read()
            return key, signature(data), hashlib.sha256(data).hexdigest()
        except Exception:
            return key, None, None
    with concurrent.futures.ThreadPoolExecutor(max_workers=20) as pool:
        results = list(pool.map(one, sorted(representatives)))
    failed = [key for key, sig, _ in results if sig is None]
    good = {key:(sig, sha) for key,sig,sha in results if sig is not None}
    return objects, groups, good, failed

def main():
    s3 = client()
    products = json.loads(Path("products.json").read_text())
    exact = json.loads(Path("ops/photo-r2-exact.json").read_text())
    urls = {url for p in products for url in [p.get("image"), *p.get("images", [])] if isinstance(url,str)}
    linked = {u[len(PUBLIC):] for u in urls if u.startswith(PUBLIC)}
    expected = {u for u in urls if prom_id(u)}
    sources = sorted(expected-exact.keys())
    objects, groups, good, failed = r2_fingerprints(s3, linked)
    keys = list(good)
    ratios = np.array([good[key][0][0] for key in keys])
    samples = np.stack([good[key][0][1] for key in keys])
    coarse = samples.reshape(-1, 16, 4, 16, 4, 3).mean(axis=(2,4)).astype(np.int16)

    def compare(source):
        try:
            thumb_data = fetch(thumbnail(source))
            ratio, grid = signature(thumb_data)
        except Exception:
            return source, {"kind":"thumbnail_unavailable"}
        small = grid.reshape(16,4,16,4,3).mean(axis=(1,3)).astype(np.int16)
        same_aspect = np.flatnonzero(np.abs(np.log(ratio / ratios)) < 0.035)
        scores = np.abs(coarse[same_aspect] - small).mean(axis=(1,2,3))
        chosen = same_aspect[np.argsort(scores)[:12]]
        deltas = np.abs(samples[chosen]-grid)
        detail = deltas.mean(axis=(1,2,3))
        ranking = np.argsort(detail)
        if not len(ranking):
            return source, {"kind":"no_near_match"}
        best = int(ranking[0])
        key = keys[chosen[best]]
        mae = float(detail[best])
        high_error = float((deltas[best]>14).mean())
        linked_key = KEY.fullmatch(key) is not None
        other = float(detail[ranking[1]]) if len(ranking)>1 else 255
        if linked_key and mae <= 2.1 and high_error <= 0.015 and other >= max(2.7, mae*1.6):
            return source, {"kind":"visual", "target":PUBLIC+key, "mae":round(mae,3)}
        return source, {"kind":"review" if mae < 12 else "no_near_match", "mae":round(mae,3)}

    with concurrent.futures.ThreadPoolExecutor(max_workers=14) as pool:
        results = dict(pool.map(compare,sources))
    counts = collections.Counter(x["kind"] for x in results.values())
    from_age = collections.Counter((obj["LastModified"].date().isoformat() for obj in objects.values()))
    print("VISUAL_SUMMARY",json.dumps({"object_count":len(objects),"duplicate_group_count":sum(len(x)>1 for x in groups.values()),
         "r2_fingerprinted":len(good),"r2_unreadable":len(failed), "coverage":len(expected), "exact":len(exact), **counts}),flush=True)
    for url,result in results.items():
        print("VISUAL_RESULT",json.dumps([url,result]))

if __name__ == "__main__":
    main()
