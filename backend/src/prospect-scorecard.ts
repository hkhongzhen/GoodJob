import { getEmailVerification } from "./email-verifier.js";
import {
  currentContactabilityDecision,
  prospectCandidateQualificationStageCurrent
} from "./prospect-qualification.js";
import { ensureProspectVerificationReport } from "./prospect-verification.js";
import type { CrmStore } from "./store.js";
import type {
  ProspectResearchScoreSnapshot,
  ProspectScoreComponent,
  ProspectScorecard,
  WebsiteOpportunity
} from "./types.js";

export const PROSPECT_SCORECARD_VERSION = "prospect-scorecard-v1";

function latest<T extends { createdAt: string }>(rows: T[]) {
  return rows.reduce<T | undefined>((latestRow, current) =>
    !latestRow || current.createdAt >= latestRow.createdAt
      ? current
      : latestRow,
  undefined);
}

function component(
  score: number,
  status: ProspectScoreComponent["status"],
  reasonCodes: string[],
  evidenceRefs: string[] = []
): ProspectScoreComponent {
  return {
    score: Math.max(0, Math.min(100, Math.round(score))),
    status,
    reasonCodes: [...new Set(reasonCodes)],
    evidenceRefs: [...new Set(evidenceRefs.filter(Boolean))]
  };
}

const EMAIL_EXTRACT_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/giu;
const ROLE_EMAIL_LOCAL_RE = /^(?:info|sales|contact|hello|support|admin|office|service|marketing|enquiry|inquiry|export|trade|business|mail|help|billing|hr|jobs|careers|noreply|no-reply|webmaster|postmaster|team|general)$/iu;
const FREE_MAIL_DOMAIN_RE = /^(?:gmail|googlemail|outlook|hotmail|live|yahoo|qq|163|126|sina|foxmail|icloud|proton|protonmail|aol|yandex)\./iu;

function extractCandidateEmailsForScoring(candidate: WebsiteOpportunity): Array<{ email: string; named: boolean }> {
  const byKey = new Map<string, { email: string; named: boolean }>();
  const add = (raw: string, namedHint = false) => {
    const matches = String(raw || "").match(EMAIL_EXTRACT_RE) || [];
    for (const m of matches) {
      const clean = m.trim();
      const key = clean.toLowerCase();
      const local = key.split("@")[0] || "";
      const domain = key.split("@")[1] || "";
      const isNamed = namedHint || (!ROLE_EMAIL_LOCAL_RE.test(local) && !FREE_MAIL_DOMAIN_RE.test(domain) && local.length >= 2);
      const prev = byKey.get(key);
      if (!prev) byKey.set(key, { email: clean, named: isNamed });
      else if (isNamed && !prev.named) prev.named = true;
    }
  };
  for (const item of candidate.extractedContacts || []) {
    const isPerson = item.kind === "person" && Boolean(item.name?.trim());
    for (const email of item.emails || []) add(email, isPerson);
  }
  add(candidate.contactInfo || "", false);
  for (const attempt of candidate.websiteProbeAttempts || []) {
    if (attempt.evidence?.publicContactEmail) add(attempt.evidence.publicContactEmail, false);
    for (const email of attempt.evidence?.publicContactEmails || []) add(email, false);
  }
  return [...byKey.values()];
}

function hasPhoneOrWhatsapp(candidate: WebsiteOpportunity): boolean {
  if (/\+?\d[\d\s\-()]{6,}/u.test(candidate.contactInfo || "")) return true;
  for (const item of candidate.extractedContacts || []) {
    if ((item.phones && item.phones.length > 0) || (item.whatsapp && item.whatsapp.length > 0)) return true;
  }
  return false;
}

function teamBouncedEmails(store: CrmStore, teamId: string): Set<string> {
  const bounced = new Set<string>();
  for (const log of store.outboundEmailLogs || []) {
    if (log.teamId === teamId && log.bouncedAt && log.to) {
      bounced.add(log.to.trim().toLowerCase());
    }
  }
  return bounced;
}

