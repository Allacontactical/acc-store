"""Read-only checks for the fixed ACC production targets. Emits no credentials or API bodies."""

import hashlib
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
WORKER = "allacontactical-bot"
D1_ID = "506eb009-1462-4ff6-a781-1404e9aecf59"
WEBHOOK = "https://allacontactical-bot.allacontactical.workers.dev/webhook"
CATALOG = "https://allacontactical.com.ua/products.json"
SHEETJS = "https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js"
MAX_BYTES = 8 * 1024 * 1024


class CheckError(Exception):
    pass


class NoRedirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


OPENER = urllib.request.build_opener(NoRedirects())


def get(url, credential=None):
    headers = {"Cache-Control": "no-cache", "User-Agent": "ACC-readonly-preflight"}
    if credential:
        headers["Authorization"] = f"Bearer {credential}"
    for attempt in range(3):
        try:
            request = urllib.request.Request(url, headers=headers, method="GET")
            with OPENER.open(request, timeout=10) as response:
                if response.status != 200:
                    raise CheckError(f"HTTP {response.status}")
                data = response.read(MAX_BYTES + 1)
                if len(data) > MAX_BYTES:
                    raise CheckError("Ответ превысил предел размера")
                return data
        except urllib.error.HTTPError as error:
            if error.code not in (429, 502, 503, 504) or attempt == 2:
                raise CheckError(f"HTTP {error.code}") from None
        except OSError as error:
            if attempt == 2:
                reason = getattr(error, "reason", error)
                raise CheckError(f"HTTPS-запрос недоступен ({type(reason).__name__})") from None
        except ValueError:
            raise CheckError("Некорректный HTTPS-запрос") from None
        time.sleep(3 * (attempt + 1))


def api(url, success_key, credential=None):
    try:
        response = json.loads(get(url, credential))
    except ValueError:
        raise CheckError("Некорректный ответ API") from None
    if not isinstance(response, dict) or response.get(success_key) is not True:
        raise CheckError("API не подтвердил запрос")
    return response.get("result")


def cloudflare():
    account = os.environ.get("CLOUDFLARE_ACCOUNT_ID", "")
    token = os.environ.get("CLOUDFLARE_API_TOKEN", "")
    if not token:
        raise CheckError("Cloudflare token absent")
    if not account:
        accounts = api("https://api.cloudflare.com/client/v4/accounts?per_page=2", "success", token)
        if not isinstance(accounts, list) or len(accounts) != 1:
            raise CheckError("Cloudflare account ambiguous")
        account = accounts[0].get("id", "")
    if not re.fullmatch(r"[a-fA-F0-9]{32}", account):
        raise CheckError("Cloudflare account invalid")
    base = f"https://api.cloudflare.com/client/v4/accounts/{account}/workers/scripts/{WORKER}"
    deployments = api(f"{base}/deployments", "success", token).get("deployments", [])
    latest = max(deployments, key=lambda item: item["created_on"])
    versions = latest["versions"]
    expected = versions[0].get("version_id") if len(versions) == 1 else None
    if not expected or versions[0].get("percentage") != 100:
        raise CheckError("Unexpected active Worker version")
    settings = api(f"{base}/settings", "success", token)
    bindings = {binding.get("name"): binding for binding in settings.get("bindings", [])}
    if bindings.get("DB", {}).get("id") != D1_ID:
        raise CheckError("Unexpected production D1 binding")
    print(f"Cloudflare active Worker version {expected} (100% traffic)")
    flag_names = ("GUEST_ORDER_ENABLED", "GUEST_ORDER_TELEGRAM_ENABLED")
    def flag_values(observed):
        return {name: (observed.get(name, {}).get("text") if observed.get(name, {}).get("text") in ("true", "false")
                       else "absent or non-boolean") for name in flag_names}
    print("Worker settings flags: " + json.dumps(flag_values(bindings)))
    version = api(f"{base}/versions/{expected}", "success", token)
    entries = version.get("resources", {}).get("bindings", [])
    deployed = {binding.get("name"): binding for binding in entries}
    print("Active version flags: " + json.dumps(flag_values(deployed)))
    expected_flags = os.environ.get("ACC_EXPECT_FLAGS")
    if expected_flags in ("false", "true") and any(value != expected_flags for value in flag_values(deployed).values()):
        raise CheckError("Active Worker version flags do not match requested state")
    if bindings.get("PRODUCT_IMAGES", {}).get("bucket_name") != "acc-product-images":
        raise CheckError("Unexpected production R2 binding")
    for name in ("TELEGRAM_BOT_TOKEN", "ADMIN_TELEGRAM_ID", "TELEGRAM_WEBHOOK_SECRET"):
        if bindings.get(name, {}).get("type") != "secret_text":
            raise CheckError("A required Telegram binding is unavailable")
    if bindings.get("GUEST_ORDER_CATALOG_URL", {}).get("text", CATALOG) != CATALOG:
        raise CheckError("Worker uses a different catalog origin")
    return f"Worker version {expected}; D1, R2, checkout and Telegram flags verified"


