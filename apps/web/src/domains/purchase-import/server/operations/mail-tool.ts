import { buildActorContext, type ActorContext } from "@cubby/schemas/context";
import {
  emailLinkEvidenceKind,
  emailPurchaseLinkState,
} from "@cubby/schemas/email-fields";
/**
 * The public `mail` tool: read a member's retained Email and record what it
 * means for their Purchases. Pi's Mail import and a member's Claude/Codex
 * session call the same functions; Pi's calls are additionally bound to the
 * Emails its Mail import Run admitted.
 */
import {
  type EmailId,
  type LedgerPartyId,
  ledgerPartyId,
  parseEntityId,
  parseShortcodeFor,
  type PurchaseId,
  type RunId,
  runShortcode,
  type ShortcodeFor,
  type UserId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import {
  mailImportOutcomesInput,
  mailImportOutcomesOut,
} from "@cubby/schemas/mail-import-outcome";
import {
  mailReadInput,
  mailReadOut,
  mailSearchInput,
  mailSearchOut,
  mailResolveInput,
  mailResolveOut,
  mailState,
  mailboxClassification,
  mailboxClassificationStage,
  paymentNoticeMatch,
  type mailFinancialAssociation,
  type MailEvent,
  type MailMessageRef,
  type MailReadInput,
  type MailResolveInput,
  type MailSearchInput,
} from "@cubby/schemas/mailbox-research";
import { mailImportOutcome } from "@cubby/schemas/suggestion";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import {
  emailFinancialAssociationsForEmailSql,
  emailLinkDecisionsForEmailsSql,
  emailLinkDecisionsReadForOrderMail,
} from "~/domains/email/server/repo/email-decision-sql";
import { readEmailFinancialAssociations } from "~/domains/email/server/repo/email-financial-associations";
import { publishEmailLinkDecision } from "~/domains/email/server/repo/email-link-write";
import {
  assertNoMemberDistinctForStandaloneCompletion,
  assertNoMemberDistinctForTargets,
  assertPurchaseLinkQuestion,
  answeredPurchaseLink,
  numberChosenCharge,
  readPurchaseLinkResolutionHistory,
  reopenAmbiguousAgentLink,
} from "~/domains/email/server/repo/email-purchase-decision";
import {
  offerPurchases,
  readEmailPurchaseEvidence,
} from "~/domains/email/server/repo/email-purchase-links";
import { writeUnreconciledEmailStateWhere } from "~/domains/email/server/repo/email-state-mutations";
import { parseEmailImportOutcomeDetail } from "~/domains/email/server/repo/import-outcome";
import { reopenMissingOriginalResearch } from "~/domains/email/server/repo/missing-original-disposition";
import { reconcileEmail } from "~/domains/email/server/repo/reconcile-email";
import { paymentNoticePrefix } from "~/domains/financial-transaction/server/policy/bank-payment-notice";
import { linkStagedPurchaseAttachment } from "~/domains/image/server/repo/image-storage";
import { EMPTY_RETAINED_MAIL_CONTENT } from "~/domains/mail/server/repo/order-mail-content-storage";
import {
  RETAINED_MAIL_PROVIDERS,
  hydrateRetainedMailRow,
  matchesPreloadedMail,
  readRetainedMail,
  readRetainedMailIdentity,
  readRetainedMailRows,
  retainedMailJoin,
  retainedMailRowProjection,
  type RetainedMail,
} from "~/domains/mail/server/repo/retained-mail";
import { printsOrderNumber } from "~/domains/purchase-import/server/policy/mail-order-proof";
import { controlledMailScopeForRun } from "~/domains/purchase-import/server/repo/controlled-mail-import";
import {
  chargesToOffer,
  undecidedCharges,
} from "~/domains/purchase-import/server/repo/fill-booked-charge";
import { GmailApiError } from "~/domains/purchase-import/server/repo/gmail/types";
import { openMailSearchDefect } from "~/domains/purchase-import/server/repo/gmail/vendor-mail-scope";
import { loadImportScope } from "~/domains/purchase-import/server/repo/import-scope";
import {
  assertMailRunMembership,
  assertMailRunReadAuthority,
  mailHolderColumns,
  mailHolderOut,
} from "~/domains/purchase-import/server/repo/mail-run-membership";
import { readPurchaserGroup } from "~/domains/purchase-import/server/repo/purchaser-evidence";
import { learnAcceptedSender } from "~/domains/purchase-import/server/repo/sender-attribution";
import { MAIL_IMPORT_RULE_REVISION } from "~/domains/purchase-import/server/service/mail-import-rule";
import { readUnpricedOrder } from "~/domains/purchase-import/server/service/unpriced-order";
import {
  normalizeOrderKey,
  ORDER_ID_REUSE_DAYS,
} from "~/domains/purchase-money/server/policy/order-identity";
import { acceptedOrdersForEmailIdsSql } from "~/domains/purchase-money/server/repo/accepted-order-read";
import {
  otherMemberPurchaseSql,
  purchaseOwnerMatchesPartySql,
} from "~/domains/purchase-money/server/repo/fulfillment-owner-sql";
import {
  assertMailFinancialEvidenceCurrent,
  type PreparedMailFinancialEvent,
} from "~/domains/purchase-money/server/repo/mail-financial-event";
import {
  importedMailJudgment,
  linkedMailJudgment,
  mailOutcomeOfEmailSql,
  mailOutcomeSnapshotFor,
  storedMailOutcome,
  writeMailOutcomeReceipt,
} from "~/domains/purchase-money/server/repo/mail-outcome";
import { appendOrderEvidence } from "~/domains/purchase-money/server/repo/order-evidence";
import { findVendorOrderOwner } from "~/domains/purchase-money/server/repo/order-identity";
import {
  bookUnconfirmedOrder,
  lockOrderLinkTargets,
} from "~/domains/purchase-money/server/repo/order-purchase-review";
import {
  admitBankPaymentNotice,
  previewBankPaymentNotice,
  publishBankPaymentNotice,
} from "~/domains/purchase-money/server/repo/payment-notice";
import { reconcilePurchaseOrder } from "~/domains/purchase-money/server/repo/reconcile-purchase-order";
import { readSenderAttributions } from "~/domains/purchase-money/server/repo/sender-attribution-read";
import { senderProofVendor } from "~/domains/purchase-money/server/repo/sender-vendors";
import { printedDue } from "~/domains/retailer-capture/server/policy/printed-order";
import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import {
  insertOperation,
  readOperation,
} from "~/domains/run/server/repo/run-operation";
import { trackingIdentityNumber } from "~/domains/shipment/server/repo/carrier-recognition";
import {
  convergeDeliveredOrderMail,
  joinStartedOrderPackages,
  recordShipmentEvidence,
} from "~/domains/shipment/server/repo/evidence";
import {
  shipmentIdentityCandidatesSql,
  shipmentIdentityWindowSql,
  shipmentTrackingKeySql,
  shipmentTrackingRefsSql,
} from "~/domains/shipment/server/repo/shipment-identity-sql";
import { householdLocalDate, plainDateDaysBetween } from "~/lib/household-date";
import type { DecisionPort } from "~/server/ai/decision-model";
import { convertPdfToMarkdown } from "~/server/ai/markdown-conversion";
import type { Database, DrizzleTransaction } from "~/server/db";
import { account } from "~/server/db/auth.schema";
import { entityIdentity } from "~/server/db/entity-identity-schema";
import {
  boundTransaction,
  databaseForTransaction,
  getDb,
  withTransaction,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { textArrayParam, uuidArrayParam } from "~/server/db/helpers/query";
import {
  hasExclusiveMoneyLock,
  moneyLockCoversScopes,
  moneyScopeKeys,
  MoneyScopeStaleError,
  withMoneyLock,
  withMoneyScope,
} from "~/server/db/money-lock";
import { checkPiWriteScope } from "~/server/db/pi-write-context";
import {
  entityAttachment,
  decision,
  ledgerParty,
  email as emailTable,
  orderMail,
  orderMailAttachment,
  orderMailEvent,
  purchase,
  runOperation,
  run as runTable,
  shipment,
  shipmentObservation,
  shipmentObservationCapture,
  shipmentSourceCapture,
} from "~/server/db/schema";
import { AppError, createAppError } from "~/server/errors/app-error";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { memoryCheckpoint } from "~/server/observability/isolate-activity";
import { publishBackgroundTasks } from "~/server/workflows/background-tasks/publish";
import { assertWorkflowEffect } from "~/server/workflows/runs/execution";

import { evaluateWholeOrderCancellationMailProof } from "../policy/mail-cancellation-proof";
import { loadMailAttachmentOriginal } from "../repo/gmail/attachment-original";
import {
  productionOrderMailAttachmentStorage,
  type OrderMailAttachmentStorage,
} from "../repo/gmail/attachment-storage";
import { recordEmailClassificationObservation } from "../repo/gmail/observations";
import { clearUnrelatedOriginal } from "../repo/gmail/persistence";
import { gmailProviderForUser } from "../repo/gmail/provider";
import {
  fitMailRead,
  mailReadContent,
  readCompleteMail,
} from "../repo/gmail/read-content";
import { readEmailOriginalTransient } from "../repo/gmail/real-time";
import { GMAIL_PAGE_SIZE } from "../repo/gmail/sync";
import { GmailAuthorizationError } from "../repo/gmail/tokens";
import {
  recordMailFinancialEvidence,
  reconcileMailRefundReview,
} from "../repo/mail-financial-review";
import { readMailOwnerEvidence } from "../repo/mail-owner";
import type { MailOwnerContext } from "../repo/mail-owner-types";
import {
  countRetainedMailAttachments,
  extractMailKeys,
  readEmailMailKeys,
} from "../repo/mail-rule-evidence";
import {
  assertPurchaserBinding,
  readPurchaserProof,
} from "../repo/purchaser-evidence";
import {
  loadReceiptRepairHandoff,
  matchesReceiptRepairRef,
  receiptRepairRefused,
} from "../repo/receipt-repair-handoff";
import { ingestGmailMessages } from "../service/gmail/ingest";
import { prepareMailFinancialEvent } from "../service/mail-financial-event";
import { carrierNotices, decideMailByRule } from "../service/mail-import-rule";
import { mailJudgmentEvidence } from "../service/mail-source-judgment";
import {
  attachmentEvidenceFingerprint,
  prepareMailAttachmentDecisions,
  type PreparedMailAttachmentDecisions,
} from "./mail-attachment-purpose";
import {
  applyMailSourceAdmissions,
  prepareMailSourceAdmissions,
} from "./mail-source-admission";

async function memberPartyIds(db: Database, userId: UserId) {
  const tx = getDb(db);
  const rows = await tx
    .select({ id: ledgerParty.id })
    .from(ledgerParty)
    .where(
      and(
        eq(ledgerParty.userId, userId),
        eq(ledgerParty.kind, "member"),
        notDeleted(ledgerParty),
      ),
    );
  return rows.map(({ id }) => id);
}

type ActorRunRow = {
  id: RunId;
  receiptRepair: boolean;
  shortcode: string;
  purpose: string;
  status: string;
  retiredAt: Date | null;
  deletedAt: Date | null;
};

async function readActorRunRow(
  db: Database,
  runId: RunId | null,
  lock?: "share" | "update",
): Promise<ActorRunRow | null> {
  if (!runId) return null;
  const query = getDb(db)
    .select({
      id: runTable.id,
      receiptRepair: sql<boolean>`coalesce(${runTable.input} ? 'receiptRepair', false)`,
      shortcode: runTable.shortcode,
      purpose: runTable.purpose,
      status: runTable.status,
      retiredAt: runTable.retiredAt,
      deletedAt: runTable.deletedAt,
    })
    .from(runTable)
    .where(eq(runTable.id, runId));
  const [row] = lock ? await query.for(lock).limit(1) : await query.limit(1);
  return row ?? null;
}

const receiptFromActorRun = (run: ActorRunRow | null) =>
  run ? { id: run.id, shortcode: run.shortcode, purpose: run.purpose } : null;

function validateMailImportRunRow(
  row: Pick<
    ActorRunRow,
    "id" | "purpose" | "status" | "retiredAt" | "deletedAt"
  > | null,
): RunId | null {
  if (row?.purpose !== "mail_import") return null;
  if (row.status !== "running" || row.retiredAt || row.deletedAt)
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      `This Mail import Run is no longer running (${row.deletedAt ? "deleted" : row.retiredAt ? "retired" : row.status}).`,
    );
  return row.id;
}

/**
 * The Mail import Run this call executes under, when Pi is the caller. The
 * Run is share-locked so a concurrent cancel waits for this transaction, and a
 * cancelled, finished, retired or deleted Run refuses the call.
 */
async function mailImportRun(db: Database, runId: RunId | null) {
  if (!runId) return null;
  const [row] = await getDb(db)
    .select({
      id: runTable.id,
      purpose: runTable.purpose,
      status: runTable.status,
      retiredAt: runTable.retiredAt,
      deletedAt: runTable.deletedAt,
    })
    .from(runTable)
    .where(eq(runTable.id, runId))
    .for("share")
    .limit(1);
  return validateMailImportRunRow(row ?? null);
}

/**
 * The member's own retained Email. A Mail import Run may read its member's
 * Emails from the mailboxes it admitted but write only the Emails on its
 * roster; a member may touch any Email from their mailboxes.
 */
async function ownedMail(
  db: Database,
  ref: MailMessageRef,
  actor: ActorContext,
  lock: "update" | "share",
  access: "read" | "write" = "write",
  options?: {
    actorRun?: ActorRunRow | null;
    parties?: LedgerPartyId[];
    preloadedMail?: RetainedMail;
    hydrateContent?: boolean;
  },
): Promise<{
  mail: RetainedMail;
  emailMeta: {
    id: string;
    shortcode: string;
    status: string;
    classification: string | null;
  };
  importRunId: RunId | null;
  admitted: boolean;
  reusedPreloadedContent: boolean;
}> {
  const tx = getDb(db);
  const [importRunId, memberParties] = await Promise.all([
    options?.actorRun !== undefined
      ? Promise.resolve(validateMailImportRunRow(options.actorRun))
      : mailImportRun(db, actor.runId),
    options?.parties !== undefined
      ? Promise.resolve(options.parties)
      : memberPartyIds(db, actor.userId),
  ]);
  const repair = importRunId
    ? await loadReceiptRepairHandoff(db, importRunId)
    : null;
  if (repair && !matchesReceiptRepairRef(repair, ref))
    throw receiptRepairRefused(
      "This Mail Run reads only its selected receipt.",
    );
  if (repair && importRunId)
    await assertMailRunMembership(tx, importRunId, repair.original.orderMailId);
  const parties = repair ? [repair.original.ledgerPartyId] : memberParties;
  if (parties.length === 0)
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "Only a household member can read retained Email.",
    );
  const [row] = await tx
    .select({
      ...retainedMailRowProjection,
      emailShortcode: emailTable.shortcode,
      emailStatus: emailTable.status,
      emailClassification: emailTable.classification,
    })
    .from(orderMail)
    .innerJoin(emailTable, retainedMailJoin)
    .where(
      and(
        inArray(emailTable.ledgerPartyId, parties),
        repair ? eq(orderMail.id, repair.original.orderMailId) : undefined,
        inArray(emailTable.provider, [...RETAINED_MAIL_PROVIDERS]),
        notDeleted(emailTable),
        eq(emailTable.mailboxId, ref.mailboxId),
        eq(emailTable.messageId, ref.messageId),
      ),
    )
    .orderBy(asc(orderMail.id))
    .for(lock)
    .limit(1);
  if (!row)
    throw createAppError(
      "EMAIL_NOT_FOUND",
      `No retained Email ${ref.messageId} in mailbox ${ref.mailboxId} belongs to this member.`,
    );
  const {
    emailShortcode,
    emailStatus: rowEmailStatus,
    emailClassification,
    ...retainedRow
  } = row;
  const emailMeta = {
    id: retainedRow.emailId,
    shortcode: emailShortcode,
    status: rowEmailStatus,
    classification: emailClassification,
  };
  let mail: RetainedMail;
  let reusedPreloadedContent = false;
  if (options?.hydrateContent === false) {
    mail = {
      ...retainedRow,
      content: retainedRow.headers
        ? { ...EMPTY_RETAINED_MAIL_CONTENT, headers: retainedRow.headers }
        : EMPTY_RETAINED_MAIL_CONTENT,
    };
  } else if (
    options?.preloadedMail &&
    matchesPreloadedMail(retainedRow, options.preloadedMail)
  ) {
    mail = { ...retainedRow, content: options.preloadedMail.content };
    reusedPreloadedContent = true;
  } else {
    mail = await hydrateRetainedMailRow(retainedRow);
  }
  if (!importRunId)
    return {
      mail,
      emailMeta,
      importRunId,
      admitted: false,
      reusedPreloadedContent,
    };
  if (access === "read")
    return {
      mail,
      emailMeta,
      importRunId,
      ...(await assertMailRunReadAuthority(tx, importRunId, mail)),
      reusedPreloadedContent,
    };
  await assertMailRunMembership(tx, importRunId, mail.id);
  return {
    mail,
    emailMeta,
    importRunId,
    admitted: true,
    reusedPreloadedContent,
  };
}

/** Resolve's verified financial-event path needs identity and checksum only. */
async function ownedMailIdentity(
  db: Database,
  ref: MailMessageRef,
  actor: ActorContext,
) {
  const importRunId = await mailImportRun(db, actor.runId);
  const parties = await memberPartyIds(db, actor.userId);
  if (parties.length === 0)
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "Only a household member can read retained Email.",
    );
  const [mail] = await readRetainedMailIdentity(
    db,
    {
      ledgerPartyIds: parties,
      mailboxId: ref.mailboxId,
      messageId: ref.messageId,
    },
    "share",
  );
  if (!mail)
    throw createAppError(
      "EMAIL_NOT_FOUND",
      `No retained Email ${ref.messageId} in mailbox ${ref.mailboxId} belongs to this member.`,
    );
  if (importRunId)
    await assertMailRunMembership(getDb(db), importRunId, mail.id);
  return mail;
}

