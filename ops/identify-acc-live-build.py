import hashlib
import subprocess
import urllib.error
import urllib.request

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, fd, code, msg, headers, new_url):
        return None

site = "https://allacontactical.com.ua"
opener = urllib.request.build_opener(NoRedirect())
old, expected = "e7e2878cda2a5d2f5c4082d0723114ae9aafae90", "9105a877847d95058a817c49b957a759efc2ef6b"

def get(url):
    try:
        with opener.open(urllib.request.Request(url, headers={"Cache-Control":"no-cache"}), timeout=12) as response:
            return response.status, response.headers, response.read(8 * 1024 * 1024)
    except urllib.error.HTTPError as error:
        return error.code, error.headers, error.read(4096)

def content(ref, path):
    result = subprocess.run(["git","show",f"{ref}:{path}"],capture_output=True)
    return result.stdout if result.returncode == 0 else None

for path in ("index.html","catalog.html","account.html","checkout.html","checkout.mjs","products.json"):
    status, headers, body = get(site + "/" + path)
    matches = [ref[:7] for ref in (old, expected) if status == 200 and body == content(ref, path)]
    print(f"LIVE /{path}: HTTP {status}; Vercel={bool(headers.get('x-vercel-id')) or headers.get('Server','').lower() == 'vercel'}; SHA256={hashlib.sha256(body).hexdigest()}; matches={','.join(matches) or 'none'}")
for url in ("https://www.allacontactical.com.ua/checkout.html?acc-cutover=1","http://allacontactical.com.ua/"):
    status, headers, _ = get(url)
    print(f"REDIRECT {url} HTTP {status} {headers.get('Location','')}")
