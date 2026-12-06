// Guest checkout domain rules. No network, database or production side effects.
export function validateGuestOrder(input) {
  const fail = message => { throw new TypeError(message); };
  const field = (value, name, max, required = true) => {
    if (typeof value !== "string") { if (!required && value == null) return ""; fail("Invalid " + name); }
    const clean = value.trim().normalize("NFC");
    if ((required && !clean) || clean.length > max || /[\u0000-\u001f\u007f]/.test(clean)) fail("Invalid " + name);
    return clean;
  };
  if (!input || typeof input !== "object" || Array.isArray(input)) fail("Invalid order");
  const requestId = field(input.request_id, "request_id", 36);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId)) fail("Invalid request_id");
  const phone = field(input.phone, "phone", 32);
  if (!/^[+0-9() .-]+$/.test(phone)) fail("Invalid phone");
  let digits = phone.replace(/\D/g, "");
  if (/^0\d{9}$/.test(digits)) digits = "38" + digits;
  if (!/^380\d{9}$/.test(digits)) fail("Invalid phone");
  if (input.payment !== "cash_on_delivery") fail("Invalid payment");
  if (!Array.isArray(input.items) || input.items.length < 1 || input.items.length > 30) fail("Invalid items");
  const keys = new Set();
  const items = input.items.map(item => {
    if (!item || typeof item !== "object" || Array.isArray(item)) fail("Invalid item");
    const productId = field(item.product_id, "product_id", 20);
    if (!/^\d{1,20}$/.test(productId)) fail("Invalid product_id");
    const size = field(item.size, "size", 80, false);
    if (!Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 99) fail("Invalid quantity");
    const key = JSON.stringify([productId,size]);
    if (keys.has(key)) fail("Duplicate item");
    keys.add(key);
    return {product_id:productId,size,quantity:item.quantity};
  });
  items.sort((a,b) => a.product_id.localeCompare(b.product_id) || a.size.localeCompare(b.size));
  return {request_id:requestId.toLowerCase(),first_name:field(input.first_name,"first_name",100),last_name:field(input.last_name,"last_name",100),phone:"+"+digits,city:field(input.city,"city",160),branch:field(input.branch,"branch",160),payment:"cash_on_delivery",comment:field(input.comment,"comment",1000,false),items};
}

export function priceGuestOrder(order, catalog) {
  if (!Array.isArray(catalog)) throw new Error("Catalog unavailable");
  const byId = new Map();
  for (const product of catalog) {
    if (!product || product.id == null) continue;
    const id = String(product.id);
    if (byId.has(id)) throw new Error("Ambiguous catalog product");
    byId.set(id,product);
  }
  let total = 0;
  const items = order.items.map(item => {
    const p = byId.get(item.product_id);
    if (!p || p.hidden === true || ["unavailable","out_of_stock","discontinued"].includes(p.availability_status) || p.availability === "-") throw new TypeError("Product unavailable: "+item.product_id);
    if (p.currency !== "UAH" || typeof p.price !== "number" || !Number.isFinite(p.price) || p.price <= 0 || p.price > 10000000) throw new TypeError("Price unavailable: "+item.product_id);
    if (typeof p.title !== "string" || !p.title.trim() || p.title.length > 1000) throw new TypeError("Invalid catalog title");
    const verified = Array.isArray(p.sizes) ? p.sizes.filter(s=>typeof s==="string" && s.trim()).map(s=>s.trim()) : [];
    if (verified.length && !verified.includes(item.size)) throw new TypeError("Select available size: "+item.product_id);
    const unit = Math.round(p.price*100);
    if (Math.abs(p.price*100-unit)>0.00001) throw new TypeError("Invalid catalog price precision");
    const subtotal = unit*item.quantity;
    total += subtotal;
    return {...item,title:p.title,unit_price_minor:unit,subtotal_minor:subtotal,size_verified:verified.length>0,availability_status:typeof p.availability_status==="string"?p.availability_status:"unknown"};
  });
  if (!Number.isSafeInteger(total)) throw new TypeError("Invalid order total");
  return {items,total_minor:total,currency:"UAH"};
}