async function mailboxRow(
  db: Database,
  mail: RetainedMail,
  lock: "update" | "share" = "update",
) {
  const [row] = await getDb(db)
    .select()
    .from(emailTable)
    .where(
      and(
        eq(emailTable.ledgerPartyId, mail.ledgerPartyId),
        eq(emailTable.provider, mail.provider),
        eq(emailTable.orderMailId, mail.id),
        notDeleted(emailTable),
        eq(emailTable.mailboxId, mail.mailboxId),
        eq(emailTable.messageId, mail.messageId),
      ),
    )
    .for(lock)
    .limit(1);
  return row;
}

async function liveEmailForRetainedMail(
  db: Database,
  mail: Pick<RetainedMail, "ledgerPartyId" | "mailboxId" | "messageId">,
) {
  const [message] = await getDb(db)
    .select({ id: emailTable.id, shortcode: emailTable.shortcode })
    .from(emailTable)
    .where(
      and(
        eq(emailTable.ledgerPartyId, mail.ledgerPartyId),
        inArray(emailTable.provider, [...RETAINED_MAIL_PROVIDERS]),
        eq(emailTable.mailboxId, mail.mailboxId),
        eq(emailTable.messageId, mail.messageId),
        notDeleted(emailTable),
      ),
    )
    .limit(1);
  if (!message)
    throw createAppError("EMAIL_NOT_FOUND", "The Email no longer exists.");
  return message;
}

type MailAssociationsRow = {
  id: string;
  status: string;
  ledgerPartyId: string;
  latestOutcomeDetail: unknown;
  projectionComputedAt: Date | string | null;
  runShortcode: string | null;
  runStatus: string | null;
  runLedgerPartyId: string | null;
  holderLive: boolean | null;
  revision: string | null;
  purchaseAssociations: {
    purchaseId: string;
    purchaseDeleted: boolean;
    kind: "accepted" | "linked";
  }[];
  acceptedSourceOrders: {
    sourceOrderId: string;
    purchaseId: string | null;
    purchaseDeleted: boolean;
    source: {
      kind: string;
      externalKey: string;
      checksum: string;
    };
  }[];
  financialAssociations: {
    transactionShortcode: string;
    transactionDeleted: boolean;
    accountChanged: boolean;
    reviewedAccountShortcode: string;
    reviewedAccountDeleted: boolean;
    currentAccountShortcode: string | null;
    sourceAccountLabel: string;
    evidenceChecksum: string;
    createdAt: string;
    reviewReason: string;
    match: unknown;
  }[];
};

type MailAssociationsSummary = {
  state: z.infer<typeof mailState>;
  heldBy: ReturnType<typeof mailHolderOut>;
  purchaseIds: string[];
  purchaseAssociations: {
    purchaseId: string;
    purchaseDeleted: boolean;
    kind: "accepted" | "linked";
  }[];
  acceptedSourceOrders: MailAssociationsRow["acceptedSourceOrders"];
  financialAssociations: z.infer<typeof mailFinancialAssociation>[];
};

function formatFinancialAssociations(
  rows: MailAssociationsRow["financialAssociations"],
): z.infer<typeof mailFinancialAssociation>[] {
  return rows.map((row) => {
    const shared = {
      transactionId: parseShortcodeFor(
        "financialTransaction",
        row.transactionShortcode,
      ),
      currentAccountId: row.currentAccountShortcode
        ? parseShortcodeFor("financialAccount", row.currentAccountShortcode)
        : null,
      sourceAccountLabel: row.sourceAccountLabel,
      evidenceChecksum: row.evidenceChecksum,
      transactionDeleted: row.transactionDeleted,
      accountChanged: row.accountChanged,
    };
    const accountId = parseShortcodeFor(
      "financialAccount",
      row.reviewedAccountShortcode,
    );
    const at = new Date(row.createdAt).toISOString();
    return row.match
      ? {
          ...shared,
          proposedBy: "agent" as const,
          authority: "automatic" as const,
          matchedAccountId: accountId,
          matchedAccountDeleted: row.reviewedAccountDeleted,
          matchedAt: at,
          match: paymentNoticeMatch.parse(row.match),
        }
      : {
          ...shared,
          reviewedAccountId: accountId,
          reviewReason: row.reviewReason,
          reviewedAt: at,
          reviewedAccountDeleted: row.reviewedAccountDeleted,
        };
  });
}

/**
 * Load state, holder, purchase links, accepted source orders and financial
 * associations for one or more Emails in a single SQL query (`= ANY($1::uuid[])`),
 * computing accepted observations once instead of firing 7 separate per-email queries.
 */
export async function loadMailAssociationsBatch(
  db: Database,
  emailIds: readonly EmailId[],
): Promise<Map<EmailId, MailAssociationsSummary>> {
  if (emailIds.length === 0) return new Map();
  const ids = [...new Set(emailIds)];
  const KIND = emailLinkEvidenceKind.enum;
  const { rows } = await getDb(db).execute<MailAssociationsRow>(sql`
    WITH target_emails AS MATERIALIZED (
      SELECT
        e.id,
        e."ledgerPartyId",
        e.status,
        e."latestOutcomeDetail",
        e."projectionComputedAt",
        e."runId"
      FROM "Email" e
      WHERE e.id = ANY(${uuidArrayParam(ids)})
    ),
    accepted_obs AS MATERIALIZED (
      SELECT
        accepted.id AS "sourceOrderId",
        accepted."emailId",
        accepted."ledgerPartyId",
        accepted."sourceKind",
        accepted."sourceExternalKey",
        accepted.checksum,
        accepted."acceptedPurchaseId"
      FROM ${acceptedOrdersForEmailIdsSql(sql`SELECT id FROM target_emails`)} accepted
      WHERE accepted."acceptedPurchaseId" IS NOT NULL
    ),
    accepted_owned_purchases AS MATERIALIZED (
      SELECT DISTINCT e.id AS "emailId", p.id AS "purchaseId"
      FROM target_emails e
      JOIN accepted_obs obs
        ON obs."emailId" = e.id
        AND obs."ledgerPartyId" = e."ledgerPartyId"
      JOIN "Purchase" p ON p.id = obs."acceptedPurchaseId"::uuid
      LEFT JOIN "VendorAccount" account
        ON account.id = p."vendorAccountId" AND ${notDeleted("account")}
      WHERE ${purchaseOwnerMatchesPartySql({
        purchaserOverrideId: sql`p."purchaserOverrideId"`,
        accountPartyId: sql`account."ledgerPartyId"`,
        partyId: sql`e."ledgerPartyId"`,
      })}
    ),
    linked_owned_purchases AS (
      SELECT DISTINCT e.id AS "emailId", p.id AS "purchaseId"
      FROM target_emails e
      JOIN ${emailLinkDecisionsForEmailsSql(uuidArrayParam(ids))} d
        ON d."emailId" = e.id
        AND d.active
        AND d.decision = ${emailPurchaseLinkState.enum.linked}
      JOIN "Purchase" p ON p.id = d."purchaseId"
      LEFT JOIN "VendorAccount" account
        ON account.id = p."vendorAccountId" AND ${notDeleted("account")}
      WHERE ${purchaseOwnerMatchesPartySql({
        purchaserOverrideId: sql`p."purchaserOverrideId"`,
        accountPartyId: sql`account."ledgerPartyId"`,
        partyId: sql`e."ledgerPartyId"`,
      })}
    ),
    purchase_associations AS (
      SELECT
        assoc."emailId",
        p.shortcode AS "purchaseId",
        (p."deletedAt" IS NOT NULL) AS "purchaseDeleted",
        CASE WHEN a."purchaseId" IS NOT NULL THEN ${KIND.accepted}::text ELSE ${KIND.linked}::text END AS kind
      FROM (
        SELECT "emailId", "purchaseId" FROM accepted_owned_purchases
        UNION
        SELECT "emailId", "purchaseId" FROM linked_owned_purchases
      ) assoc
      JOIN "Purchase" p ON p.id = assoc."purchaseId"
      LEFT JOIN accepted_owned_purchases a
        ON a."emailId" = assoc."emailId" AND a."purchaseId" = p.id
    ),
    accepted_source_orders AS (
      SELECT
        obs."emailId",
        obs."sourceOrderId",
        p.shortcode AS "purchaseId",
        (p.id IS NULL OR p."deletedAt" IS NOT NULL) AS "purchaseDeleted",
        obs."sourceKind",
        obs."sourceExternalKey",
        obs.checksum
      FROM accepted_obs obs
      LEFT JOIN "Purchase" p ON p.id = obs."acceptedPurchaseId"::uuid
    )
    SELECT
      e.id::text AS id,
      e.status,
      e."ledgerPartyId"::text AS "ledgerPartyId",
      e."latestOutcomeDetail",
      e."projectionComputedAt",
      "Run".shortcode AS "runShortcode",
      "Run".status AS "runStatus",
      "Run"."ledgerPartyId"::text AS "runLedgerPartyId",
      CASE
        WHEN "Run".id IS NOT NULL AND "Run"."ledgerPartyId" = e."ledgerPartyId"
        THEN ${mailHolderColumns.live}
        ELSE false
      END AS "holderLive",
      (
        SELECT ro.id::text
        FROM "RunOperation" ro
        WHERE ro.kind = ${"target_outcome"}
          AND ro.state = ${"completed"}
          AND ro."targetEntityKind" = ${"email"}
          AND ro."targetEntityId" = e.id
        ORDER BY ro."completedAt" DESC, ro.id DESC
        LIMIT 1
      ) AS revision,
      COALESCE(
        (
          SELECT jsonb_agg(
            jsonb_build_object(
              'purchaseId', pa."purchaseId",
              'purchaseDeleted', pa."purchaseDeleted",
              'kind', pa.kind
            )
            ORDER BY pa."purchaseId" ASC
          )
          FROM purchase_associations pa
          WHERE pa."emailId" = e.id
        ),
        '[]'::jsonb
      ) AS "purchaseAssociations",
      COALESCE(
        (
          SELECT jsonb_agg(
            jsonb_build_object(
              'sourceOrderId', aso."sourceOrderId",
              'purchaseId', aso."purchaseId",
              'purchaseDeleted', aso."purchaseDeleted",
              'source', jsonb_build_object(
                'kind', aso."sourceKind",
                'externalKey', aso."sourceExternalKey",
                'checksum', aso.checksum
              )
            )
            ORDER BY aso."purchaseId" ASC NULLS LAST, aso."sourceOrderId" ASC
          )
          FROM accepted_source_orders aso
          WHERE aso."emailId" = e.id
        ),
        '[]'::jsonb
      ) AS "acceptedSourceOrders",
      COALESCE(
        (
          SELECT jsonb_agg(
            jsonb_build_object(
              'transactionShortcode', txn.shortcode,
              'transactionDeleted', txn."deletedAt" IS NOT NULL,
              'accountChanged', txn."accountId" <> acct.id,
              'reviewedAccountShortcode', acct.shortcode,
              'reviewedAccountDeleted', acct."deletedAt" IS NOT NULL,
              'currentAccountShortcode', CASE
                WHEN txn."deletedAt" IS NOT NULL OR curr."deletedAt" IS NOT NULL THEN NULL
                ELSE curr.shortcode
              END,
              'sourceAccountLabel', ev."sourceAccountLabel",
              'evidenceChecksum', ev."evidenceChecksum",
              'createdAt', to_jsonb(ev."createdAt"),
              'reviewReason', ev."reviewReason",
              'match', ev.match
            )
            ORDER BY ev."createdAt" DESC, ev.id ASC
          )
          FROM ${emailFinancialAssociationsForEmailSql(sql`e.id`)} ev
          JOIN "FinancialTransaction" txn ON txn.id = ev."transactionId"
          JOIN "FinancialAccount" acct ON acct.id = ev."accountId"
          JOIN "FinancialAccount" curr ON curr.id = txn."accountId"
        ),
        '[]'::jsonb
      ) AS "financialAssociations"
    FROM target_emails e
    LEFT JOIN "Run" ON "Run".id = e."runId"
  `);

  const result = new Map<EmailId, MailAssociationsSummary>();
  for (const row of rows) {
    const emailId = parseEntityId("email", row.id);
    const outcome = parseEmailImportOutcomeDetail(row);
    const state = mailState.parse({
      status: row.status,
      outcome: heldOutcome(row.status, outcome),
      runId: row.runShortcode,
      revision: row.revision,
    });
    const heldBy =
      row.runShortcode !== null &&
      row.runStatus !== null &&
      row.runLedgerPartyId === row.ledgerPartyId
        ? mailHolderOut({
            shortcode: row.runShortcode,
            status: row.runStatus,
            live: Boolean(row.holderLive),
          })
        : null;
    const purchaseAssociations = row.purchaseAssociations ?? [];
    result.set(emailId, {
      state,
      heldBy,
      purchaseIds: purchaseAssociations.map((entry) => entry.purchaseId),
      purchaseAssociations,
      acceptedSourceOrders: row.acceptedSourceOrders ?? [],
      financialAssociations: formatFinancialAssociations(
        row.financialAssociations ?? [],
      ),
    });
  }
  return result;
}

async function associationsForMail(
  db: Database,
  mail: Pick<RetainedMail, "ledgerPartyId" | "mailboxId" | "messageId">,
  knownMessage?: { id: string; shortcode: string },
) {
  const message = knownMessage ?? (await liveEmailForRetainedMail(db, mail));
  const id = parseEntityId("email", message.id);
  const summary = (await loadMailAssociationsBatch(db, [id])).get(id);
  if (!summary)
    throw createAppError("EMAIL_NOT_FOUND", "The Email no longer exists.");
  return {
    id: parseShortcodeFor("email", message.shortcode),
    ...summary,
  };
}

/** Resolve replies expose only financial links; the full mail read owns the rest. */
async function financialAssociationsForMail(
  db: Database,
  mail: Pick<RetainedMail, "ledgerPartyId" | "mailboxId" | "messageId">,
) {
  const message = await liveEmailForRetainedMail(db, mail);
  return readEmailFinancialAssociations(db, parseEntityId("email", message.id));
}

/** The stored outcome can lag. A Run that reads the Email again has attempts of
 * its own, so do not tell it that they are exhausted. */
const heldOutcome = (
  status: string,
  stored: ReturnType<typeof parseEmailImportOutcomeDetail>,
) =>
  status === "researching" && stored?.outcome === "unresolved_exhausted"
    ? "importing"
    : (stored?.outcome ?? null);

/** An Email's status, derived import outcome and holding Run, as `expected` compares them. */
async function readMailState(db: Database, emailId: EmailId) {
  const [row] = await getDb(db)
    .select({
      status: emailTable.status,
      latestOutcomeDetail: emailTable.latestOutcomeDetail,
      projectionComputedAt: emailTable.projectionComputedAt,
      run: runTable.shortcode,
      revision: sql<string | null>`(
        SELECT ${runOperation.id}::text
        FROM ${runOperation}
        WHERE ${runOperation.kind} = ${"target_outcome"}
          AND ${runOperation.state} = ${"completed"}
          AND ${runOperation.targetEntityKind} = ${"email"}
          AND ${runOperation.targetEntityId} = ${emailTable.id}
        ORDER BY ${runOperation.completedAt} DESC, ${runOperation.id} DESC
        LIMIT 1
      )`,
    })
    .from(emailTable)
    .leftJoin(runTable, eq(runTable.id, emailTable.runId))
    .where(eq(emailTable.id, emailId))
    .limit(1);
  if (!row)
    throw createAppError("EMAIL_NOT_FOUND", "The Email no longer exists.");
  const outcome = parseEmailImportOutcomeDetail(row);
  return mailState.parse({
    status: row.status,
    outcome: heldOutcome(row.status, outcome),
    runId: row.run,
    revision: row.revision,
  });
}

/** The live Run holding an Email, as `heldBy` reports it. */
const mailHolderJoin = and(
  eq(runTable.id, emailTable.runId),
  eq(runTable.ledgerPartyId, emailTable.ledgerPartyId),
);

/** What a resolve with an operation id records, and replays verbatim. */
const recordedResolve = z.object({
  ledgerPartyId,
  mailboxId: z.string(),
  messageId: z.string(),
  status: mailResolveOut.shape.status,
  disposition: mailResolveOut.shape.disposition,
  shipmentId: mailResolveOut.shape.shipmentId,
  purchaseIds: mailResolveOut.shape.purchaseIds,
  runId: runShortcode,
});
const MAIL_RESOLVE_OPERATION = "mail_resolve";

/**
 * The Run a resolve's operation id is recorded on: Pi's own Run, the member's
 * import Run they named, or the member's receipt Run keyed by the operation
 * id, which only the writer's transaction creates (a refused resolve leaves
 * none).
 */
