import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { normalizePhone, orderPrice, quantityLimit } from "../checkout-rules.mjs";
import { priceOrder, validateOrder } from "../src/guest-orders.mjs";

const product = { id: "1", title: "Тестова куртка", currency: "UAH", price: 1234.5, quantity: "3" };
const item = { id: "1", size: "XL", quantity: 1 };
const order = () => ({
  request_id: randomUUID(), first_name: " Тест ", last_name: "Покупець", phone: "050 000 00 00",
  city: "Тестове місто", warehouse: "Тестове відділення", items: [item], total_cents: 123450
});

test("normalizes local and international Ukrainian telephone numbers", () => {
  assert.equal(normalizePhone("050 000 00 00"), "+380500000000");
  assert.equal(normalizePhone("+380 (50) 000-00-00"), "+380500000000");
  for (const value of ["+1 202 555 0100", "-------", "500000000", null]) assert.equal(normalizePhone(value), null);
});

test("keeps only validated order fields and normalizes the size", () => {
  const result = validateOrder({ ...order(), items: [{ ...item, size: " xl  tall ", price: 1 }] });
  assert.deepEqual(result.items, [{ id: "1", size: "XL TALL", quantity: 1 }]);
  assert.equal(result.contact.first_name, "Тест");
  assert.equal(result.contact.phone, "+380500000000");
});

test("rejects missing fields, control characters, invalid quantities and duplicate variants", () => {
  for (const value of [
    { last_name: "" }, { warehouse: "  " }, { city: "Місто\nІнше" }, { request_id: [] }, { total_cents: "123450" },
    { items: [] }, { items: [{ ...item, quantity: -1 }] }, { items: [{ ...item, size: "X".repeat(61) }] },
    { items: [item, { ...item, size: "xl" }] }, { items: Array.from({ length: 51 }, (_, index) => ({ ...item, id: String(index) })) }
  ]) assert.equal(validateOrder({ ...order(), ...value }), null, JSON.stringify(value));
});

test("prices line items from the catalog in kopecks and checks aggregate quantity across sizes", () => {
  const result = priceOrder([item, { ...item, size: "L", quantity: 2 }], [product]);
  assert.equal(result.total, 370350);
  assert.deepEqual(result.lines.map(line => line.subtotal_cents), [123450, 246900]);
  assert.equal(priceOrder([item, { ...item, size: "L", quantity: 3 }], [product]), null);
  assert.equal(priceOrder([item], []), null);
});

test("rejects hidden, unavailable, free and non-UAH products and supports legacy missing stock", () => {
  for (const changes of [{ hidden: true }, { availability_status: "preorder" }, { availability_status: "expected" },
    { availability_status: "out_of_stock" }, { price: 0 }, { price: Infinity }, { currency: "EUR" }]) {
    assert.equal(orderPrice({ ...product, ...changes }), null);
  }
  assert.equal(priceOrder([item], [{ ...product, quantity: "0" }]), null);
  assert.equal(quantityLimit({}), 99);
  assert.equal(quantityLimit({ quantity: "" }), 99);
});
