import base64
import collections
import concurrent.futures
import hashlib
import importlib.util
import io
import json
import subprocess
from pathlib import Path
from urllib.parse import urlsplit

import numpy as np
from botocore.exceptions import ClientError
from PIL import Image, ImageOps

from photo_r2_inventory import BUCKET, KEY, PUBLIC, client

spec = importlib.util.spec_from_file_location("visual", Path(__file__).with_name("photo-r2-visual.py"))
visual = importlib.util.module_from_spec(spec)
spec.loader.exec_module(visual)
HELD_DRIVE_ID = "7261805536"

def square(data, width):
    with Image.open(io.BytesIO(data)) as image:
        if getattr(image, "n_frames", 1) != 1:
            raise ValueError("Unexpected animated image")
        image = ImageOps.exif_transpose(image).convert("RGB")
        return np.asarray(image.resize((width, width), Image.Resampling.LANCZOS), dtype=np.int16)

def data_from_r2(s3, key):
    with s3.get_object(Bucket=BUCKET, Key=key)["Body"] as body:
        return body.read()

def main():
    unresolved = json.loads(Path("ops/photo-r2-unresolved.json").read_text())
    plan = json.loads(Path("ops/photo-r2-existing-plan.json").read_text())
    products = json.loads(Path("products.json").read_text())
    old_refs = {u for p in products for u in [p.get("image"), *p.get("images", [])] if isinstance(u,str)}
    old_keys = {u[len(PUBLIC):] for u in old_refs if u.startswith(PUBLIC)}
    s3 = client()
    objects, groups, good, failed = visual.r2_fingerprints(s3, old_keys)
    if failed or len(objects) < 4648:
        raise SystemExit("Incomplete R2 comparison. No writes performed.")
    object_hash = {sha:key for key,(_,sha) in good.items()}
    keys = list(good)
    ratios = np.array([good[key][0][0] for key in keys])
    samples = np.stack([good[key][0][1] for key in keys])
    staged = {}
    drive_preview = None
    for source, expected in unresolved.items():
        thumb = visual.fetch(visual.thumbnail(source))
        ratio, grid = visual.signature(thumb)
        nearest = np.abs(samples-grid).mean(axis=(1,2,3))
        order = np.argsort(nearest)[:12]
        if expected["kind"] == "review":
            large = square(thumb, 192)
            matches = []
            for i in order:
                if nearest[i] > 5 or abs(np.log(ratio/ratios[i])) > 0.035 or not KEY.fullmatch(keys[i]):
                    continue
                target = keys[i]
                body = data_from_r2(s3, target)
                test = square(body, 192)
                delta = np.abs(test-large)
                if delta.mean() < 1.55 and (delta>13).mean() < 0.014:
                    with Image.open(io.BytesIO(body)) as decoded:
                        pixels = decoded.width * decoded.height
                    matches.append((target,test,pixels,float(delta.mean())))
            if not matches:
                raise SystemExit("High-resolution verification failed for " + source)
            # When several encodings pass, require that those stored copies also match one another.
            reference = matches[0][1]
            if any(np.abs(candidate-reference).mean() > 1.7 for _,candidate,_,_ in matches):
                raise SystemExit("Conflicting visual matches: " + source)
            target, _, pixels, error = min(matches,key=lambda hit: (hit[0] not in old_keys,-hit[2],hit[3],hit[0]))
            plan[source] = PUBLIC + target
            print("FINAL_MATCH",json.dumps([source,plan[source],"verified_192px",len(matches),round(error,3)]),flush=True)
            continue

        if nearest[order[0]] <= 12:
            raise SystemExit("Existing R2 candidate requires review for " + source)
        if source.split("/")[-1].startswith(HELD_DRIVE_ID+"_"):
            with Image.open(io.BytesIO(thumb)) as image:
                view = ImageOps.exif_transpose(image).convert("RGB")
                view.thumbnail((260,260),Image.Resampling.LANCZOS)
                preview = io.BytesIO()
                view.save(preview, "JPEG", quality=82)
                drive_preview = base64.b64encode(preview.getvalue()).decode()
            print("DRIVE_HELD",json.dumps(source),flush=True)
            continue

        original = visual.fetch(source)
        image_signature = square(thumb,192)
        original_signature = square(original,192)
        if np.abs(image_signature-original_signature).mean() > 2.8:
            raise SystemExit("The original differs from its verified thumbnail: " + source)
        with Image.open(io.BytesIO(original)) as image:
            if image.format not in {"JPEG","WEBP","PNG"}:
                raise SystemExit("Unexpected original image format")
            pic = ImageOps.exif_transpose(image).convert("RGB")
            output = io.BytesIO()
            pic.save(output, "WEBP", lossless=True, method=4, icc_profile=image.info.get("icc_profile"))
            encoded = output.getvalue()
            if len(encoded) > 8 * 1024 * 1024 or not np.array_equal(square(encoded,192),original_signature):
                raise SystemExit("Lossless image preparation failed")
        sha = hashlib.sha256(encoded).hexdigest()
        if sha in object_hash and KEY.fullmatch(object_hash[sha]):
            plan[source] = PUBLIC + object_hash[sha]
            print("FINAL_MATCH",json.dumps([source,plan[source],"identical_sha256"]),flush=True)
            continue
        for _, old_data, old_source in staged.values():
            if old_data != encoded and np.abs(square(old_data,192)-original_signature).mean() < 2.8:
                raise SystemExit("A proposed upload overlaps another original: " + old_source)
        key = "sha256-" + sha + ".webp"
        staged.setdefault(key,(sha,encoded,source))
        plan[source] = PUBLIC + key

    # All candidate images and the storage snapshot are checked before the first write.
    for key,(sha, body, source) in staged.items():
        try:
            s3.put_object(Bucket=BUCKET, Key=key, Body=body, ContentType="image/webp",
                          CacheControl="public, max-age=31536000, immutable", IfNoneMatch="*",
                          Metadata={"sourceurl":source,"sha256":sha})
            result = "uploaded"
        except ClientError as error:
            if error.response["ResponseMetadata"]["HTTPStatusCode"] != 412:
                raise
            result = "preexisting"
        assert hashlib.sha256(data_from_r2(s3,key)).hexdigest() == sha
        print("FINAL_MATCH",json.dumps([source,PUBLIC+key,result]),flush=True)
    if drive_preview:
        for i in range(0,len(drive_preview),3000):
            print("DRIVE_THUMB",drive_preview[i:i+3000])
    references = {plan.get(item,item) for item in old_refs if item in plan or not urlsplit(item).hostname.endswith("prom.ua")}
    def probe(url):
        headers = visual.fetch(url,head=True).lower()
        return b" 200 " in headers and (b"content-type: image/webp" in headers if url.startswith(PUBLIC) else b"content-type: image/" in headers)
    with concurrent.futures.ThreadPoolExecutor(max_workers=16) as pool:
        availability = dict(zip(sorted(references), pool.map(probe,sorted(references))))
    print("FINAL_SUMMARY",json.dumps({"plan":len(plan), "stored_before":len(objects), "uploads_in_plan":len(staged),
          "destination_urls":len(references), "reachable_urls":sum(availability.values()),
          "unavailable_public":[u for u,ok in availability.items() if not ok]}),flush=True)
    if not all(availability.values()):
        raise SystemExit("Some intended catalog images are unavailable publicly")
if __name__=="__main__":
    try:
        main()
    except ClientError as error:
        raise SystemExit("Cloudflare R2 " + error.operation_name + ": " + error.response["Error"]["Code"]) from None