async function resolveReceiptRun(
  db: Database,
  actor: ActorContext,
  execution: NonNullable<MailResolveInput["_runExecution"]>,
  create: boolean,
): Promise<{ id: RunId; shortcode: string; purpose: string } | null> {
  let runId = actor.runId ?? null;
  if (!runId && execution.run) {
    const namedRunId = await resolveOrThrow(db, "run", execution.run);
    const [namedRun] = await getDb(db)
      .select({
        purpose: runTable.purpose,
        actorUserId: runTable.actorUserId,
        status: runTable.status,
        retiredAt: runTable.retiredAt,
      })
      .from(runTable)
      .where(eq(runTable.id, namedRunId))
      .limit(1);
    if (namedRun?.purpose === "file_import") {
      // Keep the existing import ownership and membership checks unchanged.
      runId = (await loadImportScope(db, namedRunId, actor)).runId;
    } else if (
      namedRun?.purpose === "member_session" &&
      namedRun.actorUserId === actor.userId &&
      ["running", "completed"].includes(namedRun.status) &&
      namedRun.retiredAt === null
    ) {
      runId = namedRunId;
    } else {
      throw createAppError(
        "MAIL_REQUEST_REFUSED",
        "A member's mail_resolve names only an owned active Member session or the file_import Run its preparation returned.",
      );
    }
  }
  const clientKey = `mail-resolve:${actor.userId}:${execution.operationId}`;
  const id =
    runId ??
    (create
      ? await ensureRun(db, actor, {
          purpose: "file_import",
          trigger: "manual",
          status: "completed",
          clientKey,
        })
      : (
          await getDb(db)
            .select({ id: runTable.id })
            .from(runTable)
            .where(eq(runTable.clientKey, clientKey))
            .limit(1)
        )[0]?.id);
  if (!id) return null;
  const [row] = await getDb(db)
    .select({
      shortcode: runTable.shortcode,
      purpose: runTable.purpose,
      actorUserId: runTable.actorUserId,
      status: runTable.status,
      retiredAt: runTable.retiredAt,
    })
    .from(runTable)
    .where(eq(runTable.id, id))
    .limit(1);
  if (!row) return null;
  if (
    !actor.runId &&
    row.purpose !== "file_import" &&
    !(
      row.purpose === "member_session" &&
      row.actorUserId === actor.userId &&
      ["running", "completed"].includes(row.status) &&
      row.retiredAt === null
    )
  )
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "A member's mail_resolve names only an owned active Member session or the file_import Run its preparation returned.",
    );
  return { id, shortcode: row.shortcode, purpose: row.purpose };
}

/** A completed resolve under this operation id, or nothing; a different request refuses. */
async function replayedResolve(
  db: Database,
  run: { id: RunId },
  operationId: string,
  fingerprint: string,
  forUpdate = false,
) {
  const recorded = await readOperation(
    getDb(db),
    { runId: run.id, operationId },
    { forUpdate },
  );
  if (!recorded) return null;
  if (
    recorded.kind !== MAIL_RESOLVE_OPERATION ||
    recorded.inputFingerprint !== fingerprint
  )
    throw createAppError(
      "RUN_OPERATION_REPLAY_CONFLICT",
      "Operation id was replayed with different input. Reuse it only for the exact original request, or choose a new operation id for a changed request.",
    );
  if (recorded.state !== "completed")
    throw createAppError(
      "RUN_OPERATION_OUTCOME_UNCERTAIN",
      "Mail resolve outcome is uncertain; inspect operation status",
    );
  return recordedResolve.parse(recorded.result);
}

/** Internal page read when the caller already verified the Email's identity. */
export async function readEmailImportOutcomesPage(
  db: Database,
  emailId: EmailId,
  pageInput: { limit: number; offset: number },
) {
  const rows = await getDb(db)
    .select({
      result: runOperation.result,
      producerRun: runTable.shortcode,
    })
    .from(runOperation)
    .leftJoin(runTable, eq(runTable.id, runOperation.runId))
    .where(mailOutcomeOfEmailSql(emailId))
    .orderBy(
      desc(sql`(${runOperation.result} #>> '{mailOutcome,createdAt}')`),
      desc(sql`(${runOperation.result} #>> '{mailOutcome,id}')`),
    )
    .offset(pageInput.offset)
    .limit(pageInput.limit + 1);
  const page = rows.slice(0, pageInput.limit).map((row) => ({
    row,
    mailOutcome: storedMailOutcome.parse(row.result).mailOutcome,
  }));
  // Stored waits name private ids; reads show each record's public code.
  const waitedIds = page.flatMap(({ mailOutcome: { judgment } }): string[] => {
    const waiting = judgment.kind === "unresolved" ? judgment.waitingOn : null;
    if (!waiting) return [];
    switch (waiting.kind) {
      case "email":
        return [waiting.emailId];
      case "purchase":
        return [waiting.purchaseId];
      case "payment":
        return [waiting.vendorId, waiting.accountId].flatMap((id) =>
          id ? [id] : [],
        );
      default:
        return waiting.vendorId ? [waiting.vendorId] : [];
    }
  });
  const codes = new Map(
    waitedIds.length
      ? (
          await getDb(db)
            .select({
              id: entityIdentity.id,
              shortcode: entityIdentity.shortcode,
            })
            .from(entityIdentity)
            .where(
              sql`${entityIdentity.id} = ANY(${uuidArrayParam(waitedIds)})`,
            )
        ).map((entity) => [entity.id, entity.shortcode] as const)
      : [],
  );
  const code = (id: string | null) => (id ? (codes.get(id) ?? null) : null);
  const waitedOn = (
    waiting: Extract<
      z.infer<typeof storedMailOutcome>["mailOutcome"]["judgment"],
      { kind: "unresolved" }
    >["waitingOn"],
  ) => {
    if (!waiting) return null;
    switch (waiting.kind) {
      case "email": {
        const emailId = code(waiting.emailId);
        return emailId ? { kind: "email" as const, emailId } : null;
      }
      case "order":
        return { ...waiting, vendorId: code(waiting.vendorId) };
      case "payment":
        return {
          ...waiting,
          vendorId: code(waiting.vendorId),
          accountId: code(waiting.accountId),
        };
      case "purchase":
        return {
          kind: "purchase" as const,
          purchaseId: code(waiting.purchaseId),
        };
      case "receipt":
        return { ...waiting, vendorId: code(waiting.vendorId) };
    }
  };
  return mailImportOutcomesOut.parse({
    items: page.map(({ row, mailOutcome }) => {
      return {
        suggestionId: mailOutcome.id,
        judgment:
          mailOutcome.judgment.kind === "unresolved"
            ? {
                ...mailOutcome.judgment,
                waitingOn: waitedOn(mailOutcome.judgment.waitingOn),
              }
            : mailOutcome.judgment,
        producer: mailOutcome.producer
          ? {
              ...mailOutcome.producer,
              runId: mailOutcome.producer.runId ? row.producerRun : null,
            }
          : null,
        checksum: mailOutcome.checksum,
        createdAt: mailOutcome.createdAt,
      };
    }),
    nextOffset:
      rows.length > pageInput.limit ? pageInput.offset + pageInput.limit : null,
  });
}

/** Read predictions separately so the original can be graded blind first. */
export async function readMailImportOutcomes(
  db: Database,
  raw: z.input<typeof mailImportOutcomesInput>,
  actor: ActorContext,
) {
  const input = mailImportOutcomesInput.parse(raw);
  const parties = await memberPartyIds(db, actor.userId);
  const [source] = parties.length
    ? await getDb(db)
        .select({ id: emailTable.id })
        .from(emailTable)
        .where(
          and(
            inArray(emailTable.ledgerPartyId, parties),
            inArray(emailTable.provider, [...RETAINED_MAIL_PROVIDERS]),
            eq(emailTable.mailboxId, input.mailboxId),
            eq(emailTable.messageId, input.messageId),
            notDeleted(emailTable),
          ),
        )
        .limit(1)
    : [];
  if (!source)
    throw createAppError(
      "EMAIL_NOT_FOUND",
      "No Email in this mailbox belongs to this member.",
    );
  return readEmailImportOutcomesPage(
    db,
    parseEntityId("email", source.id),
    input,
  );
}

export async function readMail(
  db: Database,
  rawInput: MailReadInput,
  actor: ActorContext,
  preloaded?: {
    mail: RetainedMail;
    content?: ReturnType<typeof mailReadContent>;
  },
) {
  const input = mailReadInput.parse(rawInput);
  // A Run's coordinator reads compact text only: raw HTML pages cost ~30k
  // tokens each and stay in its context. Members keep includeHtml.
  if (actor.runId && input.includeHtml)
    throw createAppError(
      "MAIL_READ_HTML_RUN",
      "Run reads return compact text only; continue a long body with offset set to the previous nextOffset.",
    );
  let memberParties: LedgerPartyId[] | undefined;
  if (!actor.runId) {
    memberParties = await memberPartyIds(db, actor.userId);
    if (memberParties.length === 0)
      throw createAppError(
        "MAIL_REQUEST_REFUSED",
        "Only a household member can read retained Email.",
      );
    const [source] = await getDb(db)
      .select({ email: emailTable, originalId: orderMail.id })
      .from(emailTable)
      .leftJoin(orderMail, retainedMailJoin)
      .where(
        and(
          inArray(emailTable.ledgerPartyId, memberParties),
          inArray(emailTable.provider, [...RETAINED_MAIL_PROVIDERS]),
          eq(emailTable.mailboxId, input.mailboxId),
          eq(emailTable.messageId, input.messageId),
          notDeleted(emailTable),
        ),
      )
      .limit(1);
    if (!source)
      throw createAppError(
        "EMAIL_NOT_FOUND",
        `No retained Email ${input.messageId} in mailbox ${input.mailboxId} belongs to this member.`,
      );
    if (
      source.email.provider === "gmail" &&
      (!source.originalId ||
        source.email.classification === "unrelated" ||
        source.email.contentClearedAt)
    ) {
      return fitMailRead(
        mailReadOut.parse({
          ...(await readEmailOriginalTransient(db, input, actor)),
          ...(await associationsForMail(db, source.email, source.email)),
        }),
      );
    }
  }
  const { mail, message, attachments, admitted, reusedPreloadedContent } =
    await withTransactionDatabase(db, async (tdb) => {
      const tx = getDb(tdb);
      const owned = await ownedMail(tdb, input, actor, "share", "read", {
        preloadedMail: preloaded?.mail,
        ...(memberParties ? { parties: memberParties } : {}),
      });
      if (
        ["excluded", "deleted"].includes(owned.emailMeta.status) ||
        owned.emailMeta.classification === "unrelated"
      )
        throw createAppError(
          "MAIL_EVIDENCE_STALE",
          "This Email is no longer retained for purchases.",
        );
      const rows = await tx
        .select({
          id: orderMailAttachment.id,
          attachmentId: orderMailAttachment.providerAttachmentId,
          filename: orderMailAttachment.filename,
          mimeType: orderMailAttachment.mimeType,
          checksum: orderMailAttachment.checksum,
        })
        .from(orderMailAttachment)
        .where(eq(orderMailAttachment.orderMailId, owned.mail.id));
      return {
        ...owned,
        message: {
          id: owned.emailMeta.id,
          shortcode: owned.emailMeta.shortcode,
        },
        attachments: rows,
      };
    });
  const requested = input.attachmentId
    ? attachments.find((row) => row.attachmentId === input.attachmentId)
    : undefined;
  if (input.attachmentId && !requested)
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "That attachment does not belong to this Email.",
    );
  const original = requested
    ? await loadMailAttachmentOriginal(db, {
        orderMailId: mail.id,
        attachmentRef: requested.id,
      }).then(async ({ bytes, ...descriptor }) => {
        const pdfMarkdown =
          descriptor.mimeType === "application/pdf"
            ? await convertPdfToMarkdown(bytes, descriptor.filename)
            : null;
        return {
          ...descriptor,
          dataBase64: Buffer.from(bytes).toString("base64"),
          ...(pdfMarkdown ? { markdownText: pdfMarkdown.markdown } : {}),
        };
      })
    : undefined;
  const canReuseCompactContent =
    reusedPreloadedContent &&
    preloaded?.content !== undefined &&
    !input.includeHtml &&
    input.byteOffset === undefined &&
    input.maxBytes === undefined;
  const read = mailReadOut.parse({
    mailboxId: mail.mailboxId,
    messageId: mail.messageId,
    threadId: mail.threadId,
    checksum: mail.rawChecksum,
    sender: mail.sender,
    subject: mail.subject,
    receivedAt: mail.receivedAt?.toISOString() ?? null,
    content: canReuseCompactContent
      ? preloaded.content
      : mailReadContent(mail.content, input),
    attachments: attachments.map(({ id: _id, ...row }) => row),
    originalAttachment: original,
    boundToRun: admitted,
    ...(await associationsForMail(db, mail, message)),
  });
  return fitMailRead(read, admitted);
}

/** Load a retained PDF attachment by verified checksum and convert it to markdown. */
export async function loadMailAttachmentPdfMarkdown(
  db: Database,
  input: {
    orderMailId: string;
    attachmentRef: string;
    expectedChecksum: string;
    expectedObjectKey: string;
  },
) {
  const original = await loadMailAttachmentOriginal(db, input);
  return original.mimeType === "application/pdf"
    ? convertPdfToMarkdown(original.bytes, original.filename)
    : null;
}

/** Retained evidence files become Purchase documents; printable labels stay with the Email. */
async function attachRetainedSource(
  db: Database,
  input: {
    orderMailId: string;
    purchase: Awaited<ReturnType<typeof lockOrderLinkTargets>>[number];
    prepared: PreparedMailAttachmentDecisions;
  },
) {
  const rows = await getDb(db)
    .select()
    .from(orderMailAttachment)
    .where(eq(orderMailAttachment.orderMailId, input.orderMailId));
  if (rows.length !== input.prepared.decisions.size)
    throw createAppError(
      "MAIL_EVIDENCE_STALE",
      "Email attachments changed after their purpose was reviewed; retry the link.",
    );
  for (const attachment of rows) {
    const decision = input.prepared.decisions.get(attachment.id);
    if (
      !decision ||
      decision.fingerprint !== attachmentEvidenceFingerprint(attachment)
    )
      throw createAppError(
        "MAIL_EVIDENCE_STALE",
        "Email attachment evidence changed after its purpose was reviewed; retry the link.",
      );
  }
  for (const attachment of rows) {
    const prepared = input.prepared.decisions.get(attachment.id);
    if (!prepared?.promote) continue;
    let imageId = attachment.imageId;
    if (
      !imageId &&
      prepared.upload &&
      prepared.upload.sourceKey !== attachment.pendingObjectKey
    )
      throw createAppError(
        "MAIL_EVIDENCE_STALE",
        "The retained attachment changed during preparation. Read the Email and retry.",
      );
    if (!imageId && attachment.pendingObjectKey) {
      if (!prepared.upload)
        throw createAppError(
          "MAIL_EVIDENCE_STALE",
          "The retained attachment changed during preparation. Read the Email and retry.",
        );
      imageId = await linkStagedPurchaseAttachment(
        db,
        prepared.upload.reserved,
        input.purchase.id,
        `retained-mail:${attachment.id}`,
      );
      await getDb(db)
        .update(orderMailAttachment)
        .set({ imageId, updatedAt: new Date() })
        .where(eq(orderMailAttachment.id, attachment.id));
    } else if (imageId)
      await getDb(db)
        .insert(entityAttachment)
        .values({
          entityKind: "purchase",
          entityId: input.purchase.id,
          imageId,
          role: "attachment",
          idempotencyKey: `retained-mail:${attachment.id}`,
        })
        .onConflictDoNothing();
  }
}

/**
 * Record that an Email supports one lifecycle event of a Purchase. Keyed by
 * (Email, Purchase, event, checksum), so a replay adds nothing; a member's
 * dismissal of this Email for the Purchase refuses the link. Linking binds no
 * Vendor Account: the caller binds the purchaser its evidence proves.
 */
async function linkOrderMail(
  db: Database,
  input: {
    mail: RetainedMail;
    purchase: Awaited<ReturnType<typeof lockOrderLinkTargets>>[number];
    event: MailEvent;
    actorUserId: string;
    /**
     * `agent` for a `purchase_import.mail_resolve` session or Pi, `import` for a commit,
     * `heuristic` for a Mail import rule (`rule` names its revision and Run).
     */
    proposedBy: "agent" | "import" | "heuristic";
    rule?: { revision: string; runId: RunId };
    /**
     * The purchaser this copy's evidence proves. A Purchase on another
     * member's Vendor Account takes the link only when that member is it.
     */
    purchaserPartyId: LedgerPartyId | null;
    attachmentDecisions: PreparedMailAttachmentDecisions;
  },
) {
  if (input.mail.rawChecksum !== input.attachmentDecisions.mailChecksum)
    throw createAppError(
      "MAIL_EVIDENCE_STALE",
      "Email evidence changed after its attachment purposes were reviewed; retry the link.",
    );
  const tx = getDb(db);
  const chosen = input.purchase;
  if (
    chosen.accountPartyId &&
    chosen.accountPartyId !==
      (input.purchaserPartyId ?? input.mail.ledgerPartyId)
  )
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "The Email and the Purchase belong to different members.",
    );
  const sourceKey = await sha256Hex(
    JSON.stringify({
      purchaseId: chosen.id,
      event: input.event,
      checksum: input.mail.rawChecksum,
    }),
  );
  const [created] = await tx
    .insert(orderMailEvent)
    .values({
      orderMailId: input.mail.id,
      event: input.event,
      orderId: chosen.orderId,
      sourceKey,
      // `matchOpenOrder` then lets no charge join the order by itself.
      ...(printedDue(readCompleteMail(input.mail.content).text) ===
        "nothing" && { payload: { nothingDue: true } }),
    })
    .onConflictDoNothing()
    .returning();
  const [event] = created
    ? [created]
    : await tx
        .select()
        .from(orderMailEvent)
        .where(
          and(
            eq(orderMailEvent.orderMailId, input.mail.id),
            eq(orderMailEvent.sourceKey, sourceKey),
          ),
        )
        .limit(1);
  if (!event) throw new Error("The Email event was not recorded.");
  if (created)
    await reopenMissingOriginalResearch(db, {
      ledgerPartyId: input.mail.ledgerPartyId,
      eventIds: [created.id],
    });
  const emailPurchaseDecision = emailLinkDecisionsReadForOrderMail(
    sql`${input.mail.id}::uuid`,
  );
  // A member's dismissal of this Email for this Purchase, on any of its
  // events, wins over a later automatic or session link.
  // One accepted Purchase per event: an existing link elsewhere stays the
  // member's to change through review.
  const [[dismissed], [other]] = await Promise.all([
    tx
      .select({ id: emailPurchaseDecision.id })
      .from(emailPurchaseDecision)
      .innerJoin(
        orderMailEvent,
        eq(orderMailEvent.id, emailPurchaseDecision.eventId),
      )
      .where(
        and(
          eq(orderMailEvent.orderMailId, input.mail.id),
          eq(emailPurchaseDecision.purchaseId, chosen.id),
          eq(emailPurchaseDecision.decision, "dismissed"),
          eq(emailPurchaseDecision.active, true),
        ),
      )
      .limit(1),
    tx
      .select({ purchaseId: emailPurchaseDecision.purchaseId })
      .from(emailPurchaseDecision)
      .where(
        and(
          eq(emailPurchaseDecision.eventId, event.id),
          eq(emailPurchaseDecision.decision, "linked"),
          eq(emailPurchaseDecision.active, true),
        ),
      )
      .limit(1),
  ]);
  if (dismissed)
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "A member dismissed this Email for that Purchase; review the Email before linking it.",
    );
  if (other && other.purchaseId !== chosen.id)
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "This Email event is already linked to another Purchase; review it before relinking.",
    );
  if (!other)
    await publishEmailLinkDecision(
      db,
      {
        eventId: event.id,
        purchaseId: chosen.id,
        decision: "linked",
        evidenceChecksum: input.mail.rawChecksum,
        decidedByUserId: input.actorUserId,
        proposedBy: input.proposedBy,
      },
      "automatic",
      undefined,
    );
  await attachRetainedSource(db, {
    orderMailId: input.mail.id,
    purchase: chosen,
    prepared: input.attachmentDecisions,
  });
  return chosen;
}

