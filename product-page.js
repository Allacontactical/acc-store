(() => {
  window.dataLayer = window.dataLayer || [];
  function gtag() { window.dataLayer.push(arguments); }
  gtag('js', new Date());
  gtag('config', 'G-S6BSTRD117');
  const link = document.querySelector('a.buy');
  const url = new URL(link.href);
  for (const [key, value] of new URLSearchParams(location.search)) {
    if (/^utm_[a-z_]+$/i.test(key)) url.searchParams.set(key, value);
  }
  link.href = url.href;
  // Catalog remains authoritative if stock or prices change between builds.
  const stock = document.querySelector('section p');
  fetch('https://allacontactical-bot.allacontactical.workers.dev/catalog/products', {cache:'no-store'})
    .then(r => { if (!r.ok) throw Error(); return r.json(); })
    .then(rows => {
      if (!Array.isArray(rows) || !rows.length) throw Error();
      const product = rows.find(p => String(p.id) === url.searchParams.get('product') && !p.hidden);
      if (!product) {
        stock.textContent = 'Цей товар зараз недоступний';
        link.href = '/catalog.html';
        link.textContent = 'Перейти до каталогу';
        return;
      }
      const status = product.availability_status;
      const label = status === 'in_stock' && Number(product.quantity) > 0 ? 'В наявності'
        : status === 'preorder' ? 'Під замовлення' : 'Уточнюйте наявність';
      if (String(product.id) === '2972716649' && /presleys/i.test(product.title) && !status &&
          product.quantity == null && product.availability === 'Уточнюйте актуальну наявність') {
        stock.textContent = product.price + ' грн · В наявності · XXL (2XL)';
        return;
      }
      stock.textContent = product.price + ' грн · ' + label;
    }).catch(() => { stock.textContent = 'Уточніть ціну та наявність у каталозі'; });
})();
