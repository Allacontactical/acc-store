import { copyFile, mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const output = join(root, "dist");
const pagesAndImages = /\.(?:html|jpe?g|png|webp|svg)$/i;
const storefrontFiles = new Set([
  "availability.css", "availability.js", "catalog-data.js", "product-actions.js", "checkout-rules.mjs", "checkout.css", "checkout.mjs",
  "product-description.css", "product-description.js", "product-gallery.css", "product-gallery.js", "product-page.js", "products.json", "robots.txt", "sitemap.xml"
]);

await rm(output, { recursive: true, force: true });
await mkdir(join(output, "assets"), { recursive: true });
for (const relative of ["", "assets"]) {
  const directory = join(root, relative);
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isFile() && (pagesAndImages.test(entry.name) || (relative === "" && storefrontFiles.has(entry.name)))) {
      await copyFile(join(directory, entry.name), join(output, relative, entry.name));
    }
  }
}

// Product URLs use /products/<id>/ backed by individual static index.html files.
// Include only the public product pages, not unrelated files or deployment sources.
const productDirectory = join(root, "products");
for (const entry of await readdir(productDirectory, { withFileTypes: true })) {
  if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
  const target = join(output, "products", entry.name);
  await mkdir(target, { recursive: true });
  await copyFile(join(productDirectory, entry.name, "index.html"), join(target, "index.html"));
}
