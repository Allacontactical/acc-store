import {
  MAX_LINES, MAX_QUANTITY, MAX_SIZE, PRODUCT_ID, normalizePhone, normalizeSize, orderPrice, parseSizeStock, sizeQuantityLimit, stockKey
} from "./checkout-rules.mjs";

const STORAGE = "acc_cart_v2";
const LEGACY = "accCart";
const API_HOST = "https://allacontactical-bot.allacontactical.workers.dev";
const siteHosts = ["allacontactical.com.ua", "www.allacontactical.com.ua", "allacontactical.github.io"];
export const apiBase = ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname)
  ? new URL("./_api", location.href).href
  : location.protocol === "https:" && siteHosts.includes(location.hostname) ? API_HOST : null;

const money = cents => new Intl.NumberFormat("uk-UA", { style: "currency", currency: "UAH" }).format(cents / 100);
let catalogPromise;
let memoryCart;
let submitting = false;
let lastAttempt;
let cartRenderVersion = 0;

function read(key, storage = localStorage) {
  try { return JSON.parse(storage.getItem(key)); } catch { return null; }
}

function sanitize(items) {
  const lines = [];
  for (const item of items) {
    const id = String(item?.id), size = normalizeSize(item?.size), quantity = Number(item?.quantity);
    if (!PRODUCT_ID.test(id) || size === null || size.length > MAX_SIZE || /[\p{Cc}\p{Cf}]/u.test(size) ||
        !Number.isInteger(quantity) || quantity < 1) continue;
    const line = lines.find(entry => entry.id === id && entry.size === size);
    if (line) line.quantity = Math.min(MAX_QUANTITY, line.quantity + quantity);
    else lines.push({ id, size, quantity: Math.min(MAX_QUANTITY, quantity) });
  }
  return lines;
}

function cart() {
  if (memoryCart) return sanitize(memoryCart);
  const stored = read(STORAGE);
  if (Array.isArray(stored)) return sanitize(stored);
  const legacy = read(LEGACY);
  const items = Array.isArray(legacy) ? legacy.map(id => ({ id, size: "", quantity: 1 })) : [];
  return sanitize(items);
}

function save(items) {
  const lines = sanitize(items);
  try {
    localStorage.setItem(STORAGE, JSON.stringify(lines));
    memoryCart = null;
  } catch {
    memoryCart = lines;
  }
  updateCount();
}

function updateCount() {
  const count = cart().reduce((sum, item) => sum + item.quantity, 0);
  document.querySelectorAll("[data-acc-count]").forEach(element => { element.textContent = count; });
}

export function importAccountCart(userId, counts) {
  const key = "acc_cart_imported_" + userId;
  if (read(key) || !counts || typeof counts !== "object" || Array.isArray(counts)) return;
  const items = cart();
  for (const [id, quantity] of Object.entries(counts)) {
    const existing = items.filter(item => item.id === id).reduce((sum, item) => sum + item.quantity, 0);
    if (quantity > existing) items.push({ id, size: "", quantity: quantity - existing });
  }
  save(items);
  try { localStorage.setItem(key, "true"); } catch { /* The import can be repeated safely. */ }
}

function getCatalog(refresh = false) {
  if (refresh || !catalogPromise) {
    catalogPromise = fetch("./products.json", { cache: "no-cache" }).then(async response => {
      if (!response.ok) throw new Error("catalog");
      const data = await response.json();
      if (!Array.isArray(data)) throw new Error("catalog");
      return new Map(data.map(product => [String(product.id), product]));
    }).catch(error => {
      catalogPromise = null;
      throw error;
    });
  }
  return catalogPromise;
}

async function liveStock(products, ids) {
  const managed = [...new Set(ids)].filter(id => Array.isArray(products.get(id)?.size_stock));
  if (!managed.length || !apiBase) return products;
  let stock = {};
  try {
    const response = await fetch(apiBase + "/catalog/size-stock?ids=" + managed.join(","), { cache: "no-store" });
    if (response.ok) stock = (await response.json()).stock || {};
  } catch { /* Prevent adding managed stock if its availability cannot be confirmed. */ }
  const result = new Map(products);
  for (const id of managed) {
    const product = products.get(id);
    const remaining = parseSizeStock(stock[id]);
    result.set(id, { ...product, size_stock: remaining || product.size_stock.map(variant => ({ ...variant, quantity: 0 })) });
  }
  return result;
}