def telegram():
    token = os.environ.get("TELEGRAM_BOT_TOKEN", "")
    owner = os.environ.get("ADMIN_TELEGRAM_ID", "")
    if not re.fullmatch(r"[0-9]+:[A-Za-z0-9_-]+", token) or not re.fullmatch(r"[1-9][0-9]*", owner):
        raise CheckError("Нет защищённых привязок Telegram")
    base = f"https://api.telegram.org/bot{token}"
    bot = api(f"{base}/getMe", "ok")
    if bot.get("is_bot") is not True or bot.get("username", "").lower() != "allacontactical_bot":
        raise CheckError("Имя или тип бота не совпали")
    webhook = api(f"{base}/getWebhookInfo", "ok")
    event_types = webhook.get("allowed_updates") or []
    if webhook.get("url") != WEBHOOK or (event_types and "message" not in event_types):
        raise CheckError("URL или типы событий вебхука не совпали")
    query = urllib.parse.urlencode({"chat_id": owner})
    chat = api(f"{base}/getChat?{query}", "ok")
    if chat.get("type") != "private" or str(chat.get("id")) != owner:
        raise CheckError("Личный чат не совпал с настроенным ID владельца")
    return "Имя бота, URL вебхука, события и личный чат совпали"


def index_products(products):
    if not isinstance(products, list) or not products:
        raise CheckError("Ожидается непустой список товаров")
    by_id = {}
    for product in products:
        product_id = str(product.get("id")) if isinstance(product, dict) else ""
        if not re.fullmatch(r"[0-9]{1,20}", product_id) or product_id in by_id:
            raise CheckError("В каталоге некорректный или повторяющийся ID")
        by_id[product_id] = product
    return by_id


def catalog():
    try:
        expected = index_products(json.loads((ROOT / "products.json").read_bytes()))
        served = index_products(json.loads(get(CATALOG)))
    except ValueError:
        raise CheckError("Рабочий каталог вернул некорректный JSON") from None
    missing = len(expected.keys() - served.keys())
    added = len(served.keys() - expected.keys())
    changed = sum(expected[key] != served[key] for key in expected.keys() & served.keys())
    if missing or added or changed:
        raise CheckError(f"Отличия от кандидата: отсутствует {missing}, добавлено {added}, изменено {changed}")
    return f"Все {len(expected)} карточек совпали с каталогом кандидата"


def sheetjs():
    data = get(SHEETJS)
    if b"xlsx.js" not in data[:4096].lower() or b"0.20.3" not in data:
        raise CheckError("Ответ не распознан как SheetJS 0.20.3")
    return f"Получен SheetJS 0.20.3, SHA-256 {hashlib.sha256(data).hexdigest()}"


def main():
    failed = False
    checks = {
        "cloudflare": [("Cloudflare", cloudflare)],
        "telegram": [("Telegram", telegram)],
        "public": [("Каталог", catalog), ("SheetJS", sheetjs)],
    }
    if len(sys.argv) != 2 or sys.argv[1] not in checks:
        print("Ожидается одна группа проверок: cloudflare, telegram или public")
        return 2
    for label, check in checks[sys.argv[1]]:
        try:
            print(f"{label} — {check()}")
        except CheckError as error:
            failed = True
            print(f"{label} — {error}")
        except Exception:
            failed = True
            print(f"{label} — неожиданный формат ответа или ошибка среды")
    return int(failed)


if __name__ == "__main__":
    sys.exit(main())
