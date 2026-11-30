/**
 * Docker / 远程 Runner 兼容的 Excel / CSV 名单解析与提示词构建模块。
 *
 * 为什么不能传容器本地文件路径给 CLI：
 * - 后端运行在新加坡 VPS 的 Docker 容器内，而 CLI Runner 运行在 VPS 宿主机或用户 Mac 本机，
 *   两者均无法直接访问容器内 `~/.goodjob-crm/imports/...` 路径。
 * - 因此由后端直接用 `xlsx-js-style` 读取 `.xlsx / .xls / .csv`：
 *   1) 中小表格（序列化文本 <= 14,500 字符，约 1~120 行）内联进提示词交给 CLI 智能识别，
 *      兼容任意中英文乱序表头、合并单元格与多 Sheet，且无需 Python/本地读文件权限；
 *   2) 超大表格（> 14,500 字符，超出 Runner 20,000 字符提示词上限）由后端按中英表头 +
 *      单元格形态（邮箱/网址/电话正则）确定性全量解析，避免截断丢行或报错。
 */
import XLSX from "xlsx-js-style";

export interface ExtractedSpreadsheetSheet {
  name: string;
  rows: string[][];
}

export interface ExtractedSpreadsheet {
  sheets: ExtractedSpreadsheetSheet[];
  totalRows: number;
  serializedText: string;
}

/** 超过该长度则改走后端确定性全量解析，避免触发 Runner 20,000 字符上限 */
export const INLINE_EXCEL_PROMPT_CHAR_LIMIT = 14_500;

function cleanCell(value: unknown): string {
  return String(value ?? "")
    .replace(/\r?\n/gu, " ")
    .replace(/\t+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

/** 读取 .xlsx / .xls / .csv 缓冲区，提取所有非空工作表与非空行 */
export function extractSpreadsheetTables(buffer: Buffer, filename: string): ExtractedSpreadsheet {
  const isCsv = filename.toLowerCase().endsWith(".csv");
  const workbook = isCsv
    ? XLSX.read(buffer.toString("utf8").replace(/^\uFEFF/u, ""), { type: "string", raw: false })
    : XLSX.read(buffer, { type: "buffer", raw: false, codepage: 65001 });

  const sheets: ExtractedSpreadsheetSheet[] = [];
  let totalRows = 0;

  for (const name of workbook.SheetNames || []) {
    const sheet = workbook.Sheets[name];
    if (!sheet) continue;
    const rawRows = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, defval: "" });
    const rows: string[][] = [];
    for (const rawRow of rawRows) {
      if (!Array.isArray(rawRow)) continue;
      const cells = rawRow.map(cleanCell);
      while (cells.length && !cells[cells.length - 1]) cells.pop();
      if (!cells.some(Boolean)) continue;
      rows.push(cells);
    }
    if (rows.length) {
      sheets.push({ name, rows });
      totalRows += rows.length;
    }
  }

  const lines: string[] = [];
  for (const sheet of sheets) {
    lines.push(`=== Sheet: ${sheet.name} (${sheet.rows.length} rows) ===`);
    sheet.rows.forEach((row, idx) => {
      lines.push(`R${idx + 1}\t${row.join("\t")}`);
    });
  }

  return {
    sheets,
    totalRows,
    serializedText: lines.join("\n")
  };
}

/**
 * 构建内联表格内容的 CLI 提示词（无需读取本地磁盘，兼容 Docker + 远程 Runner）。
 * 输出严格遵循 goodjob-lfind-v1，复用后端查重 / 入池 / 证据合并链路。
 */
