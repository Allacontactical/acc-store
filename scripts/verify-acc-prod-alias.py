import hashlib
import sys
import urllib.error
import urllib.request
from pathlib import Path

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None

opener = urllib.request.build_opener(NoRedirect())
root = "https://allacontactical.com.ua"
checks = (("/", "index.html"), ("/index.html", "index.html"),
          ("/catalog.html", "catalog.html"), ("/account.html", "account.html"))
passed = True
for route, local in checks:
    expected = Path(local).read_bytes()
    try:
        with opener.open(urllib.request.Request(root + route, headers={"Cache-Control": "no-cache"}), timeout=12) as r:
            actual = r.read(4_194_305)
            status = r.status
            server = (r.headers.get("Server") or "").lower()
        ok = status == 200 and actual == expected
        print(f"{route}: HTTP {status}, Vercel={server == 'vercel'}, exact_e7e2878_bytes={ok}, SHA256={hashlib.sha256(actual).hexdigest()}")
    except urllib.error.HTTPError as e:
        ok = False
        print(f"{route}: HTTP {e.code}")
    except OSError:
        ok = False
        print(f"{route}: request failed")
    passed = passed and ok
for route in ("/checkout.html", "/checkout.mjs"):
    try:
        with opener.open(urllib.request.Request(root + route, headers={"Cache-Control": "no-cache"}), timeout=12) as r:
            status = r.status
    except urllib.error.HTTPError as e:
        status = e.code
    except OSError:
        status = 0
    print(f"{route}: HTTP {status}, expected HTTP 404")
    passed = passed and status == 404
sys.exit(0 if passed else 1)