function needsResolutionObservation(
  email: typeof emailTable.$inferSelect,
  classification: "unrelated" | undefined,
  reason: string,
) {
  return (
    classification !== undefined &&
    (email.classification !== classification ||
      email.classificationStage !== "resolution" ||
      email.classificationReason !== reason)
  );
}

/** Classification overrides preserve the prior prediction and append resolution history. */
function settledMailJudgment(
  input: Pick<
    Parameters<typeof settleMail>[1],
    "status" | "classification" | "detail" | "judgment"
  >,
): z.input<typeof mailImportOutcome> {
  if (input.judgment) return input.judgment;
  if (input.status === "unsettled")
    return { kind: "unresolved", reason: input.detail };
  if (input.classification === "unrelated")
    return {
      kind: "unrelated",
      reason: input.detail.replace(/^unrelated: /u, ""),
    };
  return mailImportOutcome.parse({
    kind: "linked",
    event: input.detail.startsWith("linked:")
      ? input.detail.slice("linked:".length)
      : "financial",
    purchases: [],
  });
}

function settlementRunIds(
  input: {
    importRunId: RunId | null;
    receiptRunId?: RunId | null;
    memberSessionReceipt?: boolean;
    replayedImport?: boolean;
  },
  originalStatus: string,
) {
  const receiptRunId =
    input.replayedImport && originalStatus === "completed"
      ? null
      : input.receiptRunId;
  const importOrReceiptRunId = input.importRunId ?? receiptRunId;
  return {
    membershipRunId: importOrReceiptRunId,
    outcomeRunId: input.memberSessionReceipt
      ? receiptRunId
      : importOrReceiptRunId,
  };
}

async function lockSettlementEmail(
  tx: DrizzleTransaction,
  identity: ReturnType<typeof and>,
  importRunId: RunId | null,
) {
  const initialRunId = importRunId
    ? importRunId
    : (
        await tx
          .select({ runId: emailTable.runId })
          .from(emailTable)
          .where(identity)
          .limit(1)
      )[0]?.runId;
  if (initialRunId === undefined)
    throw createAppError(
      "MAIL_EVIDENCE_STALE",
      "Email assignment changed before settlement.",
    );
  const [ownerRun] = initialRunId
    ? await tx
        .select({ id: runTable.id, ledgerPartyId: runTable.ledgerPartyId })
        .from(runTable)
        .where(eq(runTable.id, initialRunId))
        .for("update")
    : [];
  const [originalEmail] = await tx
    .select()
    .from(emailTable)
    .where(identity)
    .for("update")
    .limit(1);
  if (!originalEmail || originalEmail.runId !== initialRunId)
    throw createAppError(
      "MAIL_EVIDENCE_STALE",
      "Email assignment changed before settlement.",
    );
  return { ownerRun, originalEmail };
}

function assertResolveMailScope(
  db: Database,
  emailId: Parameters<typeof resolveMailScopes>[0],
  runId: ActorContext["runId"],
) {
  if (!moneyLockCoversScopes(db, resolveMailScopes(emailId, runId)))
    throw new MoneyScopeStaleError();
}

async function assertSettlementEmailUnchanged(
  tx: DrizzleTransaction,
  originalEmail: typeof emailTable.$inferSelect,
  input: Parameters<typeof settleMail>[1],
  actor?: ActorContext,
) {
  // Exhaustion must never replace a committed result or a member decision.
  if (
    input.importRunId &&
    input.status === "unsettled" &&
    (originalEmail.status !== "researching" ||
      originalEmail.checksum !== input.mail.rawChecksum)
  )
    throw createAppError(
      "MAIL_EVIDENCE_STALE",
      "Only the unchanged researching Email can be resolved unresolved.",
    );
  if (
    !input.mail.id &&
    (originalEmail.checksum !== input.mail.rawChecksum ||
      originalEmail.classification !== "unrelated" ||
      originalEmail.orderMailId !== null)
  )
    throw createAppError(
      "MAIL_EVIDENCE_STALE",
      "This disposed Email changed; read it again before resolving.",
    );
  if (!input.mail.id && actor && !actor.runId)
    await assertStandaloneMailState(databaseForTransaction(tx), originalEmail, {
      disposition: { kind: "unrelated" },
      expected: input.disposedExpected,
      receiptRunId: input.receiptRunId ?? null,
      automaticFinancial: false,
    });
}

export async function settleMail(
  db: Database,
  input: {
    mail: Pick<
      RetainedMail,
      "ledgerPartyId" | "mailboxId" | "messageId" | "rawChecksum"
    > &
      Partial<Pick<RetainedMail, "id">>;
    importRunId: RunId | null;
    /** A member's receipt Run, which records the outcome when no Mail import Run holds it. */
    receiptRunId?: RunId | null;
    /** Route the target outcome to this Run, even when it preserves import membership. */
    memberSessionReceipt?: boolean;
    /** The current state a direct member reviewed before settling a disposed original. */
    disposedExpected?: MailResolveInput["expected"];
    /** A replay may repair an unfinished Email but does not replace its completed receipt. */
    replayedImport?: boolean;
    /** A resolution's Evidence wait must name what it proves (`mail_resolve`). */
    namedWait?: boolean;
    status: "completed" | "unsettled";
    classification?: "unrelated";
    /** What settled the Email: an import, a link, or the member-facing gap. */
    detail: string;
    /** The Mail import rule revision that applied a classification. */
    ruleRevision?: string;
    judgment?: z.input<typeof mailImportOutcome>;
    /** Booked charges to ask the member about instead of waiting. */
    offers?: readonly PurchaseId[] | null;
  },
  actor?: ActorContext,
) {
  if (input.importRunId && !input.mail.id)
    throw new Error(
      "A delegated Email settlement requires its retained source.",
    );
  return withTransaction(db, async (tx) => {
    const identity = and(
      eq(emailTable.ledgerPartyId, input.mail.ledgerPartyId),
      inArray(emailTable.provider, [...RETAINED_MAIL_PROVIDERS]),
      eq(emailTable.mailboxId, input.mail.mailboxId),
      eq(emailTable.messageId, input.mail.messageId),
      notDeleted(emailTable),
      input.importRunId ? eq(emailTable.runId, input.importRunId) : undefined,
    );
    const { ownerRun, originalEmail } = await lockSettlementEmail(
      tx,
      identity,
      input.importRunId,
    );
    await assertSettlementEmailUnchanged(tx, originalEmail, input, actor);
    const settled: Partial<typeof emailTable.$inferInsert> = {
      status: input.status,
      updatedAt: new Date(),
    };
    const { membershipRunId, outcomeRunId } = settlementRunIds(
      input,
      originalEmail.status,
    );
    if (
      input.judgment?.kind === "imported" &&
      membershipRunId &&
      !originalEmail.runId
    )
      settled.runId = membershipRunId;
    if (input.classification) {
      settled.classification = input.classification;
      settled.classificationStage = "resolution";
      settled.classificationReason = input.detail;
    }
    if (
      input.classification &&
      needsResolutionObservation(
        originalEmail,
        input.classification,
        input.detail,
      )
    )
      await recordEmailClassificationObservation(
        databaseForTransaction(tx),
        {
          emailId: originalEmail.id,
          runId:
            ownerRun?.ledgerPartyId === originalEmail.ledgerPartyId
              ? ownerRun.id
              : null,
          checksum: originalEmail.checksum,
          classification: input.classification,
          stage: "resolution",
          reason: input.detail,
          classificationVersion: originalEmail.classificationVersion,
          promptVersion: input.ruleRevision ?? null,
        },
        actor,
      );
    // Reconciled once below, after the Run outcome it reads.
    const settledEmails = await writeUnreconciledEmailStateWhere(
      tx,
      settled,
      identity,
    ).then((ids) => ids.map((id) => ({ id })));
    const outcomes: string[] = [];
    let outcomeActKey: string | null = null;
    if (outcomeRunId && input.mail.id) {
      if (settledEmails.length !== 1)
        throw createAppError(
          "MAIL_EVIDENCE_STALE",
          "Email assignment changed before settlement.",
        );
      const emailId = settledEmails[0]!.id;
      const now = new Date();
      const awaited = mailImportOutcome.parse(settledMailJudgment(input));
      const judgment = assertNamedWait(
        input.importRunId
          ? await withAnswerableQuestion(
              databaseForTransaction(tx),
              originalEmail,
              awaited,
              input.offers,
            )
          : awaited,
        // A question nobody could answer may be left with nothing to name.
        input.namedWait &&
          !(
            awaited.kind === "unresolved" &&
            awaited.question === "purchase_link"
          ),
      );
      const purchaserGroup =
        judgment.kind === "unresolved" && judgment.question === "purchaser"
          ? await readPurchaserGroup(
              databaseForTransaction(tx),
              parseEntityId("email", emailId),
              input.mail.rawChecksum,
            )
          : undefined;
      const mailOutcome = await mailOutcomeSnapshotFor({
        runId: outcomeRunId,
        checksum: input.mail.rawChecksum,
        judgment,
        purchaserGroup,
        ruleRevision: input.ruleRevision,
        createdAt: now,
      });
      outcomeActKey = await sha256Hex(mailOutcome.id);
      const recorded = await writeMailOutcomeReceipt(
        databaseForTransaction(tx),
        {
          emailId,
          runId: outcomeRunId,
          workKey: input.mail.id,
          checksum: input.mail.rawChecksum,
          status: input.status,
          classification: input.classification,
          detail: input.detail,
          mailOutcome,
          now,
        },
      );
      if (recorded) outcomes.push(recorded);
    }
    // Lists, filters and the Email panel read the snapshot: a link, outcome
    // or status written here must reach it now, not at the hourly pass.
    const standaloneJudgment =
      !input.importRunId &&
      input.status === "unsettled" &&
      input.judgment?.kind === "unresolved"
        ? assertNamedWait(
            mailImportOutcome.parse(input.judgment),
            input.namedWait,
          )
        : null;
    if (standaloneJudgment && !outcomeActKey)
      outcomeActKey = await sha256Hex(crypto.randomUUID());
    if (!input.importRunId && actor)
      for (const { id } of settledEmails) {
        const subject = `email:${id}`;
        const field = `outcome:${input.mail.rawChecksum}`;
        const [prior] = standaloneJudgment
          ? []
          : await tx
              .select({ kind: decision.kind })
              .from(decision)
              .where(
                and(
                  eq(decision.subject, subject),
                  eq(decision.channel, "assignment"),
                  eq(decision.slot, field),
                ),
              )
              .orderBy(desc(decision.at), desc(decision.id))
              .limit(1);
        if (!standaloneJudgment && prior?.kind !== "set") continue;
        await tx.insert(decision).values({
          channel: "assignment",
          kind: standaloneJudgment ? "set" : "release",
          subject,
          slot: field,
          field,
          other: null,
          value: standaloneJudgment
            ? {
                // Preserve the canonical outcome fields read by the Email
                // projection while attaching exact provenance for history.
                ...standaloneJudgment,
                mailOutcomeProjection: {
                  actKey: outcomeActKey,
                  judgment: standaloneJudgment,
                },
              }
            : null,
          actorKind:
            actor.channel === "system"
              ? "system"
              : actor.agentId
                ? "agent"
                : "member",
          actorId: actor.agentId ?? actor.userId,
        });
      }
    const txDb = databaseForTransaction(tx);
    for (const { id } of settledEmails) {
      await reconcileEmail(txDb, id);
    }
  });
}

/** An Evidence wait must name what it proves; one that names nothing refuses. */
function assertNamedWait(
  judgment: z.infer<typeof mailImportOutcome>,
  required = false,
) {
  if (
    required &&
    judgment.kind === "unresolved" &&
    judgment.category === "missing_evidence" &&
    !judgment.waitingOn
  )
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "An Evidence wait names what it proves when it arrives: waitingOn the bank charge (payment), the Purchase, the receipt identity, the order or another Email. This Email cannot wait for itself; name one, or resolve the gap under another category.",
    );
  return judgment;
}

/** A Mail import asks only what a member can answer: about the charges it
 * offers, or a Purchase the Email is tied to. Else it waits for its order, or
 * for nothing it can name when a Purchase already has that order. */
async function withAnswerableQuestion(
  db: Database,
  { id: emailId, orderMailId, orderKeys }: typeof emailTable.$inferSelect,
  judgment: z.infer<typeof mailImportOutcome>,
  offers: readonly PurchaseId[] | null = null,
): Promise<z.infer<typeof mailImportOutcome>> {
  const readLinks = () =>
    readEmailPurchaseEvidence(db, [emailId], null, "respect", "live");
  // One answer cannot say which of several printed orders it is about.
  if (
    judgment.kind === "unresolved" &&
    offers?.length &&
    orderMailId &&
    (orderKeys?.length ?? 0) <= 1
  ) {
    await offerPurchases(db, orderMailId, offers);
    // The member may have decided since the charges were read.
    if ((await readLinks()).some(({ kind }) => kind === "suggested"))
      return {
        ...judgment,
        category: "member_decision",
        question: "purchase_link",
      };
  }
  if (
    judgment.kind !== "unresolved" ||
    judgment.question !== "purchase_link" ||
    (await readLinks()).some(
      ({ kind }) => kind === "suggested" || kind === "linked",
    )
  )
    return judgment;
  const { question: _question, waitingOn: wait, ...rest } = judgment;
  const owner =
    wait?.kind === "order" && wait.vendorId
      ? await findVendorOrderOwner(db, {
          vendorId: parseEntityId("vendor", wait.vendorId),
          orderId: wait.orderId,
        })
      : null;
  return {
    ...rest,
    category: "missing_evidence",
    waitingOn: owner && owner.kind !== "none" ? null : wait,
  };
}

/**
 * A repeated `unrelated` resolve whose original was already disposed of
 * replays from the Email: the retained Email it names is gone.
 */
async function disposedUnrelatedMail(
  db: Database,
  input: MailResolveInput,
  actor: ActorContext,
  options?: { actorRun?: ActorRunRow | null; parties?: LedgerPartyId[] },
) {
  const [, parties] = await Promise.all([
    options?.actorRun !== undefined
      ? Promise.resolve(validateMailImportRunRow(options.actorRun))
      : mailImportRun(db, actor.runId),
    options?.parties !== undefined
      ? Promise.resolve(options.parties)
      : memberPartyIds(db, actor.userId),
  ]);
  if (parties.length === 0) return undefined;
  const [message] = await getDb(db)
    .select({
      emailId: emailTable.id,
      ledgerPartyId: emailTable.ledgerPartyId,
      mailboxId: emailTable.mailboxId,
      messageId: emailTable.messageId,
      rawChecksum: emailTable.checksum,
    })
    .from(emailTable)
    .where(
      and(
        inArray(emailTable.ledgerPartyId, parties),
        inArray(emailTable.provider, [...RETAINED_MAIL_PROVIDERS]),
        eq(emailTable.mailboxId, input.mailboxId),
        eq(emailTable.messageId, input.messageId),
        eq(emailTable.checksum, input.checksum),
        eq(emailTable.classification, "unrelated"),
        isNull(emailTable.orderMailId),
        notDeleted(emailTable),
      ),
    )
    .limit(1);
  return message;
}

/**
 * Each link target's purchaser, from this copy's evidence and the Purchase's
 * order id; without proof the link binds nothing.
 */
