import { isCatalogImage, readCatalogCard } from "./catalog.mjs";

const storefront = "https://allacontactical.com.ua";
const productHost = "https://allacontactical-bot.allacontactical.workers.dev";
const escape = value => String(value ?? "").replace(/[&<>"']/g, character =>
  ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;" })[character]);

function descriptionFor(product) {
  const plain = String(product.description || "").replace(/<[^>]*>/g," ")
    .replace(/\*\*/g,"").replace(/\s+/g," ").trim();
  return Array.from(plain || product.title || "Екіпірування ACC").slice(0,180).join("");
}

export async function productPage(request, env, id) {
  const row = /^\d{1,20}$/.test(id) ? await readCatalogCard(env.DB,id) : null;
  const product = row?.product.hidden !== true ? row?.product : null;
  const url = productHost + "/product/" + encodeURIComponent(id);
  const name = product?.title || "Товар недоступний";
  const title = name + " | AllaconTactical";
  const description = product ? descriptionFor(product) : "Цей товар зараз недоступний у каталозі ACC.";
  const cover = [product?.image, ...(product?.images || [])].find(isCatalogImage);
  const destination = product ? storefront + "/catalog.html?product=" + encodeURIComponent(id) : storefront + "/catalog.html";
  const price = product && Number(product.price) > 0
    ? new Intl.NumberFormat("uk-UA",{maximumFractionDigits:2}).format(product.price)+" грн" : "";
  const markup = `<!doctype html><html lang="uk"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escape(title)}</title><meta name="description" content="${escape(description)}">
${product ? `<link rel="canonical" href="${escape(url)}">
<meta property="og:type" content="product"><meta property="og:title" content="${escape(title)}">
<meta property="og:description" content="${escape(description)}"><meta property="og:url" content="${escape(url)}">
${cover?`<meta property="og:image" content="${escape(cover)}"><meta property="og:image:alt" content="${escape(name)}"><meta name="twitter:card" content="summary_large_image">`:""}` : '<meta name="robots" content="noindex">'}
<style>body{background:#171b16;color:#f4f2eb;font:16px/1.55 system-ui,sans-serif;margin:0}header{padding:1rem;border-bottom:1px solid #4d5b44}main,header>div{max-width:900px;margin:auto;padding:0 1rem}main{padding-top:1.4rem;padding-bottom:2rem}a{color:#f4ab63}article{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:1.3rem}img{display:block;width:100%;max-height:560px;object-fit:contain;border-radius:6px;background:#23291f}h1{font-size:clamp(1.3rem,4vw,2rem);margin:0 0 1rem}.cta{display:inline-block;background:#f28c28;color:#171b16;border-radius:4px;padding:.65rem .95rem;font-weight:700;text-decoration:none}@media(max-width:700px){article{display:block}img{max-height:45vh;margin-bottom:1.1rem}}</style></head>
<body><header><div><a href="${storefront}/">AllaconTactical</a></div></header><main><article>${cover?`<img src="${escape(cover)}" alt="${escape(name)}" fetchpriority="high">`:""}<section>
<h1>${escape(name)}</h1><p>${escape(description)}</p>${price?`<p><strong>${escape(price)}</strong></p>`:""}
<a class="cta" href="${escape(destination)}">${product?"Відкрити товар у магазині":"Відкрити каталог"}</a></section></article></main></body></html>`;
  return new Response(request.method === "HEAD" ? null : markup, {status:product?200:404,headers:{
    "Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store","X-Content-Type-Options":"nosniff",
    "Content-Security-Policy":"default-src 'none'; img-src https:; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
  }});
}
