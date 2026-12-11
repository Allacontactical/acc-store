(function () {
  "use strict";

  const blockTags = new Set("P DIV BR UL OL LI H3 H4 HR TABLE CAPTION THEAD TBODY TFOOT TR TH TD".split(" "));
  const allowedTags = new Set([...blockTags, "STRONG", "B", "EM", "I", "A"]);
  const ignoredTags = new Set(["SCRIPT", "STYLE", "IFRAME", "OBJECT", "EMBED", "SVG", "FORM", "TEMPLATE"]);
  const summaryLimit = 240;

  function appendInline(parent, text) {
    text = text.replace(/\\\*/g, "*");
    const strongPattern = /\*\*([^*\r\n]+)\*\*/g;
    let position = 0;
    for (const match of text.matchAll(strongPattern)) {
      parent.append(text.slice(position, match.index));
      const strong = document.createElement("strong");
      strong.textContent = match[1];
      parent.append(strong);
      position = match.index + match[0].length;
    }
    parent.append(text.slice(position));
  }

  function appendPlainBlocks(parent, text) {
    let block = null;
    for (const line of text.split(/\r?\n/)) {
      const heading = line.match(/^\s*(#{1,6})[ \t]+(.+)$/);
      const bullet = line.match(/^\s*[-*+][ \t]+(.+)$/);
      if (!line.trim()) {
        block = null;
      } else if (heading) {
        const element = document.createElement(heading[1].length <= 2 ? "h3" : "h4");
        appendInline(element, heading[2]);
        parent.append(element);
        block = null;
      } else if (bullet) {
        if (block?.tagName !== "UL") {
          block = document.createElement("ul");
          parent.append(block);
        }
        const item = document.createElement("li");
        appendInline(item, bullet[1]);
        block.append(item);
      } else {
        if (block?.tagName === "P") {
          block.append(document.createElement("br"));
        } else {
          block = document.createElement("p");
          parent.append(block);
        }
        appendInline(block, line);
      }
    }
  }

  function copyClean(source, target) {
    for (const node of source.childNodes) {
      if (node.nodeType === Node.TEXT_NODE) {
        appendInline(target, node.nodeValue);
        continue;
      }
      if (node.nodeType !== Node.ELEMENT_NODE || ignoredTags.has(node.tagName)) continue;
      const tag = /^H[1-6]$/.test(node.tagName) ? (/^H[1-3]$/.test(node.tagName) ? "H3" : "H4") : node.tagName;
      const href = tag === "A" ? node.getAttribute("href") : null;
      if (!allowedTags.has(tag) || (tag === "A" && !/^https:\/\//i.test(href || ""))) {
        copyClean(node, target);
        continue;
      }
      const element = document.createElement(tag.toLowerCase());
      if (href) {
        element.href = href;
        element.target = "_blank";
        element.rel = "noopener noreferrer";
      }
      copyClean(node, element);
      target.append(element);
    }
  }

  function descriptionFragment(source) {
    const template = document.createElement("template");
    template.innerHTML = String(source || "").replace(/\\([<>])/g, "$1");
    const fragment = document.createDocumentFragment();
    if (template.content.childElementCount) {
      copyClean(template.content, fragment);
    } else {
      appendPlainBlocks(fragment, template.content.textContent);
    }
    return fragment;
  }

  function textForSummary(root) {
    const parts = [];
    function visit(node) {
      if (node.nodeType === Node.TEXT_NODE) {
        parts.push(node.nodeValue);
        return;
      }
      const block = blockTags.has(node.tagName);
      if (block) parts.push(" ");
      for (const child of node.childNodes) visit(child);
      if (block) parts.push(" ");
    }
    visit(root);
    return parts.join("").replace(/\s+/g, " ").trim();
  }

  function shorten(characters) {
    const cut = characters.slice(0, summaryLimit - 1).join("");
    const boundary = cut.lastIndexOf(" ");
    return (boundary > 144 ? cut.slice(0, boundary) : cut).trimEnd() + "…";
  }

  function render(container, product) {
    const russian = /(?:^|;\s*)googtrans=[^;]*\/ru(?:;|$)/.test(document.cookie);
    const source = (russian && product.description_ru) || product.description || product.description_ru;
    const full = descriptionFragment(source);
    const text = textForSummary(full);
    if (!text) return;

    const characters = Array.from(text);
    const preview = document.createElement("p");
    preview.className = "product-description";
    preview.textContent = characters.length > summaryLimit
      ? shorten(characters)
      : text;

    const details = document.createElement("details");
    details.className = "product-full-description";
    const summary = document.createElement("summary");
    summary.textContent = "Повний опис";
    const content = document.createElement("div");
    content.className = "product-full-description-text";
    content.append(full);
    details.append(summary, content);
    container.append(preview, details);
  }

  window.ACCProductDescription = { render };
})();
