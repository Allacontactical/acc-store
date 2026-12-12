import { copyFile, mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const output = join(root, "dist");
const pagesAndImages = /\.(?:html|jpe?g|png|webp|svg)$/i;
const storefrontFiles = new Set([
  "availability.css", "availability.js", "catalog-data.js", "product-actions.js", "checkout-rules.mjs", "checkout.css", "checkout.mjs",
  "product-description.css", "product-description.js", "product-gallery.css", "product-gallery.js", "products.json", "robots.txt", "sitemap.xml"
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
