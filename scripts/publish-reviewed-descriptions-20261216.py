"""Prepare or verify the 7 Ukrainian descriptions approved on 2026-12-16."""
import json
import sys
from pathlib import Path

IDS = {
    "2456137209", "2456141324", "2456144638", "2456282918",
    "2456271171", "2456820664", "2534643611",
}


def index(path):
    rows = json.loads(Path(path).read_text(encoding="utf-8"))
    assert isinstance(rows, list) and rows
    indexed = {str(row["id"]): row for row in rows}
    assert len(indexed) == len(rows)
    return indexed


def literal(text):
    assert isinstance(text, str)
    assert "\x00" not in text
    return "'" + text.replace("'", "''") + "'"


def prepare(before, after, public):
    assert before.keys() == after.keys()
    assert {key for key in before if before[key] != after[key]} == IDS
    assert len(public) >= 250
    targets = []
    pending = 0
    for key in sorted(IDS):
        old = before[key]
        new = after[key]
        current = public[key]
        replacement = new["description"]
        assert {**old, "description": replacement} == new
        assert not current.get("hidden") and current.get("visible") is not False
        assert current["title"] == old["title"] and current["price"] == old["price"]
        assert current["image"] == old["image"] and int(current["quantity"]) > 0
        assert current["description"] in (old["description"], replacement)
        assert "Prom.ua" not in replacement and "грн" not in replacement
        assert isinstance(old["price"], int) and old["price"] > 0
        pending += current["description"] != replacement
        targets.append(
            f"('{key}', {old['price']}, {literal(old['title'])}, "
            f"{literal(old['description'])}, {literal(replacement)})"
        )
    return pending, targets


def statement(targets):
    # One statement guards the entire batch and touches only description and revision.
    return f"""WITH reviewed(id, price, title, old_description, new_description) AS (
        VALUES {', '.join(targets)}
    ),
    eligible AS MATERIALIZED (
        SELECT p.id, r.new_description, p.revision
        FROM catalog_products p JOIN reviewed r ON p.id = r.id
        WHERE json_extract(p.product_json, '$.title') = r.title
          AND json_extract(p.product_json, '$.price') = r.price
          AND COALESCE(json_extract(p.product_json, '$.hidden'), 0) = 0
          AND COALESCE(json_extract(p.product_json, '$.visible'), 1) <> 0
          AND CAST(json_extract(p.product_json, '$.quantity') AS INTEGER) > 0
          AND json_extract(p.product_json, '$.description')
              IN (r.old_description, r.new_description)
    )
    UPDATE catalog_products AS p
    SET product_json = json_set(p.product_json, '$.description', eligible.new_description),
        revision = p.revision + 1
    FROM eligible
    WHERE p.id = eligible.id AND p.revision = eligible.revision
      AND (SELECT COUNT(*) FROM eligible) = {len(IDS)}
      AND json_extract(p.product_json, '$.description') <> eligible.new_description;
    """


if __name__ == "__main__":
    before, after, public, target = sys.argv[1:]
    pending, targets = prepare(index(before), index(after), index(public))
    if target == "verify":
        if pending:
            raise SystemExit(f"Descriptions still pending: {pending}")
        print("Verified seven approved descriptions in the public catalog")
    else:
        sql = statement(targets) if pending else ""
        assert len(sql.encode("utf-8")) <= 95_000, "D1 statement size limit"
        Path(target).write_text(sql, encoding="utf-8")
        print(f"Reviewed descriptions pending: {pending}")
