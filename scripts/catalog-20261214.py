"""Bounded ACC catalog release. Existing admin changes take priority."""
import json
import sys
from pathlib import Path

HIDE = "2695864128"
STOCK = "2857689571"
BRAND = "2456259276"
IDS = """2456230447 2456259276 2456327934 2456331503 2456815055 2456823575 2458031486 2458430644 2461122172 2464729462 2478123478 2534727918 2534765352 2546818328 2697246687 2836950744 2849086584 2857689571 2865556635 2877870438 2917268525 3024609676 3024616283 3246322815 9000000000000288 9000000000000290 9000000000000291 9000000000000292 2695864128""".split()


def index(path):
    rows = json.loads(Path(path).read_text())
    result = {str(row['id']): row for row in rows}
    if len(result) != len(rows):
        raise ValueError("Duplicate catalog ID")
    return result


def fields(key):
    if key == HIDE:
        return ['hidden']
    keys = ['title', 'description']
    if key == STOCK:
        keys.extend(['availability', 'availability_status', 'quantity', 'size_stock'])
    if key == BRAND:
        keys.append('brand')
    return keys


def patch(key, old, new):
    data = new.get(key, {})
    if key == HIDE:
        assert key not in new
        return {'hidden': True}
    assert old[key]['price'] == data['price']
    assert old[key]['images'] == data['images']
    assert HIDE not in data['description'] and 'грн' not in data['description']
    if key == STOCK:
        assert data['size_stock'] == [{'size': 'ONE SIZE', 'quantity': 1}]
        assert data['availability_status'] == 'in_stock' and data['quantity'] == '1'
    return {k: data[k] for k in fields(key)}


def prepare(old, new, live):
    statements = []
    for key in IDS:
        target = patch(key, old, new)
        row = live.get(key)
        if key == HIDE and not row:
            continue
        if not row or row['price'] != old[key]['price'] or row.get('hidden'):
            raise ValueError('Check live product ' + key)
        if all(row.get(k) == v for k, v in target.items()):
            continue
        for k in target:
            if row.get(k) not in (old[key].get(k), target[k]):
                raise ValueError('Concurrent edit: ' + key + ' ' + k)
        # Guard only the changed fields, preserving every other field in D1.
        args = json.dumps(target, ensure_ascii=False, separators=(',', ':')).encode().hex()
        conditions = ["id='" + key + "'", "json_extract(product_json,'$.price')=" + str(int(row['price'])),
                      "COALESCE(json_extract(product_json,'$.hidden'),0)=0"]
        for k in target:
            if k == 'hidden':
                continue
            value = row.get(k)
            expression = "json_extract(product_json,'$." + k + "')"
            if value is None:
                conditions.append(expression + " IS NULL")
            elif isinstance(value, str):
                conditions.append(expression + " = CAST(X'" + value.encode().hex() + "' AS TEXT)")
            else:
                raise ValueError('Check type: ' + key + ' ' + k)
        sql = ("UPDATE catalog_products SET product_json=json_patch(product_json,CAST(X'" +
               args + "' AS TEXT)), revision=revision+1 WHERE " + ' AND '.join(conditions) + ';')
        assert len(sql.encode()) < 95000
        statements.append(sql)
    return statements


if __name__ == '__main__':
    base, result, public, dest = sys.argv[1:]
    original = index(base)
    # Confirmed on the live storefront after the sale ended.
    original['3024616283'].update(price=480, title='ТАКТИЧНІ РУКАВИЧКИ MC MULTICAM')
    sql = prepare(original, index(result), index(public))
    if dest == 'verify':
        if sql:
            raise SystemExit('Catalog verification failed')
        print('Verified 28 public products and one withdrawal')
    else:
        Path(dest).write_text('\n'.join(sql))
        print('Guarded product updates:', len(sql))
