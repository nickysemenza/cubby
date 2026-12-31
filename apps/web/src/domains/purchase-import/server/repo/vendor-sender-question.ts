import { emailLinkEvidenceKind } from "@cubby/schemas/email-fields";
import { parseEntityId, type VendorId } from "@cubby/schemas/identifiers";
import type { MailboxClassification } from "@cubby/schemas/mailbox-research";
import { runPurpose, runStatus } from "@cubby/schemas/run-fields";
import { mailImportOutcome } from "@cubby/schemas/suggestion";
import { brandNameKey } from "@cubby/schemas/vendor";
import {
  vendorEmailSender,
  vendorEmailSenderPolicies,
} from "@cubby/schemas/vendor-import-fields";
import { and, asc, desc, eq, inArray, ne, or, sql } from "drizzle-orm";
import { getDomain } from "tldts";
import type { z } from "zod";

import { upsertNeedsYouQuestion } from "~/domains/needs-you/server/repo/needs-you";
import { isLessSpecificSiblingSender } from "~/domains/purchase-import/server/repo/sender-attribution";
import { readSenderAttributionContext } from "~/domains/purchase-money/server/repo/sender-attribution-read";
import {
  printsName,
  senderProofVendor,
} from "~/domains/purchase-money/server/repo/sender-vendors";
import {
  broadcastSender,
  distinctSenderDomain,
  senderAddress,
} from "~/lib/vendor/domains";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { senderAddressSql } from "~/server/db/helpers/sender-address";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  email,
  emailPurchaseLink,
  run,
  runOperation,
  vendor,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import {
  needsYouQuestion,
  needsYouQuestionStatus,
  type NeedsYouQuestionRow,
} from "~/server/db/tables/needs-you";

export const VENDOR_SENDER_CLUSTER_KEY = "vendor_sender";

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
): { address: string; domain: string } | null {
  const raw = senderAddress(rawSender);
  if (!raw) return null;
  const parsed = vendorEmailSender.safeParse(raw);
  if (!parsed.success) return null;
  const address = parsed.data;
  if (broadcastSender(address)) return null;
  const domain = distinctSenderDomain(address);
  if (!domain) return null;
  return { address, domain };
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
  domain: string,
): boolean {
  return browserDomains.some(
    (entry) => getDomain(entry, { allowPrivateDomains: true }) === domain,
  );
}

/**
 * Resolves a single unambiguous live Vendor candidate for an unmapped sender.
 * Never guesses when zero or multiple Vendors match a signal tier.
 */
async function resolveVendorSenderCandidate(
  db: Database,
  input: {
    sender: string | null;
    subject: string | null;
    address: string;
    domain: string;
    explicitVendorId?: string | null;
    waitingOnVendorId?: string | null;
    attributedVendorId?: string | null;
  },
): Promise<CandidateVendorRow | null> {
  const q = repositoryQueries(db);

  const directRef =
    input.explicitVendorId ??
    input.waitingOnVendorId ??
    input.attributedVendorId ??
    null;
  if (directRef) {
    const isShortcode = directRef.startsWith("VEN-");
    const [direct] = await q
      .select(candidateVendorColumns)
      .from(vendor)
      .where(
        and(
          isShortcode
            ? eq(vendor.shortcode, directRef)
            : eq(vendor.id, parseEntityId("vendor", directRef)),
          notDeleted(vendor),
        ),
      )
      .limit(1);
    return direct && isCandidateVendorEligible(direct, input.address)
      ? direct
      : null;
  }

  const liveVendors = await q
    .select(candidateVendorColumns)
    .from(vendor)
    .where(notDeleted(vendor));

  // Tier 1: exact registrable domain match against `Vendor.browserDomains`.
  const byBrowserDomain = liveVendors.filter((row) =>
    browserDomainMatches(row.browserDomains, input.domain),
  );
  if (byBrowserDomain.length === 1) {
    return isCandidateVendorEligible(byBrowserDomain[0]!, input.address)
      ? byBrowserDomain[0]!
      : null;
  }
  if (byBrowserDomain.length > 1) return null;

  // Tier 2: exact normalized display-name match against Vendor name or aliases.
  const displayName = extractSenderDisplayName(input.sender);
  const displayKey = displayName ? brandNameKey(displayName) : "";
  if (displayKey.length >= MIN_DISPLAY_NAME_LENGTH) {
    const byDisplayName = liveVendors.filter((row) =>
      [row.name, ...row.aliases].some(
        (label) => brandNameKey(label) === displayKey,
      ),
    );
    if (byDisplayName.length === 1) {
      return isCandidateVendorEligible(byDisplayName[0]!, input.address)
        ? byDisplayName[0]!
        : null;
    }
    if (byDisplayName.length > 1) return null;
  }

  // Tier 3: whole-word Vendor name/alias match in Email subject.
  const subject = input.subject?.trim() ?? "";
  if (subject.length > 0) {
    const bySubject = liveVendors.filter((row) =>
      [row.name, ...row.aliases].some((label) => {
        const key = brandNameKey(label);
        return (
          key.length >= MIN_SUBJECT_VENDOR_NAME_LENGTH &&
          printsName(subject, label)
        );
      }),
    );
    if (bySubject.length === 1) {
      return isCandidateVendorEligible(bySubject[0]!, input.address)
        ? bySubject[0]!
        : null;
    }
  }

  return null;
}

