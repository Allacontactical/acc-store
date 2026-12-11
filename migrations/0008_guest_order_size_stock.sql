CREATE TABLE guest_order_size_stock (
  order_number TEXT NOT NULL REFERENCES guest_orders(order_number),
  product_id TEXT NOT NULL,
  size TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (order_number, product_id, size)
);
CREATE INDEX guest_order_size_stock_variant ON guest_order_size_stock(product_id, size);

-- SQLite runs this inside the same write transaction as the order insert.
-- If one line is oversold, the order and every reservation are rolled back.
CREATE TRIGGER guest_orders_reserve_size_stock AFTER INSERT ON guest_orders
BEGIN
  INSERT INTO guest_order_size_stock(order_number, product_id, size, quantity)
  SELECT NEW.order_number, line.value ->> '$.id', line.value ->> '$.size', line.value ->> '$.quantity'
  FROM json_each(NEW.items_json) AS line
  WHERE json_type(line.value, '$.stock_limit') = 'integer';

  SELECT RAISE(ABORT, 'ACC_SIZE_STOCK_EXCEEDED')
  WHERE EXISTS (
    SELECT 1 FROM json_each(NEW.items_json) AS line
    WHERE json_type(line.value, '$.stock_limit') = 'integer'
      AND (SELECT SUM(stock.quantity)
           FROM guest_order_size_stock AS stock
           JOIN guest_orders AS orders USING(order_number)
           WHERE stock.product_id = (line.value ->> '$.id')
             AND stock.size = (line.value ->> '$.size')
             AND orders.status <> 'cancelled') > (line.value ->> '$.stock_limit')
  );
END;

-- Reopening a cancelled managed order could allocate stock already sold.
CREATE TRIGGER guest_orders_prevent_stock_reopen
BEFORE UPDATE OF status ON guest_orders
WHEN OLD.status = 'cancelled' AND NEW.status <> 'cancelled'
  AND EXISTS (SELECT 1 FROM guest_order_size_stock WHERE order_number = OLD.order_number)
BEGIN
  SELECT RAISE(ABORT, 'ACC_SIZE_STOCK_CANCELLED');
END;