function enterpriseScore(
  store: CrmStore,
  candidate: WebsiteOpportunity,
  generatedAt: string,
  researchSnapshot?: ProspectResearchScoreSnapshot
) {
  const prospectId = candidate.tenantProspectId || "";
  const snapshot = prospectId
    ? latest(store.companyVerificationSnapshots.filter((item) =>
        item.teamId === candidate.teamId
        && item.prospectId === prospectId
      ))
    : undefined;
  if (snapshot && !prospectCandidateQualificationStageCurrent(
    store,
    candidate,
    "company"
  )) {
    return component(20, "unverified", ["CANDIDATE_IDENTITY_CHANGED"], [
      snapshot.id
    ]);
  }
  if (snapshot) {
    if (snapshot.validUntil && snapshot.validUntil < generatedAt) {
      return component(30, "unverified", ["COMPANY_VERIFICATION_EXPIRED"], [snapshot.id]);
    }
    if (snapshot.status === "verified_active") {
      return component(100, "verified", snapshot.reasonCodes, [snapshot.id]);
    }
    if (snapshot.status === "partially_verified") {
      return snapshot.reviewStatus === "approved"
        ? component(85, "verified", ["PARTIAL_COMPANY_VERIFICATION_APPROVED"], [snapshot.id])
        : component(65, "partial", ["COMPANY_REVIEW_REQUIRED"], [snapshot.id]);
    }
    if (snapshot.status === "verified_inactive") {
      return component(0, "blocked", ["COMPANY_INACTIVE"], [snapshot.id]);
    }
    if (snapshot.status === "conflicting") {
      return component(15, "blocked", ["COMPANY_IDENTITY_CONFLICT"], [snapshot.id]);
    }
    return component(25, "unverified", ["COMPANY_UNVERIFIED"], [snapshot.id]);
  }

  const report = ensureProspectVerificationReport(candidate).verificationReport;
  const identityPassed = report?.checks.some((item) =>
    item.code === "enterprise_identity" && item.status === "passed"
  );
  const multiSourcePassed = report?.checks.some((item) =>
    item.code === "multi_source_consistency" && item.status === "passed"
  );
  if (identityPassed && multiSourcePassed) {
    return component(85, "verified", ["OFFICIAL_IDENTITY_AND_DOMAIN_CORROBORATED"]);
  }
  if (identityPassed) {
    return component(70, "partial", ["OFFICIAL_IDENTITY_FOUND", "DOMAIN_CORROBORATION_REQUIRED"]);
  }
  const humanReviewed = report?.level === "L4" || report?.level === "L5";
  if (researchSnapshot) {
    if (!researchSnapshot.crmOnly && researchSnapshot.sourcesCount >= 2) {
      return component(75, "partial", ["AI_RESEARCH_CORROBORATED"]);
    }
    if (!researchSnapshot.crmOnly && researchSnapshot.sourcesCount >= 1) {
      return component(65, "partial", ["AI_RESEARCH_SOURCES_FOUND"]);
    }
    if (humanReviewed) {
      return component(55, "partial", ["HUMAN_REVIEW_WITHOUT_OFFICIAL_IDENTITY", "AI_RESEARCH_CRM_ONLY"]);
    }
    return component(40, "partial", ["AI_RESEARCH_CRM_ONLY"]);
  }
  if (humanReviewed) {
    return component(55, "partial", ["HUMAN_REVIEW_WITHOUT_OFFICIAL_IDENTITY"]);
  }
  if (candidate.sourceEvidence?.length) {
    return component(25, "unverified", ["DISCOVERY_EVIDENCE_ONLY"]);
  }
  return component(0, "unverified", ["COMPANY_EVIDENCE_MISSING"]);
}

function icpScore(
  store: CrmStore,
  candidate: WebsiteOpportunity,
  researchSnapshot?: ProspectResearchScoreSnapshot
) {
  const prospectId = candidate.tenantProspectId || "";
  const assessment = prospectId
    ? latest(store.prospectIcpAssessmentSnapshots.filter((item) =>
        item.teamId === candidate.teamId
        && item.ownerId === candidate.ownerId
        && item.prospectId === prospectId
      ))
    : undefined;
  if (!assessment) {
    if (researchSnapshot && Number.isFinite(researchSnapshot.score) && researchSnapshot.score > 0) {
      return component(researchSnapshot.score, "partial", ["AI_RESEARCH_ASSESSED"]);
    }
    return component(0, "unverified", ["ICP_ASSESSMENT_MISSING"]);
  }
  if (!prospectCandidateQualificationStageCurrent(
    store,
    candidate,
    "icp"
  )) {
    return component(0, "unverified", ["CANDIDATE_ICP_INPUT_CHANGED"], [
      assessment.id
    ]);
  }
  const refs = [assessment.id, ...assessment.evidenceIds];
  if (assessment.result === "blocked" || assessment.hardGateReasonCodes.length) {
    return component(assessment.totalScore, "blocked", [
      "ICP_HARD_GATE_BLOCKED",
      ...assessment.hardGateReasonCodes
    ], refs);
  }
  if (assessment.result === "not_qualified" || assessment.reviewStatus === "rejected") {
    return component(assessment.totalScore, "blocked", ["ICP_NOT_QUALIFIED"], refs);
  }
  if (assessment.result === "qualified" && assessment.reviewStatus === "approved") {
    return component(assessment.totalScore, "verified", ["ICP_QUALIFIED_APPROVED"], refs);
  }
  return component(assessment.totalScore, "partial", ["ICP_REVIEW_REQUIRED"], refs);
}

