import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const base = readFileSync(new URL("../migrations/0007_guest_orders.sql", import.meta.url), "utf8");
const bridge = readFileSync(new URL("../ops/d1-legacy-0007/0007b_bridge_legacy_guest_orders.sql", import.meta.url), "utf8");
const ledger = `CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT UNIQUE);
  INSERT INTO d1_migrations(name) VALUES ('0007_guest_orders.sql');`;
const legacySchema = `CREATE TABLE guest_orders (
  id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE, request_hash TEXT NOT NULL,
  first_name TEXT NOT NULL, last_name TEXT NOT NULL, phone TEXT NOT NULL, city TEXT NOT NULL,
  branch TEXT NOT NULL, payment TEXT NOT NULL, comment TEXT NOT NULL DEFAULT '', items_json TEXT NOT NULL,
  total_minor INTEGER NOT NULL, currency TEXT NOT NULL, status TEXT NOT NULL, notification_status TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);`;

test("legacy 0007 bridge preserves orders and exposes canonical order details", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(ledger + legacySchema);
    const lines = [
      { product_id: "12", title: "Test 12", size: "M", quantity: 1, unit_price_minor: 14000, subtotal_minor: 14000 },
      { product_id: "34", title: "Test 34", size: "", quantity: 2, unit_price_minor: 15000, subtotal_minor: 30000 }
    ];
    db.prepare(`INSERT INTO guest_orders VALUES
      ('ACC-test-1', 'fixture-key', 'legacy-hash', 'Test', 'Customer', '+380500000000', 'Київ',
       'Відділення № 1', 'cash_on_delivery', 'Original note', ?, 44000, 'UAH', 'confirmed',
       'failed', '2026-12-07 10:00:00', '2026-12-07 10:01:00')`).run(JSON.stringify(lines));
    assert.ok(bridge.includes(base.trim()));
    db.exec("BEGIN;" + bridge + "COMMIT;");
    const order = db.prepare("SELECT * FROM guest_orders").get();
    assert.equal(order.order_number, "ACC-test-1");
    assert.equal(order.request_hash, "legacy-hash");
    assert.equal(order.warehouse, "Відділення № 1");
    assert.equal(order.payment_method, "cash_on_delivery");
    assert.equal(order.total_cents, 44000);
    assert.equal(order.status, "confirmed");
    assert.equal(order.notification_status, "failed");
    assert.equal(order.created_at, "2026-12-07T10:00:00.000Z");
    assert.deepEqual(JSON.parse(order.items_json), lines.map(line => ({
      ...line, id: line.product_id, unit_price_cents: line.unit_price_minor, subtotal_cents: line.subtotal_minor
    })));
    const original = db.prepare("SELECT comment, updated_at FROM guest_orders_legacy_0007").get();
    assert.equal(original.comment, "Original note");
    assert.equal(original.updated_at, "2026-12-07 10:01:00");
    assert.throws(() => db.prepare("UPDATE guest_orders SET request_id = NULL").run(), /NOT NULL/);
  } finally {
    db.close();
  }
});

test("legacy bridge stops without replacing an already canonical schema", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(ledger + base);
    db.exec("BEGIN;");
    assert.throws(() => db.exec(bridge));
    db.exec("ROLLBACK;");
    assert.ok(db.prepare("SELECT sequence FROM guest_orders").all());
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM sqlite_schema WHERE name LIKE '%legacy_0007'").get().count, 0);
  } finally {
    db.close();
  }
});