const summary = document.querySelector("#checkout-items");
const form = document.querySelector("#guest-order");
const status = document.querySelector("#checkout-status");

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function control(text, label, action) {
  const button = element("button", text, "cart-control");
  button.type = "button";
  button.setAttribute("aria-label", label);
  button.addEventListener("click", action);
  return button;
}

function setStatus(message) {
  if (status) status.textContent = message;
  else {
    let feedback = document.querySelector("#acc-cart-feedback");
    if (!feedback) {
      feedback = element("div", "", "acc-cart-feedback");
      feedback.id = "acc-cart-feedback";
      feedback.setAttribute("role", "status");
      document.body.append(feedback);
    }
    feedback.textContent = message;
    clearTimeout(feedback.hideTimer);
    feedback.hideTimer = setTimeout(() => { feedback.textContent = ""; }, 4000);
  }
}

function itemTotal(items, products) {
  const quantities = new Map();
  let total = 0;
  let valid = items.length > 0 && items.length <= MAX_LINES;
  for (const item of items) {
    const product = products.get(item.id), price = orderPrice(product);
    const key = stockKey(product, item);
    const count = (quantities.get(key) || 0) + item.quantity;
    quantities.set(key, count);
    total += (price || 0) * item.quantity;
    if (price === null || count > sizeQuantityLimit(product, item.size)) valid = false;
  }
  return { total, valid, quantities };
}

function editLine(index, change) {
  if (submitting) return;
  const items = cart();
  if (!items[index]) return;
  change(items[index]);
  save(items.filter(item => item.quantity > 0));
  renderCart();
}

function photo(product) {
  const first = product?.image || product?.images?.[0];
  const url = typeof first === "string" ? first : first?.url || first?.src;
  if (!url) return null;
  let source;
  try { source = new URL(url, location.href); } catch { return null; }
  if (!["https:", "http:"].includes(source.protocol)) return null;
  const image = element("img");
  image.src = source.href;
  image.alt = "";
  image.loading = "lazy";
  image.addEventListener("error", () => image.hidden = true);
  return image;
}

