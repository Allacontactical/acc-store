(function () {
  "use strict";

  const key = "accFavorites";
  const validId = value => /^\d{1,20}$/.test(String(value));
  let favorites = new Set();
  let storageAvailable = true;
  function read() {
    try {
      const list = JSON.parse(localStorage.getItem(key) || "[]");
      favorites = new Set(Array.isArray(list) ? list.filter(validId).map(String) : []);
    } catch { storageAvailable = false; }
  }
  read();

  function productURL(id) {
    return "https://allacontactical-bot.allacontactical.workers.dev/product/" + encodeURIComponent(id);
  }
  function status(message) {
    let region = document.getElementById("acc-product-feedback");
    if (!region) {
      region = document.createElement("p");
      region.id = "acc-product-feedback";
      region.className = "acc-cart-feedback";
      region.setAttribute("role","status");
      document.body.append(region);
    }
    region.textContent = message;
    clearTimeout(region.timer);
    region.timer = setTimeout(() => { region.textContent = ""; },3500);
  }
  function refresh() {
    for (const control of document.querySelectorAll("[data-favorite-id]")) {
      const saved = favorites.has(control.dataset.favoriteId);
      control.setAttribute("aria-pressed",String(saved));
      control.textContent = saved ? "♥ В обраному" : "♡ В обране";
    }
    for (const count of document.querySelectorAll("[data-acc-favorite-count]")) count.textContent = favorites.size;
    document.dispatchEvent(new Event("acc:favorites"));
  }
  function toggle(id) {
    if (favorites.has(id)) favorites.delete(id);
    else favorites.add(id);
    if (storageAvailable) {
      try { localStorage.setItem(key,JSON.stringify([...favorites])); }
      catch { storageAvailable = false; }
    }
    if (!storageAvailable) status("Браузер блокує збереження. Обране доступне до закриття цієї сторінки.");
    refresh();
  }
  function manualCopy(url) {
    const dialog=document.createElement("dialog");
    dialog.className="acc-size-dialog";
    dialog.setAttribute("aria-label","Скопіюйте посилання");
    const label=document.createElement("label");
    label.textContent="Скопіюйте посилання";
    const input=document.createElement("input");
    input.type="url";input.readOnly=true;input.value=url;
    const close=document.createElement("button");
    close.type="button";close.textContent="Закрити";
    close.onclick=()=>dialog.close();
    label.append(input);dialog.append(label,close);
    dialog.addEventListener("close",()=>dialog.remove(),{once:true});
    document.body.append(dialog);dialog.showModal();input.focus();input.select();
  }
  async function copy(url) {
    try { await navigator.clipboard.writeText(url);status("Посилання скопійовано."); }
    catch { manualCopy(url); }
  }
  function control(label, action) {
    const button=document.createElement("button");
    button.type="button";button.textContent=label;button.addEventListener("click",action);
    return button;
  }
  function showVariants(parent, product) {
    const title = parent.querySelector("h2, h3");
    if (!title) return;
    const brand = String(product.brand || "").trim();
    if (brand && !parent.querySelector(".product-brand")) {
      const line = document.createElement("p");
      line.className = "product-brand";
      line.textContent = "Бренд: " + brand;
      title.after(line);
    }
    if (product.availability_status !== "in_stock" || !Array.isArray(product.size_stock)) return;
    const sizes = product.size_stock.filter(v => v && Number(v.quantity) > 0)
      .map(v => String(v.size ?? "").trim()).filter(Boolean);
    if (!sizes.length || parent.querySelector(".acc-sizes")) return;
    const row = document.createElement("div");
    row.className = "acc-sizes";
    row.style.cssText = "margin:6px 0 10px;font-weight:700;line-height:1.5;overflow-wrap:anywhere";
    row.textContent = (sizes.length === 1 ? "Розмір: " : "Розміри: ") + sizes.join(" · ");
    (parent.querySelector(".product-brand") || title).after(row);
  }

  function attach(parent, product) {
    showVariants(parent, product);
    const id=String(product.id);
    if (!validId(id)) return;
    const url=productURL(id), tools=document.createElement("div");
    tools.className="product-card-actions acc-product-actions";
    const favorite=control(favorites.has(id)?"♥ В обраному":"♡ В обране",()=>toggle(id));
    favorite.dataset.favoriteId=id;favorite.setAttribute("aria-pressed",String(favorites.has(id)));
    const share=control("Поділитися",async()=>{
      if (typeof navigator.share==="function") {
        try { await navigator.share({title:product.title,url});return; }
        catch (error) { if(error.name==="AbortError")return; }
      }
      await copy(url);
    });
    const direct=document.createElement("a");
    direct.href=url;direct.textContent="Сторінка товару";
    tools.append(favorite,share,control("Копіювати посилання",()=>copy(url)),direct);
    parent.append(tools);
  }
  function header() {
    const existing=document.getElementById("favoritesToggle");
    const cart=document.querySelector('header a[href$="checkout.html"]');
    if(!existing&&!cart)return;
    const link=document.createElement("a"), count=document.createElement("b");
    link.href="./catalog.html?favorites=1";
    link.className=existing?.className || "acc-favorites-link";
    count.dataset.accFavoriteCount="";
    link.append("♡ Обране ",count);
    if(existing) existing.replaceWith(link); else cart.closest("header").append(link);
    refresh();
  }
  window.addEventListener("storage",event=>{if(event.key===key||event.key===null){read();refresh();}});
  document.addEventListener("DOMContentLoaded",header,{once:true});
  window.ACCProductActions={attach,has:id=>favorites.has(String(id))};
})();
