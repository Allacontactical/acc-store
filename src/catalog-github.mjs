export const REPO_API = "https://api.github.com/repos/Allacontactical/acc-store";
export const CATALOG_CONTENTS_URL = REPO_API + "/contents/products.json";

export async function proposeCatalogUpdate(headers, sha, products, title, importId = null) {
  async function api(path, method, data) {
    const response = await fetch(REPO_API + path, {
      method, headers: { ...headers, "Content-Type": "application/json",
        ...(path.startsWith("/contents/products.json?") && { Accept: "application/vnd.github.object+json" }) },
      body: data === undefined ? undefined : JSON.stringify(data)
    });
    if (!response.ok) {
      const error = new Error("GitHub отклонил операцию " + method + " " + path.split("/").slice(0, 2).join("/") + " (HTTP " + response.status + ")");
      error.status = response.status;
      throw error;
    }
    return response.json();
  }

  const { object: base } = await api("/git/ref/heads/main", "GET");
  const current = await api("/contents/products.json?ref=" + base.sha, "GET");
  if (current.sha !== sha) {
    const error = new Error("Каталог изменился. Откройте карточку повторно.");
    error.status = 409;
    throw error;
  }

  const branch = "acc-catalog/" + (importId === null ? "edit" : "import-" + importId) + "-" + crypto.randomUUID();
  await api("/git/refs", "POST", { ref: "refs/heads/" + branch, sha: base.sha });
  const bytes = new TextEncoder().encode(JSON.stringify(products, null, 2) + "\n");
  const chunks = [];
  for (let i = 0; i < bytes.length; i += 16384) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + 16384)));
  }
  await api("/contents/products.json", "PUT", { branch, sha, message: title, content: btoa(chunks.join("")) });
  try {
    const pull = await api("/pulls", "POST", {
      title, body: "Изменение карточки через авторизованную админ-панель ACC.", base: "main", head: branch
    });
    return { branch, pull_number: pull.number, pull_url: pull.html_url };
  } catch (error) {
    // The current publishing identity can write topic branches but cannot open PRs.
    // The owner can open the exact prepared change with their GitHub session.
    if (error.status !== 403) throw error;
    return { branch, review_required: true };
  }
}

export function articleFor(value) {
  const id = String(value);
  if (!/^\d{1,20}$/.test(id)) return "";
  // A reversible encoding also keeps legacy IDs with leading zeroes distinct.
  const number = BigInt(id);
  const zeroes = id.length - number.toString().length;
  return "A" + (zeroes ? zeroes.toString(36) + "-" : "") + number.toString(36).toUpperCase();
}