async function renderCart() {
  if (!summary) return;
  const renderVersion = ++cartRenderVersion;
  try {
    const items = cart();
    const products = await liveStock(await getCatalog(), items.map(item => item.id));
    if (renderVersion !== cartRenderVersion) return;
    const { total, valid, quantities } = itemTotal(items, products);
    const focused = summary.contains(document.activeElement) ? document.activeElement.dataset.cartFocus : null;
    const rows = items.map((item, index) => {
      const product = products.get(item.id), price = orderPrice(product);
      const title = product?.title || "Товар " + item.id;
      const row = element("article", "", "checkout-row");
      const image = photo(product);
      row.append(image || element("div", "", "checkout-photo-placeholder"));
      const details = element("div", "", "checkout-line-details");
      details.append(element("h3", title));

      const variants = parseSizeStock(product?.size_stock);
      const size = variants ? variantSelect(variants, item.size) : element("input");
      if (!variants) {
        size.value = item.size;
        size.maxLength = MAX_SIZE;
        size.placeholder = "Наприклад, XL";
      }
      const key = stockKey(product, item);
      const limit = sizeQuantityLimit(product, item.size);
      size.dataset.cartFocus = index + ":size";
      const label = element("label", variants ? "Розмір" : "Розмір (за потреби)");
      label.append(size);
      size.addEventListener("change", () => {
        const items = cart();
        const entry = items[index];
        if (!entry || submitting) return;
        const value = normalizeSize(size.value).replace(/[\p{Cc}\p{Cf}]/gu, "").slice(0, MAX_SIZE);
        const duplicate = items.some((other, position) => position !== index && other.id === entry.id && other.size === value);
        size.value = entry.size = value;
        save(items);
        if (duplicate || variants) renderCart();
      });

      const controls = element("div", "", "checkout-controls");
      const minus = control("−", "Зменшити кількість — " + title, () => editLine(index, entry => { entry.quantity--; }));
      const plus = control("+", "Збільшити кількість — " + title, () => editLine(index, entry => { entry.quantity++; }));
      const remove = control("Видалити", "Видалити — " + title, () => editLine(index, entry => { entry.quantity = 0; }));
      minus.dataset.cartFocus = index + ":minus";
      plus.dataset.cartFocus = index + ":plus";
      remove.dataset.cartFocus = index + ":remove";
      plus.disabled = price === null || quantities.get(key) >= limit;
      controls.append(minus, element("span", String(item.quantity)), plus, remove);
      details.append(label, controls);
      if (price === null) details.append(element("p", "Товар недоступний для оформлення.", "checkout-warning"));
      else {
        details.append(element("p", money(price * item.quantity), "checkout-line-price"));
        if (quantities.get(key) > limit) {
          details.append(element("p", "Доступна кількість: " + limit, "checkout-warning"));
        }
      }
      row.append(details);
      return row;
    });
    summary.replaceChildren(...(rows.length ? rows : [element("p", "Кошик порожній.")]));
    if (focused) {
      const next = [...summary.querySelectorAll("[data-cart-focus]")].find(node => node.dataset.cartFocus === focused);
      (next && !next.disabled ? next : summary).focus({ preventScroll: true });
    }
    document.querySelector("#checkout-total").textContent = money(total);
    form.hidden = !items.length;
    form.querySelector("button[type=submit]").disabled = !valid || !apiBase;
    document.querySelector("#checkout-preview").hidden = !items.length || Boolean(apiBase);
    document.querySelector("#checkout-limit").hidden = items.length <= MAX_LINES;
  } catch {
    summary.textContent = "Каталог тимчасово недоступний. Оновіть сторінку, щоб повторити спробу.";
    form.hidden = true;
  }
}

async function requestId(payload) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(payload)));
  const fingerprint = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
  const key = "acc_checkout_request";
  const previous = lastAttempt || read(key, sessionStorage);
  if (previous?.fingerprint === fingerprint) return previous.id;
  const id = crypto.randomUUID();
  lastAttempt = { fingerprint, id };
  try { sessionStorage.setItem(key, JSON.stringify(lastAttempt)); } catch { /* Retain it in this page. */ }
  return id;
}

const errors = {
  invalid_order: "Перевірте контактні дані, відділення та розміри.",
  item_unavailable: "Наявність змінилася. Перевірте товари й кількість у кошику.",
  price_changed: "Ціна змінилася. Перевірте нову суму й повторіть оформлення.",
  checkout_paused: "Оформлення замовлень тимчасово призупинено. Ваш кошик збережено.",
  too_many_orders: "Забагато спроб. Повторіть оформлення за хвилину.",
  order_unavailable: "Не вдалося підтвердити замовлення. Повторіть спробу з тими самими даними."
};

form?.addEventListener("submit", async event => {
  event.preventDefault();
  if (submitting || !apiBase) return;
  const fields = Object.fromEntries(new FormData(form));
  const phone = normalizePhone(fields.phone);
  if (!phone) {
    setStatus("Вкажіть український номер телефону у форматі +380… або 0…");
    form.elements.phone.focus();
    return;
  }

  submitting = true;
  const fieldset = form.querySelector("fieldset");
  fieldset.disabled = true;
  summary.inert = true;
  setStatus("Оформлюємо замовлення…");
  try {
    const items = cart();
    const { total, valid } = itemTotal(items, await getCatalog());
    if (!valid) {
      setStatus("Перевірте наявність і кількість товарів у кошику.");
      return;
    }
    const payload = { ...fields, phone, items, total_cents: total };
    const response = await fetch(apiBase + "/orders/guest", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(15000),
      body: JSON.stringify({ ...payload, request_id: await requestId(payload) })
    });
    const result = await response.json();
    if (!response.ok || !result.order_id) {
      setStatus(errors[result.error] || errors.order_unavailable);
      if (result.error === "price_changed" || result.error === "item_unavailable") await getCatalog(true);
      return;
    }

    const remaining = cart();
    for (const ordered of items) {
      const line = remaining.find(item => item.id === ordered.id && item.size === ordered.size);
      if (line) line.quantity -= ordered.quantity;
    }
    save(remaining.filter(item => item.quantity > 0));
    form.reset();
    lastAttempt = null;
    try { sessionStorage.removeItem("acc_checkout_request"); } catch { /* Order is already placed. */ }
    setStatus("Замовлення прийнято. Номер " + result.order_id + ". Ми зв’яжемося з вами для підтвердження.");
    status.focus();
  } catch {
    setStatus(errors.order_unavailable);
  } finally {
    fieldset.disabled = false;
    summary.inert = false;
    submitting = false;
    renderCart();
  }
});