/**
 * True when the Email's latest completed `claim_next_work` for its current
 * checksum already had a non-null `known.senderVendor` (e.g. `linkOnly`
 * order-number evidence or a proven seller), meaning the Email was NOT held
 * for a missing sender attribution.
 */
async function hasProvenSenderClaimForChecksum(
  db: Database,
  row: Pick<
    typeof email.$inferSelect,
    "ledgerPartyId" | "mailboxId" | "messageId" | "checksum"
  >,
): Promise<boolean> {
  if (!row.checksum) return false;
  const [claim] = await repositoryQueries(db)
    .select({
      hasSenderVendor: sql<boolean>`(${runOperation.result} #> '{known,senderVendor}') IS NOT NULL AND jsonb_typeof(${runOperation.result} #> '{known,senderVendor}') = 'object'`,
    })
    .from(runOperation)
    .innerJoin(run, eq(run.id, runOperation.runId))
    .where(
      and(
        eq(run.ledgerPartyId, row.ledgerPartyId),
        eq(run.purpose, runPurpose.enum.mail_import),
        notDeleted(run),
        eq(runOperation.kind, "claim_next_work"),
        eq(runOperation.state, runStatus.enum.completed),
        sql`${runOperation.result} #>> '{email,mailboxId}' = ${row.mailboxId}`,
        sql`${runOperation.result} #>> '{email,messageId}' = ${row.messageId}`,
        sql`${runOperation.result} #>> '{email,checksum}' = ${row.checksum}`,
      ),
    )
    .orderBy(desc(runOperation.completedAt), desc(runOperation.id))
    .limit(1);
  return Boolean(claim?.hasSenderVendor);
}

/**
 * Closes open `vendor_sender` questions for one normalized sender address
 * (for example, once the sender is verified, excluded, or no longer unmapped).
 */
export async function dismissOpenVendorSenderQuestionsForSender(
  db: Database,
  sender: string,
  options?: { excludeId?: string },
): Promise<number> {
  const parsed = vendorEmailSender.safeParse(senderAddress(sender) ?? sender);
  if (!parsed.success) return 0;
  const normalized = parsed.data;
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
      ),
    )
    .returning({ id: needsYouQuestion.id });
  return rows.length;
}

