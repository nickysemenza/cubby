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
import { and, asc, desc, eq, inArray, ne, sql } from "drizzle-orm";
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
 * `"DICK'S Sporting Goods" <from@notifications.dcsg.com>`.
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

/**
 * If an Email that was the primary record of an open `vendor_sender` question
 * settles, either re-point the question to another waiting unsettled Email from
 * the same sender or auto-dismiss it when none remain.
 */
async function reconcileSettledPrimaryVendorSenderQuestion(
  db: Database,
  row: Pick<typeof email.$inferSelect, "id" | "ledgerPartyId" | "sender">,
): Promise<void> {
  const q = repositoryQueries(db);
  const openForEmail = await q
    .select({
      id: needsYouQuestion.id,
      metadata: needsYouQuestion.metadata,
    })
    .from(needsYouQuestion)
    .where(
      and(
        eq(needsYouQuestion.kind, "vendor_sender"),
        eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
        eq(needsYouQuestion.primaryEntity, "email"),
        eq(needsYouQuestion.primaryEntityId, row.id),
      ),
    );
  if (openForEmail.length === 0) return;

  const validated = validateVendorSenderAddress(row.sender);
  if (!validated) {
    await q
      .update(needsYouQuestion)
      .set({
        status: needsYouQuestionStatus.enum.dismissed,
        updatedAt: new Date(),
      })
      .where(
        inArray(
          needsYouQuestion.id,
          openForEmail.map((entry) => entry.id),
        ),
      );
    return;
  }

  const waiting = await q
    .select({
      id: email.id,
      shortcode: email.shortcode,
      subject: email.subject,
    })
    .from(email)
    .where(
      and(
        notDeleted(email),
        eq(email.ledgerPartyId, row.ledgerPartyId),
        eq(email.classification, "related"),
        eq(email.status, "unsettled"),
        ne(email.id, row.id),
        sql`${senderAddressSql(email.sender)} = ${validated.address}`,
      ),
    )
    .orderBy(asc(email.createdAt), asc(email.id));

  if (waiting.length === 0) {
    await dismissOpenVendorSenderQuestionsForSender(db, validated.address);
    return;
  }

  const replacement = waiting[0]!;
  for (const existing of openForEmail) {
    const metadata = existing.metadata ?? {};
    const existingMissingFact =
      typeof metadata.missingFact === "object" && metadata.missingFact !== null
        ? {
            ...(metadata.missingFact as Record<string, unknown>),
            unblocksCount: waiting.length,
          }
        : undefined;
    await q
      .update(needsYouQuestion)
      .set({
        primaryEntityId: replacement.id,
        primaryShortcode: replacement.shortcode,
        metadata: {
          ...metadata,
          emailSubject: replacement.subject,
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
  row: Pick<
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
  >,
  context: SyncVendorSenderContext,
): Promise<NeedsYouQuestionRow | null> {
  const isMissingSenderHoldCandidate =
    !context.settled &&
    context.classification === "related" &&
    !context.linked &&
    !context.accepted &&
    !context.hasSuggestedLink &&
    context.judgment?.kind === "unresolved" &&
    context.judgment.category === "identity_ambiguity" &&
    !context.judgment.question;

  if (!isMissingSenderHoldCandidate) {
    if (context.settled || context.linked || context.accepted) {
      await reconcileSettledPrimaryVendorSenderQuestion(db, row);
    }
    return null;
  }

  const validated = validateVendorSenderAddress(row.sender);
  if (!validated) return null;
  const { address, domain } = validated;

  const { attributions } = await readSenderAttributionContext(db, [address]);
  const [attribution] = attributions;
  if (attribution && attribution.state !== "unmapped") {
    await dismissOpenVendorSenderQuestionsForSender(db, address);
    return null;
  }

  const proven = await senderProofVendor(db, row.sender);
  if (proven) {
    await dismissOpenVendorSenderQuestionsForSender(db, address);
    return null;
  }

  if (await hasProvenSenderClaimForChecksum(db, row)) {
    return null;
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
  if (!candidate) return null;

  const [waitingCountRow] = await repositoryQueries(db)
    .select({ count: sql<number>`count(*)::int` })
    .from(email)
    .where(
      and(
        notDeleted(email),
        eq(email.ledgerPartyId, row.ledgerPartyId),
        eq(email.classification, "related"),
        eq(email.status, "unsettled"),
        sql`${senderAddressSql(email.sender)} = ${address}`,
      ),
    );
  const unblocksCount = Math.max(1, waitingCountRow?.count ?? 1);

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
    memberPartyId: row.ledgerPartyId,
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
  if (!row || row.status !== "unsettled" || row.classification !== "related") {
    return null;
  }

  const links = await q
    .select({ kind: emailPurchaseLink.kind })
    .from(emailPurchaseLink)
    .where(eq(emailPurchaseLink.emailId, row.id));
  const accepted = links.some(
    (link) => link.kind === emailLinkEvidenceKind.enum.accepted,
  );
  const linked = links.some(
    (link) => link.kind === emailLinkEvidenceKind.enum.linked,
  );
  const hasSuggestedLink = links.some(
    (link) => link.kind === emailLinkEvidenceKind.enum.suggested,
  );

  // Read the Email's latest recorded unresolved judgment for its current checksum.
  const [latestOutcomeRow] = await q
    .select({ result: runOperation.result })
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
    .orderBy(desc(runOperation.completedAt), desc(runOperation.id))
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

  const rawJudgment: MailOutcomeJudgment | undefined =
    parsedOutcomeJudgment?.success
      ? parsedOutcomeJudgment.data
      : row.latestOutcomeDetail?.category === "identity_ambiguity"
        ? {
            kind: "unresolved",
            category: "identity_ambiguity",
            reason: row.latestOutcomeDetail.reason ?? "Missing sender proof.",
            waitingOn: null,
          }
        : undefined;

  return syncVendorSenderNeedsYouForEmail(db, row, {
    settled: false,
    classification: "related",
    linked,
    accepted,
    hasSuggestedLink,
    judgment: rawJudgment,
    attributedVendorId: row.attributedVendorId,
    explicitVendorId: input.candidateVendorId,
  });
}
