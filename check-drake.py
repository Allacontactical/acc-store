import json
import re
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from xml.etree import ElementTree

sku = "9000000000000300"
path = f"/products/{sku}/"
site = "https://allacontactical.com.ua"
worker = "https://allacontactical-bot.allacontactical.workers.dev"
canonical = site + path
category = "/hunting-clothing.html"

def get(url, agent="ACC production verification"):
    with urlopen(Request(url, headers={"User-Agent": agent, "Cache-Control": "no-cache"}), timeout=25) as response:
        assert response.status == 200
        return response.read()

def check_page(html):
    assert html.count(f'<link rel="canonical" href="{canonical}">') == 1
    assert re.search(r'<meta[^>]+noindex', html, re.I) is None
    assert f'href="/catalog.html?product={sku}"' in html
    product = json.loads(re.search(r'<script type="application/ld\+json">(.*?)</script>', html)[1])
    assert product["sku"] == sku and product["url"] == canonical
    assert product["offers"]["price"] == "1780" and product["offers"]["priceCurrency"] == "UAH"
    assert product["offers"]["availability"] == "https://schema.org/InStock"
    return product

def check_sitemap(xml):
    locs = [el.text for el in ElementTree.fromstring(xml).findall(".//{*}loc")]
    assert len(locs) == len(set(locs)) and locs.count(canonical) == 1

product = check_page(Path(path.strip("/") + "/index.html").read_text())
check_sitemap(Path("sitemap.xml").read_bytes())
html = Path(category.strip("/")).read_text()
assert html.count(f'href="{path}"') == 1
assert "Усі товари категорії (154)" in html
print("Candidate: self-canonical, eligible Product, checkout CTA, one sitemap entry and one category link")

public = json.loads(get(worker + "/catalog/products"))
rows = public if isinstance(public, list) else public["products"]
matches = [item for item in rows if str(item["id"]) == sku]
assert len(matches) == 1
row = matches[0]
assert row["title"] == product["name"]
assert row["currency"] == "UAH" and float(row["price"]) == 1780
assert row["availability_status"] == "in_stock" and int(row["quantity"]) > 0
assert row["image"] == product["image"][0]
assert len(row["images"]) == 4
for image in row["images"]:
    assert image.startswith("https://raw.githubusercontent.com/Allacontactical/acc-store/")
    data = get(image)
    assert data[:4] == b"RIFF" and data[8:12] == b"WEBP"
print(f"Public D1: Drake, 1780 UAH, in stock ({row['quantity']}), all four original photo URLs fetched and verified")

status = []
for agent in ("ACC production verification", "Googlebot"):
    try:
        live = get(canonical, agent).decode()
        status.append(200)
        assert check_page(live) == product
    except HTTPError as error:
        if error.code != 404:
            raise
        status.append(404)
assert len(set(status)) == 1
print(f"Production Drake HTTP (standard, Googlebot): {status}")
if status == [200, 200]:
    check_sitemap(get(site + "/sitemap.xml"))
    assert get(site + category).decode().count(f'href="{path}"') == 1
    print("Production verification: self-canonical, catalog CTA, sitemap and internal category link confirmed")
