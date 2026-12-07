import json
import urllib.error
import urllib.request
from pathlib import Path

ROOT = "https://allacontactical.com.ua"
WORKER = "https://allacontactical-bot.allacontactical.workers.dev"

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None

opener = urllib.request.build_opener(NoRedirect())

def get(url, method="GET", headers=None, data=None):
    request = urllib.request.Request(url, method=method, headers=headers or {}, data=data)
    try:
        with opener.open(request, timeout=15) as response:
            return response.status, response.headers, response.read(8 * 1024 * 1024)
    except urllib.error.HTTPError as error:
        return error.code, error.headers, error.read(4096)

for path in ("index.html", "catalog.html", "account.html", "checkout.html", "checkout.mjs", "checkout-rules.mjs", "checkout.css", "assets/cart.svg", "products.json"):
    status, headers, body = get(ROOT + "/" + path, headers={"Cache-Control":"no-cache"})
    assert status == 200, f"{path}: HTTP {status}"
    assert headers.get("x-vercel-id") or headers.get("Server", "").lower() == "vercel", f"{path}: Vercel edge not confirmed"
    assert Path(path).read_bytes() == body, f"{path}: differs from verified main"
    print(f"Vercel public bytes match: {path}")
path = "/checkout.html?acc-cutover=1"
code, headers, _ = get("https://www.allacontactical.com.ua" + path)
assert code == 308 and headers.get("Location") == ROOT + path, "HTTPS www canonical redirect"
code, headers, _ = get("http://allacontactical.com.ua" + path)
assert code in (301, 308) and headers.get("Location") == ROOT + path, "HTTP apex HTTPS redirect"
code, headers, _ = get("http://www.allacontactical.com.ua" + path)
assert code in (301, 308) and headers.get("Location") in (ROOT + path, "https://www.allacontactical.com.ua" + path), "HTTP www HTTPS redirect"
print("TLS and canonical redirect healthy, path and query preserved.")
assert get(WORKER + "/admin.html")[0] == 200
assert get(WORKER + "/admin/me")[0] == 403
assert get(WORKER + "/admin/orders")[0] == 403
code, headers, _ = get(WORKER + "/orders/guest", "OPTIONS", {"Origin":ROOT,"Access-Control-Request-Method":"POST","Access-Control-Request-Headers":"Content-Type"})
assert code == 204 and headers.get("Access-Control-Allow-Origin") == ROOT and "POST" in headers.get("Access-Control-Allow-Methods","")
print("Public admin loads, protected routes refuse unauthenticated reads, checkout CORS confirmed.")
