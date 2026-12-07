from tempfile import TemporaryDirectory
import subprocess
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
def probe_worker(path, options=()):
    with TemporaryDirectory() as directory:
        output = Path(directory) / "body"
        header_file = Path(directory) / "headers"
        status = subprocess.check_output(
            ["curl", "-sS", "--max-time", "15", "-H", "Cache-Control: no-cache",
             "-D", str(header_file), "-o", str(output), "-w", "%{http_code}", *options, WORKER + path],
            text=True, timeout=18
        )
        print(f"Worker {path}: HTTP {status}")
        return int(status), header_file.read_text().lower(), output.read_text()

status, headers, body = probe_worker("/admin.html")
assert status == 200 and 'id="loginBtn"' in body and "content-security-policy:" in headers
for path in ("/admin/me", "/admin/orders"):
    assert probe_worker(path)[0] == 403
code, headers, _ = probe_worker("/orders/guest", (
    "-X", "OPTIONS", "-H", "Origin: " + ROOT,
    "-H", "Access-Control-Request-Method: POST", "-H", "Access-Control-Request-Headers: Content-Type"
))
assert code == 204 and f"access-control-allow-origin: {ROOT}" in headers
assert any("post" in s for s in headers.splitlines() if s.startswith("access-control-allow-methods:"))
print("Public admin login loads with CSP, protected routes refuse anonymous reads, checkout CORS confirmed.")
