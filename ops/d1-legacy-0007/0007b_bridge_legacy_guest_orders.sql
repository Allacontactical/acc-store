CREATE TABLE acc_0007_bridge_check (
  has_expected_journal INTEGER NOT NULL CHECK (has_expected_journal = 1),
  has_expected_columns INTEGER NOT NULL CHECK (has_expected_columns = 1),
  unsupported_rows INTEGER NOT NULL CHECK (unsupported_rows = 0)
);

INSERT INTO acc_0007_bridge_check
SELECT
  (SELECT COUNT(*) FROM d1_migrations WHERE name = '0007_guest_orders.sql'),
  (SELECT COUNT(*) = 17 AND SUM(name IN (
    'id', 'request_id', 'request_hash', 'first_name', 'last_name', 'phone', 'city', 'branch', 'payment',
    'comment', 'items_json', 'total_minor', 'currency', 'status', 'notification_status', 'created_at', 'updated_at'
  )) = 17 FROM pragma_table_info('guest_orders')),
  (SELECT COUNT(*) FROM guest_orders
     WHERE id IS NULL OR length(id) NOT BETWEEN 1 AND 100 OR id GLOB '*[^A-Za-z0-9_-]*'
       OR currency <> 'UAH' OR strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS NULL
       OR EXISTS (
         SELECT 1 FROM json_each(guest_orders.items_json) AS line
          WHERE line.type <> 'object'
             OR json_type(line.value, '$.product_id') IS NOT 'text'
             OR json_type(line.value, '$.title') IS NOT 'text'
             OR json_type(line.value, '$.size') IS NOT 'text'
             OR json_type(line.value, '$.quantity') IS NOT 'integer'
             OR json_type(line.value, '$.unit_price_minor') IS NOT 'integer'
             OR json_type(line.value, '$.subtotal_minor') IS NOT 'integer'
       ));

ALTER TABLE guest_orders RENAME TO guest_orders_legacy_0007;

CREATE TABLE guest_orders (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  order_number TEXT NOT NULL UNIQUE,
  request_id TEXT NOT NULL UNIQUE,
  request_hash TEXT NOT NULL,
  first_name TEXT NOT NULL,
  last_name TEXT NOT NULL,
  phone TEXT NOT NULL,
  city TEXT NOT NULL,
  warehouse TEXT NOT NULL,
  payment_method TEXT NOT NULL CHECK (payment_method = 'cash_on_delivery'),
  items_json TEXT NOT NULL,
  total_cents INTEGER NOT NULL CHECK (total_cents > 0),
  status TEXT NOT NULL DEFAULT 'new'
    CHECK (status IN ('new', 'confirmed', 'shipped', 'completed', 'cancelled')),
  notification_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (notification_status IN ('pending', 'sending', 'sent', 'failed')),
  notification_attempt_at INTEGER,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

INSERT INTO guest_orders (
  order_number, request_id, request_hash, first_name, last_name, phone, city,
  warehouse, payment_method, items_json, total_cents, status, notification_status, created_at
)
SELECT id, request_id, request_hash, first_name, last_name, phone, city,
       branch, payment,
       (SELECT json_group_array(json(item)) FROM (
          SELECT json_set(line.value,
                   '$.id', json_extract(line.value, '$.product_id'),
                   '$.unit_price_cents', json_extract(line.value, '$.unit_price_minor'),
                   '$.subtotal_cents', json_extract(line.value, '$.subtotal_minor')) AS item
            FROM json_each(legacy.items_json) AS line ORDER BY CAST(line.key AS INTEGER)
       )),
       total_minor, status, notification_status, strftime('%Y-%m-%dT%H:%M:%fZ', created_at)
  FROM guest_orders_legacy_0007 AS legacy
 ORDER BY created_at, id;

DROP TABLE acc_0007_bridge_check;
