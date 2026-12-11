(function () {
  "use strict";
  var labels = {
    in_stock: "В наличии",
    expected: "Ожидается",
    out_of_stock: "Нет в наличии",
    preorder: "Під замовлення"
  };
  var messages = {
    expected: "Новая партия уже в пути. Уточните дату поступления у консультанта ACC.",
    out_of_stock: "Сейчас товара нет в наличии. Уточните возможность повторного поступления.",
    preorder: "Уточніть наявність і термін постачання у консультанта ACC.",
    in_stock: "Товар в наличии. Перед заказом уточните доступный размер и актуальные детали."
  };
  var contactUrl = "https://t.me/Allacontactical_bot";

  function enhanceCard(card) {
    var status = card.getAttribute("data-availability-status");
    if (!status || !Object.prototype.hasOwnProperty.call(labels, status)) {
      // Legacy import markers are neither confirmed stock nor delivery promises.
      var availability = card.querySelector(".availability");
      if (availability && /^(?:\+|\d+)$/.test(availability.textContent.trim())) {
        availability.textContent = "Уточніть наявність і термін відправлення";
      }
      return;
    }
    if (card.querySelector(".availability-badge")) return;
    var body = card.querySelector(".card-body") || card;
    var badge = document.createElement("span");
    badge.className = "availability-badge";
    badge.textContent = labels[status];
    var price = body.querySelector(".price, p > strong");
    if (price && price.parentNode) price.parentNode.insertBefore(badge, price);
    else body.insertBefore(badge, body.firstChild);

    var oldAvailability = body.querySelector(".availability");
    if (oldAvailability) oldAvailability.remove();

    var message = document.createElement("p");
    message.className = "availability-message";
    var date = card.getAttribute("data-expected-arrival");
    message.textContent = status === "expected" && date
      ? "Новая партия ожидается: " + date + ". Уточните поступление у консультанта ACC."
      : messages[status];
    if (badge.nextSibling) badge.parentNode.insertBefore(message, badge.nextSibling);
    else body.appendChild(message);

    if (status === "expected" || status === "out_of_stock" || status === "preorder") {
      // checkout-rules.mjs rejects these statuses. Keep one Telegram CTA
      // where the cart button would have been, and preserve telephone links.
      var add = card.querySelector("[data-acc-add]");
      var action = body.querySelector(':scope > .contact-actions > a[href="' + contactUrl + '"], :scope > a.link[href="' + contactUrl + '"]') || document.createElement("a");
      action.classList.add("availability-action", "buy");
      action.href = contactUrl;
      action.target = "_blank";
      action.rel = "noopener";
      action.textContent = status === "preorder" ? "Уточнити умови передзамовлення в Telegram" : "Уточнити надходження в Telegram";
      if (add) add.replaceWith(action);
      else if (!action.parentNode) body.appendChild(action);
    }
  }

  function run() {
    var cards = document.querySelectorAll(".card[data-availability-status]");
    Array.prototype.forEach.call(cards, enhanceCard);
  }

  function start() {
    run();
    if (window.MutationObserver && document.body) {
      var observer = new MutationObserver(run);
      observer.observe(document.body, { childList: true, subtree: true });
    }
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
}());