import assert from "node:assert/strict";
import XLSX from "xlsx-js-style";
import {
  buildInlineExcelImportPrompt,
  extractSpreadsheetTables,
  parseSpreadsheetDeterministically
} from "./excel-prospect-import.js";
import { lfindResultSchema } from "./routes/lead-finder.js";

// 1) 多 Sheet Excel 解析 + 合并重复公司
const wb = XLSX.utils.book_new();
XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([
  ["展会客户整理表（2026）"],
  ["公司名称", "国家", "官网", "联系人", "邮箱", "主营业务"],
  ["Delta Coatings GmbH", "Germany", "delta-coatings.de", "Hans Weber", "hans@delta-coatings.de", "Powder coating"],
  ["Nile Metal Works", "Egypt", "https://nilemetal.eg", "Omar Ali", "procurement@nilemetal.eg", "Metal fabrication"],
  ["", "Egypt", "", "", "", "空公司行应跳过"]
]), "欧洲与中东");
XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([
  ["Company", "Phone", "Notes"],
  ["Delta Coatings GmbH", "+49 40 1234567", "Met at booth B12"]
]), "补充电话");

const xlsxBuffer = XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;
const extracted = extractSpreadsheetTables(xlsxBuffer, "expo-leads.xlsx");
assert.equal(extracted.sheets.length, 2);
assert.ok(extracted.serializedText.includes("Delta Coatings GmbH"));
assert.ok(extracted.serializedText.includes("+49 40 1234567"));

// 内联提示词绝不依赖容器磁盘路径
const prompt = buildInlineExcelImportPrompt("expo-leads.xlsx", extracted.serializedText);
assert.ok(!prompt.includes("file://"), "内联提示词不应包含本地 file:// 路径");
assert.ok(prompt.includes("Do NOT run shell commands"));
assert.ok(prompt.includes("hans@delta-coatings.de"));

// 确定性全量解析器校验：合并跨 Sheet 同公司 + 跳过无公司行 + 通过 lfindResultSchema
const parsed = lfindResultSchema.parse(parseSpreadsheetDeterministically("expo-leads.xlsx", extracted.sheets));
assert.equal(parsed.opportunities.length, 2);
const delta = parsed.opportunities.find((item) => item.company === "Delta Coatings GmbH");
assert.ok(delta);
assert.equal(delta.country, "Germany");
assert.equal(delta.website, "https://delta-coatings.de");
assert.ok(delta.contactInfo.includes("hans@delta-coatings.de"));
assert.ok(delta.contactInfo.includes("+49 40 1234567"));
assert.equal(delta.confidence, 90);
assert.equal(parsed.skipped.length, 1);

// 2) UTF-8 BOM CSV 无表头兜底解析
const csvBuffer = Buffer.from("\uFEFFAcme Powder Ltd,UK,info@acmepowder.co.uk,www.acmepowder.co.uk\n", "utf8");
const csvExtracted = extractSpreadsheetTables(csvBuffer, "raw-list.csv");
const csvParsed = lfindResultSchema.parse(parseSpreadsheetDeterministically("raw-list.csv", csvExtracted.sheets));
assert.equal(csvParsed.opportunities.length, 1);
assert.equal(csvParsed.opportunities[0].company, "Acme Powder Ltd");
assert.equal(csvParsed.opportunities[0].contactInfo, "info@acmepowder.co.uk");
assert.equal(csvParsed.opportunities[0].website, "https://www.acmepowder.co.uk");

console.log("excel-prospect-import-test passed");
