#!/usr/bin/env python3
"""Upload a single owner-approved video; accepts only a scoped grant via secure env."""
import hashlib
import json
import os
from pathlib import Path
import re
import sys
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import Request, HTTPRedirectHandler, build_opener

ORIGIN = "https://allacontactical-bot.allacontactical.workers.dev"
MAX_BYTES = 16 * 1024 * 1024
UPLOAD = ORIGIN + "/internal/marketing-videos/upload"

class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None

def main():
    if len(sys.argv) != 2:
        raise ValueError("Usage: upload_marketing_video.py APPROVED.mp4")
    path = Path(sys.argv[1])
    if path.suffix.lower() != ".mp4":
        raise ValueError("Only MP4 is supported.")
    with path.open("rb") as video:
        data = video.read(MAX_BYTES + 1)
    if not 32 <= len(data) <= MAX_BYTES:
        raise ValueError("MP4 must be at most 16 MiB.")
    grant = os.environ.get("ACC_MARKETING_UPLOAD_GRANT", "")
    if not re.fullmatch(r"[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+", grant) or len(grant) > 1490:
        raise ValueError("Supply a valid owner-issued grant through the secure environment, not arguments or chat.")
    opener = build_opener(NoRedirect)
    with opener.open(Request(UPLOAD, method="POST", data=data, headers={
        "Authorization": "Bearer " + grant, "Content-Type": "video/mp4"
    }), timeout=90) as response:
        result = json.loads(response.read(16384))
    url = urlsplit(result.get("url", ""))
    if (not result.get("ok") or url.scheme != "https" or url.netloc != urlsplit(ORIGIN).netloc
        or not re.fullmatch(r"/marketing-videos/[a-f0-9]{32}\.mp4", url.path)
        or url.query or url.fragment or result.get("size") != len(data)
        or result.get("sha256") != hashlib.sha256(data).hexdigest()):
        raise ValueError("Unexpected upload response; no confirmed media URL.")
    public = url.geturl()
    with opener.open(Request(public, method="HEAD"), timeout=30) as head:
        if head.status != 200 or head.headers.get("Content-Type") != "video/mp4" or head.headers.get("Content-Length") != str(len(data)):
            raise ValueError("Upload returned a URL but anonymous HEAD did not confirm it: " + public)
    with opener.open(Request(public, headers={"Range": "bytes=0-31"}), timeout=30) as response:
        if response.status != 206 or response.read(33) != data[:32]:
            raise ValueError("Upload returned a URL but anonymous Range GET did not confirm it: " + public)
    print(json.dumps({"url": public, "size": len(data), "sha256": result["sha256"],
                      "available_until": result["available_until"]}, ensure_ascii=False))

if __name__ == "__main__":
    try:
        main()
    except HTTPError as e:
        # Do not print headers, token, response body or request object.
        print("Marketing media HTTP status " + str(e.code), file=sys.stderr)
        sys.exit(1)
    except (URLError, TimeoutError):
        print("HTTPS access unavailable; upload not confirmed.", file=sys.stderr)
        sys.exit(1)
    except (OSError, ValueError) as e:
        print(str(e), file=sys.stderr)
        sys.exit(1)
