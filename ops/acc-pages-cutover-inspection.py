"""Read-only validation of verified TLS and assets on the intended Pages edges."""
import hashlib
import re
import subprocess
import tempfile
from pathlib import Path

BASE = "12dc6a1fcdb28680a42154ca5d4b32f1b6e982aa"
SITE = "allacontactical.com.ua"
WORKER = "https://allacontactical-bot.allacontactical.workers.dev"
ASSETS = ("index.html", "catalog.html", "account.html", "checkout.html", "checkout.mjs",
          "checkout-rules.mjs", "checkout.css", "product-description.js", "product-description.css",
          "products.json", "hunting-clothing.html", "hunting-footwear.html", "hunting-headwear.html",
          "hunting-accessories.html", "fishing-gear.html", "tactical-gear.html", "assets/cart.svg")

def output(*args):
    return subprocess.check_output(args, text=True).strip()

def read(kind, url, options=()):
    with tempfile.TemporaryDirectory() as directory:
        body, headers = Path(directory)/"body", Path(directory)/"headers"
        p = subprocess.run(["curl", "-sS", "--max-time", "12", "-H", "Cache-Control: no-cache",
                            "-D", str(headers), "-o", str(body),
                            "-w", "%{http_code}|%{ssl_verify_result}|%{remote_ip}|%{content_type}|%{redirect_url}",
                            *options, url], capture_output=True, text=True)
        result = p.stdout.strip().split("|")
        if p.returncode or len(result) != 5:
            print(f"{kind} {url}: curl exit {p.returncode}; TLS verification/HTTP unavailable", flush=True)
            return (), b"", ""
        data = body.read_bytes() if body.exists() else b""
        hdr = headers.read_text(encoding="latin-1") if headers.exists() else ""
        print(f"{kind} {url}: status/TLS/edge/MIME/redirect {'|'.join(result)} sha256={hashlib.sha256(data).hexdigest()}", flush=True)
        return result, data, hdr

def main():
    assert output("git", "rev-parse", "HEAD^") == BASE
    expected = {path: subprocess.check_output(["git", "show", f"{BASE}:{path}"]) for path in ASSETS}
    for hostname, types in ((SITE, ("A","AAAA","NS")), ("www."+SITE, ("CNAME","A","AAAA"))):
        for typ in types:
            print(f"DNS {hostname} {typ}: {output('dig', '+time=3', '+tries=1', '+short', hostname, typ)}", flush=True)
    for path in ("catalog.html", "checkout.html", "products.json"):
        result, data, _ = read("LIVE", f"https://{SITE}/{path}")
        print(f"LIVE {path} matches candidate: {data == expected[path]}", flush=True)
    read("LIVE", "https://www."+SITE+"/checkout.html")
    read("DEFAULT-PAGES", "https://allacontactical.github.io/acc-store/checkout.html")
    bad = []
    ips = [f"185.199.{octet}.153" for octet in range(108,112)]
    for edge in ips:
        opts = ("--resolve", f"{SITE}:443:{edge}")
        for path in ASSETS if edge == ips[0] else ("checkout.html","checkout.mjs","products.json"):
            result, data, _ = read("PAGES", f"https://{SITE}/{path}", opts)
            if not result or result[:2] != ["200", "0"] or data != expected[path]:
                bad.append(f"{edge} {path}: TLS, status or source integrity mismatch")
            elif path.endswith((".mjs", ".js")) and not re.search(r"^(?:text|application)/(?:java|ecma)script\b", result[3], re.I):
                bad.append(f"{edge} {path}: module MIME invalid ({result[3]})")
    first = ips[0]
    result, _, _ = read("PAGES-WWW", "https://www."+SITE+"/checkout.html",
                         ("--resolve", f"www.{SITE}:443:{first}"))
    if not result or not (result[0] in ("301","302","307","308") and result[1] == "0"
                          and result[4] == f"https://{SITE}/checkout.html"):
        bad.append("www Pages HTTPS alias not ready")
    check, _, hdr = read("WORKER", WORKER+"/orders/guest",
                         ("-X", "OPTIONS", "-H", f"Origin: https://{SITE}", "-H",
                          "Access-Control-Request-Method: POST", "-H", "Access-Control-Request-Headers: content-type"))
    if not check or check[0] != "204" or f"access-control-allow-origin: https://{SITE}" not in hdr.lower():
        bad.append("Worker does not allow current apex for guest checkout")
    else:
        print("Worker CORS permits the apex guest checkout origin", flush=True)
    check, _, _ = read("WORKER", WORKER+"/admin/me")
    if not check or check[0] != "403":
        bad.append("Worker admin access check did not return 403")
    print("GATES: " + "; ".join(bad) if bad else "GATES: all live checks passed", flush=True)
    return bool(bad)

if __name__ == "__main__":
    raise SystemExit(main())
