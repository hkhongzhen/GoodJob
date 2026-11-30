/**
 * 自动流第 2 步（背调）的决策者邮箱优先级排序与邮箱验证门禁纯函数。
 * 独立于 DOM，供 auto-flow.ts 调用与 self-test.ts 直接单元测试。
 */
export type GateEmailVerificationStatus =
  | "DELIVERABLE"
  | "DOMAIN_VALID"
  | "INVALID"
  | "CATCH_ALL"
  | "DISPOSABLE"
  | "ROLE"
  | "UNKNOWN";

export interface GatePersonInput {
  name?: string;
  title?: string;
  email?: string;
}

export interface RankedCandidateEmail {
  email: string;
  name: string;
  title: string;
  isRole: boolean;
  isDecisionMaker: boolean;
  priority: number;
}

const GENERIC_ROLE_PREFIX_RE = /^(info|sales|contact|office|admin|support|hello|mail|enquiry|enquiries|inquiry|inquiries|service|services|marketing|hr|export|import|general|reception|noreply|no-reply|webmaster|help|team|customerservice|customercare|orders|billing|accounts)@/i;
const BUYER_ROLE_PREFIX_RE = /^(purchasing|procurement|buyer|sourcing|supply|supplychain|vendor|suppliers|rfq|tender|tenders|operations|production)@/i;
const DECISION_MAKER_TITLE_RE = /\b(ceo|chief\s+(?:executive|operating|procurement|supply|technical)|owner|founder|co-founder|president|vice\s+president|vp\b|managing\s+director|general\s+manager|plant\s+manager|factory\s+manager|operations?\s+(?:director|manager|head)|production\s+(?:director|manager|head)|technical\s+(?:director|manager|head)|purchasing|procurement|sourcing|supply\s+chain|buyer|material\s+manager|head\s+of\s+(?:purchasing|procurement|operations|production|supply))\b|采购|供应|总经理|董事|老板|厂长|生产总监|技术总监|运营总监|决策/i;
const EMAIL_SYNTAX_RE = /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i;

export function isAutoFlowRoleEmail(email?: string): boolean {
  const value = String(email || "").trim().toLowerCase();
  return Boolean(value) && (GENERIC_ROLE_PREFIX_RE.test(value) || BUYER_ROLE_PREFIX_RE.test(value));
}

export function isAutoFlowBuyerRoleEmail(email?: string): boolean {
  const value = String(email || "").trim().toLowerCase();
  return Boolean(value) && BUYER_ROLE_PREFIX_RE.test(value);
}

export function isAutoFlowDecisionMakerTitle(title?: string): boolean {
  const value = String(title || "").trim();
  return Boolean(value) && DECISION_MAKER_TITLE_RE.test(value);
}

/**
 * 将候选公司所有公开邮箱按外贸触达价值严格排序：
 * 0: 具名决策者/采购负责人个人邮箱
 * 1: 其他具名联系人个人邮箱
 * 2: 未具名个人邮箱
 * 3: 采购职能邮箱（purchasing@ / procurement@ / sourcing@）
 * 4: 通用角色邮箱（info@ / sales@ / contact@ 等兜底）
 */
export function rankAutoFlowCandidateEmails(input: {
  people?: GatePersonInput[];
  extraEmails?: string[];
  existingEmail?: string;
}): RankedCandidateEmail[] {
  const byEmail = new Map<string, RankedCandidateEmail>();

  const upsert = (rawEmail: string, name = "", title = "") => {
    const email = String(rawEmail || "").trim().toLowerCase();
    if (!email || !EMAIL_SYNTAX_RE.test(email)) return;
    const cleanName = String(name || "").trim();
    const cleanTitle = String(title || "").trim();
    const isRole = isAutoFlowRoleEmail(email);
    const isBuyerRole = isAutoFlowBuyerRoleEmail(email);
    const isDecisionMaker = !isRole && isAutoFlowDecisionMakerTitle(cleanTitle);
    const priority = !isRole
      ? (isDecisionMaker ? 0 : cleanName ? 1 : 2)
      : (isBuyerRole ? 3 : 4);
    const prev = byEmail.get(email);
    if (!prev || priority < prev.priority || (priority === prev.priority && !prev.name && cleanName)) {
      byEmail.set(email, {
        email,
        name: cleanName || prev?.name || "",
        title: cleanTitle || prev?.title || "",
        isRole,
        isDecisionMaker: isDecisionMaker || Boolean(prev?.isDecisionMaker),
        priority: prev ? Math.min(prev.priority, priority) : priority
      });
    }
  };

  for (const person of input.people || []) {
    upsert(person.email || "", person.name || "", person.title || "");
  }
  for (const email of input.extraEmails || []) {
    upsert(email);
  }
  if (input.existingEmail) {
    upsert(input.existingEmail);
  }

  return Array.from(byEmail.values()).sort((a, b) => a.priority - b.priority);
}

/**
 * 判定单个邮箱验证结果是否放行：
 * - INVALID / DISPOSABLE 一律判不通过；
 * - 命中团队配置的 blockStatuses（如 CATCH_ALL / UNKNOWN / ROLE）判不通过；
 * - 若团队拦截 ROLE 且邮箱被识别为角色邮箱（isRole），也判不通过。
 */
export function evaluateEmailVerificationGate(
  result: { status: GateEmailVerificationStatus; isRole?: boolean; reason?: string } | null | undefined,
  blockStatuses: GateEmailVerificationStatus[] = ["INVALID", "DISPOSABLE"]
): { passed: boolean; reason: string } {
  if (!result) {
    return { passed: false, reason: "未返回验证结果" };
  }
  const blocked = new Set<GateEmailVerificationStatus>(["INVALID", "DISPOSABLE", ...blockStatuses]);
  if (blocked.has(result.status)) {
    return { passed: false, reason: result.reason || result.status };
  }
  if (result.isRole && blocked.has("ROLE")) {
    return { passed: false, reason: result.reason || "角色邮箱已被策略拦截" };
  }
  return { passed: true, reason: result.reason || result.status };
}