export type SyncVendorSenderContext = {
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
  | "candidate_mismatch_or_ambiguous";

type VendorSenderEligibilityResult =
  | {
      eligible: true;
      address: string;
      domain: string;
      candidate: CandidateVendorRow;
    }
  | {
      eligible: false;
      reason: VendorSenderEligibilityFailureReason;
      address?: string;
    };

/**
 * Loads an Email's live link state and checksum-bound outcome judgment for the
 * shared `vendor_sender` eligibility predicate.
 */
async function loadVendorSenderEmailContext(
  db: Database,
  row: Pick<
    typeof email.$inferSelect,
    | "id"
    | "checksum"
    | "status"
    | "classification"
    | "attributedVendorId"
    | "funnelAccepted"
    | "funnelLinked"
  >,
  explicitVendorId?: string | null,
): Promise<SyncVendorSenderContext> {
  const q = repositoryQueries(db);
  const links = await q
    .select({ kind: emailPurchaseLink.kind })
    .from(emailPurchaseLink)
    .where(eq(emailPurchaseLink.emailId, row.id));
  const accepted =
    Boolean(row.funnelAccepted) ||
    links.some((link) => link.kind === emailLinkEvidenceKind.enum.accepted);
  const linked =
    Boolean(row.funnelLinked) ||
    links.some((link) => link.kind === emailLinkEvidenceKind.enum.linked);
  const hasSuggestedLink = links.some(
    (link) => link.kind === emailLinkEvidenceKind.enum.suggested,
  );
  const settled =
    row.status === "completed" ||
    row.status === "excluded" ||
    row.status === "deleted" ||
    linked;

  let recordedJudgment: MailOutcomeJudgment | undefined;
  let recordedAt: Date | null = null;
  if (row.checksum) {
    const [latestOutcomeRow] = await q
      .select({
        completedAt: runOperation.completedAt,
        result: runOperation.result,
      })
      .from(runOperation)
      .where(
        and(
          eq(runOperation.kind, "target_outcome"),
          eq(runOperation.state, runStatus.enum.completed),
          eq(runOperation.targetEntityKind, "email"),
          eq(runOperation.targetEntityId, row.id),
          sql`${runOperation.result} #>> '{mailOutcome,checksum}' = ${row.checksum}`,
        ),
      )
      .orderBy(
        sql`${runOperation.completedAt} DESC NULLS LAST`,
        desc(runOperation.id),
      )
      .limit(1);

    const parsedOutcomeJudgment =
      latestOutcomeRow?.result &&
      typeof latestOutcomeRow.result === "object" &&
      "mailOutcome" in latestOutcomeRow.result &&
      typeof latestOutcomeRow.result.mailOutcome === "object" &&
      latestOutcomeRow.result.mailOutcome !== null &&
      "judgment" in latestOutcomeRow.result.mailOutcome
        ? mailImportOutcome.safeParse(
            latestOutcomeRow.result.mailOutcome.judgment,
          )
        : null;
    if (parsedOutcomeJudgment?.success) {
      recordedJudgment = parsedOutcomeJudgment.data;
      recordedAt = latestOutcomeRow?.completedAt ?? null;
    }
  }

  // Respect a newer member outcome decision for this checksum (matching `currentMailJudgment`).
  const outcomeSlots = row.checksum
    ? [`outcome:${row.checksum}`, "outcome"]
    : ["outcome"];
  const decisionRows = await q
    .select({
      slot: decision.slot,
      kind: decision.kind,
      value: decision.value,
      at: decision.at,
    })
    .from(decision)
    .where(
      and(
        eq(decision.subject, `email:${row.id}`),
        eq(decision.channel, "assignment"),
        inArray(decision.slot, outcomeSlots),
      ),
    )
    .orderBy(desc(decision.at), desc(decision.id));
  const latestBySlot = new Map<string, (typeof decisionRows)[number]>();
  for (const entry of decisionRows) {
    if (!latestBySlot.has(entry.slot)) latestBySlot.set(entry.slot, entry);
  }
  const checksumDecision = row.checksum
    ? latestBySlot.get(`outcome:${row.checksum}`)
    : undefined;
  const chosenDecision = checksumDecision ?? latestBySlot.get("outcome");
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

  return {
    settled,
    classification: row.classification,
    linked,
    accepted,
    hasSuggestedLink,
    judgment,
    attributedVendorId: row.attributedVendorId,
    explicitVendorId,
  };
}

/**
 * Single full eligibility predicate shared across:
 * 1. `vendor_sender` question creation (`syncVendorSenderNeedsYouForEmail`),
 * 2. replacement-email selection when a primary Email settles or changes, and
 * 3. `confirm_vendor_sender` confirmation in `answer-needs-you.ts`.
 */
async function evaluateVendorSenderEmailEligibility(
  db: Database,
  row: VendorSenderEligibilityEmailRow,
  context: SyncVendorSenderContext,
  options?: {
    expectedChecksum?: string | null;
    expectedSender?: string | null;
    expectedVendorId?: VendorId | null;
  },
): Promise<VendorSenderEligibilityResult> {
  if (options?.expectedChecksum !== undefined) {
    if (
      !options.expectedChecksum ||
      !row.checksum ||
      row.checksum !== options.expectedChecksum
    ) {
      return { eligible: false, reason: "email_checksum_mismatch" };
    }
  }

  const isMissingSenderHoldCandidate =
    row.status === "unsettled" &&
    !context.settled &&
    context.classification === "related" &&
    !context.linked &&
    !context.accepted &&
    !context.hasSuggestedLink &&
    context.judgment?.kind === "unresolved" &&
    context.judgment.category === "identity_ambiguity" &&
    !context.judgment.question;

  if (!isMissingSenderHoldCandidate) {
    return { eligible: false, reason: "email_not_missing_sender_hold" };
  }

  const [purchaserHold] = await repositoryQueries(db)
    .select({ id: needsYouQuestion.id })
    .from(needsYouQuestion)
    .where(
      and(
        eq(needsYouQuestion.kind, "ambiguous_purchaser"),
        eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
        eq(needsYouQuestion.primaryEntity, "email"),
        eq(needsYouQuestion.primaryEntityId, row.id),
      ),
    )
    .limit(1);
  if (purchaserHold) {
    return { eligible: false, reason: "email_has_purchaser_hold" };
  }

  const validated = validateVendorSenderAddress(row.sender);
  if (!validated) {
    return { eligible: false, reason: "invalid_sender_address" };
  }
  const { address, domain } = validated;
  if (options?.expectedSender && address !== options.expectedSender) {
    return { eligible: false, reason: "sender_mismatch", address };
  }

  const { attributions } = await readSenderAttributionContext(db, [address]);
  const [attribution] = attributions;
  if (attribution?.state === "excluded") {
    return { eligible: false, reason: "sender_excluded", address };
  }
  if (attribution?.state === "shared") {
    return { eligible: false, reason: "sender_shared", address };
  }
  if (attribution?.state === "disputed") {
    return { eligible: false, reason: "sender_disputed", address };
  }
  if (attribution?.state === "verified") {
    return { eligible: false, reason: "sender_already_verified", address };
  }

  const proven = await senderProofVendor(db, row.sender);
  if (proven) {
    return { eligible: false, reason: "sender_domain_proven", address };
  }

  if (await hasProvenSenderClaimForChecksum(db, row)) {
    return { eligible: false, reason: "claim_has_proven_sender", address };
  }

  const waitingOnVendorId =
    context.judgment?.kind === "unresolved" &&
    context.judgment.waitingOn?.kind === "order"
      ? context.judgment.waitingOn.vendorId
      : null;

  const candidate = await resolveVendorSenderCandidate(db, {
    sender: row.sender,
    subject: row.subject,
    address,
    domain,
    explicitVendorId: context.explicitVendorId,
    waitingOnVendorId,
    attributedVendorId: context.attributedVendorId,
  });
  if (!candidate) {
    return {
      eligible: false,
      reason: "candidate_mismatch_or_ambiguous",
      address,
    };
  }
  if (options?.expectedVendorId && candidate.id !== options.expectedVendorId) {
    return {
      eligible: false,
      reason: "candidate_mismatch_or_ambiguous",
      address,
    };
  }

  return { eligible: true, address, domain, candidate };
}

/**
 * Finds all other unsettled related Emails from the same sender, in any
 * member's mailbox, that independently satisfy the full `vendor_sender`
 * eligibility predicate for the exact candidate Vendor. The question is the
 * household's, so one member's mail settling never closes it for another.
 */
async function findEligibleWaitingEmailsForVendorSender(
  db: Database,
  input: {
    excludeEmailId: typeof email.$inferSelect.id;
    senderAddress: string;
    vendorId: VendorId;
  },
): Promise<(typeof email.$inferSelect)[]> {
  const candidates = await repositoryQueries(db)
    .select()
    .from(email)
    .where(
      and(
        notDeleted(email),
        eq(email.classification, "related"),
        eq(email.status, "unsettled"),
        ne(email.id, input.excludeEmailId),
        sql`${senderAddressSql(email.sender)} = ${input.senderAddress}`,
      ),
    )
    .orderBy(asc(email.createdAt), asc(email.id));

  const eligible: (typeof email.$inferSelect)[] = [];
  for (const candidateRow of candidates) {
    const candidateContext = await loadVendorSenderEmailContext(
      db,
      candidateRow,
    );
    const result = await evaluateVendorSenderEmailEligibility(
      db,
      candidateRow,
      candidateContext,
      {
        expectedSender: input.senderAddress,
        expectedVendorId: input.vendorId,
      },
    );
    if (result.eligible) {
      eligible.push(candidateRow);
    }
  }
  return eligible;
}

/**
 * If an Email that was the primary record of an open `vendor_sender` question
 * settles or is no longer eligible, either re-point the question to another
 * Email that independently passes the full eligibility predicate for the same
 * candidate Vendor, or auto-dismiss it when none remain.
 */
async function reconcilePrimaryVendorSenderQuestion(
  db: Database,
  row: Pick<typeof email.$inferSelect, "id" | "sender">,
): Promise<void> {
  const q = repositoryQueries(db);
  const fallbackSender = validateVendorSenderAddress(row.sender)?.address;
  const openForEmail = await q
    .select({
      id: needsYouQuestion.id,
      primaryEntityId: needsYouQuestion.primaryEntityId,
      secondaryEntityId: needsYouQuestion.secondaryEntityId,
      metadata: needsYouQuestion.metadata,
    })
    .from(needsYouQuestion)
    .where(
      and(
        eq(needsYouQuestion.kind, "vendor_sender"),
        eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
        eq(needsYouQuestion.primaryEntity, "email"),
        fallbackSender
          ? or(
              eq(needsYouQuestion.primaryEntityId, row.id),
              sql`${needsYouQuestion.metadata}->>'senderAddress' = ${fallbackSender}`,
            )
          : eq(needsYouQuestion.primaryEntityId, row.id),
      ),
    );
  if (openForEmail.length === 0) return;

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
      await q
        .update(needsYouQuestion)
        .set({
          status: needsYouQuestionStatus.enum.dismissed,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(needsYouQuestion.id, existing.id),
            eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
          ),
        );
      continue;
    }

    const replacements = await findEligibleWaitingEmailsForVendorSender(db, {
      excludeEmailId: row.id,
      senderAddress: expectedSender,
      vendorId: expectedVendorId,
    });

    if (replacements.length === 0) {
      await q
        .update(needsYouQuestion)
        .set({
          status: needsYouQuestionStatus.enum.dismissed,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(needsYouQuestion.id, existing.id),
            eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
          ),
        );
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
 * the exact same eligibility predicate as question creation and replacement
 * selection.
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
      reason: "candidate_mismatch_or_ambiguous",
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
      reason: "candidate_mismatch_or_ambiguous",
      address: input.sender,
    };
  }

  const [emailRow] = await q
    .select()
    .from(email)
    .where(
      and(
        eq(email.id, parseEntityId("email", row.primaryEntityId)),
        notDeleted(email),
      ),
    )
    .limit(1);
  if (!emailRow) {
    return { eligible: false, reason: "email_missing", address: input.sender };
  }

  const expectedChecksum =
    typeof row.metadata?.emailChecksum === "string" &&
    row.metadata.emailChecksum.length > 0
      ? row.metadata.emailChecksum
      : null;

  const context = await loadVendorSenderEmailContext(db, emailRow);
  return evaluateVendorSenderEmailEligibility(db, emailRow, context, {
    expectedChecksum,
    expectedSender: input.sender,
    expectedVendorId: targetVendor.id,
  });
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
 * and never re-opens a member-answered or dismissed proposal.
 */
