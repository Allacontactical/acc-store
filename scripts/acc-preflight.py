"""Read-only checks for the fixed ACC production targets. Emits no credentials or API bodies."""

import hashlib
import json
import os
import re
import sys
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
    try:
        with OPENER.open(urllib.request.Request(url, headers=headers, method="GET"), timeout=10) as response:
            if response.status != 200:
                raise CheckError(f"HTTP {response.status}")
            data = response.read(MAX_BYTES + 1)
            if len(data) > MAX_BYTES:
                raise CheckError("Ответ превысил предел размера")
            return data
    except urllib.error.HTTPError as error:
        raise CheckError(f"HTTP {error.code}") from None
    except (OSError, ValueError):
        raise CheckError("HTTPS-запрос заблокирован или недоступен") from None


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
        raise CheckError("Actions не предоставил токен Cloudflare")
    if not account:
        accounts = api("https://api.cloudflare.com/client/v4/accounts?per_page=2", "success", token)
        if not isinstance(accounts, list) or len(accounts) != 1:
            raise CheckError("Нельзя однозначно выбрать аккаунт Cloudflare, требуется существующий CLOUDFLARE_ACCOUNT_ID")
        account = accounts[0].get("id", "")
    if not re.fullmatch(r"[a-fA-F0-9]{32}", account):
        raise CheckError("Неверный формат Cloudflare Account ID")
    base = f"https://api.cloudflare.com/client/v4/accounts/{account}/workers/scripts/{WORKER}"
    deployment_data = api(f"{base}/deployments", "success", token)
    settings = api(f"{base}/settings", "success", token)
    subdomain = api(f"{base}/subdomain", "success", token)
    deployments = deployment_data.get("deployments", [])
    if not deployments or subdomain.get("enabled") is not True:
        raise CheckError("Не подтверждены деплой или workers.dev")
    bindings = settings.get("bindings", [])
    if not any(b.get("name") == "DB" and b.get("type") == "d1" and b.get("id") == D1_ID for b in bindings):
        raise CheckError("Привязка рабочей D1 не совпала")
    deployments = sorted(deployments, key=lambda d: d.get("created_on", ""), reverse=True)
    versions = [v.get("version_id", "") for v in deployments[0].get("versions", [])]
    if not versions or not all(re.fullmatch(r"[0-9a-fA-F-]{36}", v) for v in versions):
        raise CheckError("Не удалось прочитать идентификаторы текущей версии")
    current = set(versions)
    previous = [
        v.get("version_id", "")
        for deployment in deployments[1:]
        for v in deployment.get("versions", [])
        if v.get("version_id") not in current
    ]
    rollback = next((v for v in previous if re.fullmatch(r"[0-9a-fA-F-]{36}", v)), None)
    if not rollback:
        raise CheckError("История не содержит предыдущей отличающейся версии")
    api(f"{base}/versions/{rollback}", "success", token)
    return f"workers.dev и DB подтверждены, текущие версии {', '.join(versions)}, предыдущая доступная версия {rollback}"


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