async function readLinkPurchasers(
  db: Database,
  input: {
    mail: RetainedMail;
    targets: readonly {
      id: string;
      vendorId: VendorId;
      orderId: string | null;
    }[];
    judgment: Parameters<typeof readPurchaserProof>[1]["judgment"];
    context: { owner: MailOwnerContext; htmlText: string | null } | undefined;
    /** A member session's signed-in order page; never Pi's. */
    session: { url: string; quote: string } | undefined;
  },
) {
  const { mail } = input;
  const proofs = new Map<
    string,
    Awaited<ReturnType<typeof readPurchaserProof>>
  >();
  for (const target of input.targets)
    proofs.set(
      target.id,
      await readPurchaserProof(db, {
        vendorId: target.vendorId,
        sourcePartyId: mail.ledgerPartyId,
        mail,
        htmlText: input.context?.htmlText ?? null,
        owner: input.context?.owner ?? null,
        judgment: input.judgment,
        session: input.session
          ? {
              partyId: mail.ledgerPartyId,
              url: input.session.url,
              quote: input.session.quote,
            }
          : null,
        orderId: target.orderId,
        email: { emailId: mail.emailId, checksum: mail.rawChecksum },
      }),
    );
  return proofs;
}

/** A resolution's `waitingOn`, named by public codes, as an outcome stores it. */
async function storedWaitingOn(
  db: Database,
  waitingOn: NonNullable<
    Extract<
      MailResolveInput["disposition"],
      { kind: "unresolved" }
    >["waitingOn"]
  >,
): Promise<
  NonNullable<
    z.input<typeof mailImportOutcome> & { kind: "unresolved" }
  >["waitingOn"]
> {
  const optional = <E extends "vendor" | "financialAccount">(
    entity: E,
    code: string | null,
  ) => (code ? resolveOrThrow(db, entity, code) : null);
  switch (waitingOn.kind) {
    case "email":
      return {
        kind: "email",
        emailId: await resolveOrThrow(db, "email", waitingOn.emailId),
      };
    case "order":
      return {
        ...waitingOn,
        vendorId: await optional("vendor", waitingOn.vendorId),
      };
    case "payment":
      return {
        ...waitingOn,
        vendorId: await optional("vendor", waitingOn.vendorId),
        accountId: await optional("financialAccount", waitingOn.accountId),
      };
    case "purchase":
    case "receipt": {
      const code =
        waitingOn.kind === "purchase"
          ? waitingOn.purchaseId
          : waitingOn.vendorId;
      if (!code)
        throw createAppError(
          "MAIL_REQUEST_REFUSED",
          `A ${waitingOn.kind} wait names its ${waitingOn.kind === "purchase" ? "Purchase" : "Vendor"}.`,
        );
      return waitingOn.kind === "purchase"
        ? {
            kind: "purchase",
            purchaseId: await resolveOrThrow(db, "purchase", code),
          }
        : {
            ...waitingOn,
            vendorId: await resolveOrThrow(db, "vendor", code),
          };
    }
  }
}

async function assertPurchaseLinkWait(
  db: Database,
  input: {
    emailId: EmailId;
    checksum: string;
    disposition: Extract<
      MailResolveInput["disposition"],
      { kind: "unresolved" }
    >;
  },
) {
  const waitingOn = input.disposition.waitingOn;
  if (waitingOn?.kind !== "order" || !waitingOn.vendorId)
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "A Purchase-link question must wait on this Email's exact order and Vendor.",
    );
  return assertRetainedOrder(
    db,
    input.emailId,
    input.checksum,
    await resolveOrThrow(db, "vendor", waitingOn.vendorId),
    waitingOn.orderId,
  );
}

async function assertRetainedOrder(
  db: Database,
  emailId: EmailId,
  checksum: string,
  vendorId: VendorId,
  orderId: string,
) {
  const [source] = await getDb(db)
    .select({
      orderKeys: emailTable.orderKeys,
      orderKeysChecksum: emailTable.mailKeysChecksum,
      checksum: emailTable.checksum,
      sender: emailTable.sender,
      vendorId: orderMail.vendorId,
    })
    .from(emailTable)
    .leftJoin(orderMail, eq(orderMail.id, emailTable.orderMailId))
    .where(eq(emailTable.id, emailId))
    .limit(1);

  const senderAttribution =
    source?.sender && !source.vendorId
      ? (await readSenderAttributions(db, [source.sender]))[0]
      : null;
  const retainedVendorId =
    source?.vendorId ??
    (senderAttribution?.state === "verified" && senderAttribution.vendorId
      ? await resolveOrThrow(db, "vendor", senderAttribution.vendorId)
      : null);
  if (
    !source ||
    source.checksum !== checksum ||
    source.orderKeysChecksum !== checksum ||
    source.orderKeys?.length !== 1 ||
    normalizeOrderKey(source.orderKeys[0] ?? "") !==
      normalizeOrderKey(orderId) ||
    retainedVendorId !== vendorId
  )
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "The Purchase-link question must name the sole order ID and Vendor retained from this Email.",
    );
}

async function assertRetainedCarrierShipment(
  db: Database,
  mail: RetainedMail,
  shipmentCode: string,
  automatic: boolean,
) {
  const message = await mailboxRow(db, mail);
  if (!message || message.status === "completed")
    throw createAppError(
      "MAIL_EVIDENCE_STALE",
      "The carrier Email is already settled or unavailable.",
    );
  const retainedAttachments = await countRetainedMailAttachments(db, mail.id);
  if (retainedAttachments > 0)
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "Shipment settlement cannot close an Email with retained attachments. Review them before linking a Purchase or leave the Email unresolved for attachment review.",
    );
  const content = mailReadContent(mail.content, {});
  const text = [content.preheader, content.bodyText].filter(Boolean).join("\n");
  const keys = extractMailKeys({
    sender: mail.sender,
    subject: mail.subject,
    text,
    links: content.links.map((link) => link.href),
  });
  const notice = decideMailByRule({
    subject: mail.subject,
    text,
    classification:
      mailboxClassification.safeParse(message.classification).data ?? null,
    classificationStage:
      mailboxClassificationStage.safeParse(message.classificationStage).data ??
      null,
    memberSelected: false,
    senderVendorId: null,
    retainedAttachments,
    candidates: [],
    orderKeys: keys.orderKeys,
    carrierNotices: carrierNotices({
      sender: mail.sender,
      subject: mail.subject,
      text,
      links: content.links.map((link) => link.href),
      notificationDay: mail.receivedAt
        ? householdLocalDate(mail.receivedAt)
        : null,
    }),
  });
  // A multi-package digest completes on any one of its captured parcels.
  const tracking = new Set(
    notice.kind === "package_notice"
      ? notice.notices.map((one) => trackingIdentityNumber(one.trackingNumber))
      : [],
  );
  const guarded =
    notice.kind === "package_notice" &&
    notice.notices.some((one) => one.identityGuard === "exclude_rivals");
  if (
    notice.kind !== "package_notice" ||
    content.truncated ||
    content.nextByteOffset !== null ||
    keys.orderKeys.some((key) => !tracking.has(trackingIdentityNumber(key))) ||
    keys.trackingKeys.some((key) => !tracking.has(key.number))
  )
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "Settlement without a Purchase requires one complete carrier-only notice.",
    );

  await assertNoMemberMailDecisions(db, message.id);
  await assertNoMemberDistinctForStandaloneCompletion(db, mail);
  const [captured] = await getDb(db)
    .select({ id: shipment.id })
    .from(shipment)
    .innerJoin(
      shipmentObservation,
      eq(shipmentObservation.shipmentId, shipment.id),
    )
    .innerJoin(
      shipmentObservationCapture,
      eq(shipmentObservationCapture.observationId, shipmentObservation.id),
    )
    .innerJoin(
      shipmentSourceCapture,
      eq(shipmentSourceCapture.id, shipmentObservationCapture.captureId),
    )
    .where(
      and(
        eq(shipment.shortcode, shipmentCode),
        notDeleted(shipment),
        sql`${shipmentTrackingKeySql(shipment.trackingNumber)} = ANY(${textArrayParam([...tracking])})`,
        guarded
          ? sql`NOT EXISTS (
              SELECT 1 FROM LATERAL ${shipmentIdentityWindowSql(shipment.id)} w
              CROSS JOIN LATERAL ${shipmentIdentityCandidatesSql(
                sql`(SELECT jsonb_agg(ref) FROM jsonb_array_elements(${shipmentTrackingRefsSql(shipment.id)}) ref
                  WHERE ref->>'trackingNumber' = ${shipmentTrackingKeySql(shipment.trackingNumber)})`,
                sql`w.first_day`,
                sql`w.last_day`,
              )} rival
              WHERE rival.id <> ${shipment.id} AND NOT rival.carrier_conflict
            )`
          : undefined,
        automatic
          ? sql`(${shipment.purchaseId} IS NULL OR ${otherMemberPurchaseSql(shipment.purchaseId, mail.ledgerPartyId)})`
          : isNull(shipment.purchaseId),
        isNull(shipmentObservation.supersededById),
        eq(shipmentSourceCapture.emailId, message.id),
        eq(shipmentSourceCapture.checksum, mail.rawChecksum),
      ),
    )
    .limit(1);
  if (!captured)
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "This original has no current observation on that eligible Shipment.",
    );
}

function shipmentSettlementId(input: MailResolveInput, automatic: boolean) {
  if (input.disposition.kind !== "shipment") return undefined;
  if (!automatic && (!input._runExecution || !input.expected))
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "Shipment settlement requires the current Email state and a stable operation id.",
    );
  return input.disposition.shipmentId;
}

/**
 * Submitted packets must land before the Email can be completed.
 */
function assertShipmentsRecorded(
  packets: readonly { observations: readonly unknown[] }[],
  recorded: Awaited<ReturnType<typeof recordShipmentEvidence>>,
) {
  const submitted = packets.reduce(
    (total, packet) => total + packet.observations.length,
    0,
  );
  const landed = recorded.insertedObservations + recorded.repeatedObservations;
  const held = recorded.unresolvedPackages ?? [];
  if (
    packets.length &&
    (held.length > 0 || recorded.shipmentIds.length === 0 || landed < submitted)
  ) {
    const reasons = held.map((held) => held.reason).filter(Boolean);
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      [
        "disposition.shipments could not record all submitted evidence; this Email stays open.",
        reasons.length ? `Held: ${[...new Set(reasons)].join(" ")}` : null,
        "Name the existing Shipment with shipmentId when the order match is unambiguous, drop the conflicting carrierName/carrierId, or resolve without shipments and leave the packet to Shipment review.",
      ]
        .filter(Boolean)
        .join(" "),
    );
  }
}

async function prepareFinancialMailResolution(
  db: Database,
  input: MailResolveInput,
  actor: ActorContext,
  decisionPort?: DecisionPort,
): Promise<PreparedMailFinancialEvent> {
  const { dryRun } = input;
  if (boundTransaction(db))
    throw new Error(
      "Prepare the Email financial event before opening the write transaction",
    );
  const mail = await ownedMailIdentity(db, input, actor);
  if (mail.rawChecksum !== input.checksum)
    throw createAppError(
      "MAIL_EVIDENCE_STALE",
      "This Email changed since it was read; read it again before resolving.",
    );
  const prepared = await prepareMailFinancialEvent(
    db,
    { emailId: parseEntityId("email", mail.emailId), dryRun },
    actor,
    { decide: decisionPort },
  );
  if (prepared.status !== "verified")
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      `Cubby cannot verify this Email's financial event: ${prepared.reason} Resolve it unresolved for member review.`,
    );
  return prepared.preparation;
}

async function resolveFinancialMail(
  tdb: Database,
  mail: RetainedMail,
  actor: ActorContext,
  disposition: Extract<MailResolveInput["disposition"], { kind: "financial" }>,
  options: {
    checksum: string;
    dryRun?: boolean;
    financialEvent?: PreparedMailFinancialEvent;
    receipt: { id: RunId; purpose: string } | null;
    importRunId: RunId | null;
  },
) {
  const { checksum, dryRun, financialEvent, receipt, importRunId } = options;
  const message = await mailboxRow(tdb, mail);
  if (!message)
    throw createAppError(
      "EMAIL_NOT_FOUND",
      "The reviewed Email no longer exists.",
    );
  const emailId = parseEntityId("email", message.id);
  const event = financialEvent
    ? await assertMailFinancialEvidenceCurrent(tdb, financialEvent, actor)
    : undefined;
  if (event?.kind === "card_repayment") {
    if (
      !event.occurredOn ||
      !event.sourceAccountLabel ||
      event.amount.currency !== "USD"
    )
      throw createAppError(
        "MAIL_REQUEST_REFUSED",
        "The payment notice must identify its account, date and USD amount.",
      );
    const proof = await previewBankPaymentNotice(
      tdb,
      emailId,
      mail.sender,
      event,
      actor,
      disposition.transactionId ?? null,
    );
    if (dryRun) {
      if (proof.status !== "matched")
        throw createAppError("MAIL_REQUEST_REFUSED", proof.reason);
      return {
        mail,
        purchaseIds: [],
        status: message.status,
        preview: {
          emailId: message.shortcode,
          transactionId: proof.card.shortcode,
          matchedAccountId: proof.matchedAccountShortcode,
          fundingTransactionId: proof.fundingTransactionShortcode,
        },
      };
    }
    if (proof.status === "refused")
      throw createAppError("MAIL_REQUEST_REFUSED", proof.reason);
    await admitBankPaymentNotice(
      tdb,
      actor,
      emailId,
      {
        checksum: checksum,
        event,
        emailRunId: message.runId,
        importRunId,
        receiptRunId: receipt?.id ?? null,
        memberSessionReceipt: receipt?.purpose === "member_session",
        expectedCard: disposition.transactionId ?? null,
      },
      proof.status === "matched"
        ? null
        : { reason: proof.reason, workKey: mail.id },
    );
    await publishBankPaymentNotice(tdb, paymentNoticePrefix + emailId);
    await reconcileEmail(tdb, emailId);
    const current = await mailboxRow(tdb, mail);
    return {
      mail,
      purchaseIds: [],
      status:
        current?.status === "completed"
          ? ("completed" as const)
          : ("unsettled" as const),
    };
  }
  if (dryRun)
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "The original must confirm a card payment.",
    );
  if (!disposition.transactionId)
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "Name the reviewed posted transaction.",
    );
  await recordMailFinancialEvidence(
    tdb,
    {
      emailId,
      checksum: checksum,
      transactionId: disposition.transactionId,
      reason: disposition.reason,
      review: disposition.review,
      event,
    },
    actor,
  );
  await settleMail(
    tdb,
    {
      mail,
      importRunId,
      receiptRunId: receipt?.id,
      memberSessionReceipt: receipt?.purpose === "member_session",
      status: "completed",
      detail: `financial:${disposition.transactionId}`,
    },
    actor,
  );
  return { mail, purchaseIds: [], status: "completed" as const };
}

/** Prepare the Email before a notice creates its Purchase, or before a standalone link. */
async function prepareMailLink(
  db: Database,
  input: MailMessageRef & { checksum: string },
  actor: ActorContext,
  options: {
    rule?: true;
    via?: Extract<MailResolveInput["disposition"], { kind: "linked" }>["via"];
    preloadedMail?: RetainedMail;
  },
  decisionPort?: DecisionPort,
) {
  if (boundTransaction(db))
    throw new Error(
      "Prepare the Email link before opening the write transaction",
    );
  const { mail, importRunId } = await ownedMail(
    db,
    input,
    actor,
    "share",
    "read",
    { preloadedMail: options.preloadedMail },
  );
  if (mail.rawChecksum !== input.checksum)
    throw createAppError(
      "MAIL_EVIDENCE_STALE",
      "This Email changed since it was read; read it again before resolving.",
    );
  if (options.via && !importRunId)
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "via admits connecting Emails to a Mail import Run; this Email is not on one, so link it without via.",
    );
  const admissions =
    importRunId && !options.rule
      ? await prepareMailSourceAdmissions(
          db,
          importRunId,
          [{ ...input, via: options.via }],
          actor,
          decisionPort,
        )
      : [];
  const [attachmentDecisions, owner] = await Promise.all([
    prepareMailAttachmentDecisions(db, mail, actor, decisionPort),
    readMailOwnerEvidence(db, {
      ledgerPartyId: mail.ledgerPartyId,
      mailboxIds: [mail.mailboxId],
    }),
  ]);
  const purchaserContext = {
    owner,
    htmlText: mailJudgmentEvidence(mail).htmlText,
  };
  return {
    mailId: mail.id,
    mail,
    admissions,
    attachmentDecisions,
    purchaserContext,
  };
}

function assertResolveMailPreconditions(input: {
  actor: ActorContext;
  memberSession: boolean;
  dryRun?: boolean;
  automaticFinancial: boolean;
  execution: MailResolveInput["_runExecution"];
  expected: MailResolveInput["expected"];
}) {
  const {
    actor,
    memberSession,
    dryRun,
    automaticFinancial,
    execution,
    expected,
  } = input;
  if (memberSession && !dryRun && (!execution || !expected))
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "A member session's mail_resolve names _runExecution.operationId and the Email state read for its assigned record.",
    );
  if (dryRun && (!automaticFinancial || execution))
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "A mail_resolve dry run checks a financial card payment notice. Omit _runExecution and review.",
    );
  if (dryRun && !expected)
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "A mail_resolve dry run names expected: the Email's state as purchase_import_read.mail_read returned it.",
    );
  if (!dryRun && !actor.runId && actor.agentId && (!execution || !expected))
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "A member session's mail_resolve names _runExecution.operationId (one stable id per intended outcome) and expected: the Email's state as purchase_import_read.mail_read returned it.",
    );
  if (execution?.runId && execution.runId !== actor.runId)
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "_runExecution.runId names a delegated Run; a member names run.",
    );
}

/** Gaps a member can close by naming the order's charge. */
const ANSWERABLE_GAPS: ReadonlySet<string> = new Set([
  "missing_evidence",
  "identity_ambiguity",
  "member_decision",
  "invalid_extraction",
]);

/** Before the money lock: the charges to ask the Email's member about, or null
 * when this is no gap they could close. The original is read only when a charge
 * is near. */
