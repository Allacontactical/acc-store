(function () {
  "use strict";
  const hosts = new Set(["allacontactical.com.ua", "www.allacontactical.com.ua", "allacontactical.github.io"]);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);
  const endpoint = local ? "./_api/catalog/products"
    : location.protocol === "https:" && hosts.has(location.hostname)
      ? "https://allacontactical-bot.allacontactical.workers.dev/catalog/products"
      : "./products.json";

  // Owner-approved storefront copy until the source description is edited.
  const copy = {
    "title": "Чоловіче худі Presleys Outdoors XXL (2XL) — для полювання та міста",
    "description": "<p><strong>Зранку — на природу, вдень — у справах, увечері — біля багаття. Одне худі для різних моментів вашого життя.</strong></p>\n<p>Presleys Outdoors — оливкова чоловіча толстовка з мисливським принтом для тих, хто навіть у місті залишається душею на природі. Стриманий колір і класичний силует легко поєднати з польовими штанами або джинсами.</p>\n<h3>Комфорт у кожній деталі</h3>\n<ul><li><strong>Капюшон зі шнурком</strong> можна стягнути, коли здіймається вітер.</li><li><strong>У просторій кишені-кенгуру</strong> зручно зігріти руки на ранковій прогулянці.</li><li><strong>Еластичні манжети та нижній пояс</strong> допомагають зберегти зручну посадку.</li><li><strong>Принт Presleys Outdoors</strong> із силуетом оленя на оливковій тканині підкреслює мисливський стиль.</li></ul>\n<h3>Де стане у пригоді?</h3>\n<p>У суху осінню чи весняну погоду носіть худі як верхній шар на полюванні, риболовлі чи за містом. Узимку його можна вдягнути під куртку, якщо вона залишає достатньо місця для руху.</p>\n<p><strong>Розмір XXL (2XL) · Колір оливковий</strong></p>\n<p>Сумніваєтеся, чи підійде XXL? Напишіть нам ширину вашої улюбленої толстовки під пахвами. Допоможемо порівняти заміри перед замовленням.</p>\n<p><strong>Замовляйте на AllaconTactical</strong> або <a href=\"https://t.me/Allacontactical_bot\">напишіть у Telegram</a>.</p>\n<p>066 741 26 93 · 096 742 15 64</p>",
    "description_ru": "<p><strong>Утром — на природу, днём — по делам, вечером — к костру. Одно худи для разных моментов вашей жизни.</strong></p><p>Presleys Outdoors — оливковая мужская толстовка с охотничьим принтом для тех, кто даже в городе душой остаётся на природе. Сочетается с полевыми брюками и джинсами.</p><h3>Комфорт в деталях</h3><ul><li>Капюшон можно стянуть шнурком, когда поднимается ветер.</li><li>В просторном кармане-кенгуру удобно согреть руки.</li><li>Эластичные манжеты и пояс помогают сохранить удобную посадку.</li><li>Принт Presleys Outdoors с силуэтом оленя подчёркивает охотничий стиль.</li></ul><p>В сухую погоду весной и осенью худи можно носить как верхний слой на охоте, рыбалке и прогулках. Зимой — под курткой, если позволяет посадка.</p><p><strong>Размер XXL (2XL) · Цвет оливковый</strong></p><p>Сомневаетесь в размере? Напишите ширину любимой толстовки под мышками. Поможем сверить замеры.</p><p>Заказывайте на AllaconTactical или <a href=\"https://t.me/Allacontactical_bot\">напишите в Telegram</a>. 066 741 26 93 · 096 742 15 64</p>"
};
  window.accFetchCatalog = async () => {
    const response = await fetch(endpoint, { cache: "no-store" });
    if (!response.ok) return response;
    const rows = await response.clone().json();
    const item = Array.isArray(rows) && rows.find(p => String(p.id) === "2972716649");
    if (!item || !/presleys/i.test(item.title)) return response;
    if (Number(item.price) === 3200 && item.images?.length && Array.isArray(item.images)) {
      const banner = new URL('/assets/presleys-xxl.webp', location.origin).href;
      item.images = [banner, ...item.images.filter(url => url !== banner)];
      item.image = banner;
    }
    if (item.description === "Худі Presleys — повсякденний одяг для прихильників мисливського стилю, виїздів на природу та міського використання. Його можна поєднувати з джинсами або польовими штанами залежно від сезону й особистих уподобань.\n\nПеред замовленням перевірте доступний розмір, склад тканини, посадку та особливості дизайну за фотографіями й характеристиками картки.\n\nЦікавить Presleys Hoodie? Напишіть нам, щоб уточнити наявність.\n\n\nЗамовлення та консультація:\nTelegram: https://t.me/Allacontactical_bot\nТелефони: 066 741 26 93, 096 742 15 64\nEmail: Allacontactical@gmail.com") {
      if (item.title === "ПРОДАЖ PRESLEYS HOODIE | УНІВЕРСАЛЬНИЙ КОМФОРТ ДЛЯ ПОЛЮВАННЯ ТА МІСТА") item.title = copy.title;
      item.description = copy.description;
      if (item.description_ru === "Худи Presleys — повседневная одежда для поклонников охотничьего стиля, выездов на природу и городского использования. Его можно сочетать с джинсами или полевыми брюками в зависимости от сезона и личных предпочтений.\n\nПеред заказом проверьте доступный размер, состав ткани, посадку и особенности дизайна по фотографиям и характеристикам карточки.\n\nИнтересует Presleys Hoodie? Напишите нам, чтобы уточнить наличие.\n\n\nЗаказ и консультация:\nTelegram: https://t.me/Allacontactical_bot\nТелефоны: 066 741 26 93, 096 742 15 64\nEmail: Allacontactical@gmail.com") item.description_ru = copy.description_ru;
      if (!item.availability_status && item.quantity == null && item.availability === "Уточнюйте актуальну наявність")
        item.availability = "В наявності · XXL (2XL)";
    }
    return new Response(JSON.stringify(rows), {headers: {"Content-Type":"application/json"}});
  };
})();
