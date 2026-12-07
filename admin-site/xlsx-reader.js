importScripts("https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js");

self.onmessage = ({ data }) => {
  try {
    const workbook = XLSX.read(data, { type: "array", cellDates: false });
    const sheetName = workbook.SheetNames.includes("Export Products Sheet") ? "Export Products Sheet" : workbook.SheetNames[0];
    if (!sheetName) throw new Error("В Excel-файле не найден лист с товарами.");
    const rows = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName], { defval: "", raw: false, blankrows: false });
    self.postMessage({ rows });
  } catch (error) {
    self.postMessage({ error: error.message });
  }
};
