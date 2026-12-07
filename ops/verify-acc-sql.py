import json
import sqlite3
import sys
from pathlib import Path

expected = [
    "0001_telegram_auth.sql", "0002_user_carts.sql", "0003_admin_import_queue.sql",
    "0004_import_quantity.sql", "0005_publication_state.sql", "0006_customer_orders.sql"
]
try:
    sql, bookmark = map(Path, sys.argv[1:])
    info = json.loads(bookmark.read_text())
    if not isinstance(info, dict) or not isinstance(info.get("bookmark"), str) or not info["bookmark"]:
        raise ValueError("bookmark")
    with sqlite3.connect(":memory:") as db:
        db.executescript(sql.read_text())
        if db.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
            raise ValueError("integrity")
        entries = [r[0] for r in db.execute("SELECT name FROM d1_migrations ORDER BY id")]
        required = {"users", "sessions", "user_carts", "customer_orders", "import_items", "import_batches"}
        tables = {r[0] for r in db.execute("SELECT name FROM sqlite_schema WHERE type='table'")}
        if entries != expected or not required <= tables or "guest_orders" in tables:
            raise ValueError("schema")
except Exception:
    print("Backup verification failed. Backup details suppressed.")
    sys.exit(1)
print("Backup restored in local SQLite. Integrity OK; migration journal 0001–0006; legacy tables present; guest_orders absent; Time Travel bookmark recorded.")
