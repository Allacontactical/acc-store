(function () {
  "use strict";
  const hosts = new Set(["allacontactical.com.ua", "www.allacontactical.com.ua", "allacontactical.github.io"]);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);
  const endpoint = local ? "./_api/catalog/products"
    : location.protocol === "https:" && hosts.has(location.hostname)
      ? "https://allacontactical-bot.allacontactical.workers.dev/catalog/products"
      : "./products.json";

  window.accFetchCatalog = () => fetch(endpoint, { cache: "no-store" });
})();