async function answerableCharges(
  db: Database,
  { mailboxId, messageId, checksum, disposition }: MailResolveInput,
  actor: ActorContext,
  unpriced: Parameters<typeof chargesToOffer>[3],
): Promise<PurchaseId[] | null> {
  if (
    disposition.kind !== "unresolved" ||
    !actor.runId ||
    disposition.question === "purchaser" ||
    !ANSWERABLE_GAPS.has(disposition.category)
  )
    return null;
  const ledgerPartyIds = await memberPartyIds(db, actor.userId);
  const [mail] = ledgerPartyIds.length
    ? await readRetainedMailRows(db, { ledgerPartyIds, mailboxId, messageId })
    : [];
  return mail?.rawChecksum === checksum
    ? chargesToOffer(db, mail, () => hydrateRetainedMailRow(mail), unpriced)
    : null;
}

/** An Email that names itself as its wait names nothing: it could never end. */
async function withoutSelfWait(
  db: Database,
  input: MailResolveInput,
): Promise<MailResolveInput> {
  const { disposition } = input;
  if (
    disposition.kind !== "unresolved" ||
    disposition.waitingOn?.kind !== "email"
  )
    return input;
  const [self] = await getDb(db)
    .select({ id: emailTable.id })
    .from(emailTable)
    .where(
      and(
        eq(emailTable.shortcode, disposition.waitingOn.emailId),
        eq(emailTable.mailboxId, input.mailboxId),
        eq(emailTable.messageId, input.messageId),
        notDeleted(emailTable),
      ),
    )
    .limit(1);
  return self
    ? { ...input, disposition: { ...disposition, waitingOn: undefined } }
    : input;
}

/** Before the money lock: what an open Email waits for. An order that a Run
 * names for an open identity, but that neither the index nor the text of the
 * Email has, is left out. Nothing is refused, so Pi cannot repeat it. */
async function readNamedWait(
  db: Database,
  { mailboxId, messageId, checksum, disposition }: MailResolveInput,
  actor: ActorContext,
) {
  if (disposition.kind !== "unresolved") return null;
  const { category, question, waitingOn = null } = disposition;
  if (
    category !== "identity_ambiguity" ||
    question ||
    waitingOn?.kind !== "order" ||
    boundTransaction(db) ||
    !(await mailImportRun(db, actor.runId))
  )
    return waitingOn;
  const [mail] = await readRetainedMail(db, {
    ledgerPartyIds: await memberPartyIds(db, actor.userId),
    mailboxId,
    messageId,
  });
  if (mail?.rawChecksum !== checksum) return waitingOn;
  const { orderKeys, trackingKeys } = await readEmailMailKeys(db, mail);
  const { text, truncated } = readCompleteMail(mail.content);
  const requested = normalizeOrderKey(waitingOn.orderId);
  return orderKeys.some((key) => normalizeOrderKey(key) === requested) ||
    (!truncated &&
      printsOrderNumber(
        waitingOn.orderId,
        `${mail.subject ?? ""}\n${text}`,
        trackingKeys,
      ))
    ? waitingOn
    : null;
}

/** Before the money lock: the order a Run's Email may start, or whose number
 * its member's charge takes, although it says too little to import, with what
 * its link needs; null when it proves none. */
async function prepareUnpricedOrder(
  db: Database,
  input: MailResolveInput,
  actor: ActorContext,
) {
  const { disposition } = input;
  const waitingOn =
    disposition.kind === "unresolved" ? disposition.waitingOn : undefined;
  if (
    !(
      (disposition.kind === "unresolved" &&
        disposition.category === "missing_evidence" &&
        disposition.question !== "purchaser") ||
      (disposition.kind === "linked" && disposition.purchaseIds.length === 1)
    ) ||
    (waitingOn && waitingOn.kind !== "order") ||
    boundTransaction(db) ||
    !(await mailImportRun(db, actor.runId))
  )
    return null;
  const [mail] = await readRetainedMail(db, {
    ledgerPartyIds: await memberPartyIds(db, actor.userId),
    mailboxId: input.mailboxId,
    messageId: input.messageId,
  });
  if (mail?.rawChecksum !== input.checksum) return null;
  const order = await readUnpricedOrder(db, mail, waitingOn ?? null);
  return (
    order && {
      ...order,
      link: await prepareMailLink(db, input, actor, {
        rule: true,
        preloadedMail: mail,
      }),
    }
  );
}

/**
 * Create the empty Purchase a notice's order number names, link the notice and
 * join the packages `shipments.record` retained from it, in one transaction, so
 * a refused link or package leaves no Purchase behind. Null when it creates none.
 */
async function startNoticeOrder(
  db: Database,
  input: {
    ref: MailMessageRef & { checksum: string };
    ledgerPartyId: LedgerPartyId;
    vendorId: VendorId;
    orderKey: string;
    day: string;
    event: "confirmation" | "shipped" | "delivered";
    trackingNumbers: readonly string[];
    link: Awaited<ReturnType<typeof prepareMailLink>>;
    actor: ActorContext;
  },
): Promise<ShortcodeFor<"purchase"> | null> {
  let joiningPackages = false;
  try {
    return await withTransaction(db, async (tx) => {
      const purchaseId = await bookUnconfirmedOrder(tx, input);
      if (!purchaseId) return null;
      const database = databaseForTransaction(tx);
      const { mailboxId, messageId, checksum } = input.ref;
      await resolveMail(
        database,
        {
          // Not the caller's Run operation: the caller records that itself.
          mailboxId,
          messageId,
          checksum,
          disposition: {
            kind: "linked",
            purchaseIds: [purchaseId],
            event: input.event,
          },
        },
        input.actor,
        undefined,
        undefined,
        { revision: MAIL_IMPORT_RULE_REVISION, link: input.link },
      );
      joiningPackages = true;
      await joinStartedOrderPackages(database, {
        emailId: parseEntityId("email", input.link.mail.emailId),
        checksum,
        purchaseId: await resolveOrThrow(database, "purchase", purchaseId),
        trackingNumbers: input.trackingNumbers,
      });
      return purchaseId;
    });
  } catch (error) {
    // SILENT: a refused link or package rolls back the empty Purchase; the Email stays open.
    if (
      error instanceof AppError &&
      (error.reason === "MAIL_REQUEST_REFUSED" ||
        (joiningPackages && error.reason === "CONSTRAINT_VIOLATION"))
    )
      return null;
    throw error;
  }
}

/** An Email whose member chose its charge, but that says too little to fill it,
 * ends as a link. Its items are not booked. */
async function settleOnChosenCharge(
  db: Database,
  settling: Pick<
    Parameters<typeof settleMail>[1],
    "importRunId" | "receiptRunId" | "memberSessionReceipt"
  > & { mail: RetainedMail },
  offers: readonly PurchaseId[] | null,
  unpriced: Parameters<typeof numberChosenCharge>[2],
  reason: string,
  actor: ActorContext,
) {
  if (!settling.importRunId || !offers) return false;
  const chosen = await numberChosenCharge(db, settling.mail, unpriced, actor);
  if (!chosen) return false;
  await settleMail(
    db,
    {
      ...settling,
      status: "completed",
      detail: `linked without its items: ${reason}`,
      judgment: await linkedMailJudgment(db, {
        purchaseIds: [chosen],
        event: "other",
      }),
    },
    actor,
  );
  return true;
}

/** The Purchases an Email that stays without its items still settles on: none
 * named for a charge its member chose, or the order it starts. Null: it waits. */
async function settleWithoutItems(
  db: Database,
  settling: Parameters<typeof settleOnChosenCharge>[1],
  offers: readonly PurchaseId[] | null,
  unpriced: Awaited<ReturnType<typeof prepareUnpricedOrder>>,
  input: {
    ref: MailMessageRef & { checksum: string };
    reason: string;
    repairOnly: boolean;
  },
  actor: ActorContext,
): Promise<ShortcodeFor<"purchase">[] | null> {
  const { reason, repairOnly } = input;
  if (repairOnly) return null;
  if (await settleOnChosenCharge(db, settling, offers, unpriced, reason, actor))
    return [];
  const { mail } = settling;
  // A booked charge near the mail may already be this order.
  if (!unpriced) return null;
  if ((await undecidedCharges(db, mail, unpriced.vendorId, unpriced)).length)
    return null;
  const started = await startNoticeOrder(db, {
    ...unpriced,
    ref: input.ref,
    ledgerPartyId: mail.ledgerPartyId,
    actor,
  });
  return started && [started];
}

async function preloadShipmentResolveMail(
  db: Database,
  input: MailResolveInput,
  actor: ActorContext,
  ruleMail: RetainedMail | undefined,
): Promise<RetainedMail | undefined> {
  if (input.disposition.kind !== "shipment" || ruleMail || boundTransaction(db))
    return ruleMail;
  const parties = await memberPartyIds(db, actor.userId);
  if (parties.length === 0) return undefined;
  const [preloaded] = await readRetainedMail(db, {
    ledgerPartyIds: parties,
    mailboxId: input.mailboxId,
    messageId: input.messageId,
  });
  return preloaded?.rawChecksum === input.checksum ? preloaded : undefined;
}

/**
 * Shared predicate for the one `unresolved` disposition shape that can retract
 * active automatic Email->Purchase links (`reopenAmbiguousAgentLink` ->
 * `retractAutomaticEmailLinks`), which requires exclusive `cubby:money`.
 * Checked conservatively without gating on `actor.runId` so non-mail-import
 * Runs (such as `member_session`) never enter `reopenAmbiguousAgentLink` under
 * shared `withMoneyScope`.
 */
function canReopenAmbiguousAgentLinkInput(
  input: Pick<MailResolveInput, "disposition" | "expected">,
): boolean {
  const { disposition, expected } = input;
  return (
    disposition.kind === "unresolved" &&
    disposition.question === "purchase_link" &&
    disposition.category === "identity_ambiguity" &&
    disposition.waitingOn?.kind === "order" &&
    Boolean(disposition.waitingOn.vendorId) &&
    expected?.status === "completed" &&
    expected?.outcome === "linked"
  );
}

const resolveMailScopes = (
  emailId: string,
  actorRunId: RunId | null,
): readonly string[] =>
  moneyScopeKeys([
    `email:${emailId}`,
    ...(actorRunId ? [`run:${actorRunId}`] : []),
  ]);

/**
 * Preflight scope keys for non-graph `resolveMail` dispositions (`unrelated`,
 * `dismissed_non_actionable`, and `unresolved` when not retracting an agent
 * Purchase link). Includes `run:<actor.runId>` when present so concurrent
 * resolutions sharing a Run serialize via advisory scope before taking
 * `FOR SHARE` / `FOR UPDATE` row locks on the Run row. Returns `null` when
 * exclusive `cubby:money` is required or the Email cannot be pre-resolved.
 */
async function preflightResolveMailScopes(
  db: Database,
  input: MailResolveInput,
  actor: ActorContext,
  admissionsCount: number,
): Promise<readonly string[] | null> {
  const { disposition } = input;
  const mayReopenAgentLink = canReopenAmbiguousAgentLinkInput(input);
  const isNonGraphDisposition =
    (disposition.kind === "unrelated" ||
      disposition.kind === "dismissed_non_actionable" ||
      (disposition.kind === "unresolved" && !mayReopenAgentLink)) &&
    admissionsCount === 0;
  if (!isNonGraphDisposition || boundTransaction(db)) return null;
  const parties = await memberPartyIds(db, actor.userId);
  if (parties.length === 0) return null;
  const [found] = await getDb(db)
    .select({ id: emailTable.id })
    .from(emailTable)
    .where(
      and(
        inArray(emailTable.ledgerPartyId, parties),
        inArray(emailTable.provider, [...RETAINED_MAIL_PROVIDERS]),
        notDeleted(emailTable),
        eq(emailTable.mailboxId, input.mailboxId),
        eq(emailTable.messageId, input.messageId),
      ),
    )
    .limit(1);
  return found ? resolveMailScopes(found.id, actor.runId) : null;
}

async function runResolveWithLock<T>(
  db: Database,
  preflightScopes: readonly string[] | null,
  dispositionKind: MailResolveInput["disposition"]["kind"],
  onMetrics: (metrics: {
    waitMs: number;
    holdMs: number;
    joined: boolean;
  }) => void,
  run: (tdb: Database) => Promise<T>,
): Promise<T> {
  const lockOptions = {
    label: `mail.resolve:${dispositionKind}`,
    onMetrics,
  };
  if (!preflightScopes) return withMoneyLock(db, run, lockOptions);
  try {
    return await withMoneyScope(db, preflightScopes, run, lockOptions);
  } catch (error) {
    if (!(error instanceof MoneyScopeStaleError)) throw error;
    return withMoneyLock(db, run, {
      ...lockOptions,
      label: `mail.resolve:${dispositionKind}:fallback`,
    });
  }
}