export async function syncVendorSenderNeedsYouForEmail(
  db: Database,
  row: VendorSenderEligibilityEmailRow,
  context: SyncVendorSenderContext,
): Promise<NeedsYouQuestionRow | null> {
  const eligibility = await evaluateVendorSenderEmailEligibility(
    db,
    row,
    context,
  );
  if (!eligibility.eligible) {
    if (
      eligibility.address &&
      (eligibility.reason === "sender_excluded" ||
        eligibility.reason === "sender_shared" ||
        eligibility.reason === "sender_disputed" ||
        eligibility.reason === "sender_already_verified" ||
        eligibility.reason === "sender_domain_proven")
    ) {
      await dismissOpenVendorSenderQuestionsForSender(db, eligibility.address);
    } else {
      await reconcilePrimaryVendorSenderQuestion(db, row);
    }
    return null;
  }

  const { address, candidate } = eligibility;
  const otherEligible = await findEligibleWaitingEmailsForVendorSender(db, {
    excludeEmailId: row.id,
    senderAddress: address,
    vendorId: candidate.id,
  });
  const unblocksCount = 1 + otherEligible.length;

  return upsertNeedsYouQuestion(db, {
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
  const q = repositoryQueries(db);
  const id = parseEntityId("email", input.emailId);
  const [row] = await q
    .select()
    .from(email)
    .where(and(eq(email.id, id), notDeleted(email)))
    .limit(1);
  if (!row) return null;

  const context = await loadVendorSenderEmailContext(
    db,
    row,
    input.candidateVendorId,
  );
  return syncVendorSenderNeedsYouForEmail(db, row, context);
}