function contactScore(
  store: CrmStore,
  candidate: WebsiteOpportunity,
  generatedAt: string
) {
  const prospectId = candidate.tenantProspectId || "";
  if (prospectId && !prospectCandidateQualificationStageCurrent(
    store,
    candidate,
    "channel"
  )) {
    return component(0, "unverified", ["CANDIDATE_CHANNEL_CHANGED"]);
  }
  const gateCurrent = prospectCandidateQualificationStageCurrent(
    store,
    candidate,
    "contactability"
  );
  const decisions = prospectId
    ? store.prospectContactabilityDecisions.filter((item) =>
        item.teamId === candidate.teamId
        && item.ownerId === candidate.ownerId
        && item.prospectId === prospectId
      )
    : [];
  const approved = decisions
    .filter((item) => item.status === "approved_contactable")
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
    .find((item) => {
      const current = currentContactabilityDecision(store, {
        teamId: item.teamId,
        ownerId: item.ownerId,
        prospectId: item.prospectId,
        campaignId: item.campaignId,
        campaignVersion: item.campaignVersion,
        channelId: item.channelId,
        at: generatedAt
      });
      return current?.id === item.id
        && current.status === "approved_contactable";
    });
  if (approved && gateCurrent) {
    return component(100, "verified", ["CONTACTABILITY_APPROVED"], [approved.id, approved.channelId]);
  }

  const verification = prospectId
    ? latest(store.prospectContactVerificationSnapshots.filter((item) =>
        item.teamId === candidate.teamId
        && item.ownerId === candidate.ownerId
        && item.prospectId === prospectId
      ))
    : undefined;
  if (verification) {
    if (verification.expiresAt && verification.expiresAt < generatedAt) {
      return component(30, "unverified", ["CONTACT_VERIFICATION_EXPIRED"], [verification.id]);
    }
    if (verification.status === "verified") {
      return component(80, "partial", ["HUMAN_CONTACTABILITY_APPROVAL_REQUIRED"], [verification.id]);
    }
    if (["bounced", "opted_out", "invalid"].includes(verification.status)) {
      return component(0, "blocked", [`CONTACT_${verification.status.toUpperCase()}`], [verification.id]);
    }
    if (verification.status === "domain_valid") {
      return component(55, "partial", ["CONTACT_CHANNEL_NOT_FULLY_VERIFIED"], [verification.id]);
    }
    return component(30, "unverified", ["CONTACT_CHANNEL_DISCOVERED_ONLY"], [verification.id]);
  }

  // 实用联系就绪分：读取候选已找到的企业邮箱、邮箱验证结果与退信记录
  const emails = extractCandidateEmailsForScoring(candidate);
  if (emails.length) {
    const bounced = teamBouncedEmails(store, candidate.teamId);
    const activeEmails = emails.filter((entry) => {
      const key = entry.email.toLowerCase();
      if (bounced.has(key)) return false;
      const check = getEmailVerification(candidate.teamId, entry.email);
      if (check && (check.status === "INVALID" || check.status === "DISPOSABLE")) return false;
      return true;
    });
    if (!activeEmails.length) {
      return component(0, "blocked", ["CONTACT_INVALID_OR_BOUNCED"]);
    }
    const verifiedBest = activeEmails.find((entry) => getEmailVerification(candidate.teamId, entry.email)?.status === "DELIVERABLE");
    if (verifiedBest) {
      const namedVerified = activeEmails.some((entry) => entry.named && getEmailVerification(candidate.teamId, entry.email)?.status === "DELIVERABLE");
      return component(namedVerified ? 85 : 75, "partial", ["EMAIL_VERIFIED_READY"]);
    }
    if (activeEmails.some((entry) => entry.named)) {
      return component(70, "partial", ["NAMED_EMAIL_READY"]);
    }
    return component(55, "partial", ["PUBLIC_EMAIL_READY"]);
  }
  if (candidate.verifiedAt && candidate.contactInfo) {
    return component(50, "partial", ["LEGACY_HUMAN_CONTACT_REVIEW", "CHANNEL_VERIFICATION_REQUIRED"]);
  }
  if (hasPhoneOrWhatsapp(candidate)) {
    return component(35, "partial", ["PHONE_ONLY_CONTACT"]);
  }
  return component(0, "unverified", ["VERIFIED_CONTACT_CHANNEL_MISSING"]);
}

