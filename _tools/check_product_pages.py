"""Run with paths to clean site and public feed. No writes to the source directory."""
import json
import shutil
import sys
import tempfile
from pathlib import Path
from xml.etree import ElementTree as ET
from html import escape
from product_pages import build, HOST, plain


def check(source, rows):
    with tempfile.TemporaryDirectory() as tmp:
        root = shutil.copytree(source, Path(tmp) / 'site', ignore=shutil.ignore_patterns('.git'))
        build(root, rows)
        paths = list(root.glob('products/*/index.html'))
        assert len(paths) == len(rows)
        urls = [n.text for n in ET.parse(root / 'sitemap.xml').iterfind('.//{*}loc')]
        assert len(urls) == len(set(urls))
        expected = {f"{HOST}/products/{p['id']}/" for p in rows}
        assert {url for url in urls if '/products/' in url} == expected
        links = ''.join(f.read_text(encoding='utf8') for f in root.glob('*.html'))
        titles = set()
        for p in rows:
            sku = str(p['id'])
            html = (root / 'products' / sku / 'index.html').read_text(encoding='utf8')
            titles.add(html.split('<title>')[1].split('</title>')[0])
            assert links.count(f'href="/products/{sku}/"') == 1
            assert f'<h1>{escape(plain(p["title"]))}</h1>' in html
            assert f'href="/catalog.html?product={sku}"' in html
            data = json.loads(html.split('application/ld+json">')[1].split('</script>')[0])
            assert data['sku'] == sku and data['image'] == [p['image']]
            assert data['offers']['price'] == str(p['price'])
            assert data['url'] == f'{HOST}/products/{sku}/'
            assert f'<link rel="canonical" href="{data["url"]}">' in html
            if not p.get('availability_status'):
                assert 'availability' not in data['offers']
        assert len(titles) == len(rows)
        print(len(paths), 'products checked,', len(urls), 'sitemap URLs')


if __name__ == '__main__':
    source = Path(sys.argv[1])
    rows = json.loads(Path(sys.argv[2]).read_text(encoding='utf8'))
    check(source, rows)
    check(source, rows[1:])
    check(source, rows)
    for bad in ([], rows + [rows[0]], [dict(rows[0], hidden=True)]):
        try:
            check(source, bad)
        except ValueError:
            continue
        raise AssertionError('Invalid input accepted')
