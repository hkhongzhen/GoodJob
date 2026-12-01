/**
 * 国家感知的国际电话号码归一化工具。
 *
 * 用于挖掘/入库线索时自动补全国际区号，以及对历史存量本地号（如埃及 01220922228）
 * 在读取和拉起 WhatsApp 时即时推导出 E.164 格式（+201220922228）。
 */

const DIAL_CODE_ENTRIES: Array<[string, string]> = [
  ["egypt", "20"], ["埃及", "20"], ["eg", "20"],
  ["usa", "1"], ["united states", "1"], ["united states of america", "1"], ["america", "1"], ["美国", "1"], ["us", "1"],
  ["canada", "1"], ["加拿大", "1"], ["ca", "1"],
  ["uk", "44"], ["united kingdom", "44"], ["great britain", "44"], ["england", "44"], ["英国", "44"], ["gb", "44"],
  ["germany", "49"], ["deutschland", "49"], ["德国", "49"], ["de", "49"],
  ["france", "33"], ["法国", "33"], ["fr", "33"],
  ["australia", "61"], ["澳大利亚", "61"], ["澳洲", "61"], ["au", "61"],
  ["south africa", "27"], ["南非", "27"], ["za", "27"],
  ["uae", "971"], ["united arab emirates", "971"], ["阿联酋", "971"], ["ae", "971"],
  ["saudi arabia", "966"], ["ksa", "966"], ["沙特", "966"], ["沙特阿拉伯", "966"], ["sa", "966"],
  ["india", "91"], ["印度", "91"], ["in", "91"],
  ["vietnam", "84"], ["viet nam", "84"], ["越南", "84"], ["vn", "84"],
  ["japan", "81"], ["日本", "81"], ["jp", "81"],
  ["south korea", "82"], ["korea", "82"], ["republic of korea", "82"], ["韩国", "82"], ["kr", "82"],
  ["china", "86"], ["中国", "86"], ["cn", "86"],
  ["italy", "39"], ["意大利", "39"], ["it", "39"],
  ["spain", "34"], ["西班牙", "34"], ["es", "34"],
  ["netherlands", "31"], ["holland", "31"], ["荷兰", "31"], ["nl", "31"],
  ["belgium", "32"], ["比利时", "32"], ["be", "32"],
  ["poland", "48"], ["波兰", "48"], ["pl", "48"],
  ["sweden", "46"], ["瑞典", "46"], ["se", "46"],
  ["switzerland", "41"], ["瑞士", "41"], ["ch", "41"],
  ["austria", "43"], ["奥地利", "43"], ["at", "43"],
  ["brazil", "55"], ["巴西", "55"], ["br", "55"],
  ["mexico", "52"], ["墨西哥", "52"], ["mx", "52"],
  ["turkey", "90"], ["türkiye", "90"], ["turkiye", "90"], ["土耳其", "90"], ["tr", "90"],
  ["indonesia", "62"], ["印度尼西亚", "62"], ["印尼", "62"], ["id", "62"],
  ["thailand", "66"], ["泰国", "66"], ["th", "66"],
  ["malaysia", "60"], ["马来西亚", "60"], ["my", "60"],
  ["singapore", "65"], ["新加坡", "65"], ["sg", "65"],
  ["philippines", "63"], ["菲律宾", "63"], ["ph", "63"],
  ["pakistan", "92"], ["巴基斯坦", "92"], ["pk", "92"],
  ["russia", "7"], ["russian federation", "7"], ["俄罗斯", "7"], ["ru", "7"],
  ["nigeria", "234"], ["尼日利亚", "234"], ["ng", "234"],
  ["kenya", "254"], ["肯尼亚", "254"], ["ke", "254"],
  ["morocco", "212"], ["摩洛哥", "212"], ["ma", "212"],
  ["israel", "972"], ["以色列", "972"], ["il", "972"],
  ["qatar", "974"], ["卡塔尔", "974"], ["qa", "974"],
  ["kuwait", "965"], ["科威特", "965"], ["kw", "965"],
  ["oman", "968"], ["阿曼", "968"], ["om", "968"],
  ["new zealand", "64"], ["新西兰", "64"], ["nz", "64"],
  ["chile", "56"], ["智利", "56"], ["cl", "56"],
  ["colombia", "57"], ["哥伦比亚", "57"], ["co", "57"],
  ["argentina", "54"], ["阿根廷", "54"], ["ar", "54"],
  ["peru", "51"], ["秘鲁", "51"], ["pe", "51"]
];

const DIAL_CODE_MAP = new Map<string, string>(DIAL_CODE_ENTRIES);

export function countryDialCode(country?: string): string {
  const clean = String(country || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/gu, " ");
  if (!clean) return "";
  const direct = DIAL_CODE_MAP.get(clean);
  if (direct) return direct;
  // 支持 "Egypt (EG)" 或 "埃及 / Egypt" 之类的组合写法
  const tokens = clean.split(/[/()（）,，·|]+/u).map((item) => item.trim()).filter(Boolean);
  for (const token of tokens) {
    const hit = DIAL_CODE_MAP.get(token);
    if (hit) return hit;
  }
  return "";
}

const E164_DIGITS_RE = /^[1-9]\d{7,14}$/u;

export function normalizeInternationalPhone(rawPhone?: string, country?: string): string {
  const trimmed = String(rawPhone || "").trim();
  if (!trimmed) return "";
  const digits = trimmed.replace(/\D/gu, "");
  if (!digits) return "";

  if (trimmed.startsWith("+")) {
    return E164_DIGITS_RE.test(digits) ? `+${digits}` : "";
  }

  if (digits.startsWith("00")) {
    const withoutPrefix = digits.slice(2).replace(/^0+/u, "");
    return E164_DIGITS_RE.test(withoutPrefix) ? `+${withoutPrefix}` : "";
  }

  const dialCode = countryDialCode(country);
  if (dialCode) {
    if (
      digits.startsWith(dialCode)
      && digits.length >= dialCode.length + 6
      && digits.length <= 15
      && E164_DIGITS_RE.test(digits)
    ) {
      return `+${digits}`;
    }
    const local = digits.replace(/^0+/u, "");
    if (local) {
      const combined = `${dialCode}${local}`;
      if (E164_DIGITS_RE.test(combined)) {
        return `+${combined}`;
      }
    }
  }

  return E164_DIGITS_RE.test(digits) ? `+${digits}` : "";
}

export function formatPhoneForStorage(rawPhone?: string, country?: string): string {
  return normalizeInternationalPhone(rawPhone, country) || String(rawPhone || "").trim();
}