function signalComponent(candidate: WebsiteOpportunity, researchSnapshot?: ProspectResearchScoreSnapshot): ProspectScoreComponent {
  if (candidate.outreachState === "replied") {
    return component(100, "verified", ["PROSPECT_REPLIED"]);
  }
  if (candidate.sourceEvidence?.some((item) => item.sourceLevel === "business_signal")) {
    return component(80, "verified", ["PURCHASE_OR_ENGAGEMENT_SIGNAL_FOUND"]);
  }
  if (Number(candidate.clickCount || 0) > 0) {
    return component(75, "partial", ["EMAIL_LINK_CLICKED"]);
  }
  if (Number(candidate.openCount || 0) > 0) {
    return component(65, "partial", ["EMAIL_OPENED"]);
  }
  if (candidate.outreachState === "awaiting_reply" || Boolean(candidate.lastDevelopmentEmailAt)) {
    return component(55, "partial", ["OUTREACH_AWAITING_REPLY"]);
  }
  if (candidate.lastTouchpointAt) {
    return component(45, "partial", ["TOUCHPOINT_RECORDED"]);
  }
  if (researchSnapshot && researchSnapshot.score >= 75) {
    return component(30, "partial", ["AI_RESEARCH_HIGH_POTENTIAL"]);
  }
  return component(0, "unverified", ["PURCHASE_SIGNAL_MISSING"]);
}

function hasActiveSuppression(
  store: CrmStore,
  candidate: WebsiteOpportunity,
  generatedAt: string
) {
  if (!candidate.tenantProspectId) return false;
  const latestByScope = new Map<string, typeof store.prospectSuppressionEvents[number]>();
  store.prospectSuppressionEvents
    .filter((item) =>
      item.teamId === candidate.teamId
      && item.prospectId === candidate.tenantProspectId
      && item.effectiveAt <= generatedAt
    )
    .forEach((item) => {
      const current = latestByScope.get(item.scopeKeyHash);
      if (!current || current.createdAt < item.createdAt) {
        latestByScope.set(item.scopeKeyHash, item);
      }
    });
  return [...latestByScope.values()].some((item) =>
    item.action === "imposed"
    && (!item.expiresAt || item.expiresAt >= generatedAt)
  );
}

