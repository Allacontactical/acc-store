"""Apply the two catalog corrections confirmed by the store owner."""
import json
import sys
from pathlib import Path

FIELDS = {
    "2456852377": ("description", "description_ru"),
    "2847491513": ("availability_status",),
}


def index(file):
    rows = json.loads(Path(file).read_text(encoding="utf-8"))
    result = {str(row["id"]): row for row in rows}
    assert len(result) == len(rows)
    return result


def encode(value):
    return "'" + json.dumps(value, ensure_ascii=False, separators=(",", ":")).replace("'", "''") + "'"


def prepare(before, after, public):
    assert before.keys() == after.keys()
    assert {i for i in before if before[i] != after[i]} == FIELDS.keys()
    targets = []
    pending = 0
    for sku, fields in FIELDS.items():
        old, new, live = before[sku], after[sku], public[sku]
        patch = {field: new[field] for field in fields}
        prior = {field: old.get(field) for field in fields}
        assert {**old, **patch} == new
        assert not live.get("hidden") and live.get("visible") is not False
        identity = {field: old.get(field) for field in ("title", "price", "quantity", "size_stock")}
        assert all(live.get(field) == value for field, value in identity.items())
        present = {field: live.get(field) for field in fields}
        assert present in (prior, patch), f"Concurrent change to {sku}"
        pending += present != patch
        targets.append(f"('{sku}', {encode(identity)}, {encode(prior)}, {encode(patch)})")
    return pending, targets


def statement(targets):
    return f"""WITH corrections(id, identity, before, patch) AS (
        VALUES {', '.join(targets)}
    ),
    eligible AS MATERIALIZED (
        SELECT p.id, p.revision, c.patch,
               EXISTS (
                   SELECT 1 FROM json_each(c.patch) AS x
                   WHERE json_extract(p.product_json, '$.' || x.key) IS NOT x.value
               ) AS needs_edit
        FROM catalog_products p JOIN corrections c ON p.id = c.id
        WHERE COALESCE(json_extract(p.product_json, '$.hidden'), 0) = 0
          AND COALESCE(json_extract(p.product_json, '$.visible'), 1) <> 0
          AND NOT EXISTS (
              SELECT 1 FROM json_each(c.identity) AS x
              WHERE json_extract(p.product_json, '$.' || x.key) IS NOT x.value
          )
          AND (
              NOT EXISTS (
                  SELECT 1 FROM json_each(c.before) AS x
                  WHERE json_extract(p.product_json, '$.' || x.key) IS NOT x.value
              )
              OR NOT EXISTS (
                  SELECT 1 FROM json_each(c.patch) AS x
                  WHERE json_extract(p.product_json, '$.' || x.key) IS NOT x.value
              )
          )
    )
    UPDATE catalog_products AS p
    SET product_json = json_patch(p.product_json, eligible.patch), revision = p.revision + 1
    FROM eligible
    WHERE p.id = eligible.id AND p.revision = eligible.revision AND eligible.needs_edit
      AND (SELECT COUNT(*) FROM eligible) = {len(FIELDS)};
    """


if __name__ == "__main__":
    before, after, public, target = sys.argv[1:]
    pending, targets = prepare(index(before), index(after), index(public))
    if target == "verify":
        assert pending == 0, f"Pending catalog corrections: {pending}"
        print("Verified both owner-confirmed catalog corrections")
    else:
        sql = statement(targets) if pending else ""
        assert len(sql.encode("utf-8")) <= 95_000
        Path(target).write_text(sql, encoding="utf-8")
        print(f"Two guarded catalog corrections, still pending: {pending}")
