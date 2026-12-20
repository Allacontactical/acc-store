#!/usr/bin/env python3
"""Upload owner-approved marketing media; credentials only via secure env."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import sys
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import Request, HTTPRedirectHandler, build_opener
from datetime import datetime, timezone, timedelta

ORIGIN = "https://allacontactical-bot.allacontactical.workers.dev"
UPLOAD = ORIGIN + "/internal/marketing-media/upload"
APPROVAL = ORIGIN + "/internal/marketing-media/approve"
MIB = 1024 * 1024
TYPES = {
    ".mp4": ("video/mp4", ".mp4", 16 * MIB),
    ".png": ("image/png", ".png", 8 * MIB),
    ".jpeg": ("image/jpeg", ".jpg", 8 * MIB),
    ".jpg": ("image/jpeg", ".jpg", 8 * MIB),
    ".webp": ("image/webp", ".webp", 8 * MIB),
}

class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None

def fetch_json(opener, request, timeout):
    with opener.open(request, timeout=timeout) as response:
        data = response.read(16385)
    if len(data) > 16384:
        raise ValueError("Oversized API response.")
    return json.loads(data)

def scoped_grant(opener, args, checksum, size, mime):
    grant = os.environ.get("ACC_MARKETING_UPLOAD_GRANT", "")
    if not grant:
        key = os.environ.get("ACC_MARKETING_UPLOAD_KEY", "")
        if not re.fullmatch(r"[a-f0-9]{64}", key):
            raise ValueError("No confirmed scoped upload key in the secure environment.")
        if not args.approved or not args.publish_at:
            raise ValueError("Unattended mode requires explicit --approved and --publish-at with timezone.")
        date = datetime.fromisoformat(args.publish_at.replace("Z", "+00:00"))
        now = datetime.now(timezone.utc)
        if date.tzinfo is None or not now < date <= now + timedelta(days=14):
            raise ValueError("Publication must be within 14 days and have an explicit timezone.")
        body = json.dumps({"approved": True, "sha256": checksum, "size": size, "mime": mime,
                           "publish_at": date.astimezone(timezone.utc).isoformat()}).encode()
        approval = fetch_json(opener, Request(APPROVAL, method="POST", data=body, headers={
            "Authorization": "Bearer " + key, "Content-Type": "application/json"
        }), 30)
        if approval.get("upload_path") != "/internal/marketing-media/upload":
            raise ValueError("Unexpected approval response.")
        grant = approval.get("grant", "")
    if not re.fullmatch(r"[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+", grant) or len(grant) > 1490:
        raise ValueError("Invalid scoped grant.")
    return grant

def main():
    parser = argparse.ArgumentParser(description="Upload only an already approved final marketing file.")
    parser.add_argument("file")
    parser.add_argument("--approved", action="store_true", help="Attest explicit owner approval for these bytes/date.")
    parser.add_argument("--publish-at", help="ISO timestamp with timezone, e.g. 2026-12-22T18:00:00+02:00")
    args = parser.parse_args()
    path = Path(args.file)
    if path.suffix.lower() not in TYPES:
        raise ValueError("Only MP4, PNG, JPEG and WebP are supported.")
    mime, ext, max_bytes = TYPES[path.suffix.lower()]
    with path.open("rb") as media:
        data = media.read(max_bytes + 1)
    if not 32 <= len(data) <= max_bytes:
        raise ValueError("File size outside allowed limit.")
    checksum = hashlib.sha256(data).hexdigest()
    opener = build_opener(NoRedirect)
    grant = scoped_grant(opener, args, checksum, len(data), mime)
    result = fetch_json(opener, Request(UPLOAD, method="POST", data=data, headers={
        "Authorization": "Bearer " + grant, "Content-Type": mime
    }), 90)
    url = urlsplit(result.get("url", ""))
    if (not result.get("ok") or url.scheme != "https" or url.netloc != urlsplit(ORIGIN).netloc
        or not re.fullmatch(r"/marketing-media/[a-f0-9]{32}" + re.escape(ext), url.path)
        or url.query or url.fragment or result.get("size") != len(data) or
        result.get("sha256") != checksum or result.get("mime") != mime):
        raise ValueError("Unexpected upload response; no confirmed media URL.")
    public = url.geturl()
    with opener.open(Request(public, method="HEAD"), timeout=30) as head:
        if head.status != 200 or head.headers.get("Content-Type") != mime or head.headers.get("Content-Length") != str(len(data)):
            raise ValueError("Upload returned a URL but anonymous HEAD did not confirm it: " + public)
    with opener.open(Request(public, headers={"Range": "bytes=0-31"}), timeout=30) as response:
        if response.status != 206 or response.read(33) != data[:32]:
            raise ValueError("Upload returned a URL but anonymous Range GET did not confirm it: " + public)
    print(json.dumps({"url": public, "mime": mime, "size": len(data), "sha256": checksum,
                      "available_until": result["available_until"]}, ensure_ascii=False))

if __name__ == "__main__":
    try:
        main()
    except HTTPError as e:
        # Do not print headers, credentials, response body or request object.
        print("Marketing media HTTP status " + str(e.code), file=sys.stderr)
        sys.exit(1)
    except (URLError, TimeoutError):
        print("HTTPS access unavailable; upload not confirmed.", file=sys.stderr)
        sys.exit(1)
    except (OSError, ValueError) as e:
        print(str(e), file=sys.stderr)
        sys.exit(1)
