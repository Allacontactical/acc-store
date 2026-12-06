CREATE TABLE IF NOT EXISTS guest_orders (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL UNIQUE,
  request_hash TEXT NOT NULL,
  first_name TEXT NOT NULL,
  last_name TEXT NOT NULL,
  phone TEXT NOT NULL,
  city TEXT NOT NULL,
  branch TEXT NOT NULL,
  payment TEXT NOT NULL CHECK(payment = 'cash_on_delivery'),
  comment TEXT NOT NULL DEFAULT '',
  items_json TEXT NOT NULL CHECK(json_valid(items_json) AND json_type(items_json) = 'array' AND json_array_length(items_json) BETWEEN 1 AND 30),
  total_minor INTEGER NOT NULL CHECK(typeof(total_minor) = 'integer' AND total_minor > 0),
  currency TEXT NOT NULL CHECK(currency = 'UAH'),
  status TEXT NOT NULL DEFAULT 'new' CHECK(status IN ('new','confirmed','shipped','completed','cancelled')),
  notification_status TEXT NOT NULL DEFAULT 'pending' CHECK(notification_status IN ('pending','sent','failed')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_guest_orders_status_created ON guest_orders(status, created_at);
CREATE INDEX IF NOT EXISTS idx_guest_orders_created ON guest_orders(created_at);
