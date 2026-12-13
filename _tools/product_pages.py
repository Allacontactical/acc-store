"""Run in a disposable checkout: python _tools/product_pages.py _site public.json"""
import json
import re
import sys
import shutil
from collections import defaultdict
from decimal import Decimal
from html import escape, unescape
from pathlib import Path
from xml.etree import ElementTree as ET

HOST = 'https://allacontactical.com.ua'
MEDIA = 'https://allacontactical-bot.allacontactical.workers.dev/product-images/'
CATEGORIES = {
    'Мисливські шапки': 'hunting-headwear',
    'Аксесуари': 'hunting-accessories',
    'Тактичн': 'tactical-gear',
    'Взуття': 'hunting-footwear',
    'Одяг для риболовлі': 'fishing-gear',
    'Мисливські': 'hunting-clothing',
}


def plain(value):
    return ' '.join(unescape(re.sub('<[^>]*>', ' ', value or '')).split())


def render(p, sku, category):
    name = plain(p['title'])
    photo = p['image']
    price = Decimal(str(p['price']))
    if (not name or not price.is_finite() or price <= 0 or p['currency'] != 'UAH'
            or not photo.startswith(MEDIA)):
        raise ValueError(f'Invalid product {sku}')
    url = f'{HOST}/products/{sku}/'
    buy = f'/catalog.html?product={sku}'
    offer = dict(url=url, price=str(price), priceCurrency='UAH')
    offer['@type'] = 'Offer'
    status = p.get('availability_status')
    label = 'Уточнюйте наявність'
    if status == 'in_stock' and str(p.get('quantity')).isdigit() and int(p['quantity']) > 0:
        offer['availability'] = 'https://schema.org/InStock'
        label = 'В наявності'
    elif status == 'preorder':
        offer['availability'] = 'https://schema.org/PreOrder'
        label = 'Під замовлення'
    description = plain(p.get('description')) or name
    if len(description) > 600:
        description = description[:600].rsplit(' ', 1)[0] + '…'
    meta = f'{name} · {price} грн · ACC {sku}. {description[:110]}'
    product = {'@context': 'https://schema.org', '@type': 'Product', 'name': name,
               'sku': sku, 'image': [photo], 'description': description,
               'url': url, 'offers': offer}
    data = json.dumps(product, ensure_ascii=False).replace('<', r'\u003c')
    title = escape(name)
    page = f'''<!doctype html>
<html lang="uk"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>{title} · ACC {sku}</title>
<meta name="description" content="{escape(meta)}">
<link rel="canonical" href="{url}">
<meta property="og:image" content="{escape(photo)}">
<meta property="og:title" content="{title}">
<script type="application/ld+json">{data}</script>
<script async src="https://www.googletagmanager.com/gtag/js?id=G-S6BSTRD117"></script>
<script defer src="/product-page.js"></script>
<style>
body{{background:#171b16;color:#f4f2eb;font:1rem/1.55 system-ui;margin:auto;max-width:68rem;padding:1.4rem}}
main{{display:grid;gap:2rem;margin-top:2rem;overflow-wrap:anywhere}}
@media(min-width:48rem){{main{{grid-template-columns:1fr 1fr}}}}
img{{width:100%;max-height:75vh;object-fit:contain}}a{{color:#ffa654}}
h1{{font-size:clamp(1.45rem,3vw,2rem);line-height:1.2}}
.buy{{display:inline-block;padding:.9rem;background:#f28c28;color:#171b16;font-weight:bold}}
</style></head><body>
<nav><a href="/">ALLACONTACTICAL</a> / <a href="/{category}.html">{escape(p['category'])}</a></nav>
<main><img src="{escape(photo)}" alt="{title}" fetchpriority="high">
<section><h1>{title}</h1><p><strong>{price} грн</strong> · {label}</p>
<a class="buy" href="{buy}">Переглянути фото, розміри й замовити</a>
<p>{escape(description)}</p></section></main></body></html>'''
    return url, page, f'<li><a href="/products/{sku}/">{title} · {price} грн</a></li>'


START = '<!-- ACC products start -->'
END = '<!-- ACC products end -->'


def clean(path):
    source = path.read_text(encoding='utf8')
    if START not in source and END not in source:
        return source
    if source.count(START) != 1 or source.count(END) != 1 or source.index(START) > source.index(END):
        raise ValueError(path)
    return source.split(START)[0] + source.split(END)[1]


def build(root, rows):
    # Only the public /catalog/products feed. Never use the private import queue.
    if not isinstance(rows, list) or not rows:
        raise ValueError('Expected nonempty public feed and fresh build directory')
    target = root / 'products'
    if target.is_symlink():
        raise ValueError('Unexpected products symlink')
    if target.exists():
        for item in target.iterdir():
            file = item / 'index.html'
            if (not item.name.isdecimal() or item.is_symlink() or file.is_symlink()
                    or list(item.iterdir()) != [file] or not file.read_text(encoding='utf8').endswith('<!-- ACC generated -->')):
                raise ValueError(f'Unmanaged entry {item}')
    pages = {}
    links = defaultdict(list)
    urls = []
    for p in sorted(rows, key=lambda row: str(row['id'])):
        sku = str(p['id'])
        if not re.fullmatch('[0-9]+', sku) or sku in pages or p.get('hidden') or p.get('visible') is False:
            raise ValueError(f'Invalid, hidden or repeated ID {sku}')
        category = next((key for prefix, key in CATEGORIES.items()
                         if p['category'].startswith(prefix)), None)
        if not category:
            raise ValueError(f'Unmapped category for {sku}')
        url, pages[sku], link = render(p, sku, category)
        links[category].append(link)
        urls.append(f'<url><loc>{url}</loc></url>')
    files = {}
    for key in set(CATEGORIES.values()):
        items = links[key]
        path = root / f'{key}.html'
        source = clean(path)
        if source.count('</main>') != 1:
            raise ValueError(path)
        section = '<details class="wrap" style="margin-bottom:2rem;overflow-wrap:anywhere"><summary style="cursor:pointer">Усі товари категорії (' + str(len(items)) + ')</summary><ul>' + '\n'.join(items) + '</ul></details>'
        files[path] = source.replace('</main>', (START + section + END if items else '') + '</main>')
    sitemap = root / 'sitemap.xml'
    source = clean(sitemap)
    if source.count('</urlset>') != 1 or '/products/' in source:
        raise ValueError('Expected clean base sitemap')
    files[sitemap] = source.replace('</urlset>', START + '\n'.join(urls) + END + '</urlset>')
    ET.fromstring(files[sitemap])
    if target.exists():
        shutil.rmtree(target)
    for sku, page in pages.items():
        folder = root / 'products' / sku
        folder.mkdir(parents=True)
        (folder / 'index.html').write_text(page + '<!-- ACC generated -->', encoding='utf8')
    for path, content in files.items():
        path.write_text(content, encoding='utf8')


if __name__ == '__main__':
    build(Path(sys.argv[1]), json.loads(Path(sys.argv[2]).read_text(encoding='utf8')))
