import json
import os
import shutil
import subprocess
import urllib.error
import urllib.parse
import urllib.request

DOMAIN = "allacontactical.com.ua"
PROJECT = "acc-store"
TEAM = "allacontactical-4798"
DEPLOYMENT = "F4wUA4X1dxvFopyQzo58iida7ezT"
HOSTS = [DOMAIN, "www." + DOMAIN]


def json_get(url, token=None):
    headers = {"Accept": "application/json", "User-Agent": "ACC-Domain-ReadOnly"}
    if token:
        headers["Authorization"] = "Bearer " + token
    req = urllib.request.Request(url, headers=headers)
    try:
        with opener.open(req, timeout=8) as response:
            return json.load(response), response.status
    except urllib.error.HTTPError as error:
        return {}, error.code
    except (OSError, ValueError):
        return {}, None


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


opener = urllib.request.build_opener(NoRedirect())


def dns_google(host, kind):
    query = urllib.parse.urlencode({"name": host, "type": kind})
    data, status = json_get("https://dns.google/resolve?" + query)
    return data.get("Answer", []) if status == 200 else []


def public_dns():
    servers = [record["data"].rstrip(".") for record in dns_google(DOMAIN, "NS") if record["type"] == 2]
    print("DNS NS:", json.dumps(servers))
    dig = shutil.which("dig")
    for host, types in [(DOMAIN, ["SOA", "A", "AAAA", "CNAME", "CAA"]), (HOSTS[1], ["A", "AAAA", "CNAME", "CAA"])]:
        for kind in types:
            if servers and dig:
                result = subprocess.run([dig, "+time=3", "+tries=1", "+noall", "+answer", "+comments", "+norecurse",
                                         "@" + servers[0], host, kind], capture_output=True, text=True, timeout=5)
                lines = [x for x in result.stdout.splitlines() if x and not x.startswith(";")]
                status = next((x for x in result.stdout.splitlines() if "status:" in x), "")
                if result.returncode == 0 and status:
                    print("DNS authoritative", host, kind, status, json.dumps(lines))
                    continue
            records = [{"type": r["type"], "ttl": r["TTL"], "data": r["data"]} for r in dns_google(host, kind)]
            print("DNS recursive", host, kind, json.dumps(records))


def check_http():
    for host in HOSTS:
        for scheme in ("http", "https"):
            for path in ("/", "/checkout.html"):
                req = urllib.request.Request(f"{scheme}://{host}{path}", headers={"Cache-Control":"no-cache"})
                try:
                    with opener.open(req, timeout=8) as response:
                        result = response.status
                        headers = response.headers
                except urllib.error.HTTPError as error:
                    result = error.code
                    headers = error.headers
                except OSError as error:
                    print("HTTP", scheme, host, path, type(getattr(error, "reason", error)).__name__)
                    continue
                print("HTTP", scheme, host, path, result, "server", headers.get("Server"),
                      "location", headers.get("Location"), "HSTS", headers.get("Strict-Transport-Security"))


def vercel():
    token = os.environ.get("VERCEL_TOKEN")
    query = "?" + urllib.parse.urlencode({"slug": TEAM})
    for version in (DEPLOYMENT, "dpl_" + DEPLOYMENT):
        obj, status = json_get("https://api.vercel.com/v13/deployments/" + version + query, token)
        print("Vercel deployment", status, json.dumps({key: obj.get(key) for key in ("readyState", "url", "target", "name")}))
        if status == 200:
            print("Vercel commit", (obj.get("gitSource") or {}).get("sha") or (obj.get("meta") or {}).get("githubCommitSha"))
            break
    for host in HOSTS:
        obj, status = json_get(f"https://api.vercel.com/v9/projects/{PROJECT}/domains/{host}{query}", token)
        print("Vercel project domain", host, status,
              json.dumps({key: obj.get(key) for key in ("name", "verified", "redirect", "redirectStatusCode", "gitBranch")}))
        obj, status = json_get(f"https://api.vercel.com/v6/domains/{host}/config{query}", token)
        print("Vercel DNS config", host, status,
              json.dumps({key: obj.get(key) for key in ("misconfigured", "configuredBy", "recommendedIPv4", "recommendedCNAME")}))
    print("Vercel credential present:", bool(token))


def cloudflare_zone():
    token = os.environ.get("CLOUDFLARE_API_TOKEN")
    if not token:
        print("Cloudflare zone credential absent")
        return
    base = "https://api.cloudflare.com/client/v4"
    obj, status = json_get(f"{base}/zones?name={DOMAIN}", token)
    zones = [z for z in obj.get("result", []) if z.get("name") == DOMAIN]
    print("Cloudflare zone lookup", status, "exact matches", len(zones))
    if len(zones) != 1:
        return
    zone = zones[0]
    print("Cloudflare zone", json.dumps({key:zone.get(key) for key in ("status","type","name_servers")}))
    for host in HOSTS:
        obj, status = json_get(f"{base}/zones/{zone['id']}/dns_records?name={host}&per_page=100", token)
        records = [{key:r.get(key) for key in ("type", "name", "content", "ttl", "proxied")}
                   for r in obj.get("result", []) if r.get("type") in ("A", "AAAA", "CNAME")]
        print("Cloudflare web records", host, status, json.dumps(records))


for check in (public_dns, check_http, vercel, cloudflare_zone):
    try:
        check()
    except Exception:
        print(check.__name__, "unavailable; provider details suppressed")
