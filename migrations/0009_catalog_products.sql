CREATE TABLE catalog_products (
  id TEXT PRIMARY KEY,
  product_json TEXT NOT NULL CHECK (json_valid(product_json) AND CAST(json_extract(product_json, '$.id') AS TEXT) = id),
  sort_order INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0)
);
CREATE INDEX catalog_products_sort ON catalog_products(sort_order, id);

-- An order quoted before an admin change must be re-quoted before being accepted.
CREATE TRIGGER guest_orders_guard_catalog_revision
BEFORE INSERT ON guest_orders
WHEN EXISTS (
  SELECT 1 FROM json_each(NEW.items_json) AS line
  WHERE json_type(line.value, '$.catalog_revision') = 'integer'
    AND NOT EXISTS (
      SELECT 1 FROM catalog_products
      WHERE id = (line.value ->> '$.id') AND revision = (line.value ->> '$.catalog_revision')
    )
)
BEGIN
  SELECT RAISE(ABORT, 'ACC_CATALOG_CHANGED');
END;
