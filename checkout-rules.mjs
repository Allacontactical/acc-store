export const MAX_LINES = 50;
export const MAX_QUANTITY = 99;
export const MAX_SIZE = 60;
export const PRODUCT_ID = /^\d{1,20}$/;

export function orderPrice(product) {
  if (!product || product.hidden === true || product.currency !== "UAH") return null;
  if (["expected", "preorder", "out_of_stock"].includes(product.availability_status)) return null;
  const amount = Number(product.price);
  const cents = Math.round(amount * 100);
  return Number.isSafeInteger(cents) && cents > 0 && cents <= 100_000_000 ? cents : null;
}

export function quantityLimit(product) {
  const quantity = product?.quantity;
  if (quantity == null || quantity === "") return MAX_QUANTITY;
  const number = Number(quantity);
  return Number.isInteger(number) && number >= 0 ? Math.min(number, MAX_QUANTITY) : MAX_QUANTITY;
}

export function normalizeSize(value) {
  return typeof value === "string" ? value.trim().replace(/\s+/gu, " ").toLocaleUpperCase("uk") : null;
}

export function normalizePhone(value) {
  if (typeof value !== "string" || !/^[+0-9(). -]{7,30}$/.test(value)) return null;
  const digits = value.replace(/\D/g, "");
  if (/^0\d{9}$/.test(digits)) return "+38" + digits;
  return /^380\d{9}$/.test(digits) ? "+" + digits : null;
}

export function parseSizeStock(value) {
  if (!Array.isArray(value) || value.length > 30) return null;
  const names = new Set();
  const sizes = [];
  for (const entry of value) {
    const size = normalizeSize(entry?.size);
    if (!size || size.length > MAX_SIZE || /[\p{Cc}\p{Cf}]/u.test(size) || names.has(size) ||
        !Number.isInteger(entry.quantity) || entry.quantity < 0 || entry.quantity > 9999) return null;
    names.add(size);
    sizes.push({ size, quantity: entry.quantity });
  }
  return sizes;
}

export function stockKey(product, item) {
  return JSON.stringify([item.id, Array.isArray(product?.size_stock) ? item.size : ""]);
}

export function sizeQuantityLimit(product, size) {
  if (!Array.isArray(product?.size_stock)) return quantityLimit(product);
  const variant = parseSizeStock(product.size_stock)?.find(entry => entry.size === size);
  return variant ? Math.min(variant.quantity, MAX_QUANTITY) : 0;
}
