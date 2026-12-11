"""Read and verify release flags on the Worker version that serves production traffic."""
import json
import os
import re
import sys
import urllib.error
import urllib.request


FLAGS = ("GUEST_ORDER_ENABLED", "GUEST_ORDER_TELEGRAM_ENABLED")
WORKER = "allacontactical-bot"
D1_ID = "506eb009-1462-4ff6-a781-1404e9aecf59"
CATALOG = "https://allacontactical.com.ua/products.json"
VERSION_ID = re.compile(r"[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, fp, code, msg, headers, new_url):
        return None


def api(path):
    request = urllib.request.Request("https://api.cloudflare.com/client/v4" + path,
                                     headers={"Authorization": "Bearer " + os.environ["CLOUDFLARE_API_TOKEN"]})
    with urllib.request.build_opener(NoRedirect()).open(request, timeout=15) as response:
        payload = json.load(response)
    if payload.get("success") is not True:
        raise ValueError("Cloudflare did not confirm the settings read")
    return payload["result"]


def active_worker():
    account = os.environ.get("CLOUDFLARE_ACCOUNT_ID", "")
    if not account:
        accounts = api("/accounts?per_page=2")
        if len(accounts) != 1:
            raise ValueError("Could not identify a unique Cloudflare account")
        account = accounts[0]["id"]
    if not re.fullmatch(r"[a-fA-F0-9]{32}", account):
        raise ValueError("Invalid Cloudflare account identifier")
    path = f"/accounts/{account}/workers/scripts/{WORKER}"
    latest = max(api(path + "/deployments")["deployments"], key=lambda item: item["created_on"])
    versions = latest["versions"]
    if len(versions) != 1 or versions[0]["percentage"] != 100:
        raise ValueError("Expected a single active production version")
    version = versions[0]["version_id"]
    if not VERSION_ID.fullmatch(version):
        raise ValueError("Invalid active Worker version identifier")
    resources = api(f"{path}/versions/{version}")["resources"]
    bindings = {item["name"]: item for item in resources["bindings"]}
    if bindings.get("DB", {}).get("id") != D1_ID or bindings.get("PRODUCT_IMAGES", {}).get("bucket_name") != "acc-product-images":
        raise ValueError("Unexpected D1 or R2 binding")
    for name in ("TELEGRAM_BOT_TOKEN", "ADMIN_TELEGRAM_ID", "TELEGRAM_WEBHOOK_SECRET", "ACC_CONTENTS_TOKEN"):
        if bindings.get(name, {}).get("type") != "secret_text":
            raise ValueError(f"Required secret binding missing: {name}")
    if bindings.get("GUEST_ORDER_CATALOG_URL", {}).get("text", CATALOG) != CATALOG:
        raise ValueError("Unexpected Worker catalog origin")
    return version, {name: bindings.get(name, {}).get("text") for name in FLAGS}


def requested_flags(current, mode):
    if set(current) != set(FLAGS) or any(value not in ("true", "false") for value in current.values()):
        raise ValueError("Active checkout flags are missing or invalid")
    if mode == "preserve":
        return current.copy()
    if mode == "activate":
        return dict.fromkeys(FLAGS, "true")
    if mode == "pause":
        return dict.fromkeys(FLAGS, "false")
    raise ValueError("Invalid checkout release mode")


def main():
    try:
        version, current = active_worker()
        if sys.argv[1:] == ["prepare"]:
            flags = requested_flags(current, os.environ["CHECKOUT_MODE"])
            with open(os.environ["GITHUB_ENV"], "a", encoding="utf-8") as output:
                print(f"PREVIOUS_WORKER_VERSION={version}", file=output)
                for name, value in flags.items():
                    print(f"{name}={value}", file=output)
            print(f"Previous Worker {version}. Checkout flags {current}. Requested flags {flags}.")
        elif sys.argv[1:] == ["verify"]:
            if version != os.environ["EXPECTED_WORKER_VERSION"]:
                raise ValueError("Unexpected version is receiving production traffic")
            if current != {name: os.environ[name] for name in FLAGS}:
                raise ValueError("Deployed checkout flags differ from the approved values")
            print(f"Worker {version} serving 100% with verified checkout flags {current}.")
        elif sys.argv[1:] == ["version"]:
            print(version)
        else:
            raise ValueError("Expected prepare, verify or version")
        return 0
    except urllib.error.HTTPError as error:
        print(f"Cloudflare read failed with HTTP {error.code}.", file=sys.stderr)
    except (OSError, ValueError, KeyError) as error:
        print(f"Worker release check failed: {error}", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
