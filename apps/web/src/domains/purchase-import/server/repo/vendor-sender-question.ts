import { emailLinkEvidenceKind } from "@cubby/schemas/email-fields";
import {
  parseEntityId,
  type EmailId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import type { MailboxClassification } from "@cubby/schemas/mailbox-research";
import { runPurpose, runStatus } from "@cubby/schemas/run-fields";
import { mailImportOutcome } from "@cubby/schemas/suggestion";
import {
  browserHostMatchesDomain,
  normalizeBrowserDomain,
} from "@cubby/schemas/values/browser-domains";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { brandNameKey } from "@cubby/schemas/vendor";
import {
  vendorEmailSender,
  vendorEmailSenderPolicies,
} from "@cubby/schemas/vendor-import-fields";
import { and, asc, desc, eq, inArray, ne, or, sql } from "drizzle-orm";
import type { z } from "zod";

import { upsertNeedsYouQuestion } from "~/domains/needs-you/server/repo/needs-you";
import { isLessSpecificSiblingSender } from "~/domains/purchase-import/server/repo/sender-attribution";
import {
  readSenderAttributionContext,
  type SenderAttributionVendorRow,
} from "~/domains/purchase-money/server/repo/sender-attribution-read";
import {
  printsName,
  senderProofVendors,
} from "~/domains/purchase-money/server/repo/sender-vendors";
import {
  broadcastSender,
  distinctSenderDomain,
  isSharedDeliveryOrRelaySender,
  senderAddress,
  senderHost,
  vendorWebsiteDomain,
} from "~/lib/vendor/domains";
import { advisoryXactLock } from "~/server/db/advisory-lock";
import type { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { senderAddressSql } from "~/server/db/helpers/sender-address";
import {
  repositoryAfterCommit,
  repositoryMoneyLockEntry,
  repositoryQueries,
  repositoryTransactionDatabase,
} from "~/server/db/repository-access.boundary";
import {
  email,
  emailPurchaseLink,
  run,
  runOperation,
  vendor,
} from "~/server/db/schema";
import { decisionCurrentState } from "~/server/db/tables/field-provenance";
import {
  needsYouQuestion,
  needsYouQuestionStatus,
  type NeedsYouQuestionRow,
} from "~/server/db/tables/needs-you";
import { reportServerError } from "~/server/errors/report-error";
import { createLogger } from "~/server/observability/log";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
} from "~/server/worker/background-jobs";

export const VENDOR_SENDER_CLUSTER_KEY = "vendor_sender";

const vendorSenderQuestionLog = createLogger("vendor-sender-question");

const VENDOR_SENDER_SEARCHES = [
  "vendor_order_email_senders",
  "vendor_website_domain",
  "accepted_receipt_evidence",
] as const;

const MIN_DISPLAY_NAME_LENGTH = 3;
const MIN_SUBJECT_VENDOR_NAME_LENGTH = 4;

type MailOutcomeJudgment = z.infer<typeof mailImportOutcome>;

export function vendorSenderDedupeKey(
  sender: string,
  vendorId: string,
): string {
  const normalized = vendorEmailSender.parse(sender);
  return `vendor_sender:${normalized}:${vendorId}`;
}

/**
 * Extracts a human display name from a From header such as
 * `"Acme Gear" <orders@notifications.acme-gear.example>`.
 * Returns null for bare addresses or display names that are email addresses.
 */
function extractSenderDisplayName(sender: string | null): string | null {
  if (!sender) return null;
  const angleIndex = sender.indexOf("<");
  if (angleIndex <= 0) return null;
  const raw = sender
    .slice(0, angleIndex)
    .trim()
    .replace(/^["']+|["']+$/gu, "")
    .trim();
  if (!raw || raw.includes("@")) return null;
  return raw;
}

/**
 * Validates that a raw `From` header resolves to a single-seller, non-broadcast,
 * non-free-mail, non-shared-platform sender address eligible for Vendor
 * attribution confirmation.
 */
function validateVendorSenderAddress(
  rawSender: string | null,
): { address: string; domain: string; host: string } | null {
  const raw = senderAddress(rawSender);
  if (!raw) return null;
  const parsed = vendorEmailSender.safeParse(raw);
  if (!parsed.success) return null;
  const address = parsed.data;
  if (broadcastSender(address) || isSharedDeliveryOrRelaySender(address))
    return null;
  const domain = distinctSenderDomain(address);
  if (!domain) return null;
  const host = senderHost(address);
  if (!host) return null;
  return { address, domain, host };
}

type CandidateVendorRow = {
  id: VendorId;
  shortcode: string;
  name: string;
  aliases: string[];
  website: string | null;
  browserDomains: string[];
  orderEmailSenders: string[];
  orderEmailSenderPolicies: unknown;
};

const candidateVendorColumns = {
  id: vendor.id,
  shortcode: vendor.shortcode,
  name: vendor.name,
  aliases: vendor.aliases,
  website: vendor.website,
  browserDomains: vendor.browserDomains,
  orderEmailSenders: vendor.orderEmailSenders,
  orderEmailSenderPolicies: vendor.orderEmailSenderPolicies,
};

function isCandidateVendorEligible(
  candidate: CandidateVendorRow,
  address: string,
): boolean {
  if (candidate.orderEmailSenders.length >= 50) return false;
  if (isLessSpecificSiblingSender(candidate, address)) return false;
  const policies = vendorEmailSenderPolicies.parse(
    candidate.orderEmailSenderPolicies,
  );
  if (policies[address] === "excluded") return false;
  return true;
}

function browserDomainMatches(
  browserDomains: readonly string[],
  host: string,
): boolean {
  return browserDomains.some((entry) => {
    const normalized = normalizeBrowserDomain(entry);
    return normalized !== null && browserHostMatchesDomain(host, normalized);
  });
}

const normalizeNameWords = (value: string): string =>
  value
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

type ResolveCandidateInput = {
  sender: string | null;
  subject: string | null;
  address: string;
  domain: string;
  host: string;
  explicitVendorId?: string | null;
  waitingOnVendorId?: string | null;
  attributedVendorId?: string | null;
};

type CandidateMatchTier =
  | "direct"
  | "browser_domain"
  | "display_name"
  | "subject";

const CANDIDATE_TIER_RANK: Record<CandidateMatchTier, number> = {
  subject: 1,
  display_name: 2,
  browser_domain: 3,
  direct: 4,
};

type CandidateMatch = {
  candidate: CandidateVendorRow;
  tier: CandidateMatchTier;
};

/**
 * Picks the one Vendor a sender's waiting Emails agree on: the only Vendor
 * matched at the strongest tier any of them reached. Takes the whole set, so
 * the answer never depends on which Email arrived or synced first.
 * - `winnerId` is null when 2+ Vendors tie at that tier (e.g. an unlisted
 *   tracking service or multi-brand relay), so the sender fits none of them.
 * - `contested` is true when any Email matched a Vendor other than the winner.
 */
function resolveSenderConsensus(matches: readonly CandidateMatch[]): {
  winnerId: VendorId | null;
  contested: boolean;
} {
  const topRank = Math.max(
    ...matches.map((match) => CANDIDATE_TIER_RANK[match.tier]),
  );
  const topVendorIds = new Set(
    matches
      .filter((match) => CANDIDATE_TIER_RANK[match.tier] === topRank)
      .map((match) => match.candidate.id),
  );
  const [firstId = null] = topVendorIds;
  const winnerId = topVendorIds.size === 1 ? firstId : null;
  return {
    winnerId,
    contested: matches.some((match) => match.candidate.id !== winnerId),
  };
}

/**
 * Pass-scoped in-memory snapshot of all live Vendors loaded in a single SQL
 * query. Serves attribution preloading, website-domain sender proof, direct
 * ref lookup, and Tier 1/2/3 candidate matching without repeating Vendor scans.
 */
class VendorCatalog {
  readonly vendors: readonly CandidateVendorRow[];
  private readonly byId = new Map<string, CandidateVendorRow>();
  private readonly byShortcode = new Map<string, CandidateVendorRow>();
  private readonly attributionVendorsByAddress = new Map<
    string,
    SenderAttributionVendorRow[]
  >();
  private readonly byBrowserDomainCache = new Map<
    string,
    CandidateVendorRow[]
  >();
  private websiteDomains: Set<string> | null = null;
  private byBrandNameKey: Map<string, CandidateVendorRow[]> | null = null;
  private subjectByFirstWord: Map<
    string,
    Array<{ vendor: CandidateVendorRow; label: string }>
  > | null = null;
  private readonly subjectMatchCache = new Map<
    string,
    CandidateVendorRow | null
  >();

  constructor(vendors: readonly CandidateVendorRow[]) {
    this.vendors = vendors;
    for (const row of vendors) {
      this.byId.set(row.id, row);
      this.byShortcode.set(row.shortcode, row);

      const matchedAddresses = new Set<string>();
      for (const raw of row.orderEmailSenders) {
        const addr = senderAddress(raw);
        if (addr) matchedAddresses.add(addr);
      }
      if (
        row.orderEmailSenderPolicies !== null &&
        typeof row.orderEmailSenderPolicies === "object"
      ) {
        for (const rawKey of Object.keys(row.orderEmailSenderPolicies)) {
          const addr = senderAddress(rawKey);
          if (addr) matchedAddresses.add(addr);
        }
      }
      if (matchedAddresses.size > 0) {
        const attributionRow: SenderAttributionVendorRow = {
          code: row.shortcode,
          name: row.name,
          senders: row.orderEmailSenders,
          policies: row.orderEmailSenderPolicies,
        };
        for (const addr of matchedAddresses) {
          const list = this.attributionVendorsByAddress.get(addr);
          if (list) list.push(attributionRow);
          else this.attributionVendorsByAddress.set(addr, [attributionRow]);
        }
      }
    }
  }

  attributionVendorsFor(
    address: string,
  ): readonly SenderAttributionVendorRow[] {
    return this.attributionVendorsByAddress.get(address) ?? [];
  }

  private getByBrowserDomain(host: string): readonly CandidateVendorRow[] {
    let matches = this.byBrowserDomainCache.get(host);
    if (!matches) {
      matches = this.vendors.filter((row) =>
        browserDomainMatches(row.browserDomains, host),
      );
      this.byBrowserDomainCache.set(host, matches);
    }
    return matches;
  }

  private getByBrandNameKey(key: string): readonly CandidateVendorRow[] {
    if (!this.byBrandNameKey) {
      const index = new Map<string, CandidateVendorRow[]>();
      for (const row of this.vendors) {
        const keys = new Set<string>();
        for (const label of [row.name, ...row.aliases]) {
          const normalized = brandNameKey(label);
          if (normalized.length >= MIN_DISPLAY_NAME_LENGTH) {
            keys.add(normalized);
          }
        }
        for (const k of keys) {
          const list = index.get(k);
          if (list) list.push(row);
          else index.set(k, [row]);
        }
      }
      this.byBrandNameKey = index;
    }
    return this.byBrandNameKey.get(key) ?? [];
  }

  private matchSingleVendorInSubject(
    subject: string,
  ): CandidateVendorRow | null {
    if (this.subjectMatchCache.has(subject)) {
      return this.subjectMatchCache.get(subject) ?? null;
    }
    if (!this.subjectByFirstWord) {
      const index = new Map<
        string,
        Array<{ vendor: CandidateVendorRow; label: string }>
      >();
      for (const row of this.vendors) {
        for (const label of [row.name, ...row.aliases]) {
          if (brandNameKey(label).length < MIN_SUBJECT_VENDOR_NAME_LENGTH) {
            continue;
          }
          const normalized = normalizeNameWords(label);
          if (!normalized) continue;
          const firstWord = normalized.split(" ")[0]!;
          const list = index.get(firstWord);
          if (list) list.push({ vendor: row, label });
          else index.set(firstWord, [{ vendor: row, label }]);
        }
      }
      this.subjectByFirstWord = index;
    }

    const read = subject
      .split(/\s+/u)
      .filter((word) => !/[/@]|[\p{L}\p{N}]\.[\p{L}\p{N}]/u.test(word));
    const normalizedSubject = normalizeNameWords(read.join(" "));
    if (!normalizedSubject) {
      this.subjectMatchCache.set(subject, null);
      return null;
    }

    const subjectWords = new Set(normalizedSubject.split(" "));
    const matched = new Set<CandidateVendorRow>();
    for (const word of subjectWords) {
      const candidates = this.subjectByFirstWord.get(word);
      if (!candidates) continue;
      for (const entry of candidates) {
        if (matched.has(entry.vendor)) continue;
        if (printsName(subject, entry.label)) {
          matched.add(entry.vendor);
          if (matched.size > 1) {
            this.subjectMatchCache.set(subject, null);
            return null;
          }
        }
      }
    }

    const resolved = matched.size === 1 ? [...matched][0]! : null;
    this.subjectMatchCache.set(subject, resolved);
    return resolved;
  }

  private hasWebsiteOnDomain(domain: string): boolean {
    if (!this.websiteDomains) {
      const domains = new Set<string>();
      for (const row of this.vendors) {
        const siteDomain = vendorWebsiteDomain(row.website);
        if (siteDomain) domains.add(siteDomain);
      }
      this.websiteDomains = domains;
    }
    return this.websiteDomains.has(domain);
  }

  private resolveDirectCandidate(
    input: ResolveCandidateInput,
  ): CandidateVendorRow | null {
    const directRef =
      input.explicitVendorId ??
      input.waitingOnVendorId ??
      input.attributedVendorId ??
      null;
    if (!directRef) return null;
    const direct = directRef.startsWith("VEN-")
      ? this.byShortcode.get(directRef)
      : this.byId.get(parseEntityId("vendor", directRef));
    return direct && isCandidateVendorEligible(direct, input.address)
      ? direct
      : null;
  }

  private resolveSubjectCandidate(
    input: ResolveCandidateInput,
  ): CandidateVendorRow | null {
    const subject = input.subject?.trim() ?? "";
    if (!subject) return null;
    const matched = this.matchSingleVendorInSubject(subject);
    if (!matched) return null;
    // When `input.domain` is already the website domain of live Vendor(s)
    // (e.g. `google.com`), never propose an unrelated brand named in the subject.
    if (
      this.hasWebsiteOnDomain(input.domain) &&
      vendorWebsiteDomain(matched.website) !== input.domain &&
      !browserDomainMatches(matched.browserDomains, input.host)
    ) {
      return null;
    }
    return isCandidateVendorEligible(matched, input.address) ? matched : null;
  }

  /**
   * Resolves a single unambiguous live Vendor candidate for an unmapped sender
   * along with the signal tier that produced the match.
   * Never guesses when zero or multiple Vendors match a signal tier.
   */
  resolveCandidate(input: ResolveCandidateInput): CandidateMatch | null {
    const hasDirectRef = Boolean(
      input.explicitVendorId ??
      input.waitingOnVendorId ??
      input.attributedVendorId,
    );
    if (hasDirectRef) {
      const direct = this.resolveDirectCandidate(input);
      return direct ? { candidate: direct, tier: "direct" } : null;
    }

    // Tier 1: host match against `Vendor.browserDomains` (respects subdomains
    // such as `cloud.google.com` without swallowing the apex `google.com`).
    const byBrowserDomain = this.getByBrowserDomain(input.host);
    if (byBrowserDomain.length > 0) {
      const candidate =
        byBrowserDomain.length === 1 &&
        isCandidateVendorEligible(byBrowserDomain[0]!, input.address)
          ? byBrowserDomain[0]!
          : null;
      return candidate ? { candidate, tier: "browser_domain" } : null;
    }

    // Tier 2: exact normalized display-name match against Vendor name or aliases.
    const displayName = extractSenderDisplayName(input.sender);
    const displayKey = displayName ? brandNameKey(displayName) : "";
    if (displayKey.length >= MIN_DISPLAY_NAME_LENGTH) {
      const byDisplayName = this.getByBrandNameKey(displayKey);
      if (byDisplayName.length > 0) {
        const candidate =
          byDisplayName.length === 1 &&
          isCandidateVendorEligible(byDisplayName[0]!, input.address)
            ? byDisplayName[0]!
            : null;
        return candidate ? { candidate, tier: "display_name" } : null;
      }
    }

    // Tier 3: whole-word Vendor name/alias match in Email subject.
    const matched = this.resolveSubjectCandidate(input);
    return matched ? { candidate: matched, tier: "subject" } : null;
  }
}

/**
 * Locks every open `vendor_sender` Needs You question for one normalized sender
 * address `FOR UPDATE` in deterministic `ORDER BY id ASC` order. Shared across
 * reconciliation, confirmation, and sender-level dismissal so concurrent calls
 * for the same sender acquire row locks in the same order and never deadlock
 * when two open questions exist (for example Vendor A and Vendor B from the
 * same sender).
 *
 * The caller may extend the locked set to a specific primary email id or
 * question id so `reconcilePrimaryVendorSenderQuestion` and
 * `validateConfirmVendorSenderBeforeAnswer` still lock the row they care about
 * even if its `metadata.senderAddress` does not match (for example, when the
 * sender address is unknown or has drifted).
 */
export async function lockOpenVendorSenderQuestionsForSender(
  db: Database,
  input: {
    senderAddress?: string | null;
    includePrimaryEmailId?: string | null;
    includeQuestionId?: string | null;
  },
): Promise<NeedsYouQuestionRow[]> {
  const matchers = [
    input.senderAddress
      ? sql`${needsYouQuestion.metadata}->>'senderAddress' = ${input.senderAddress}`
      : null,
    input.includePrimaryEmailId
      ? eq(needsYouQuestion.primaryEntityId, input.includePrimaryEmailId)
      : null,
    input.includeQuestionId
      ? eq(needsYouQuestion.id, input.includeQuestionId)
      : null,
  ].filter((clause): clause is NonNullable<typeof clause> => clause !== null);
  if (matchers.length === 0) return [];
  return await repositoryQueries(db)
    .select()
    .from(needsYouQuestion)
    .where(
      and(
        eq(needsYouQuestion.kind, "vendor_sender"),
        eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
        matchers.length === 1 ? matchers[0] : or(...matchers),
      ),
    )
    .orderBy(asc(needsYouQuestion.id))
    .for("update");
}

/**
 * Closes open `vendor_sender` questions for one normalized sender address
 * (for example, once the sender is verified, excluded, or no longer unmapped).
 * `keepVendorId` leaves that Vendor's question open and closes the rest.
 */
export async function dismissOpenVendorSenderQuestionsForSender(
  db: Database,
  sender: string,
  options?: { excludeId?: string; keepVendorId?: VendorId | null },
): Promise<number> {
  const parsed = vendorEmailSender.safeParse(senderAddress(sender) ?? sender);
  if (!parsed.success) return 0;
  const normalized = parsed.data;
  // Lock the complete open question set for this sender in `ORDER BY id ASC`
  // first so concurrent confirmation/reconciliation callers for the same sender
  // acquire row locks in the same deterministic order and never deadlock on the
  // UPDATE below (Postgres cannot sort row locks inside a bare UPDATE).
  await lockOpenVendorSenderQuestionsForSender(db, {
    senderAddress: normalized,
  });
  const rows = await repositoryQueries(db)
    .update(needsYouQuestion)
    .set({
      status: needsYouQuestionStatus.enum.dismissed,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(needsYouQuestion.kind, "vendor_sender"),
        eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
        sql`${needsYouQuestion.metadata}->>'senderAddress' = ${normalized}`,
        options?.excludeId
          ? ne(needsYouQuestion.id, options.excludeId)
          : undefined,
        options?.keepVendorId
          ? sql`${needsYouQuestion.secondaryEntityId} IS DISTINCT FROM ${options.keepVendorId}`
          : undefined,
      ),
    )
    .returning({ id: needsYouQuestion.id });
  return rows.length;
}

type SyncVendorSenderContext = {
  settled: boolean;
  classification: MailboxClassification | null;
  linked: boolean;
  accepted: boolean;
  hasSuggestedLink: boolean;
  judgment: MailOutcomeJudgment | undefined;
  attributedVendorId: string | null;
  explicitVendorId?: string | null;
};

type VendorSenderEligibilityEmailRow = Pick<
  typeof email.$inferSelect,
  | "id"
  | "shortcode"
  | "ledgerPartyId"
  | "mailboxId"
  | "messageId"
  | "checksum"
  | "sender"
  | "subject"
  | "status"
>;

type VendorSenderContextEmailRow = Pick<
  typeof email.$inferSelect,
  | "id"
  | "checksum"
  | "status"
  | "classification"
  | "attributedVendorId"
  | "funnelAccepted"
  | "funnelLinked"
>;

export type VendorSenderEligibilityFailureReason =
  | "email_missing"
  | "email_checksum_mismatch"
  | "email_not_missing_sender_hold"
  | "email_has_purchaser_hold"
  | "invalid_sender_address"
  | "sender_mismatch"
  | "sender_excluded"
  | "sender_shared"
  | "sender_disputed"
  | "sender_already_verified"
  | "sender_domain_proven"
  | "claim_has_proven_sender"
  | "candidate_mismatch_or_ambiguous"
  | "vendor_invalid";

type SenderBlockedReason =
  | "sender_excluded"
  | "sender_shared"
  | "sender_disputed"
  | "sender_already_verified"
  | "sender_domain_proven";

type SenderLevelCheckResult =
  | { ok: true }
  | { ok: false; reason: SenderBlockedReason };

type EligibleVendorSender = CandidateMatch & {
  eligible: true;
  address: string;
  domain: string;
};

type VendorSenderEligibilityResult =
  | EligibleVendorSender
  | {
      eligible: false;
      reason: VendorSenderEligibilityFailureReason;
      address?: string;
    };

function isMissingSenderHoldCandidate(
  row: Pick<VendorSenderEligibilityEmailRow, "status">,
  context: SyncVendorSenderContext,
): boolean {
  return (
    row.status === "unsettled" &&
    !context.settled &&
    context.classification === "related" &&
    !context.linked &&
    !context.accepted &&
    !context.hasSuggestedLink &&
    context.judgment?.kind === "unresolved" &&
    context.judgment.category === "identity_ambiguity" &&
    !context.judgment.question
  );
}

/**
 * Batch-loads live link state and checksum-bound outcome judgment for any
 * number of Emails in a fixed 3 SQL queries (independent of `rows.length`).
 */
async function loadVendorSenderEmailContextsBatch(
  db: Database,
  rows: readonly VendorSenderContextEmailRow[],
  explicitVendorIdByEmailId?: ReadonlyMap<string, string | null>,
): Promise<Map<EmailId, SyncVendorSenderContext>> {
  const result = new Map<EmailId, SyncVendorSenderContext>();
  if (rows.length === 0) return result;

  const q = repositoryQueries(db);
  const emailIds = rows.map((row) => row.id);
  const checksumByEmailId = new Map<EmailId, string>();
  const distinctChecksums = new Set<string>();
  const subjects: string[] = [];
  const outcomeSlots = new Set<string>(["outcome"]);
  for (const row of rows) {
    subjects.push(`email:${row.id}`);
    if (row.checksum) {
      checksumByEmailId.set(row.id, row.checksum);
      distinctChecksums.add(row.checksum);
      outcomeSlots.add(`outcome:${row.checksum}`);
    }
  }
  const idsWithChecksum = [...checksumByEmailId.keys()];
  const checksumArray = [...distinctChecksums];

  const [linkRows, outcomeRows, decisionRows] = await Promise.all([
    q
      .select({
        emailId: emailPurchaseLink.emailId,
        kind: emailPurchaseLink.kind,
      })
      .from(emailPurchaseLink)
      // Match `email-purchase-links.ts` owner-scoped semantics: a wrong-owner
      // link (ownerEligible = false) must not suppress a valid vendor_sender
      // question for a cross-member sibling.
      .where(
        and(
          inArray(emailPurchaseLink.emailId, emailIds),
          eq(emailPurchaseLink.ownerEligible, true),
        ),
      ),
    idsWithChecksum.length > 0
      ? q
          .select({
            targetEntityId: runOperation.targetEntityId,
            completedAt: runOperation.completedAt,
            result: runOperation.result,
          })
          .from(runOperation)
          .where(
            and(
              eq(runOperation.kind, "target_outcome"),
              eq(runOperation.state, runStatus.enum.completed),
              eq(runOperation.targetEntityKind, "email"),
              inArray(runOperation.targetEntityId, idsWithChecksum),
              sql`(${runOperation.result} #>> '{mailOutcome,checksum}') = ANY(${textArrayParam(checksumArray)})`,
            ),
          )
          .orderBy(
            sql`${runOperation.completedAt} DESC NULLS LAST`,
            desc(runOperation.id),
          )
      : Promise.resolve([]),
    q
      .select({
        subject: decisionCurrentState.subject,
        slot: decisionCurrentState.slot,
        kind: decisionCurrentState.kind,
        value: decisionCurrentState.value,
        at: decisionCurrentState.at,
      })
      .from(decisionCurrentState)
      .where(
        and(
          inArray(decisionCurrentState.subject, subjects),
          eq(decisionCurrentState.channel, "assignment"),
          inArray(decisionCurrentState.slot, [...outcomeSlots]),
        ),
      ),
  ]);

  const linkKindsByEmailId = new Map<EmailId, Set<string>>();
  for (const link of linkRows) {
    let set = linkKindsByEmailId.get(link.emailId);
    if (!set) {
      set = new Set<string>();
      linkKindsByEmailId.set(link.emailId, set);
    }
    set.add(link.kind);
  }

  const latestOutcomeByEmailId = new Map<
    EmailId,
    { completedAt: Date | null; mailOutcome: Record<string, unknown> }
  >();
  for (const op of outcomeRows) {
    const emailId = op.targetEntityId as EmailId | null;
    if (!emailId || latestOutcomeByEmailId.has(emailId)) continue;
    const expectedChecksum = checksumByEmailId.get(emailId);
    if (!expectedChecksum) continue;
    const mailOutcome =
      op.result &&
      typeof op.result === "object" &&
      "mailOutcome" in op.result &&
      typeof op.result.mailOutcome === "object" &&
      op.result.mailOutcome !== null
        ? (op.result.mailOutcome as Record<string, unknown>)
        : null;
    if (mailOutcome?.checksum !== expectedChecksum) continue;
    latestOutcomeByEmailId.set(emailId, {
      completedAt: op.completedAt,
      mailOutcome,
    });
  }

  const decisionBySubjectAndSlot = new Map<
    string,
    (typeof decisionRows)[number]
  >();
  for (const entry of decisionRows) {
    decisionBySubjectAndSlot.set(`${entry.subject}\0${entry.slot}`, entry);
  }

  for (const row of rows) {
    const kinds = linkKindsByEmailId.get(row.id);
    const accepted =
      Boolean(row.funnelAccepted) ||
      Boolean(kinds?.has(emailLinkEvidenceKind.enum.accepted));
    const linked =
      Boolean(row.funnelLinked) ||
      Boolean(kinds?.has(emailLinkEvidenceKind.enum.linked));
    const hasSuggestedLink = Boolean(
      kinds?.has(emailLinkEvidenceKind.enum.suggested),
    );
    const settled =
      row.status === "completed" ||
      row.status === "excluded" ||
      row.status === "deleted" ||
      linked;

    let recordedJudgment: MailOutcomeJudgment | undefined;
    let recordedAt: Date | null = null;
    const latestOutcomeRow = latestOutcomeByEmailId.get(row.id);
    if (latestOutcomeRow) {
      const parsedOutcomeJudgment =
        "judgment" in latestOutcomeRow.mailOutcome
          ? mailImportOutcome.safeParse(latestOutcomeRow.mailOutcome.judgment)
          : null;
      if (parsedOutcomeJudgment?.success) {
        recordedJudgment = parsedOutcomeJudgment.data;
        recordedAt = latestOutcomeRow.completedAt ?? null;
      }
    }

    // Respect a newer member outcome decision for this checksum (matching `currentMailJudgment`).
    const subject = `email:${row.id}`;
    const checksumDecision = row.checksum
      ? decisionBySubjectAndSlot.get(`${subject}\0outcome:${row.checksum}`)
      : undefined;
    const chosenDecision =
      checksumDecision ?? decisionBySubjectAndSlot.get(`${subject}\0outcome`);
    let judgment = recordedJudgment;
    if (
      chosenDecision?.kind === "set" &&
      !(checksumDecision && recordedAt && chosenDecision.at < recordedAt)
    ) {
      const parsedDecision = mailImportOutcome.safeParse(chosenDecision.value);
      if (parsedDecision.success) {
        judgment = parsedDecision.data;
      }
    }

    result.set(row.id, {
      settled,
      classification: row.classification,
      linked,
      accepted,
      hasSuggestedLink,
      judgment,
      attributedVendorId: row.attributedVendorId,
      explicitVendorId: explicitVendorIdByEmailId?.get(row.id),
    });
  }

  return result;
}

/**
 * Batch-loads which Email ids currently have an open `ambiguous_purchaser`
 * Needs You question in a single SQL query.
 */
async function loadOpenPurchaserHoldEmailIds(
  db: Database,
  emailIds: readonly EmailId[],
): Promise<Set<string>> {
  const result = new Set<string>();
  if (emailIds.length === 0) return result;
  const rows = await repositoryQueries(db)
    .select({ primaryEntityId: needsYouQuestion.primaryEntityId })
    .from(needsYouQuestion)
    .where(
      and(
        eq(needsYouQuestion.kind, "ambiguous_purchaser"),
        eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
        eq(needsYouQuestion.primaryEntity, "email"),
        inArray(needsYouQuestion.primaryEntityId, [...emailIds]),
      ),
    );
  for (const row of rows) {
    result.add(row.primaryEntityId);
  }
  return result;
}

/**
 * Batch-loads which Emails' latest completed `claim_next_work` for their
 * current checksum already had a non-null `known.senderVendor` (e.g. `linkOnly`
 * order-number evidence or a proven seller), in a single SQL query.
 */
async function loadProvenSenderClaimEmailIds(
  db: Database,
  rows: readonly Pick<
    typeof email.$inferSelect,
    "id" | "ledgerPartyId" | "mailboxId" | "messageId" | "checksum"
  >[],
): Promise<Set<string>> {
  const result = new Set<string>();
  const rowsWithChecksum = rows.filter((row) => Boolean(row.checksum));
  if (rowsWithChecksum.length === 0) return result;

  const messageIds = [...new Set(rowsWithChecksum.map((row) => row.messageId))];
  const claimRows = await repositoryQueries(db)
    .select({
      ledgerPartyId: run.ledgerPartyId,
      mailboxId: sql<string>`${runOperation.result} #>> '{email,mailboxId}'`,
      messageId: sql<string>`${runOperation.result} #>> '{email,messageId}'`,
      checksum: sql<string>`${runOperation.result} #>> '{email,checksum}'`,
      hasSenderVendor: sql<boolean>`(${runOperation.result} #> '{known,senderVendor}') IS NOT NULL AND jsonb_typeof(${runOperation.result} #> '{known,senderVendor}') = 'object'`,
    })
    .from(runOperation)
    .innerJoin(run, eq(run.id, runOperation.runId))
    .where(
      and(
        eq(run.purpose, runPurpose.enum.mail_import),
        notDeleted(run),
        eq(runOperation.kind, "claim_next_work"),
        eq(runOperation.state, runStatus.enum.completed),
        sql`(${runOperation.result} #>> '{email,messageId}') = ANY(${textArrayParam(messageIds)})`,
      ),
    )
    .orderBy(desc(runOperation.completedAt), desc(runOperation.id));

  const latestClaimHasSenderVendor = new Map<string, boolean>();
  for (const claim of claimRows) {
    const key = `${claim.ledgerPartyId}\0${claim.mailboxId}\0${claim.messageId}\0${claim.checksum}`;
    if (!latestClaimHasSenderVendor.has(key)) {
      latestClaimHasSenderVendor.set(key, Boolean(claim.hasSenderVendor));
    }
  }

  for (const row of rowsWithChecksum) {
    const key = `${row.ledgerPartyId}\0${row.mailboxId}\0${row.messageId}\0${row.checksum}`;
    if (latestClaimHasSenderVendor.get(key)) {
      result.add(row.id);
    }
  }

  return result;
}

type SenderCandidateBatch = {
  emails: readonly (typeof email.$inferSelect)[];
  contextByEmailId: ReadonlyMap<EmailId, SyncVendorSenderContext>;
  purchaserHoldEmailIds: ReadonlySet<string>;
  provenClaimEmailIds: ReadonlySet<string>;
};

/**
 * Pass-scoped cache ensuring one Vendor catalog query, one sender attribution
 * + proof check per sender address, and one batched per-Email dependency load
 * per sender across an entire sync/reconciliation pass.
 */
class SenderEvaluationCache {
  private catalogPromise: Promise<VendorCatalog> | null = null;
  private readonly senderStatusByAddress = new Map<
    string,
    Promise<SenderLevelCheckResult>
  >();
  private readonly candidateBatchBySender = new Map<
    string,
    Promise<SenderCandidateBatch>
  >();

  getCatalog(db: Database): Promise<VendorCatalog> {
    if (!this.catalogPromise) {
      this.catalogPromise = repositoryQueries(db)
        .select(candidateVendorColumns)
        .from(vendor)
        .where(notDeleted(vendor))
        .then((rows) => new VendorCatalog(rows));
    }
    return this.catalogPromise;
  }

  getSenderStatus(
    db: Database,
    address: string,
  ): Promise<SenderLevelCheckResult> {
    let pending = this.senderStatusByAddress.get(address);
    if (!pending) {
      pending = (async (): Promise<SenderLevelCheckResult> => {
        const catalog = await this.getCatalog(db);
        const { attributions } = await readSenderAttributionContext(
          db,
          [address],
          { preloadedVendors: catalog.attributionVendorsFor(address) },
        );
        const [attribution] = attributions;
        if (attribution?.state === "excluded") {
          return { ok: false, reason: "sender_excluded" };
        }
        if (attribution?.state === "shared") {
          return { ok: false, reason: "sender_shared" };
        }
        if (attribution?.state === "disputed") {
          return { ok: false, reason: "sender_disputed" };
        }
        if (attribution?.state === "verified") {
          return { ok: false, reason: "sender_already_verified" };
        }

        const proofs = await senderProofVendors(
          db,
          [address],
          attributions,
          undefined,
          { preloadedVendors: catalog.vendors },
        );
        if (proofs.has(address)) {
          return { ok: false, reason: "sender_domain_proven" };
        }

        return { ok: true };
      })();
      this.senderStatusByAddress.set(address, pending);
    }
    return pending;
  }

  /**
   * Loads all unsettled related Emails for `normalizedSender` plus their
   * batched per-Email dependencies in a fixed number of SQL queries.
   * Optional `extraRow` is merged into the batched purchaser-hold and
   * proven-claim queries when not already present in the sender query results.
   */
  getCandidateBatchForSender(
    db: Database,
    normalizedSender: string,
    extraRow?: VendorSenderEligibilityEmailRow,
  ): Promise<SenderCandidateBatch> {
    let pending = this.candidateBatchBySender.get(normalizedSender);
    if (!pending) {
      pending = (async (): Promise<SenderCandidateBatch> => {
        const emails = await repositoryQueries(db)
          .select()
          .from(email)
          .where(
            and(
              notDeleted(email),
              eq(email.classification, "related"),
              eq(email.status, "unsettled"),
              sql`${senderAddressSql(email.sender)} = ${normalizedSender}`,
            ),
          )
          .orderBy(asc(email.createdAt), asc(email.id));

        const allCheckRows: VendorSenderEligibilityEmailRow[] =
          extraRow && !emails.some((entry) => entry.id === extraRow.id)
            ? [...emails, extraRow]
            : emails;
        const allCheckIds = allCheckRows.map((entry) => entry.id);

        const [contextByEmailId, purchaserHoldEmailIds, provenClaimEmailIds] =
          await Promise.all([
            loadVendorSenderEmailContextsBatch(db, emails),
            loadOpenPurchaserHoldEmailIds(db, allCheckIds),
            loadProvenSenderClaimEmailIds(db, allCheckRows),
          ]);

        return {
          emails,
          contextByEmailId,
          purchaserHoldEmailIds,
          provenClaimEmailIds,
        };
      })();
      this.candidateBatchBySender.set(normalizedSender, pending);
    }
    return pending;
  }
}

/**
 * Pure shared `vendor_sender` eligibility predicate given pre-loaded sender
 * status, Vendor catalog, and per-Email hold/claim flags. Shared across:
 * 1. `vendor_sender` question creation (`syncVendorSenderNeedsYouForEmail`),
 * 2. replacement-email selection when a primary Email settles or changes, and
 * 3. `confirm_vendor_sender` confirmation in `answer-needs-you.ts`.
 */
function evaluateEligibilityFromLoadedData(
  row: VendorSenderEligibilityEmailRow,
  context: SyncVendorSenderContext,
  loaded: {
    hasPurchaserHold: boolean;
    hasProvenSenderClaim: boolean;
    senderStatus: SenderLevelCheckResult;
    catalog: VendorCatalog;
  },
  options?: {
    expectedChecksum?: string | null;
    expectedSender?: string | null;
    expectedVendorId?: VendorId | null;
  },
): VendorSenderEligibilityResult {
  if (options?.expectedChecksum !== undefined) {
    if (
      !options.expectedChecksum ||
      !row.checksum ||
      row.checksum !== options.expectedChecksum
    ) {
      return { eligible: false, reason: "email_checksum_mismatch" };
    }
  }

  if (!isMissingSenderHoldCandidate(row, context)) {
    return { eligible: false, reason: "email_not_missing_sender_hold" };
  }

  if (loaded.hasPurchaserHold) {
    return { eligible: false, reason: "email_has_purchaser_hold" };
  }

  const validated = validateVendorSenderAddress(row.sender);
  if (!validated) {
    return { eligible: false, reason: "invalid_sender_address" };
  }
  const { address, domain, host } = validated;
  if (options?.expectedSender && address !== options.expectedSender) {
    return { eligible: false, reason: "sender_mismatch", address };
  }

  if (!loaded.senderStatus.ok) {
    return { eligible: false, reason: loaded.senderStatus.reason, address };
  }

  if (loaded.hasProvenSenderClaim) {
    return { eligible: false, reason: "claim_has_proven_sender", address };
  }

  const waitingOnVendorId =
    context.judgment?.kind === "unresolved" &&
    context.judgment.waitingOn?.kind === "order"
      ? context.judgment.waitingOn.vendorId
      : null;

  const resolved = loaded.catalog.resolveCandidate({
    sender: row.sender,
    subject: row.subject,
    address,
    domain,
    host,
    explicitVendorId: context.explicitVendorId,
    waitingOnVendorId,
    attributedVendorId: context.attributedVendorId,
  });
  if (!resolved) {
    return {
      eligible: false,
      reason: "candidate_mismatch_or_ambiguous",
      address,
    };
  }
  const { candidate, tier } = resolved;
  if (options?.expectedVendorId && candidate.id !== options.expectedVendorId) {
    return {
      eligible: false,
      reason: "candidate_mismatch_or_ambiguous",
      address,
    };
  }

  return { eligible: true, address, domain, candidate, tier };
}

function preFilterWaitingEmailsForSender(
  batch: SenderCandidateBatch,
  excludeEmailId: EmailId,
  normalizedSender: string,
): Array<{
  row: typeof email.$inferSelect;
  context: SyncVendorSenderContext;
}> {
  const preFiltered: Array<{
    row: typeof email.$inferSelect;
    context: SyncVendorSenderContext;
  }> = [];
  for (const candidateRow of batch.emails) {
    if (candidateRow.id === excludeEmailId) continue;
    const candidateContext = batch.contextByEmailId.get(candidateRow.id);
    if (!candidateContext) continue;
    if (!isMissingSenderHoldCandidate(candidateRow, candidateContext)) continue;
    if (batch.purchaserHoldEmailIds.has(candidateRow.id)) continue;
    if (batch.provenClaimEmailIds.has(candidateRow.id)) continue;
    const validated = validateVendorSenderAddress(candidateRow.sender);
    if (!validated || validated.address !== normalizedSender) continue;
    preFiltered.push({ row: candidateRow, context: candidateContext });
  }
  return preFiltered;
}

/** Full eligibility of each pre-filtered waiting Email, dropping the ineligible. */
function evaluateWaitingEmails(
  waiting: ReturnType<typeof preFilterWaitingEmailsForSender>,
  address: string,
  loaded: { senderStatus: SenderLevelCheckResult; catalog: VendorCatalog },
): Array<{ row: typeof email.$inferSelect; match: EligibleVendorSender }> {
  return waiting.flatMap(({ row, context }) => {
    const match = evaluateEligibilityFromLoadedData(
      row,
      context,
      { hasPurchaserHold: false, hasProvenSenderClaim: false, ...loaded },
      { expectedSender: address },
    );
    return match.eligible ? [{ row, match }] : [];
  });
}

async function loadLiveEmailById(
  db: Database,
  emailId: EmailId,
): Promise<typeof email.$inferSelect | null> {
  const [row] = await repositoryQueries(db)
    .select()
    .from(email)
    .where(and(eq(email.id, emailId), notDeleted(email)))
    .limit(1);
  return row ?? null;
}

/**
 * Finds all other unsettled related Emails from the same sender, in any
 * member's mailbox, that independently satisfy the full `vendor_sender`
 * eligibility predicate for the exact candidate Vendor. Returns none unless
 * those Emails together still agree on that Vendor. Runs in a fixed O(1)
 * number of SQL queries independent of how many waiting Emails exist.
 */
async function findEligibleWaitingEmailsForVendorSender(
  db: Database,
  input: {
    excludeEmailId: typeof email.$inferSelect.id;
    senderAddress: string;
    vendorId: VendorId;
  },
  cache: SenderEvaluationCache,
): Promise<(typeof email.$inferSelect)[]> {
  const batch = await cache.getCandidateBatchForSender(db, input.senderAddress);

  // Filter cheaply on already-batched per-Email state before loading Vendors.
  const preFiltered = preFilterWaitingEmailsForSender(
    batch,
    input.excludeEmailId,
    input.senderAddress,
  );

  if (preFiltered.length === 0) return [];

  const [catalog, senderStatus] = await Promise.all([
    cache.getCatalog(db),
    cache.getSenderStatus(db, input.senderAddress),
  ]);
  if (!senderStatus.ok) return [];

  const evaluated = evaluateWaitingEmails(preFiltered, input.senderAddress, {
    senderStatus,
    catalog,
  });
  const { winnerId } = resolveSenderConsensus(
    evaluated.map(({ match }) => match),
  );
  if (winnerId !== input.vendorId) return [];
  return evaluated
    .filter(({ match }) => match.candidate.id === input.vendorId)
    .map(({ row }) => row);
}

/**
 * If an Email that was the primary record of an open `vendor_sender` question
 * settles or is no longer eligible, either re-point the question to another
 * Email that independently passes the full eligibility predicate for the same
 * candidate Vendor, or auto-dismiss it when none remain.
 */
export async function reconcilePrimaryVendorSenderQuestion(
  db: Database,
  row: Pick<typeof email.$inferSelect, "id" | "sender">,
  cache: SenderEvaluationCache = new SenderEvaluationCache(),
): Promise<void> {
  const q = repositoryQueries(db);
  const fallbackSender = validateVendorSenderAddress(row.sender)?.address;
  // Lock the open `NeedsYouQuestion` rows `FOR UPDATE` in `ORDER BY id ASC` so
  // a concurrent `validateConfirmVendorSenderBeforeAnswer` (which may skip the
  // per-sender advisory lock inside `cubby:money`) and
  // `dismissOpenVendorSenderQuestionsForSender` all acquire the same rows in
  // the same order and never deadlock when two open questions exist for one
  // sender (Vendor A and Vendor B).
  // `reconcilePrimaryVendorSenderQuestion` never acquires `sender-attribution`,
  // `cubby:money`, or `Vendor FOR UPDATE`, so there is no deadlock cycle.
  const lockedRows = await lockOpenVendorSenderQuestionsForSender(db, {
    senderAddress: fallbackSender,
    includePrimaryEmailId: row.id,
  });
  const openForEmail = lockedRows.filter((r) => r.primaryEntity === "email");
  if (openForEmail.length === 0) return;

  const dismissQuestion = (id: typeof needsYouQuestion.$inferSelect.id) =>
    q
      .update(needsYouQuestion)
      .set({
        status: needsYouQuestionStatus.enum.dismissed,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(needsYouQuestion.id, id),
          eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
        ),
      );

  for (const existing of openForEmail) {
    const metadata = existing.metadata ?? {};
    const parsedSender =
      typeof metadata.senderAddress === "string"
        ? vendorEmailSender.safeParse(metadata.senderAddress)
        : null;
    const expectedSender = parsedSender?.success
      ? parsedSender.data
      : fallbackSender;
    const expectedVendorId = existing.secondaryEntityId
      ? parseEntityId("vendor", existing.secondaryEntityId)
      : null;

    if (!expectedSender || !expectedVendorId) {
      await dismissQuestion(existing.id);
      continue;
    }

    const replacements = await findEligibleWaitingEmailsForVendorSender(
      db,
      {
        excludeEmailId: row.id,
        senderAddress: expectedSender,
        vendorId: expectedVendorId,
      },
      cache,
    );

    if (replacements.length === 0) {
      await dismissQuestion(existing.id);
      continue;
    }

    const keptPrimary =
      existing.primaryEntityId === row.id
        ? undefined
        : replacements.find(
            (candidate) => candidate.id === existing.primaryEntityId,
          );
    const nextPrimary = keptPrimary ?? replacements[0]!;
    const currentMissingFact =
      typeof metadata.missingFact === "object" && metadata.missingFact !== null
        ? (metadata.missingFact as Record<string, unknown>)
        : null;
    if (
      keptPrimary &&
      currentMissingFact?.unblocksCount === replacements.length
    ) {
      continue;
    }
    const existingMissingFact = currentMissingFact
      ? {
          ...currentMissingFact,
          unblocksCount: replacements.length,
        }
      : undefined;
    await q
      .update(needsYouQuestion)
      .set({
        primaryEntityId: nextPrimary.id,
        primaryShortcode: nextPrimary.shortcode,
        metadata: {
          ...metadata,
          emailSubject: nextPrimary.subject,
          emailChecksum: nextPrimary.checksum,
          ...(existingMissingFact ? { missingFact: existingMissingFact } : {}),
        },
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(needsYouQuestion.id, existing.id),
          eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
        ),
      );
  }
}

/**
 * Revalidates an open `vendor_sender` question's primary Email immediately
 * before `confirm_vendor_sender` applies a standing sender assignment, reusing
 * the exact same eligibility predicate and sender-wide consensus as question
 * creation and replacement selection. Checking consensus here catches a
 * conflicting Email whose own post-commit sync has not run yet. Only reads, so
 * it adds no locks to the caller's order.
 */
export async function validateVendorSenderQuestionForConfirmation(
  db: Database,
  row: Pick<
    NeedsYouQuestionRow,
    | "primaryEntity"
    | "primaryEntityId"
    | "secondaryEntity"
    | "secondaryEntityId"
    | "secondaryShortcode"
    | "metadata"
  >,
  input: {
    sender: string;
    vendorShortcode: string;
    vendorEntityId?: string;
  },
): Promise<VendorSenderEligibilityResult> {
  const q = repositoryQueries(db);
  if (row.primaryEntity !== "email") {
    return { eligible: false, reason: "email_missing" };
  }
  const metadataSender =
    typeof row.metadata?.senderAddress === "string"
      ? row.metadata.senderAddress
      : null;
  if (metadataSender && metadataSender !== input.sender) {
    return {
      eligible: false,
      reason: "sender_mismatch",
      address: input.sender,
    };
  }
  if (!row.secondaryEntityId || row.secondaryEntity !== "vendor") {
    return {
      eligible: false,
      reason: "vendor_invalid",
      address: input.sender,
    };
  }
  const [targetVendor] = await q
    .select({ id: vendor.id, shortcode: vendor.shortcode })
    .from(vendor)
    .where(and(eq(vendor.shortcode, input.vendorShortcode), notDeleted(vendor)))
    .limit(1);
  if (
    !targetVendor ||
    targetVendor.id !== row.secondaryEntityId ||
    (row.secondaryShortcode &&
      targetVendor.shortcode !== row.secondaryShortcode) ||
    (input.vendorEntityId && targetVendor.id !== input.vendorEntityId)
  ) {
    return {
      eligible: false,
      reason: "vendor_invalid",
      address: input.sender,
    };
  }

  const emailRow = await loadLiveEmailById(
    db,
    parseEntityId("email", row.primaryEntityId),
  );
  if (!emailRow) {
    return { eligible: false, reason: "email_missing", address: input.sender };
  }

  const expectedChecksum =
    typeof row.metadata?.emailChecksum === "string" &&
    row.metadata.emailChecksum.length > 0
      ? row.metadata.emailChecksum
      : null;
  if (
    !expectedChecksum ||
    !emailRow.checksum ||
    emailRow.checksum !== expectedChecksum
  ) {
    return { eligible: false, reason: "email_checksum_mismatch" };
  }

  const contexts = await loadVendorSenderEmailContextsBatch(db, [emailRow]);
  const context = contexts.get(emailRow.id)!;
  if (!isMissingSenderHoldCandidate(emailRow, context)) {
    return { eligible: false, reason: "email_not_missing_sender_hold" };
  }

  const validated = validateVendorSenderAddress(emailRow.sender);
  if (!validated) {
    return { eligible: false, reason: "invalid_sender_address" };
  }
  if (validated.address !== input.sender) {
    return {
      eligible: false,
      reason: "sender_mismatch",
      address: validated.address,
    };
  }

  const cache = new SenderEvaluationCache();
  const [batch, catalog, senderStatus] = await Promise.all([
    cache.getCandidateBatchForSender(db, validated.address, emailRow),
    cache.getCatalog(db),
    cache.getSenderStatus(db, validated.address),
  ]);

  const eligibility = evaluateEligibilityFromLoadedData(
    emailRow,
    context,
    {
      hasPurchaserHold: batch.purchaserHoldEmailIds.has(emailRow.id),
      hasProvenSenderClaim: batch.provenClaimEmailIds.has(emailRow.id),
      senderStatus,
      catalog,
    },
    {
      expectedChecksum,
      expectedSender: input.sender,
      expectedVendorId: targetVendor.id,
    },
  );
  if (!eligibility.eligible) return eligibility;

  const { winnerId } = resolveSenderConsensus([
    eligibility,
    ...evaluateWaitingEmails(
      preFilterWaitingEmailsForSender(batch, emailRow.id, validated.address),
      validated.address,
      { senderStatus, catalog },
    ).map(({ match }) => match),
  ]);
  return winnerId === targetVendor.id
    ? eligibility
    : {
        eligible: false,
        reason: "candidate_mismatch_or_ambiguous",
        address: validated.address,
      };
}

async function upsertVendorSenderNeedsYouQuestion(
  db: Database,
  row: VendorSenderEligibilityEmailRow,
  address: string,
  candidate: CandidateVendorRow,
  unblocksCount: number,
): Promise<NeedsYouQuestionRow | null> {
  return upsertNeedsYouQuestion(db, {
    // A tie auto-dismisses the question; a later, stronger Email can break it.
    reopenSystemDismissed: true,
    dedupeKey: vendorSenderDedupeKey(address, candidate.id),
    kind: "vendor_sender",
    urgency: "missing_fact",
    clusterKey: VENDOR_SENDER_CLUSTER_KEY,
    prompt: `Confirm ${address} as a sender for ${candidate.name}?`,
    primaryEntity: "email",
    primaryEntityId: row.id,
    primaryShortcode: row.shortcode,
    secondaryEntity: "vendor",
    secondaryEntityId: candidate.id,
    secondaryShortcode: candidate.shortcode,
    // Vendor senders are household-wide, whoever's mail raised the question.
    memberPartyId: null,
    actions: [
      {
        id: `confirm_vendor_sender:${candidate.id}`,
        label: `Confirm sender for ${candidate.name}`,
        kind: "confirm_vendor_sender",
        payload: {
          sender: address,
          vendorId: candidate.shortcode,
          vendorEntityId: candidate.id,
          standing: true,
        },
      },
      {
        id: `dismiss_vendor_sender:${candidate.id}`,
        label: "Not this vendor",
        kind: "dismiss",
        payload: {
          sender: address,
          vendorId: candidate.shortcode,
          vendorEntityId: candidate.id,
        },
      },
    ],
    metadata: {
      senderAddress: address,
      vendorName: candidate.name,
      emailSubject: row.subject,
      emailChecksum: row.checksum,
      reason: `Order email from ${address} cannot be imported until this sender is confirmed for ${candidate.name}.`,
      missingFact: {
        fact: `Confirm whether ${address} sends order emails for ${candidate.name}.`,
        searchesTried: [...VENDOR_SENDER_SEARCHES],
        supplier: "member",
        unblocksCount,
        materialityMinor: 0,
      },
    },
  });
}

async function syncVendorSenderWithLoadedContext(
  db: Database,
  row: VendorSenderEligibilityEmailRow,
  context: SyncVendorSenderContext,
  cache: SenderEvaluationCache,
): Promise<NeedsYouQuestionRow | null> {
  if (!isMissingSenderHoldCandidate(row, context)) {
    await reconcilePrimaryVendorSenderQuestion(db, row, cache);
    return null;
  }

  const validated = validateVendorSenderAddress(row.sender);
  if (!validated) {
    await reconcilePrimaryVendorSenderQuestion(db, row, cache);
    return null;
  }
  const { address } = validated;

  const batch = await cache.getCandidateBatchForSender(db, address, row);
  if (batch.purchaserHoldEmailIds.has(row.id)) {
    await reconcilePrimaryVendorSenderQuestion(db, row, cache);
    return null;
  }

  const senderStatus = await cache.getSenderStatus(db, address);
  if (!senderStatus.ok) {
    await dismissOpenVendorSenderQuestionsForSender(db, address);
    return null;
  }

  const catalog = await cache.getCatalog(db);
  const eligibility = evaluateEligibilityFromLoadedData(row, context, {
    hasPurchaserHold: false,
    hasProvenSenderClaim: batch.provenClaimEmailIds.has(row.id),
    senderStatus,
    catalog,
  });

  if (!eligibility.eligible) {
    await reconcilePrimaryVendorSenderQuestion(db, row, cache);
    return null;
  }

  const { candidate } = eligibility;
  const matches: CandidateMatch[] = [
    eligibility,
    ...evaluateWaitingEmails(
      preFilterWaitingEmailsForSender(batch, row.id, address),
      address,
      { senderStatus, catalog },
    ).map(({ match }) => match),
  ];
  if (!context.explicitVendorId) {
    const { winnerId, contested } = resolveSenderConsensus(matches);
    if (contested) {
      await dismissOpenVendorSenderQuestionsForSender(db, address, {
        keepVendorId: winnerId,
      });
    }
    if (candidate.id !== winnerId) return null;
  }

  return upsertVendorSenderNeedsYouQuestion(
    db,
    row,
    address,
    candidate,
    matches.filter((match) => match.candidate.id === candidate.id).length,
  );
}

/**
 * Trustworthy producer for typed `vendor_sender` Needs You questions.
 *
 * Opens or refreshes a question ONLY when:
 * - the Email is an unsettled, related, unlinked, non-link-only `identity_ambiguity`
 *   hold (not `purchaser` or `purchase_link`),
 * - the sender is a valid, distinct, non-broadcast, non-free-mail, unmapped address
 *   with no website-domain sender proof, and
 * - a single live, eligible `Vendor` candidate is validated.
 *
 * Respects `NeedsYouQuestion_dedupeKey_uidx`: never duplicates an open proposal
 * and never re-opens a member-answered or member-dismissed proposal.
 */
export async function syncVendorSenderNeedsYouForEmail(
  db: Database,
  row: VendorSenderEligibilityEmailRow,
  context: SyncVendorSenderContext,
): Promise<NeedsYouQuestionRow | null> {
  return syncVendorSenderWithLoadedContext(
    db,
    row,
    context,
    new SenderEvaluationCache(),
  );
}

/**
 * Synchronizes `vendor_sender` Needs You state for an unsettled, related Email
 * that was freshly re-read after commit, loading its context and all sibling
 * waiting Emails from the same sender in a single O(1) batched pass.
 */
async function syncVendorSenderForFreshUnsettledEmail(
  db: Database,
  freshRow: typeof email.$inferSelect,
  address: string,
): Promise<NeedsYouQuestionRow | null> {
  const cache = new SenderEvaluationCache();
  const batch = await cache.getCandidateBatchForSender(db, address, freshRow);

  let context = batch.contextByEmailId.get(freshRow.id);
  if (!context) {
    const single = await loadVendorSenderEmailContextsBatch(db, [freshRow]);
    context = single.get(freshRow.id)!;
  }

  return syncVendorSenderWithLoadedContext(db, freshRow, context, cache);
}

export async function syncVendorSenderNeedsYouForEmailPostCommit(
  committedDb: Database,
  input: {
    emailId: EmailId;
    sender: string | null;
  },
): Promise<void> {
  const validated = validateVendorSenderAddress(input.sender);
  if (!validated) {
    const openForEmail = await repositoryQueries(committedDb)
      .select({
        metadata: needsYouQuestion.metadata,
      })
      .from(needsYouQuestion)
      .where(
        and(
          eq(needsYouQuestion.kind, "vendor_sender"),
          eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
          eq(needsYouQuestion.primaryEntity, "email"),
          eq(needsYouQuestion.primaryEntityId, input.emailId),
        ),
      );
    if (openForEmail.length === 0) return;

    const lockKeys = [
      ...new Set(
        openForEmail.map((row) => {
          const parsed =
            typeof row.metadata?.senderAddress === "string"
              ? vendorEmailSender.safeParse(row.metadata.senderAddress)
              : null;
          return parsed?.success ? parsed.data : `email:${input.emailId}`;
        }),
      ),
    ].sort();
    for (const lockKey of lockKeys) {
      await repositoryTransactionDatabase(committedDb, async (txDb) => {
        await advisoryXactLock(
          repositoryQueries(txDb),
          "vendor-sender-question",
          lockKey,
        );
        await reconcilePrimaryVendorSenderQuestion(txDb, {
          id: input.emailId,
          sender: input.sender,
        });
      });
    }
    return;
  }

  const followUpSender = await repositoryTransactionDatabase(
    committedDb,
    async (txDb) => {
      const q = repositoryQueries(txDb);
      // Lock order: `"vendor-sender-question"` is acquired ONLY in its own
      // post-commit transaction outside `cubby:money` and never acquires
      // `cubby:money` or `"email-reconcile"`.
      await advisoryXactLock(q, "vendor-sender-question", validated.address);

      const [freshRow] = await q
        .select()
        .from(email)
        .where(and(eq(email.id, input.emailId), notDeleted(email)))
        .limit(1);

      if (!freshRow) {
        await reconcilePrimaryVendorSenderQuestion(txDb, {
          id: input.emailId,
          sender: input.sender,
        });
        return null;
      }

      const freshValidated = validateVendorSenderAddress(freshRow.sender);
      if (freshValidated?.address !== validated.address) {
        await reconcilePrimaryVendorSenderQuestion(txDb, {
          id: freshRow.id,
          sender: input.sender,
        });
        return freshValidated ? freshRow.sender : null;
      }

      if (
        freshRow.status !== "unsettled" ||
        freshRow.classification !== "related" ||
        freshRow.funnelLinked ||
        freshRow.funnelAccepted
      ) {
        await reconcilePrimaryVendorSenderQuestion(txDb, freshRow);
        return null;
      }

      await syncVendorSenderForFreshUnsettledEmail(
        txDb,
        freshRow,
        validated.address,
      );
      return null;
    },
  );

  if (followUpSender) {
    await syncVendorSenderNeedsYouForEmailPostCommit(committedDb, {
      emailId: input.emailId,
      sender: followUpSender,
    });
  }
}

/**
 * Schedules household-wide `vendor_sender` Needs You reconciliation to run
 * after the enclosing transaction commits (outside `cubby:money`), serialized
 * per normalized sender address so concurrent settles re-read fresh committed
 * state without holding `cubby:money` or racing on replacement selection.
 *
 * Transient failures in the post-commit sync MUST NOT reject the already
 * committed outer write (e.g. `reconcileEmail` / `mail.resolve`) — any error
 * thrown here propagates out of `flushAfterCommit` after the transaction has
 * committed and surfaces as a post-commit effect failure to the caller,
 * which in `mail.resolve` would reject the write even though its data was
 * durably written. We swallow + log + report the error and enqueue a
 * dedicated durable retry (`vendor_sender_question_sync`) so a later queue
 * delivery converges the question for this exact Email without relying on
 * another `reconcileEmail` event firing first.
 */
export async function scheduleVendorSenderNeedsYouSyncForEmail(
  db: Database,
  input: {
    emailId: EmailId;
    sender: string | null;
  },
): Promise<void> {
  await repositoryAfterCommit(db, async (committedDb) => {
    try {
      await syncVendorSenderNeedsYouForEmailPostCommit(committedDb, input);
    } catch (error) {
      vendorSenderQuestionLog.error("vendor_sender_post_commit_sync_failed", {
        emailId: input.emailId,
        sender: input.sender,
        error: getErrorMessage(error),
      });
      reportServerError(error, {
        operation: "vendor_sender_post_commit_sync",
        stage: input.emailId,
      });
      // Durable retry: idempotent `vendor_sender_question_sync` message runs
      // the same post-commit sync on a Cloudflare Queue delivery (with queue
      // redelivery on failure). An enqueue failure must NEVER throw out of
      // `repositoryAfterCommit`, so swallow + log that too.
      try {
        await enqueueBackgroundJob(
          {
            version: BACKGROUND_JOB_MESSAGE_VERSION,
            kind: "vendor_sender_question_sync",
            emailId: input.emailId,
            sender: input.sender,
          },
          { delaySeconds: 15 },
        );
      } catch (enqueueError) {
        vendorSenderQuestionLog.error(
          "vendor_sender_post_commit_sync_retry_enqueue_failed",
          {
            emailId: input.emailId,
            sender: input.sender,
            error: getErrorMessage(enqueueError),
          },
        );
      }
    }
  });
}

/**
 * Explicit proposal entry point (e.g. from an agent or repair check) that
 * validates the Email's live hold state and optional candidate Vendor before
 * opening a typed `vendor_sender` Needs You question.
 */
export async function proposeVendorSenderQuestion(
  db: Database,
  input: {
    emailId: string;
    candidateVendorId?: string | null;
  },
): Promise<NeedsYouQuestionRow | null> {
  const id = parseEntityId("email", input.emailId);
  const runProposal = async (
    targetDb: Database,
  ): Promise<NeedsYouQuestionRow | null> => {
    const row = await loadLiveEmailById(targetDb, id);
    if (!row) return null;

    const explicitMap =
      input.candidateVendorId !== undefined
        ? new Map<string, string | null>([[row.id, input.candidateVendorId]])
        : undefined;
    const contexts = await loadVendorSenderEmailContextsBatch(
      targetDb,
      [row],
      explicitMap,
    );
    const context = contexts.get(row.id)!;
    return syncVendorSenderNeedsYouForEmail(targetDb, row, context);
  };

  // Never acquire `"vendor-sender-question"` inside `cubby:money`.
  if (repositoryMoneyLockEntry(db)) {
    return runProposal(db);
  }

  const [peek] = await repositoryQueries(db)
    .select({ sender: email.sender })
    .from(email)
    .where(and(eq(email.id, id), notDeleted(email)))
    .limit(1);
  const validated = peek ? validateVendorSenderAddress(peek.sender) : null;
  if (!validated) {
    return runProposal(db);
  }

  return repositoryTransactionDatabase(db, async (txDb) => {
    await advisoryXactLock(
      repositoryQueries(txDb),
      "vendor-sender-question",
      validated.address,
    );
    return runProposal(txDb);
  });
}

function partitionOpenVendorSenderQuestions(
  openRows: readonly NeedsYouQuestionRow[],
): {
  invalidSenders: string[];
  toReconcile: Array<{ emailId: EmailId; sender: string | null }>;
  remainingCandidateIds: string[];
} {
  const invalidSenders = new Set<string>();
  const toReconcile: Array<{ emailId: EmailId; sender: string | null }> = [];
  const seenEmailIds = new Set<string>();
  const remainingCandidateIds: string[] = [];

  for (const openRow of openRows) {
    const rawSender =
      typeof openRow.metadata?.senderAddress === "string"
        ? openRow.metadata.senderAddress
        : null;
    if (rawSender && !validateVendorSenderAddress(rawSender)) {
      const parsed = vendorEmailSender.safeParse(
        senderAddress(rawSender) ?? rawSender,
      );
      if (parsed.success) {
        invalidSenders.add(parsed.data);
        continue;
      }
    }
    remainingCandidateIds.push(openRow.id);
    if (
      openRow.primaryEntity === "email" &&
      !seenEmailIds.has(openRow.primaryEntityId)
    ) {
      seenEmailIds.add(openRow.primaryEntityId);
      toReconcile.push({
        emailId: parseEntityId("email", openRow.primaryEntityId),
        sender: rawSender,
      });
    }
  }

  return {
    invalidSenders: [...invalidSenders].sort(),
    toReconcile,
    remainingCandidateIds,
  };
}

async function dismissOpenVendorSenderQuestionById(
  txDb: Database,
  questionId: string,
): Promise<boolean> {
  const updated = await repositoryQueries(txDb)
    .update(needsYouQuestion)
    .set({
      status: needsYouQuestionStatus.enum.dismissed,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(needsYouQuestion.id, questionId),
        eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
      ),
    )
    .returning({ id: needsYouQuestion.id });
  return updated.length > 0;
}

async function pruneStillOpenQuestionsForSender(
  db: Database,
  lockKey: string,
  rowsForSender: readonly NeedsYouQuestionRow[],
): Promise<number> {
  const isMalformed = lockKey.startsWith("question:");
  return repositoryTransactionDatabase(db, async (txDb) => {
    await advisoryXactLock(
      repositoryQueries(txDb),
      "vendor-sender-question",
      lockKey,
    );
    const locked = await lockOpenVendorSenderQuestionsForSender(txDb, {
      senderAddress: isMalformed ? null : lockKey,
      includeQuestionId: isMalformed ? rowsForSender[0]!.id : null,
    });
    const lockedById = new Map(locked.map((r) => [r.id, r]));
    let closedInTx = 0;
    for (const candidate of rowsForSender) {
      const fresh = lockedById.get(candidate.id);
      if (!fresh) continue;
      const freshSender =
        typeof fresh.metadata?.senderAddress === "string"
          ? fresh.metadata.senderAddress
          : null;
      const vendorShortcode = fresh.secondaryShortcode;
      const eligible =
        freshSender && vendorShortcode
          ? (
              await validateVendorSenderQuestionForConfirmation(txDb, fresh, {
                sender: freshSender,
                vendorShortcode,
                vendorEntityId: fresh.secondaryEntityId ?? undefined,
              })
            ).eligible
          : false;
      if (
        !eligible &&
        (await dismissOpenVendorSenderQuestionById(txDb, fresh.id))
      ) {
        closedInTx += 1;
      }
    }
    return closedInTx;
  });
}

function groupOpenQuestionsByLockKey(
  rows: readonly NeedsYouQuestionRow[],
): Array<[string, NeedsYouQuestionRow[]]> {
  const bySender = new Map<string, NeedsYouQuestionRow[]>();
  for (const row of rows) {
    const rawSender =
      typeof row.metadata?.senderAddress === "string"
        ? row.metadata.senderAddress
        : null;
    const parsed = rawSender
      ? vendorEmailSender.safeParse(senderAddress(rawSender) ?? rawSender)
      : null;
    const key = parsed?.success ? parsed.data : `question:${row.id}`;
    const list = bySender.get(key);
    if (list) list.push(row);
    else bySender.set(key, [row]);
  }
  return [...bySender.entries()].sort(([a], [b]) => a.localeCompare(b));
}

/**
 * Dismisses open `vendor_sender` Needs You questions that would no longer be
 * proposed, in three passes:
 * 1. close every question whose sender address is no longer allowed (e.g. a
 *    shared platform or delivery/relay host),
 * 2. re-sync each remaining question's primary Email, and
 * 3. revalidate each question still open with the same check confirmation
 *    runs, including consensus across the sender's waiting Emails.
 * A failed re-sync or revalidation is logged and its question left for the
 * next run. Safe to run outside `cubby:money` (e.g. during nightly or manual
 * maintenance).
 */
export async function pruneInvalidOpenVendorSenderQuestions(
  db: Database,
): Promise<number> {
  const openRows = await repositoryQueries(db)
    .select()
    .from(needsYouQuestion)
    .where(
      and(
        eq(needsYouQuestion.clusterKey, VENDOR_SENDER_CLUSTER_KEY),
        eq(needsYouQuestion.kind, "vendor_sender"),
        eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
      ),
    )
    .orderBy(asc(needsYouQuestion.id));
  if (openRows.length === 0) return 0;

  const { invalidSenders, toReconcile, remainingCandidateIds } =
    partitionOpenVendorSenderQuestions(openRows);

  let dismissedCount = 0;
  for (const invalidSender of invalidSenders) {
    try {
      dismissedCount += await repositoryTransactionDatabase(
        db,
        async (txDb) => {
          await advisoryXactLock(
            repositoryQueries(txDb),
            "vendor-sender-question",
            invalidSender,
          );
          return dismissOpenVendorSenderQuestionsForSender(txDb, invalidSender);
        },
      );
    } catch (error) {
      vendorSenderQuestionLog.warn("vendor_sender_prune_sender_failed", {
        sender: invalidSender,
        error: getErrorMessage(error),
      });
    }
  }

  const failedReconcileEmailIds = new Set<string>();
  for (const target of toReconcile) {
    try {
      await syncVendorSenderNeedsYouForEmailPostCommit(db, target);
    } catch (error) {
      failedReconcileEmailIds.add(target.emailId);
      vendorSenderQuestionLog.warn("vendor_sender_prune_email_failed", {
        emailId: target.emailId,
        sender: target.sender,
        error: getErrorMessage(error),
      });
    }
  }

  if (remainingCandidateIds.length > 0) {
    const stillOpen = await repositoryQueries(db)
      .select()
      .from(needsYouQuestion)
      .where(
        and(
          inArray(needsYouQuestion.id, remainingCandidateIds),
          eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
        ),
      )
      .orderBy(asc(needsYouQuestion.id));

    dismissedCount += remainingCandidateIds.length - stillOpen.length;

    const toValidate = stillOpen.filter(
      (row) =>
        !(
          row.primaryEntity === "email" &&
          failedReconcileEmailIds.has(row.primaryEntityId)
        ),
    );
    for (const [lockKey, rowsForSender] of groupOpenQuestionsByLockKey(
      toValidate,
    )) {
      try {
        dismissedCount += await pruneStillOpenQuestionsForSender(
          db,
          lockKey,
          rowsForSender,
        );
      } catch (error) {
        vendorSenderQuestionLog.warn("vendor_sender_prune_validate_failed", {
          lockKey,
          error: getErrorMessage(error),
        });
      }
    }
  }

  if (dismissedCount > 0) {
    vendorSenderQuestionLog.info("vendor_sender_open_questions_pruned", {
      dismissedCount,
    });
  }

  return dismissedCount;
}