function variantSelect(variants, current = "") {
  const select = element("select");
  const prompt = element("option", current && !variants.some(v => v.size === current)
    ? "Недоступний розмір: " + current : "Оберіть розмір");
  prompt.value = current && !variants.some(v => v.size === current) ? current : "";
  prompt.disabled = true;
  select.append(prompt, ...variants.map(variant => {
    const option = element("option", variant.size + (variant.quantity ? "" : " — немає"));
    option.value = variant.size;
    option.disabled = variant.quantity === 0;
    return option;
  }));
  select.value = current;
  select.setAttribute("aria-label", "Розмір");
  return select;
}

function chooseSize(product, variants) {
  const dialog = element("dialog", "", "acc-size-dialog");
  const form = element("form");
  form.method = "dialog";
  const select = variantSelect(variants);
  select.required = true;
  const add = element("button", "Додати до кошика");
  add.type = "submit";
  form.addEventListener("submit", event => {
    event.preventDefault();
    if (select.value) dialog.close("add");
  });
  const cancel = element("button", "Скасувати");
  cancel.type = "button";
  cancel.addEventListener("click", () => dialog.close());
  form.append(element("h3", product.title), select, add, cancel);
  dialog.setAttribute("aria-label", "Оберіть розмір товару");
  dialog.append(form);
  document.body.append(dialog);
  return new Promise(resolve => {
    dialog.addEventListener("close", () => {
      const result = dialog.returnValue === "add" ? select.value : null;
      dialog.remove();
      resolve(result);
    }, { once: true });
    dialog.showModal();
    select.focus();
  });
}

document.addEventListener("click", async event => {
  const button = event.target.closest("[data-acc-add]");
  if (!button || button.disabled) return;
  const id = button.dataset.accAdd;
  button.disabled = true;
  try {
    const product = (await liveStock(await getCatalog(), [id])).get(id);
    if (orderPrice(product) === null) return setStatus("Цей товар зараз недоступний для оформлення.");
    const variants = parseSizeStock(product.size_stock);
    const available = variants?.filter(variant => variant.quantity > 0);
    if (available && !available.length) return setStatus("Немає доступних розмірів.");
    const size = available?.length === 1 ? available[0].size : available ? await chooseSize(product, variants) : "";
    if (size === null) return;
    const current = cart();
    const key = stockKey(product, { id, size });
    const quantity = current.filter(item => item.id === id && stockKey(product, item) === key).reduce((sum, item) => sum + item.quantity, 0);
    if (quantity >= sizeQuantityLimit(product, size)) return setStatus("Досягнуто доступну кількість цього розміру.");
    const line = current.find(item => item.id === id && item.size === size);
    if (line) line.quantity++;
    else {
      if (current.length >= MAX_LINES) return setStatus("У кошику може бути до " + MAX_LINES + " позицій.");
      current.push({ id, size, quantity: 1 });
    }
    save(current);
    setStatus("Додано до кошика");
  } catch {
    setStatus("Не вдалося додати товар. Спробуйте ще раз.");
  } finally {
    button.disabled = false;
  }
});

window.addEventListener("storage", event => {
  if (event.key === STORAGE || event.key === null) {
    updateCount();
    if (!submitting) renderCart();
  }
});
window.addEventListener("pageshow", () => {
  updateCount();
  if (!submitting) renderCart();
});
updateCount();
renderCart();