export function buildInlineExcelImportPrompt(originalName: string, serializedText: string): string {
  const safeName = originalName.replace(/"/gu, "");
  return [
    "You are extracting B2B prospect companies from an inline spreadsheet table supplied by the user.",
    `Original file name: ${safeName}`,
    "Do NOT run shell commands, do NOT read files from disk, and do NOT browse the web. Use ONLY the inline table data below.",
    "",
    "The table may have an ARBITRARY layout: Chinese or English headers, extra title/note rows, multiple sheets, or unlabelled columns. Read every sheet and every data row.",
    "Return ONLY one valid JSON object following goodjob-lfind-v1. No markdown fences, no commentary before or after JSON.",
    "",
    "Result schema:",
    '{"version":"goodjob-lfind-v1","summary":{"target":"...","markets":[],"products":[],"customerType":"","rawFound":0,"accepted":0,"skipped":0,"noResultReason":""},"opportunities":[{"company":"...","business":"...","country":"...","website":"...","contact":"...","contactInfo":"...","description":"...","confidence":90,"qualification":"worth_following","uncertainPoints":[],"sources":[{"url":"upload://filename","title":"Excel 导入：filename","evidence":"raw row text","fields":["company","email"]}]}],"skipped":[{"company":"","reason":"missing_company","detail":"...","sourceUrl":""}],"failures":[]}',
    "",
    "Rules:",
    "- One opportunity per company row. Skip header rows, title banners, and rows without a company name.",
    "- Map columns by header meaning (company/client/organization, country/region, website/domain, contact person, email, phone/WhatsApp, business/industry/notes), and fall back to cell shape (e.g. a cell containing @ is an email, a domain/URL is a website).",
    "- contactInfo = all emails / phones / WhatsApp values found in that row, joined by \" | \". contact = contact person name, or the first email if no person name exists.",
    `- sources: exactly ONE entry per opportunity: {"url":"upload://${safeName}","title":"Excel 导入：${safeName}","evidence":"the trimmed raw cells of that row","fields":[only fields actually present, e.g. "company","email","phone","website","country","contact","business"]}.`,
    "- NEVER invent data or enrich from external knowledge. Use ONLY what is in the table below.",
    "- If the same company appears multiple times across rows/sheets, merge them into one opportunity.",
    "- summary: target = original file name, rawFound = total data rows inspected, accepted = opportunities.length, skipped = skipped rows count.",
    "- confidence: 90 when an email is present, 70 when only phone/WhatsApp is present, 50 otherwise.",
    "",
    "Inline spreadsheet data (tab-separated rows):",
    serializedText
  ].join("\n");
}

type ColumnRole = "company" | "country" | "website" | "contact" | "email" | "phone" | "business" | "notes";

const HEADER_PATTERNS: Array<{ role: ColumnRole; pattern: RegExp }> = [
  { role: "company", pattern: /^(公司|公司名|公司名称|企业|企业名称|客户|客户名称|买家|名称|company|company\s*name|organization|organisation|client|buyer|account|firm|business\s*name)$/iu },
  { role: "country", pattern: /^(国家|国家\/地区|地区|市场|country|region|market|location|nation)$/iu },
  { role: "website", pattern: /^(官网|网站|网址|域名|主页|website|web|site|url|homepage|domain)$/iu },
  { role: "email", pattern: /^(邮箱|电子邮箱|邮件|联系邮箱|email|e-mail|mail|email\s*address|contact\s*email)$/iu },
  { role: "phone", pattern: /^(电话|手机|联系电话|座机|whatsapp|tel|telephone|phone|mobile|cell|wa|contact\s*number)$/iu },
  { role: "contact", pattern: /^(联系人|姓名|负责人|采购|采购人|决策人|contact|contact\s*person|contact\s*name|name|person|buyer\s*name|pic)$/iu },
  { role: "business", pattern: /^(主营|主营业务|行业|产品|品类|业务|领域|business|industry|products?|category|sector|main\s*business)$/iu },
  { role: "notes", pattern: /^(备注|说明|简介|描述|来源|标签|notes?|remark|remarks|description|comment|comments|summary|source)$/iu }
];

const EMAIL_REGEX = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/giu;
const URL_REGEX = /(?:https?:\/\/|www\.)[^\s,;<>"]+|\b[a-z0-9][a-z0-9-]{1,62}\.(?:com|net|org|co|io|biz|info|eu|de|fr|uk|ae|sa|eg|in|cn|jp|kr|au|ca|br|mx|es|it|nl|pl|tr|za|sg|my|th|vn|id|ph|com\.[a-z]{2}|co\.[a-z]{2})(?:\/[^\s,;<>"]*)?/giu;
const PHONE_REGEX = /(?:\+?\d[\d\s\-()]{6,18}\d)/gu;

function matchHeaderRole(cell: string): ColumnRole | null {
  const normalized = cell.trim().replace(/[：:*()（）]/gu, "").trim();
  if (!normalized || normalized.length > 40) return null;
  for (const item of HEADER_PATTERNS) {
    if (item.pattern.test(normalized)) return item.role;
  }
  if (/company|公司|企业|客户名/iu.test(normalized)) return "company";
  if (/email|e-mail|邮箱|邮件/iu.test(normalized)) return "email";
  if (/website|domain|官网|网址|网站/iu.test(normalized)) return "website";
  if (/phone|mobile|whatsapp|电话|手机/iu.test(normalized)) return "phone";
  if (/country|nation|国家|地区/iu.test(normalized)) return "country";
  if (/contact|联系人|姓名/iu.test(normalized)) return "contact";
  if (/industry|business|product|主营|行业|业务/iu.test(normalized)) return "business";
  if (/note|remark|desc|备注|说明/iu.test(normalized)) return "notes";
  return null;
}

