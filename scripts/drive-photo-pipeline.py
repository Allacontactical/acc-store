#!/usr/bin/env python3
"""Stage reviewed Drive images and, with separate approval, verify their R2 URLs."""
import argparse
import hashlib
import io
import json
import os
import re
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request
from pathlib import Path

from PIL import Image, ImageOps

BUCKET = "acc-product-images"
PUBLIC = "https://allacontactical-bot.allacontactical.workers.dev/product-images/"
R2 = re.compile(r"https://[0-9a-f]{32}\.r2\.cloudflarestorage\.com")
DRIVE_ID = re.compile(r"[\w-]{10,128}", re.ASCII)
KEY = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?\.webp")
MIME = {"JPEG": "image/jpeg", "PNG": "image/png", "WEBP": "image/webp"}
PRODUCT_FIELDS = ("category", "brand", "model", "sku", "color", "camouflage", "size", "reviewed_by", "evidence")
LIMIT = 32 * 1024 * 1024
Image.MAX_IMAGE_PIXELS = 30_000_000


class NoRedirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


HTTP = urllib.request.build_opener(NoRedirects())


def sha(data):
    return hashlib.sha256(data).hexdigest()


def read_json(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def write_json(path, obj):
    with Path(path).open("x", encoding="utf-8") as output:
        json.dump(obj, output, ensure_ascii=False, indent=2)
        output.write("\n")


def get_image(url, mime=None):
    with HTTP.open(urllib.request.Request(url, headers={"Accept-Encoding": "identity"}), timeout=40) as reply:
        if reply.status != 200 or reply.headers.get("Content-Encoding", "identity") != "identity":
            raise ValueError("Unexpected image response")
        if mime and reply.headers.get_content_type() != mime:
            raise ValueError("Unexpected response MIME type")
        data = reply.read(LIMIT + 1)
    if not 0 < len(data) <= LIMIT:
        raise ValueError("Image byte limit exceeded")
    return data


def inspect(data, allowed):
    if not 0 < len(data) <= LIMIT:
        raise ValueError("Image byte limit exceeded")
    with Image.open(io.BytesIO(data), formats=allowed) as source:
        if source.width * source.height > Image.MAX_IMAGE_PIXELS or getattr(source, "n_frames", 1) != 1:
            raise ValueError("Image exceeds pixel limit or is animated")
        image = ImageOps.exif_transpose(source)
        profile = image.info.get("icc_profile")
        if image.mode not in {"L", "LA", "P", "RGB", "RGBA"} or (profile and image.mode not in {"RGB", "RGBA"}):
            raise ValueError("Color space requires manual review")
        mode = "RGBA" if "A" in image.getbands() or "transparency" in image.info else "RGB"
        return source.format, image.convert(mode), profile


def webp(data, mime):
    source_format, image, profile = inspect(data, list(MIME))
    if MIME[source_format] != mime:
        raise ValueError("Original MIME does not match decoded data")
    if source_format == "WEBP":
        with Image.open(io.BytesIO(data)) as original:
            if original.getexif().get(274, 1) == 1 and not original.getexif() and not original.info.get("xmp"):
                return data, image.size
    out = io.BytesIO()
    image.save(out, "WEBP", lossless=True, quality=80, method=3, exact=True, icc_profile=profile)
    body = out.getvalue()
    _, decoded, result_profile = inspect(body, ["WEBP"])
    if (decoded.size, decoded.tobytes(), result_profile) != (image.size, image.tobytes(), profile):
        raise ValueError("WebP round trip changed display pixels or color profile")
    return body, image.size


def validate_plan(plan, catalog):
    catalog_ids = {str(row["id"]) for row in catalog}
    catalog_sha = sha(json.dumps(catalog, ensure_ascii=False, separators=(",", ":")).encode())
    if plan["catalog_sha256"] != catalog_sha:
        raise ValueError("Approval belongs to a different catalog snapshot")
    if not plan["items"]:
        raise ValueError("No approved image sets")
    seen = set()
    for item in plan["items"]:
        product_id = item["product_id"]
        if product_id in seen or (product_id not in catalog_ids and not re.fullmatch(r"draft:[a-z0-9-]{1,80}", product_id)):
            raise ValueError("Product ID is unknown, invalid or repeated")
        seen.add(product_id)
        if not all(isinstance(item.get(field), str) and item[field].strip() for field in PRODUCT_FIELDS):
            raise ValueError("Product/variant and review evidence are required")
        if not 1 <= len(item["photos"]) <= 30 or not any(row["role"] == "original" for row in item["photos"]):
            raise ValueError("At least one original is required")
        if len({row["drive_file_id"] for row in item["photos"]}) != len(item["photos"]):
            raise ValueError("Repeated view in one gallery")
        for photo in item["photos"]:
            if (not DRIVE_ID.fullmatch(photo["drive_file_id"]) or photo["mime"] not in MIME.values()
                    or not re.fullmatch(r"[a-f0-9]{64}", photo["source_sha256"])
                    or type(photo["size"]) is not int or not 0 < photo["size"] <= LIMIT
                    or photo["role"] not in {"original", "marketing"}
                    or photo["role"] == "marketing" and photo.get("marketing_approved") is not True):
                raise ValueError("Image requires valid Drive ID, MIME, byte count, SHA-256 and role approval")
        if len({row["source_sha256"] for row in item["photos"]}) != len(item["photos"]):
            raise ValueError("Repeated original bytes in a single gallery")
    return catalog_sha


def read_original(photo, source_dir):
    file_id = photo["drive_file_id"]
    if source_dir:
        with (source_dir / file_id).open("rb") as stream:
            data = stream.read(LIMIT + 1)
    else:
        token = os.environ.get("ACC_DRIVE_READ_TOKEN")
        if not token:
            raise ValueError("Configure a read-only Drive identity or use the private local export")
        request = urllib.request.Request(f"https://www.googleapis.com/drive/v3/files/{file_id}?alt=media&supportsAllDrives=true",
                                         headers={"Authorization": f"Bearer {token}", "Accept-Encoding": "identity"})
        with HTTP.open(request, timeout=60) as response:
            if response.status != 200 or response.headers.get_content_type() != photo["mime"]:
                raise ValueError("Drive response MIME or status does not match approval")
            data = response.read(LIMIT + 1)
    if len(data) != photo["size"] or sha(data) != photo["source_sha256"]:
        raise ValueError(f"Drive bytes changed after review: {file_id}")
    return data


def stage(args):
    plan = read_json(args.plan)
    fingerprint = validate_plan(plan, read_json(args.catalog))
    args.output.mkdir(mode=0o700)
    for name in ("originals", "webp"):
        (args.output / name).mkdir(mode=0o700)
    originals, rows = {}, []
    for item in plan["items"]:
        gallery = set()
        for position, photo in enumerate(item["photos"], 1):
            original_hash = photo["source_sha256"]
            file_id = photo["drive_file_id"]
            if file_id not in originals:
                data = read_original(photo, args.source_dir)
                encoded, dimensions = webp(data, photo["mime"])
                body_hash = sha(encoded)
                (args.output / "originals" / original_hash).write_bytes(data)
                (args.output / "webp" / (body_hash + ".webp")).write_bytes(encoded)
                originals[file_id] = (original_hash, photo["mime"], len(data), body_hash, len(encoded), dimensions)
            saved_hash, mime, original_size, body_hash, body_size, dimensions = originals[file_id]
            if (saved_hash, mime, original_size) != (original_hash, photo["mime"], photo["size"]):
                raise ValueError(f"Conflicting approval metadata for {file_id}")
            if body_hash in gallery:
                raise ValueError("Repeated WebP content in a single gallery")
            gallery.add(body_hash)
            key = f"sha256-{body_hash}.webp"
            rows.append({"drive_file_id": file_id, "source_sha256": original_hash,
                         "product_id": item["product_id"], "role": photo["role"], "position": position,
                         "r2_key": key, "url": PUBLIC + key, "webp_sha256": body_hash, "size": body_size,
                         "width": dimensions[0], "height": dimensions[1], "state": "staged"})
    products = [{key: item[key] for key in ("product_id", *PRODUCT_FIELDS)} for item in plan["items"]]
    write_json(args.output / "registry.json", {"catalog_sha256": fingerprint, "products": products, "images": rows})
    print(f"Staged {len(rows)} references, {len(set(row['r2_key'] for row in rows))} distinct WebP objects. No objects written to R2.")


class S3:
    def __init__(self, endpoint, profile, *, read_only=False):
        if not R2.fullmatch(endpoint):
            raise ValueError("Expected the account R2 S3 endpoint")
        self.read_only = read_only
        self.command = ["aws", "--profile", profile, "--region", "auto", "--endpoint-url", endpoint,
                        "--output", "json", "--no-cli-pager", "s3api"]

    def call(self, verb, *parameters):
        if verb not in {"list-objects-v2", "get-object"} and (self.read_only or verb != "put-object"):
            raise ValueError("R2 operation is unavailable for this command")
        result = subprocess.run([*self.command, verb, "--bucket", BUCKET, *parameters],
                                capture_output=True, text=True, timeout=120)
        if result.returncode:
            if verb == "put-object" and "(PreconditionFailed)" in result.stderr:
                return None
            raise ValueError(f"R2 {verb} failed; verify endpoint, AWS CLI and profile permissions")
        return json.loads(result.stdout or "{}")

    def read(self, key, etag=None):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "media"
            match = ["--if-match", etag] if etag else []
            metadata = self.call("get-object", "--key", key, *match, str(path))
            with path.open("rb") as stream:
                return stream.read(LIMIT + 1), metadata.get("ContentType")


def index_store(store):
    objects = store.call("list-objects-v2").get("Contents", [])
    result = {}
    # Compare valid, publishable WebP objects including older human-readable keys.
    for row in sorted(objects, key=lambda obj: obj["Key"]):
        key = row["Key"]
        if not KEY.fullmatch(key):
            continue
        if not 0 < row["Size"] <= LIMIT:
            raise ValueError(f"Cannot verify size of existing object {key}")
        body, mime = store.read(key, row["ETag"])
        if len(body) != row["Size"]:
            raise ValueError(f"Inconsistent existing object {key}")
        if mime == "image/webp":
            result.setdefault(sha(body), key)
    return result


def staged_webp(directory, digest, size):
    path = directory / "webp" / (digest + ".webp")
    with path.open("rb") as stream:
        body = stream.read(LIMIT + 1)
    if len(body) != size or sha(body) != digest:
        raise ValueError("Staged WebP SHA-256 or size changed")
    return path, body


def staged_registry(directory):
    registry = read_json(directory / "registry.json")
    sizes = {}
    for row in registry["images"]:
        digest, size = row["webp_sha256"], row["size"]
        if not re.fullmatch(r"[a-f0-9]{64}", digest) or sizes.get(digest, size) != size:
            raise ValueError("Invalid staged SHA-256 or inconsistent byte count")
        if digest not in sizes:
            _, body = staged_webp(directory, digest, size)
            inspect(body, ["WEBP"])
            sizes[digest] = size
    if not sizes:
        raise ValueError("Staged registry has no photos")
    return registry, sizes


def index_admin_export(path, fetch=get_image):
    urls = set(path.read_text(encoding="utf-8-sig").split())
    if not urls or any(not url.startswith(PUBLIC) or not KEY.fullmatch(url[len(PUBLIC):]) for url in urls):
        raise ValueError("Use a list of stable ACC photo URLs without query strings or fragments")
    index = {}
    for url in sorted(urls):
        body = fetch(url, "image/webp")
        inspect(body, ["WEBP"])
        index.setdefault(sha(body), url[len(PUBLIC):])
    return index


def plan_r2(directory, output, *, store=None, admin_urls=None, fetch=get_image):
    if output.exists():
        raise ValueError("Transfer plan already exists")
    if (store is None) == (admin_urls is None):
        raise ValueError("Select either the R2 inventory or the admin URL export")
    registry, sizes = staged_registry(directory)
    index = index_store(store) if store is not None else index_admin_export(admin_urls, fetch)
    pending = sizes.keys() - index.keys()
    summary = {"unique_staged_objects": len(sizes), "exact_matches": len(sizes) - len(pending),
               "distinct_existing_hashes": len(index)}
    scope = "r2_inventory" if store is not None else "admin_export_only"
    if store is not None:
        summary.update(new_objects=len(pending), new_bytes=sum(sizes[digest] for digest in pending))
        missing_status = "new_object_candidate"
    else:
        summary.update(not_matched_in_export=len(pending))
        missing_status = "unverified_outside_export"
    for row in registry["images"]:
        key = index.get(row["webp_sha256"])
        row.update(r2_key=key, url=PUBLIC + key if key else None,
                   state="exact_match" if key else missing_status)
    registry.update(scope=scope, summary=summary)
    write_json(output, registry)
    print(json.dumps(summary))


def verify_and_store(directory, output, store, fetch=get_image):
    if output.exists():
        raise ValueError("Verified registry already exists")
    registry, _ = staged_registry(directory)
    index = index_store(store)
    verified = {}
    for row in registry["images"]:
        digest = row["webp_sha256"]
        if digest not in verified:
            path, body = staged_webp(directory, digest, row["size"])
            key = index.get(digest, "sha256-" + digest + ".webp")
            if digest not in index:
                store.call("put-object", "--key", key, "--body", str(path), "--if-none-match", "*",
                           "--content-type", "image/webp", "--cache-control", "public, max-age=31536000, immutable")
                restored, mime = store.read(key)
                if restored != body or mime != "image/webp":
                    raise ValueError("Object in storage has unexpected bytes or MIME")
            if fetch(PUBLIC + key, "image/webp") != body:
                raise ValueError("Public Worker did not return the expected WebP")
            verified[digest] = key
        row.update(r2_key=verified[digest], url=PUBLIC + verified[digest], state="verified")
    write_json(output, registry)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    prepare = sub.add_parser("stage")
    for name in ("catalog", "plan", "output"):
        prepare.add_argument(name, type=Path)
    prepare.add_argument("--source-dir", type=Path)
    compare = sub.add_parser("plan-r2", help="Compare staged bytes with R2 without writing any objects")
    compare.add_argument("staged", type=Path)
    compare.add_argument("output", type=Path)
    source = compare.add_mutually_exclusive_group(required=True)
    source.add_argument("--endpoint")
    source.add_argument("--admin-urls", type=Path)
    compare.add_argument("--profile")
    commit = sub.add_parser("store-approved")
    commit.add_argument("staged", type=Path)
    commit.add_argument("output", type=Path)
    commit.add_argument("--endpoint", required=True)
    commit.add_argument("--profile", required=True)
    commit.add_argument("--approve-r2-write", action="store_true", required=True)
    args = parser.parse_args()
    if args.command == "plan-r2" and bool(args.endpoint) != bool(args.profile):
        parser.error("Use --endpoint and --profile together for the read-only R2 inventory")
    try:
        if args.command == "stage":
            stage(args)
        elif args.command == "plan-r2":
            store = S3(args.endpoint, args.profile, read_only=True) if args.endpoint else None
            plan_r2(args.staged, args.output, store=store, admin_urls=args.admin_urls)
        else:
            verify_and_store(args.staged, args.output, S3(args.endpoint, args.profile))
    except urllib.error.HTTPError as error:
        print(f"Drive or Worker HTTPS request returned {error.code}", file=sys.stderr)
        return 1
    except (OSError, ValueError, KeyError, SyntaxError, Image.DecompressionBombError, subprocess.TimeoutExpired) as error:
        print(error, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