export async function resolveMail(
  db: Database,
  rawInput: MailResolveInput,
  actor: ActorContext,
  storage: OrderMailAttachmentStorage = productionOrderMailAttachmentStorage,
  decisionPort?: DecisionPort,
  /**
   * A Mail import rule settling the Email for its Run. It links only a
   * Purchase on the Email owner's own account at that Vendor, so recipient
   * attribution cannot change the write and is not judged.
   */
  rule?: {
    revision: string;
    discovery?: true;
    link?: Awaited<ReturnType<typeof prepareMailLink>>;
    mail?: RetainedMail;
  },
) {
  const started = Date.now();
  const given = mailResolveInput.parse(rawInput);
  const input = await withoutSelfWait(db, given);
  const { disposition, dryRun, expected } = input;
  const automaticFinancial =
    disposition.kind === "financial" &&
    !disposition.review &&
    !!(actor.runId || actor.agentId || dryRun);
  const execution = input._runExecution;
  const shipmentId = shipmentSettlementId(input, Boolean(rule));
  const ruleRevision = rule?.revision;
  const discovery = rule?.discovery;
  const preLockActorRun = await readActorRunRow(db, actor.runId);
  const repairOnly = preLockActorRun?.receiptRepair === true;
  const memberSession = preLockActorRun?.purpose === "member_session";
  assertResolveMailPreconditions({
    actor,
    memberSession,
    dryRun,
    automaticFinancial,
    execution,
    expected,
  });
  const fingerprint = execution
    ? await sha256Hex(
        JSON.stringify({
          mailboxId: input.mailboxId,
          messageId: input.messageId,
          checksum: input.checksum,
          disposition: given.disposition,
          expected: input.expected ?? null,
        }),
      )
    : null;
  /** The public result of a recorded resolve, with current associations. */
  const replayOutput = async (recorded: z.infer<typeof recordedResolve>) =>
    mailResolveOut.parse({
      ...recorded,
      financialAssociations: await financialAssociationsForMail(db, recorded),
    });
  // A recorded operation replays before any paid review.
  if (execution && fingerprint) {
    const receipt = actor.runId
      ? receiptFromActorRun(preLockActorRun)
      : await resolveReceiptRun(db, actor, execution, false);
    const recorded = receipt
      ? await replayedResolve(db, receipt, execution.operationId, fingerprint)
      : null;
    if (recorded) return replayOutput(recorded);
  }
  const hasPreLockWork =
    automaticFinancial ||
    (disposition.kind === "linked" && !rule?.link) ||
    (disposition.kind === "financial" && Boolean(disposition.review));
  if (hasPreLockWork) await checkPiWriteScope(db);
  if (
    disposition.kind === "financial" &&
    disposition.review &&
    actor.runId &&
    !memberSession
  )
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "Record a member account review in the app.",
    );
  const financialEvent = automaticFinancial
    ? await prepareFinancialMailResolution(db, input, actor, decisionPort)
    : undefined;
  const linkedPreparation =
    disposition.kind === "linked"
      ? (rule?.link ??
        (await prepareMailLink(
          db,
          input,
          actor,
          {
            rule: rule && true,
            via: disposition.via,
            preloadedMail: rule?.mail,
          },
          decisionPort,
        )))
      : undefined;
  const admissions = linkedPreparation?.admissions ?? [];
  const preloadedShipmentMail = await preloadShipmentResolveMail(
    db,
    input,
    actor,
    rule?.mail,
  );
  const unpriced = repairOnly
    ? null
    : await prepareUnpricedOrder(db, input, actor);
  const offers = repairOnly
    ? null
    : await answerableCharges(db, input, actor, unpriced);
  const namedWait = await readNamedWait(db, input, actor);
  const hasOffers = Boolean(offers?.length);
  const needsRetainedContent =
    disposition.kind === "linked" || disposition.kind === "shipment";
  // Creating an order takes the exclusive money lock.
  const preflightScopes = unpriced
    ? null
    : await preflightResolveMailScopes(db, input, actor, admissions.length);
  const writeResolution = async (
    tdb: Database,
    receipt: { id: RunId; purpose: string } | null,
    lockedActorRun?: ActorRunRow | null,
  ) => {
    const receiptMetadata = {
      receiptRunId: receipt?.id,
      memberSessionReceipt: receipt?.purpose === "member_session",
    };
    const parties = await memberPartyIds(tdb, actor.userId);
    if (disposition.kind === "unrelated") {
      const disposed = await disposedUnrelatedMail(tdb, input, actor, {
        actorRun: lockedActorRun,
        parties,
      });
      if (disposed) {
        assertResolveMailScope(tdb, disposed.emailId, actor.runId);
        await assertNoMemberDistinctForStandaloneCompletion(tdb, disposed);
        // A model's disposed negative is not yet the member's reviewed decision.
        if (!actor.runId)
          await settleMail(
            tdb,
            {
              mail: disposed,
              importRunId: null,
              ...receiptMetadata,
              status: "completed",
              classification: "unrelated",
              detail: `unrelated: ${disposition.reason}`,
              disposedExpected: input.expected,
            },
            actor,
          );
        return {
          mail: disposed,
          purchaseIds: [],
          status: "completed" as const,
        };
      }
    }
    const admittingRunId = admissions.length
      ? validateMailImportRunRow(lockedActorRun ?? null)
      : null;
    if (admittingRunId)
      await applyMailSourceAdmissions(tdb, admittingRunId, admissions, {
        requireAttribution: false,
      });
    const { mail, importRunId } = await ownedMail(
      tdb,
      input,
      actor,
      "update",
      "write",
      {
        actorRun: lockedActorRun,
        parties,
        hydrateContent: needsRetainedContent,
        preloadedMail: linkedPreparation?.mail ?? preloadedShipmentMail,
      },
    );
    assertResolveMailScope(tdb, mail.emailId, actor.runId);
    if (mail.rawChecksum !== input.checksum)
      throw createAppError(
        "MAIL_EVIDENCE_STALE",
        "This Email changed since it was read; read it again before resolving.",
      );
    if (disposition.kind === "unrelated")
      await assertNoMemberDistinctForStandaloneCompletion(tdb, mail);
    const history =
      disposition.kind === "linked"
        ? null
        : await readPurchaseLinkResolutionHistory(tdb, mail, disposition);
    let reopenedAgentLink = false;
    if (
      !importRunId &&
      disposition.kind === "unresolved" &&
      history !== null &&
      canReopenAmbiguousAgentLinkInput(input)
    ) {
      if (!hasExclusiveMoneyLock(tdb)) throw new MoneyScopeStaleError();
      reopenedAgentLink = await reopenAmbiguousAgentLink(tdb, {
        mail,
        expected: input.expected,
        disposition,
        actor,
        history,
      });
    }
    if (!importRunId)
      await assertStandaloneResolvable(tdb, {
        mail,
        disposition,
        expected: input.expected,
        receiptRunId: receiptMetadata.receiptRunId ?? null,
        automaticFinancial,
        reopenedAgentLink,
        discovery,
      });
    if (disposition.kind === "linked") {
      if (linkedPreparation?.mailId !== mail.id)
        throw createAppError(
          "MAIL_EVIDENCE_STALE",
          "The retained Email changed during link preparation. Read the Email and retry.",
        );
      const { attachmentDecisions, purchaserContext } = linkedPreparation;
      const ids = await Promise.all(
        disposition.purchaseIds.map((code) =>
          resolveOrThrow(tdb, "purchase", code),
        ),
      );
      if (new Set(ids).size !== ids.length)
        throw createAppError(
          "MAIL_REQUEST_REFUSED",
          "Purchase links must resolve to distinct Purchases.",
        );
      await numberChosenCharge(tdb, mail, unpriced, actor);
      const targets = await lockOrderLinkTargets(tdb, ids);
      await assertNoMemberDistinctForTargets(tdb, mail, ids);
      const controlled = actor.runId
        ? await controlledMailScopeForRun(tdb, actor.runId)
        : null;
      if (
        controlled &&
        targets.some((target) => target.vendorId !== controlled.vendorId)
      )
        throw createAppError(
          "MAIL_REQUEST_REFUSED",
          "This Mail import is limited to its selected Vendor.",
        );
      const proofs = await readLinkPurchasers(tdb, {
        mail,
        targets,
        judgment:
          admissions.find((admission) => admission.mail.id === mail.id)
            ?.judgment?.label ?? null,
        context: purchaserContext,
        session: actor.runId ? undefined : disposition.purchaser,
      });
      await assertPurchaseLinkQuestion(tdb, {
        mail,
        purchaseIds: ids,
        memberSessionReceipt: receiptMetadata.memberSessionReceipt,
        verifyOrderEvidence: async (vendorId, orderId) => {
          const [target] = targets;
          if (
            !target ||
            target.vendorId !== vendorId ||
            disposition.event !== "confirmation" ||
            !mail.receivedAt ||
            !target.date ||
            Math.abs(
              plainDateDaysBetween(
                target.date,
                householdLocalDate(mail.receivedAt),
              ),
            ) > ORDER_ID_REUSE_DAYS ||
            target.vendorMember !== mail.ledgerPartyId ||
            target.accountPartyId !== mail.ledgerPartyId
          )
            return false;
          const proof = proofs.get(target.id);
          if (
            !proof ||
            !("basis" in proof) ||
            proof.partyId !== mail.ledgerPartyId
          )
            return false;
          if (proof.basis !== "authenticated_account") {
            if (disposition.purchaser || proof.basis !== "direct_mail")
              return false;
            if (
              (await answeredPurchaseLink(tdb, mail, vendorId, [orderId])) !==
              target.id
            )
              return false;
          }
          await assertRetainedOrder(
            tdb,
            mail.emailId,
            mail.rawChecksum,
            vendorId,
            orderId,
          );
          return true;
        },
        history: await readPurchaseLinkResolutionHistory(
          tdb,
          mail,
          disposition,
        ),
      });
      const provenParty = (id: string) => {
        const proof = proofs.get(id);
        return proof && "partyId" in proof ? proof.partyId : null;
      };
      // A copy may evidence another member's Purchase only when its own
      // evidence proves that member bought it, and a proof naming one member
      // never links to another member's Purchase.
      if (
        targets.some(
          (row) =>
            row.accountPartyId &&
            row.accountPartyId !== (provenParty(row.id) ?? mail.ledgerPartyId),
        )
      )
        throw createAppError(
          "MAIL_REQUEST_REFUSED",
          "The Email and a Purchase belong to different members.",
        );
      const emailPurchaseDecision = emailLinkDecisionsReadForOrderMail(
        sql`${mail.id}::uuid`,
      );
      const [dismissed] = await getDb(tdb)
        .select({ id: emailPurchaseDecision.id })
        .from(emailPurchaseDecision)
        .innerJoin(
          orderMailEvent,
          eq(orderMailEvent.id, emailPurchaseDecision.eventId),
        )
        .where(
          and(
            eq(orderMailEvent.orderMailId, mail.id),
            inArray(emailPurchaseDecision.purchaseId, ids),
            eq(emailPurchaseDecision.decision, "dismissed"),
            eq(emailPurchaseDecision.active, true),
          ),
        )
        .limit(1);
      if (dismissed)
        throw createAppError(
          "MAIL_REQUEST_REFUSED",
          "A member dismissed this Email for a reviewed Purchase.",
        );
      const chosen = [];
      for (const target of targets)
        chosen.push(
          await linkOrderMail(tdb, {
            mail,
            purchase: target,
            event: disposition.event,
            actorUserId: actor.userId,
            proposedBy: rule ? "heuristic" : "agent",
            rule:
              rule && importRunId
                ? { revision: rule.revision, runId: importRunId }
                : undefined,
            attachmentDecisions,
            purchaserPartyId: provenParty(target.id),
          }),
        );
      for (const target of targets) {
        const proof = proofs.get(target.id);
        if (proof && "partyId" in proof)
          await assertPurchaserBinding(tdb, {
            vendorId: target.vendorId,
            proof,
            actorUserId: actor.userId,
          });
      }
      await applyLinkedMailEffects(tdb, {
        mail,
        targets,
        proofs,
        disposition,
        checksum: input.checksum,
        importRunId,
        receiptRunId: receiptMetadata.receiptRunId ?? null,
        discovery,
        actor,
      });
      await settleMail(
        tdb,
        {
          mail,
          importRunId,
          ...receiptMetadata,
          status: "completed",
          detail: `linked:${disposition.event}`,
          ruleRevision,
          judgment: await linkedMailJudgment(tdb, {
            purchaseIds: ids,
            event: disposition.event,
          }),
        },
        actor,
      );
      return {
        mail,
        purchaseIds: chosen.map((row) => row.shortcode),
        status: "completed" as const,
      };
    }
    if (disposition.kind === "shipment") {
      await assertRetainedCarrierShipment(
        tdb,
        mail,
        disposition.shipmentId,
        rule !== undefined,
      );
      await settleMail(
        tdb,
        {
          mail,
          importRunId,
          ...receiptMetadata,
          status: "completed",
          detail: "linked:shipment",
          ruleRevision,
          judgment: {
            kind: "linked",
            event: "shipment",
            shipmentId: disposition.shipmentId,
            purchases: [],
          },
        },
        actor,
      );
      return { mail, purchaseIds: [], status: "completed" as const };
    }
    if (disposition.kind === "financial")
      return resolveFinancialMail(tdb, mail, actor, disposition, {
        checksum: input.checksum,
        dryRun,
        financialEvent,
        receipt,
        importRunId,
      });
    if (disposition.kind === "unresolved") {
      const settling = { mail, importRunId, ...receiptMetadata };
      const purchaseIds = await settleWithoutItems(
        tdb,
        settling,
        offers,
        unpriced,
        { ref: input, reason: disposition.reason, repairOnly },
        actor,
      );
      if (purchaseIds)
        return { mail, purchaseIds, status: "completed" as const };
      if (disposition.question === "purchase_link" && !hasOffers)
        await assertPurchaseLinkWait(tdb, {
          emailId: mail.emailId,
          checksum: input.checksum,
          disposition,
        });
      await settleMail(
        tdb,
        {
          ...settling,
          namedWait: true,
          status: "unsettled",
          detail: disposition.reason,
          offers,
          judgment: {
            ...disposition,
            waitingOn: namedWait ? await storedWaitingOn(tdb, namedWait) : null,
          },
        },
        actor,
      );
      return { mail, purchaseIds: [], status: "unsettled" as const };
    }
    await settleMail(
      tdb,
      {
        mail,
        importRunId,
        ...receiptMetadata,
        status: "completed",
        ...closedMailFields(disposition),
        ruleRevision,
      },
      actor,
    );
    return { mail, purchaseIds: [], status: "completed" as const };
  };
  // An operation id's receipt commits with the disposition it records.
  const prepared = Date.now();
  const times = { lockWaitMs: 0, lockHoldMs: 0, joined: 0 };
  let writeMs = 0;
  let callbackEnd = 0;
  const runResolve = async (tdb: Database) => {
    await checkPiWriteScope(tdb);
    const lockedActorRun = actor.runId
      ? await readActorRunRow(
          tdb,
          actor.runId,
          admissions.some(({ supporting }) => supporting) ? "update" : "share",
        )
      : undefined;
    const receipt = execution
      ? actor.runId
        ? receiptFromActorRun(lockedActorRun ?? null)
        : await resolveReceiptRun(tdb, actor, execution, true)
      : null;
    if (receipt && execution && fingerprint) {
      const recorded = await replayedResolve(
        tdb,
        receipt,
        execution.operationId,
        fingerprint,
        true,
      );
      if (recorded) return { recorded, replayed: true as const };
    }
    if (
      lockedActorRun?.purpose === "mail_import" &&
      (repairOnly || lockedActorRun.receiptRepair)
    ) {
      const repair = await loadReceiptRepairHandoff(tdb, lockedActorRun.id);
      if (
        Boolean(repair) !== repairOnly ||
        (repair &&
          (disposition.kind !== "unresolved" ||
            !matchesReceiptRepairRef(repair, input) ||
            input.checksum !== repair.candidate.checksum))
      )
        throw receiptRepairRefused(
          "This repair may leave only its current original unresolved.",
        );
    }
    const writeStart = Date.now();
    const written = await writeResolution(tdb, receipt, lockedActorRun);
    writeMs = Date.now() - writeStart;
    const recorded =
      receipt && execution && fingerprint
        ? recordedResolve.parse({
            ledgerPartyId: written.mail.ledgerPartyId,
            mailboxId: written.mail.mailboxId,
            messageId: written.mail.messageId,
            status: written.status,
            disposition: disposition.kind,
            shipmentId,
            purchaseIds: written.purchaseIds,
            runId: receipt.shortcode,
          })
        : null;
    if (recorded && receipt && execution && fingerprint)
      await insertOperation(getDb(tdb), {
        runId: receipt.id,
        operationId: execution.operationId,
        kind: MAIL_RESOLVE_OPERATION,
        inputFingerprint: fingerprint,
        state: "completed",
        result: recorded,
      });
    callbackEnd = Date.now();
    return { written, recorded, replayed: false as const };
  };
  const settled = await runResolveWithLock(
    db,
    preflightScopes,
    disposition.kind,
    ({ waitMs, holdMs, joined }) => {
      times.lockWaitMs = waitMs;
      times.lockHoldMs = holdMs;
      times.joined = Number(joined);
    },
    runResolve,
  );
  if (settled.replayed) return replayOutput(settled.recorded);
  const released = Date.now();
  const { written } = settled;
  // Disposal runs after the disposition commits; a protected original (one a
  // reviewed decision or import already uses) is kept. A disposal lost here
  // is retried by the daily catch-up (disposeUnrelatedOriginals). Overlap
  // disposal with reading current financial associations so neither blocks
  // the other.
  let disposalMs = 0;
  let associationsMs = 0;
  const [, financialAssociations] = await Promise.all([
    disposition.kind === "unrelated" && "id" in written.mail
      ? (async (original: Pick<RetainedMail, "id" | "rawChecksum">) => {
          const disposalStart = Date.now();
          await clearUnrelatedOriginal(
            db,
            {
              ledgerPartyId: written.mail.ledgerPartyId,
              mailboxId: written.mail.mailboxId,
              messageId: written.mail.messageId,
              expectedOriginal: {
                orderMailId: original.id,
                checksum: original.rawChecksum,
              },
            },
            storage,
          );
          disposalMs = Date.now() - disposalStart;
        })(written.mail)
      : Promise.resolve(),
    (async () => {
      const associationsStart = Date.now();
      const rows = await readEmailFinancialAssociations(
        db,
        parseEntityId("email", written.mail.emailId),
      );
      associationsMs = Date.now() - associationsStart;
      return rows;
    })(),
  ]);
  const finished = Date.now();
  if (actor.runId)
    memoryCheckpoint(
      "mail.resolve",
      {
        prepareMs: prepared - started,
        ...times,
        writeMs,
        // Both write and commit are included in lockHoldMs. A joined lock
        // belongs to the outer transaction, whose commit is still pending.
        ...(times.joined ? {} : { commitMs: released - callbackEnd }),
        disposalMs,
        associationsMs,
        elapsedMs: finished - started,
      },
      actor.runId,
    );
  return mailResolveOut.parse({
    mailboxId: written.mail.mailboxId,
    messageId: written.mail.messageId,
    ...(settled.recorded ? { runId: settled.recorded.runId } : {}),
    status: written.status,
    disposition: disposition.kind,
    shipmentId,
    purchaseIds: written.purchaseIds,
    preview: "preview" in written ? written.preview : undefined,
    financialAssociations,
  });
}

const LIVE_HOLDER_REFUSAL =
  "A live Mail import Run holds this Email; let it finish, or cancel it, before resolving the Email yourself.";

/**
 * A resolve off a Mail import Run, under the Email's row lock: the Email
 * still reads as `expected` said, no live Run other than the caller's
 * receipt Run holds it, and an imported or linked Email never regresses to
 * unresolved or unrelated (commit alone owns dispositions it completed).
 */
async function assertNoMemberMailDecisions(db: Database, emailId: EmailId) {
  // Each decision channel and slot keeps its newest judgment, including releases.
  const judgments = await getDb(db)
    .selectDistinctOn([decision.channel, decision.slot], {
      actorKind: decision.actorKind,
      kind: decision.kind,
    })
    .from(decision)
    .where(eq(decision.subject, `email:${emailId}`))
    .orderBy(
      decision.channel,
      decision.slot,
      desc(decision.at),
      desc(decision.id),
    );
  if (
    judgments.some(
      (row) => row.actorKind === "member" && row.kind !== "release",
    )
  )
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "A member decision protects this unresolved Email.",
    );
}

/**
 * What a completed unrelated or dismissed Email records. A dismissal keeps the
 * classification and retained original: reprocessing the Email undoes it, and
 * its outcome history keeps the reason.
 */
function closedMailFields(
  disposition:
    | { kind: "unrelated"; reason: string }
    | { kind: "dismissed_non_actionable"; category: string; reason: string },
) {
  return disposition.kind === "dismissed_non_actionable"
    ? {
        detail: `dismissed_non_actionable: ${disposition.reason}`,
        judgment: {
          kind: "unrelated" as const,
          reason: `Dismissed as non-actionable (${disposition.category}): ${disposition.reason}`,
        },
      }
    : {
        classification: "unrelated" as const,
        detail: `unrelated: ${disposition.reason}`,
      };
}

async function assertStandaloneResolvable(
  db: Database,
  input: {
    mail: RetainedMail;
    disposition: MailResolveInput["disposition"];
    expected: MailResolveInput["expected"];
    receiptRunId: RunId | null;
    automaticFinancial: boolean;
    reopenedAgentLink?: boolean;
    discovery?: true;
  },
) {
  if (input.discovery) await assertWorkflowEffect(db);
  const message = await mailboxRow(db, input.mail);
  if (!message)
    throw createAppError("EMAIL_NOT_FOUND", "The Email no longer exists.");
  if (
    input.discovery &&
    (message.runId ||
      message.status !== "pending" ||
      message.classification !== "related" ||
      message.checksum !== input.mail.rawChecksum)
  )
    throw createAppError(
      "MAIL_EVIDENCE_STALE",
      "Discovery no longer owns this pending evidence.",
    );
  await assertStandaloneMailState(db, message, input);
}