function detectHeaderRow(rows: string[][]): { headerIndex: number; roles: Map<number, ColumnRole> } {
  const scanLimit = Math.min(rows.length, 6);
  let bestIndex = -1;
  let bestRoles = new Map<number, ColumnRole>();
  for (let i = 0; i < scanLimit; i += 1) {
    const roles = new Map<number, ColumnRole>();
    rows[i].forEach((cell, col) => {
      const role = matchHeaderRole(cell);
      if (role) roles.set(col, role);
    });
    if (roles.size > bestRoles.size && (roles.size >= 2 || [...roles.values()].includes("company"))) {
      bestIndex = i;
      bestRoles = roles;
    }
  }
  return { headerIndex: bestIndex, roles: bestRoles };
}

function extractEmails(text: string): string[] {
  return [...new Set((text.match(EMAIL_REGEX) || []).map((item) => item.toLowerCase()))];
}

function extractWebsite(text: string): string {
  const withoutEmails = text.replace(EMAIL_REGEX, " ");
  const match = withoutEmails.match(URL_REGEX);
  if (!match?.[0]) return "";
  const raw = match[0].replace(/[.,;)]+$/u, "");
  return /^https?:\/\//iu.test(raw) ? raw : `https://${raw}`;
}

function extractPhones(text: string): string[] {
  const stripped = text.replace(EMAIL_REGEX, " ").replace(URL_REGEX, " ");
  return [...new Set(
    (stripped.match(PHONE_REGEX) || [])
      .map((item) => item.trim())
      .filter((item) => item.replace(/\D/gu, "").length >= 7)
  )];
}

export interface DeterministicExcelImportResult {
  version: "goodjob-lfind-v1";
  summary: {
    target: string;
    markets: string[];
    products: string[];
    customerType: string;
    rawFound: number;
    accepted: number;
    skipped: number;
    noResultReason: string;
  };
  opportunities: Array<{
    company: string;
    business: string;
    country: string;
    website: string;
    contact: string;
    contactInfo: string;
    description: string;
    confidence: number;
    qualification: "worth_following" | "review_needed" | "low_fit";
    uncertainPoints: string[];
    sources: Array<{ url: string; title: string; evidence: string; fields: string[] }>;
  }>;
  skipped: Array<{ company: string; reason: string; detail: string; sourceUrl: string }>;
  failures: Array<{ stage: string; reason: string; suggestion: string }>;
}