export function buildProspectScorecard(
  store: CrmStore,
  candidate: WebsiteOpportunity,
  generatedAt = new Date().toISOString(),
  researchOverride?: ProspectResearchScoreSnapshot | null
): ProspectScorecard {
  const researchSnapshot = researchOverride === undefined
    ? candidate.scorecard?.researchSnapshot
    : (researchOverride || undefined);
  const enterpriseConfidence = enterpriseScore(store, candidate, generatedAt, researchSnapshot);
  const icpMatch = icpScore(store, candidate, researchSnapshot);
  const formalProspect = candidate.tenantProspectId
    ? store.tenantProspects.find((item) =>
        item.id === candidate.tenantProspectId
        && item.teamId === candidate.teamId
      )
    : undefined;
  const complianceBlocked = candidate.status === "excluded"
    || candidate.outreachState === "suppressed"
    || Boolean(formalProspect && (
      formalProspect.status === "do_not_contact"
      || formalProspect.queueState === "suppressed"
      || formalProspect.exclusionMode !== "none"
    ))
    || hasActiveSuppression(store, candidate, generatedAt);
  const contactReadiness = complianceBlocked
    ? component(0, "blocked", ["COMPLIANCE_BLOCKED"])
    : contactScore(store, candidate, generatedAt);
  const purchaseSignal = signalComponent(candidate, researchSnapshot);
  const actionPriority = component(
    enterpriseConfidence.score * 0.25
      + icpMatch.score * 0.35
      + contactReadiness.score * 0.25
      + purchaseSignal.score * 0.15,
    enterpriseConfidence.status === "blocked"
      || icpMatch.status === "blocked"
      || contactReadiness.status === "blocked"
      || complianceBlocked
      ? "blocked"
      : [enterpriseConfidence, icpMatch, contactReadiness]
          .every((item) => item.status === "verified")
        ? "verified"
        : "partial",
    [
      ...purchaseSignal.reasonCodes,
      ...(complianceBlocked ? ["COMPLIANCE_BLOCKED"] : [])
    ]
  );
  const vqaReasonCodes = [
    ...(!candidate.tenantProspectId || !candidate.organizationId
      ? ["RESOLVED_ORGANIZATION_MISSING"]
      : []),
    ...(enterpriseConfidence.status !== "verified"
      ? ["ENTERPRISE_VERIFICATION_NOT_PASSED"]
      : []),
    ...(icpMatch.status !== "verified" || icpMatch.score < 70
      ? ["ICP_GATE_NOT_PASSED"]
      : []),
    ...(contactReadiness.status !== "verified"
      ? ["CONTACTABILITY_GATE_NOT_PASSED"]
      : []),
    ...(complianceBlocked
      ? ["COMPLIANCE_BLOCKED"]
      : [])
  ];
  return {
    version: PROSPECT_SCORECARD_VERSION,
    generatedAt,
    enterpriseConfidence,
    icpMatch,
    contactReadiness,
    purchaseSignal,
    actionPriority,
    ...(researchSnapshot ? { researchSnapshot } : {}),
    vqa: {
      qualified: vqaReasonCodes.length === 0,
      reasonCodes: vqaReasonCodes
    }
  };
}

export function refreshProspectScorecard(
  store: CrmStore,
  candidate: WebsiteOpportunity,
  generatedAt = new Date().toISOString(),
  researchOverride?: ProspectResearchScoreSnapshot | null
) {
  candidate.scorecard = buildProspectScorecard(store, candidate, generatedAt, researchOverride);
  return candidate;
}

export function isProspectReviewReady(
  store: CrmStore,
  candidate: WebsiteOpportunity,
  generatedAt = new Date().toISOString()
) {
  if (!candidate.tenantProspectId
    || !candidate.organizationId
    || candidate.status === "excluded") return false;
  const prospect = store.tenantProspects.find((item) =>
    item.id === candidate.tenantProspectId
    && item.teamId === candidate.teamId
    && item.organizationId === candidate.organizationId
  );
  if (!prospect
    || prospect.status !== "active"
    || prospect.exclusionMode !== "none"
    || prospect.queueState === "suppressed") return false;
  const scorecard = buildProspectScorecard(store, candidate, generatedAt);
  const verifiedChannelAwaitingApproval =
    scorecard.contactReadiness.status === "partial"
    && scorecard.contactReadiness.reasonCodes.length === 1
    && scorecard.contactReadiness.reasonCodes[0]
      === "HUMAN_CONTACTABILITY_APPROVAL_REQUIRED";
  return scorecard.enterpriseConfidence.status === "verified"
    && scorecard.icpMatch.status === "verified"
    && scorecard.icpMatch.score >= 70
    && (scorecard.contactReadiness.status === "verified"
      || verifiedChannelAwaitingApproval);
}

export function prospectCandidateQualificationCounts(
  store: CrmStore,
  input: {
    teamId: string;
    ownerId: string;
    candidateIds: ReadonlySet<string>;
    generatedAt?: string;
  }
) {
  let reviewReadyCount = 0;
  let vqaCount = 0;
  for (const candidate of store.websiteOpportunities) {
    if (candidate.teamId !== input.teamId
      || candidate.ownerId !== input.ownerId
      || !input.candidateIds.has(candidate.id)) continue;
    const scorecard = buildProspectScorecard(
      store,
      candidate,
      input.generatedAt
    );
    if (isProspectReviewReady(store, candidate, input.generatedAt)) {
      reviewReadyCount += 1;
    }
    if (scorecard.vqa.qualified) vqaCount += 1;
  }
  return { reviewReadyCount, vqaCount };
}
