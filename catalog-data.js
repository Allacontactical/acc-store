(function () {
  "use strict";
  const hosts = new Set(["allacontactical.com.ua", "www.allacontactical.com.ua", "allacontactical.github.io"]);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);
  const endpoint = local ? "./_api/catalog/products"
    : location.protocol === "https:" && hosts.has(location.hostname)
      ? "https://allacontactical-bot.allacontactical.workers.dev/catalog/products"
      : "./products.json";

  // Temporary storefront hold for the two FINNHUNT XL listings pending pickup.
  const heldIds = new Set(["3259489794", "9000000000000294"]);
  window.accFetchCatalog = async () => {
    const response = await fetch(endpoint, { cache: "no-store" });
    if (!response.ok) return response;
    const products = await response.json();
    const visible = Array.isArray(products)
      ? products.filter(item => !heldIds.has(String(item?.id)))
      : products;
    return new Response(JSON.stringify(visible), {
      headers: { "Content-Type": "application/json; charset=utf-8" }
    });
  };
})();
