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

  const canonicalHost = "https://allacontactical.com.ua";
  let categoryPageIds;
  let sitemapPageIds;
  function canonicalURL(id) {
    return canonicalHost + "/products/" + encodeURIComponent(id) + "/";
  }
  function productURL(id) {
    return "https://allacontactical-bot.allacontactical.workers.dev/product/" + encodeURIComponent(id);
  }
  // Only link to generated static product pages known to the current site.
  // Catalog updates can arrive before the Pages sync; the Worker remains the
  // usable fallback for such products rather than creating broken SEO links.
  function listedOnCategory(id) {
    if (!categoryPageIds) {
      categoryPageIds = new Set();
      for (const link of document.querySelectorAll('a[href^="/products/"]')) {
        const match = /^\/products\/(\d{1,20})\/$/.exec(link.getAttribute("href") || "");
        if (match) categoryPageIds.add(match[1]);
      }
    }
    return categoryPageIds.has(id);
  }
  function publishedInSitemap(id) {
    if (!sitemapPageIds) {
      sitemapPageIds = fetch("/sitemap.xml", {cache: "no-cache"})
        .then(response => {
          if (!response.ok) throw new Error("sitemap");
          return response.text();
        })
        .then(source => {
          const xml = new DOMParser().parseFromString(source, "application/xml");
          const ids = new Set();
          for (const node of xml.getElementsByTagNameNS("*", "loc")) {
            const match = /^https:\/\/allacontactical\.com\.ua\/products\/(\d{1,20})\/$/.exec(node.textContent.trim());
            if (match) ids.add(match[1]);
          }
          return ids;
        })
        .catch(() => new Set());
    }
    return sitemapPageIds.then(ids => ids.has(id));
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
    const knownPage=listedOnCategory(id);
    let url=knownPage ? canonicalURL(id) : productURL(id);
    const tools=document.createElement("div");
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
    if (!knownPage) {
      publishedInSitemap(id).then(published => {
        if (!published) return;
        url=canonicalURL(id);
        direct.href=url;
      });
    }
    tools.append(favorite,share,control("Копіювати посилання",()=>copy(url)),direct);
    parent.append(tools);
  }
  window.addEventListener("storage",event=>{if(event.key===key||event.key===null){read();refresh();}});
  document.addEventListener("DOMContentLoaded",refresh,{once:true});
  window.ACCProductActions={attach,has:id=>favorites.has(String(id))};
})();