async function assertStandaloneMailState(
  db: Database,
  message: typeof emailTable.$inferSelect,
  input: {
    disposition: Pick<MailResolveInput["disposition"], "kind">;
    expected: MailResolveInput["expected"];
    receiptRunId: RunId | null;
    automaticFinancial: boolean;
    reopenedAgentLink?: boolean;
  },
) {
  const current = await readMailState(db, parseEntityId("email", message.id));
  if (
    input.expected &&
    (input.expected.status !== current.status ||
      input.expected.outcome !== current.outcome ||
      input.expected.runId !== current.runId ||
      input.expected.revision !== current.revision)
  )
    throw createAppError(
      "MAIL_EVIDENCE_STALE",
      `This Email changed since it was read: it is now ${JSON.stringify(current)}. Read it again and resolve against its current state.`,
    );
  if (input.automaticFinancial && current.status !== "completed")
    await assertNoMemberMailDecisions(db, message.id);
  if (message.runId && message.runId !== input.receiptRunId) {
    const [holder] = await getDb(db)
      .select(mailHolderColumns)
      .from(runTable)
      .where(
        and(
          eq(runTable.id, message.runId),
          eq(runTable.ledgerPartyId, message.ledgerPartyId),
        ),
      )
      .limit(1);
    if (holder?.live)
      throw createAppError(
        "MAIL_SOURCE_HELD_BY_RUN",
        `${LIVE_HOLDER_REFUSAL} It is held by ${holder.shortcode} (${holder.status}).`,
      );
  }
  if (
    (input.disposition.kind === "unresolved" ||
      input.disposition.kind === "unrelated" ||
      input.disposition.kind === "dismissed_non_actionable") &&
    message.status === "completed" &&
    (current.outcome === "imported" ||
      (current.outcome === "linked" && !input.reopenedAgentLink))
  )
    throw createAppError(
      "MAIL_EVIDENCE_STALE",
      `This Email is already ${current.outcome}; resolving it ${input.disposition.kind} would discard that. Review the Purchase it reached instead.`,
    );
}

/**
 * Link every Purchase reached by one Email commit, then publish its complete
 * outcome once. An attachment links its parent Email by the Email's checksum.
 */
export async function linkImportedMail(
  db: Database,
  input: {
    mail: RetainedMail;
    /** `purchaserPartyId`: the purchaser the commit proved and bound. */
    purchases: {
      event: MailEvent;
      purchaseId: string;
      purchaserPartyId: LedgerPartyId | null;
    }[];
    actorUserId: UserId;
    runId: RunId;
    newBooking: boolean;
    learnSender?: boolean;
    attachmentDecisions: PreparedMailAttachmentDecisions;
  },
) {
  const [mail] = await getDb(db)
    .select({
      id: orderMail.id,
      ledgerPartyId: orderMail.ledgerPartyId,
      vendorId: orderMail.vendorId,
      rawChecksum: orderMail.rawChecksum,
    })
    .from(orderMail)
    .where(
      and(
        eq(orderMail.id, input.mail.id),
        eq(orderMail.rawChecksum, input.mail.rawChecksum),
      ),
    )
    .for("update")
    .limit(1);
  if (!mail)
    throw createAppError(
      "MAIL_EVIDENCE_STALE",
      "The imported Email changed or was disposed of; read it again.",
    );
  const purchases = await lockOrderLinkTargets(db, [
    ...new Set(
      input.purchases.map((row) => parseEntityId("purchase", row.purchaseId)),
    ),
  ]);
  for (const target of input.purchases)
    await linkOrderMail(db, {
      mail: { ...input.mail, ...mail },
      purchase: purchases.find((row) => row.id === target.purchaseId)!,
      event: target.event,
      actorUserId: input.actorUserId,
      proposedBy: "import",
      purchaserPartyId: target.purchaserPartyId,
      attachmentDecisions: input.attachmentDecisions,
    });
  const purchaseById = new Map(purchases.map((row) => [row.id, row]));
  const uniqueVendors = [
    ...new Set(
      input.purchases
        .filter((target) => target.event === "confirmation")
        .flatMap((target) => {
          const matched = purchaseById.get(
            parseEntityId("purchase", target.purchaseId),
          );
          return matched ? [matched.vendorId] : [];
        }),
    ),
  ];
  if (
    input.learnSender !== false &&
    uniqueVendors.length === 1 &&
    uniqueVendors[0]
  ) {
    await learnAcceptedSender(
      db,
      input.mail.sender,
      uniqueVendors[0],
      buildActorContext(input.actorUserId, "system", { runId: input.runId }),
    );
    await publishBackgroundTasks(
      db,
      [
        {
          kind: "maintenance.purchase-discovery",
          wake: "repair",
          requestedAt: new Date().toISOString(),
        },
      ],
      { source: "sender-attribution" },
    );
  }
  await settleMail(db, {
    mail: { ...input.mail, ...mail },
    importRunId: await mailImportRun(db, input.runId),
    receiptRunId: input.runId,
    replayedImport: !input.newBooking,
    status: "completed",
    detail: "imported",
    judgment: await importedMailJudgment(
      db,
      input.purchases.map((target) =>
        parseEntityId("purchase", target.purchaseId),
      ),
    ),
  });
}

/**
 * Scoped live Gmail search for a missing original. Spam and Trash are
 * excluded; under Pi's Mail import Run matches are classified exactly as
 * discovery would, while a member's own search retains each new match as an `uncertain`
 * candidate with durable classification work, preserving an existing decided Relevance. Search never advances mailbox coverage.
 */
export async function searchMail(
  db: Database,
  rawInput: MailSearchInput,
  actor: ActorContext,
) {
  const input = mailSearchInput.parse(rawInput);
  // Before any Gmail fetch or classification spends against the Run.
  const importRunId = await mailImportRun(db, actor.runId);
  if (importRunId && (await loadReceiptRepairHandoff(db, importRunId, false)))
    throw receiptRepairRefused(
      "This Mail Run reads only its selected receipt.",
    );
  const controlled = actor.runId
    ? await controlledMailScopeForRun(db, actor.runId)
    : null;
  const openDefect = controlled ? openMailSearchDefect(input.query) : null;
  if (openDefect)
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      `This Mail import searches only its Vendor's mail: Cubby ANDs the query with the Vendor's sender scope, so the query must be self-contained (balanced parentheses, braces and quotes, no leading or trailing OR/AND, no backslash), but ${openDefect}. Search by order number, e.g. "123-4567890".`,
    );
  const database = getDb(db);
  const connected = await database
    .select({ mailboxId: account.accountId })
    .from(account)
    .where(
      and(eq(account.userId, actor.userId), eq(account.providerId, "google")),
    )
    .orderBy(asc(account.id));
  const mailboxId =
    input.mailboxId ??
    controlled?.mailboxId ??
    (connected.length === 1 ? connected[0]?.mailboxId : undefined);
  if (!mailboxId)
    return {
      status: "mailbox_required" as const,
      mailboxes: connected.map((row) => row.mailboxId),
      messages: [],
      nextPageToken: null,
    };
  if (controlled && mailboxId !== controlled.mailboxId)
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      `This Mail import searches only its selected mailbox ${controlled.mailboxId}; omit mailboxId or pass that id.`,
    );
  if (!connected.some((row) => row.mailboxId === mailboxId))
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      `Mailbox ${mailboxId} is not connected to this member. Pass a mailboxId exactly as mail_search or mail_read returned it (connected: ${connected.map((row) => row.mailboxId).join(", ") || "none"}).`,
    );
  const [party] = await memberPartyIds(db, actor.userId);
  if (!party)
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "Only a household member can search Email.",
    );
  try {
    const provider = await gmailProviderForUser(db, actor.userId, mailboxId);
    const request: Parameters<typeof provider.listMessages>[0] = {
      query: `(${input.query}) ${controlled ? `(${controlled.scopedQueries.map(({ query }) => `(${query})`).join(" OR ")}) ` : ""}-in:spam -in:trash -in:sent -in:drafts`,
      maxResults: GMAIL_PAGE_SIZE,
    };
    if (input.pageToken) request.pageToken = input.pageToken;
    const listed = await provider.listMessages(request);
    const messageIds = [
      ...new Set(listed.messages?.map((message) => message.id) ?? []),
    ];
    const ingest: Parameters<typeof ingestGmailMessages>[2] = {
      ledgerPartyId: party,
      mailboxId,
      messageIds,
    };
    // Pi uses its existing Run. Member searches atomically enqueue classification
    // with each retained original, so a funding stop has durable work to resume.
    if (actor.runId) ingest.runId = actor.runId;
    else ingest.searchActor = actor;
    const retryableMessageIds: string[] = [];
    for (const messageId of messageIds) {
      await ingestGmailMessages(db, provider, {
        ...ingest,
        messageIds: [messageId],
      });
    }
    const retained = messageIds.length
      ? await database
          .select({
            id: emailTable.shortcode,
            checksum: emailTable.checksum,
            messageId: emailTable.messageId,
            classification: emailTable.classification,
            status: emailTable.status,
            threadId: emailTable.threadId,
            sender: emailTable.sender,
            subject: emailTable.subject,
            receivedAt: emailTable.receivedAt,
            holder: mailHolderColumns,
          })
          .from(emailTable)
          .innerJoin(orderMail, retainedMailJoin)
          .leftJoin(runTable, mailHolderJoin)
          .where(
            and(
              eq(emailTable.ledgerPartyId, party),
              eq(emailTable.provider, "gmail"),
              notDeleted(emailTable),
              eq(emailTable.mailboxId, mailboxId),
              inArray(emailTable.messageId, messageIds),
            ),
          )
      : [];
    return mailSearchOut.parse({
      status: "ok",
      mailboxes: [mailboxId],
      messages: retained.map(({ holder, ...row }) => ({
        mailboxId,
        ...row,
        receivedAt: row.receivedAt?.toISOString() ?? null,
        heldBy: mailHolderOut(holder),
      })),
      retryableMessageIds,
      nextPageToken: listed.nextPageToken ?? null,
    });
  } catch (error) {
    const reconnect =
      error instanceof GmailAuthorizationError ||
      (error instanceof GmailApiError &&
        (error.status === 401 ||
          (error.status === 403 &&
            error.reason === "insufficientPermissions")));
    if (!reconnect) throw error;
    return {
      status: "gmail_reconnect_required" as const,
      mailboxes: [mailboxId],
      messages: [],
      nextPageToken: null,
    };
  }
}

async function applyLinkedMailEffects(
  tdb: Database,
  input: {
    mail: RetainedMail;
    targets: Awaited<ReturnType<typeof lockOrderLinkTargets>>;
    proofs: Map<string, Awaited<ReturnType<typeof readPurchaserProof>>>;
    disposition: Extract<MailResolveInput["disposition"], { kind: "linked" }>;
    checksum: string;
    importRunId: RunId | null;
    receiptRunId: RunId | null;
    discovery?: boolean;
    actor: ActorContext;
  },
) {
  const {
    mail,
    targets,
    proofs,
    disposition,
    checksum,
    importRunId,
    receiptRunId,
    discovery,
    actor,
  } = input;
  if (disposition.shipments?.length) {
    const message = await mailboxRow(tdb, mail);
    if (!message)
      throw createAppError(
        "EMAIL_NOT_FOUND",
        "The reviewed Email no longer exists.",
      );
    for (const packet of disposition.shipments) {
      const recorded = await recordShipmentEvidence(
        tdb,
        {
          source: {
            kind: "email",
            emailId: parseShortcodeFor("email", message.shortcode),
            checksum,
          },
          purchaseId: packet.purchaseId,
          shipments: packet.shipments,
        },
        actor,
        discovery ? "discovery" : undefined,
      );
      assertShipmentsRecorded(packet.shipments, recorded);
    }
  } else if (disposition.event === "delivered" && targets.length === 1) {
    const [onlyTarget] = targets;
    if (onlyTarget)
      await convergeResolvedDelivery(tdb, {
        mail,
        purchaseId: onlyTarget.id,
        actor,
        discovery,
      });
  }
  if (disposition.event === "cancelled") {
    await convergeResolvedCancellation(tdb, {
      mail,
      targets,
      proofs,
      checksum,
      runId: importRunId ?? receiptRunId,
      actor,
    });
  }
  if (disposition.event === "refunded") {
    const message = await mailboxRow(tdb, mail);
    if (!message)
      throw createAppError(
        "EMAIL_NOT_FOUND",
        "The reviewed Email no longer exists.",
      );
    const emailPurchaseDecision = emailLinkDecisionsReadForOrderMail(
      sql`${mail.id}::uuid`,
    );
    // The reviewed refund set explains every refunded Purchase this
    // Email/checksum links, including links from earlier resolutions.
    const refunded = await getDb(tdb)
      .selectDistinct({ purchaseId: emailPurchaseDecision.purchaseId })
      .from(emailPurchaseDecision)
      .innerJoin(
        orderMailEvent,
        eq(orderMailEvent.id, emailPurchaseDecision.eventId),
      )
      .where(
        and(
          eq(orderMailEvent.orderMailId, mail.id),
          eq(orderMailEvent.event, "refunded"),
          isNull(orderMailEvent.supersededAt),
          eq(emailPurchaseDecision.decision, "linked"),
          eq(emailPurchaseDecision.active, true),
          eq(emailPurchaseDecision.evidenceChecksum, checksum),
        ),
      );
    await reconcileMailRefundReview(
      tdb,
      {
        emailId: parseEntityId("email", message.id),
        checksum,
        purchaseIds: refunded.map((row) => row.purchaseId),
        review: disposition.settlement,
      },
      actor,
    );
  }
}

/**
 * Records a just-resolved `delivered` Email on the one open Shipment of its
 * Purchase; a Shipment that arrives later converges through
 * `convergeDeliveredOrderMail` from the Shipment side.
 */
async function convergeResolvedDelivery(
  tdb: Database,
  input: {
    mail: RetainedMail;
    purchaseId: (typeof purchase.$inferSelect)["id"];
    actor: ActorContext;
    discovery?: boolean;
  },
) {
  const message = await mailboxRow(tdb, input.mail);
  if (!message) return;
  await convergeDeliveredOrderMail(tdb, {
    purchaseIds: [input.purchaseId],
    emailId: message.id,
    actor: input.actor,
    discovery: input.discovery,
    preloadedMail: input.mail,
  });
}

/**
 * Routes a linked cancellation Email that establishes proved whole-order
 * cancellation (single Purchase, exact unambiguous order ID, sender-proven
 * Vendor, proven purchaser, whole-order scope, bound by checksum) through a
 * checksum-bound `sourceEvent: "cancelled"` observation into
 * `reconcilePurchaseOrder` (`handleOrderCancellation`).
 *
 * Partial or unproved cancellation Emails keep their link without writing
 * whole-order cancellation accounting; partial cancellations record their
 * scope on `OrderMailEvent.payload` so integrity checks do not flag them.
 */
async function convergeResolvedCancellation(
  tdb: Database,
  input: {
    mail: RetainedMail;
    targets: Awaited<ReturnType<typeof lockOrderLinkTargets>>;
    proofs: Map<string, Awaited<ReturnType<typeof readPurchaserProof>>>;
    checksum: string;
    runId: RunId | null;
    actor: ActorContext;
  },
) {
  const { mail, targets, proofs, checksum, runId, actor } = input;
  const [onlyTarget] = targets;
  if (!onlyTarget) return;
  const fullContent = readCompleteMail(mail.content);
  const keys = extractMailKeys({
    sender: mail.sender,
    subject: mail.subject,
    text: fullContent.text,
    links: fullContent.links,
  });
  const senderProof = await senderProofVendor(tdb, mail.sender);
  const purchaserProof = proofs.get(onlyTarget.id);
  const provenPurchaserPartyId =
    purchaserProof && "partyId" in purchaserProof
      ? purchaserProof.partyId
      : null;
  const evaluation = evaluateWholeOrderCancellationMailProof({
    targetCount: targets.length,
    targetOrderId: onlyTarget.orderId,
    targetVendorId: onlyTarget.vendorId,
    targetAccountPartyId: onlyTarget.accountPartyId,
    orderKeys: keys.orderKeys,
    provenVendorId: senderProof?.vendor.id ?? null,
    provenPurchaserPartyId,
    subject: mail.subject,
    text: fullContent.text,
    truncated: fullContent.truncated,
  });
  if (!evaluation.proved) {
    if (evaluation.scope === "partial") {
      const sourceKeys = await Promise.all(
        targets.map((target) =>
          sha256Hex(
            JSON.stringify({
              purchaseId: target.id,
              event: "cancelled",
              checksum: mail.rawChecksum,
            }),
          ),
        ),
      );
      await getDb(tdb)
        .update(orderMailEvent)
        .set({
          payload: sql`coalesce(${orderMailEvent.payload}, '{}'::jsonb) || ${JSON.stringify({ cancellationScope: "partial" })}::jsonb`,
        })
        .where(
          and(
            eq(orderMailEvent.orderMailId, mail.id),
            inArray(orderMailEvent.sourceKey, sourceKeys),
          ),
        );
    }
    return;
  }
  const [observation] = await appendOrderEvidence(tdb, [
    {
      emailId: mail.emailId,
      orderKey: onlyTarget.orderId!,
      input: {
        ledgerPartyId: evaluation.purchaserPartyId,
        vendorId: onlyTarget.vendorId,
        vendorAccountId: null,
        runId,
        source: {
          kind: "mail_message",
          externalKey: `gmail:${mail.mailboxId}:${mail.messageId}`,
          checksum,
        },
        extraction: {
          status: "ready",
          candidate: {
            orderId: onlyTarget.orderId!,
            orderedAt: null,
            merchant: senderProof?.vendor.name ?? null,
            currency: "USD",
            printedGrandTotal: null,
            lines: [],
            payments: [],
            sourceEvent: "cancelled",
          },
        },
        primaryDocumentImageId: null,
        screenshotImageId: null,
      },
    },
  ]);
  if (!observation) return;
  await reconcilePurchaseOrder(
    tdb,
    { kind: "order", observationId: observation.id },
    { actor },
  );
}