/** 确定性全量解析器（用于超大表格 > 14,500 字符或兜底场景） */
export function parseSpreadsheetDeterministically(
  originalName: string,
  sheets: ExtractedSpreadsheetSheet[]
): DeterministicExcelImportResult {
  const safeName = originalName.replace(/"/gu, "");
  const sourceUrl = `upload://${safeName}`;
  const sourceTitle = `Excel 导入：${safeName}`;
  const mergedByKey = new Map<string, DeterministicExcelImportResult["opportunities"][number]>();
  const skipped: DeterministicExcelImportResult["skipped"] = [];
  let rawFound = 0;

  for (const sheet of sheets) {
    const { headerIndex, roles } = detectHeaderRow(sheet.rows);
    const startRow = headerIndex >= 0 ? headerIndex + 1 : 0;

    for (let r = startRow; r < sheet.rows.length; r += 1) {
      const row = sheet.rows[r];
      if (!row.some(Boolean)) continue;
      rawFound += 1;

      let company = "";
      let country = "";
      let website = "";
      let contact = "";
      const emails: string[] = [];
      const phones: string[] = [];
      const businesses: string[] = [];
      const notes: string[] = [];

      row.forEach((cell, col) => {
        if (!cell) return;
        const role = roles.get(col);
        if (role === "company" && !company) {
          company = cell;
          return;
        }
        if (role === "country" && !country) {
          country = cell;
          return;
        }
        if (role === "website" && !website) {
          website = extractWebsite(cell) || cell;
          return;
        }
        if (role === "contact" && !contact) {
          contact = cell;
          return;
        }
        if (role === "email") {
          emails.push(...extractEmails(cell));
          return;
        }
        if (role === "phone") {
          phones.push(...extractPhones(cell));
          return;
        }
        if (role === "business") {
          businesses.push(cell);
          return;
        }
        if (role === "notes") {
          notes.push(cell);
          return;
        }

        // 未命中表头角色时按形态自动补抓
        const foundEmails = extractEmails(cell);
        if (foundEmails.length) emails.push(...foundEmails);
        if (!website) {
          const foundUrl = extractWebsite(cell);
          if (foundUrl) website = foundUrl;
        }
        const foundPhones = extractPhones(cell);
        if (foundPhones.length) phones.push(...foundPhones);
      });

      // 仅在表格未识别到「公司」表头列时，才兜底取第一列非纯数字/非邮箱/非网址文本作为公司名
      const hasCompanyColumn = [...roles.values()].includes("company");
      if (!company && !hasCompanyColumn) {
        const candidateCell = row.find((cell) =>
          cell
          && !/^\d+$/u.test(cell)
          && !cell.includes("@")
          && !/^https?:\/\//iu.test(cell)
          && !/^www\./iu.test(cell)
        );
        if (candidateCell) company = candidateCell;
      }

      const fullRowText = row.filter(Boolean).join(" | ");
      if (!emails.length) emails.push(...extractEmails(fullRowText));
      if (!website) website = extractWebsite(fullRowText);
      if (!phones.length) phones.push(...extractPhones(fullRowText));

      if (!company) {
        skipped.push({
          company: "",
          reason: "missing_company",
          detail: `第 ${r + 1} 行缺少公司名称`,
          sourceUrl
        });
        continue;
      }

      const uniqueEmails = [...new Set(emails)];
      const uniquePhones = [...new Set(phones)];
      const contactInfo = [...uniqueEmails, ...uniquePhones].join(" | ");
      const resolvedContact = contact || uniqueEmails[0] || "";
      const fields = [
        "company",
        ...(country ? ["country"] : []),
        ...(website ? ["website"] : []),
        ...(resolvedContact ? ["contact"] : []),
        ...(uniqueEmails.length ? ["email"] : []),
        ...(uniquePhones.length ? ["phone"] : []),
        ...(businesses.length ? ["business"] : [])
      ];

      const dedupeKey = company.toLowerCase().replace(/\s+/gu, " ").trim();
      const existing = mergedByKey.get(dedupeKey);
      if (existing) {
        if (!existing.country && country) existing.country = country;
        if (!existing.website && website) existing.website = website;
        if (!existing.contact && resolvedContact) existing.contact = resolvedContact;
        const combinedContacts = [...new Set([
          ...existing.contactInfo.split(/\s*\|\s*/u).filter(Boolean),
          ...uniqueEmails,
          ...uniquePhones
        ])].join(" | ");
        existing.contactInfo = combinedContacts;
        if (existing.business === "待维护" && businesses.length) existing.business = businesses.join(" / ");
        if (notes.length) {
          existing.description = [existing.description, ...notes].filter(Boolean).join("；").slice(0, 2000);
        }
        existing.confidence = Math.max(
          existing.confidence,
          uniqueEmails.length ? 90 : uniquePhones.length ? 70 : 50
        );
        continue;
      }

      mergedByKey.set(dedupeKey, {
        company: company.slice(0, 240),
        business: (businesses.join(" / ") || "待维护").slice(0, 800),
        country: (country || "未知").slice(0, 120),
        website: website.slice(0, 1200),
        contact: resolvedContact.slice(0, 160),
        contactInfo: contactInfo.slice(0, 320),
        description: (notes.join("；") || businesses.join(" / ") || `Excel 导入（${safeName}）`).slice(0, 2000),
        confidence: uniqueEmails.length ? 90 : uniquePhones.length ? 70 : 50,
        qualification: uniqueEmails.length ? "worth_following" : "review_needed",
        uncertainPoints: [],
        sources: [{
          url: sourceUrl,
          title: sourceTitle,
          evidence: fullRowText.slice(0, 1400),
          fields
        }]
      });
    }
  }

  const opportunities = [...mergedByKey.values()].slice(0, 200);
  const markets = [...new Set(opportunities.map((item) => item.country).filter((c) => c && c !== "未知"))].slice(0, 20);
  return {
    version: "goodjob-lfind-v1",
    summary: {
      target: safeName,
      markets,
      products: [],
      customerType: "",
      rawFound,
      accepted: opportunities.length,
      skipped: skipped.length,
      noResultReason: opportunities.length ? "" : "表格中未识别到包含公司名称的有效数据行"
    },
    opportunities,
    skipped: skipped.slice(0, 200),
    failures: []
  };
}
