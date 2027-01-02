import { systemActor } from "@cubby/schemas/context";
import { emailEvidenceKind } from "@cubby/schemas/email-decision-review";
import {
  emailLinkEvidenceKind,
  emailStructuredSignals,
} from "@cubby/schemas/email-fields";
import { MAIL_IMPORT_GAP_EXECUTOR } from "@cubby/schemas/email-fields";
import { entitySchema } from "@cubby/schemas/entity";
import { financialTransactionStatus } from "@cubby/schemas/financial-transaction";
/**
 * Mail import admission: classified Emails become one Pi Run's targets. The
 * Run freezes each Email's checksum and owns it through `Email.runId`,
 * so discovery replay and a member's import of the same Email converge on one
 * owner. Interpretation (Vendor, orders, Products) happens later, through the
 * public tools (ADR 0010).
 */
import {
  type EmailId,
  type LedgerPartyId,
  emailId,
  userId,
  parseEntityId,
  runEntityId,
  type RunId,
  type ShopOrderId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import {
  coordinatorModelFor,
  importRunAgentIdentity,
} from "@cubby/schemas/import-run-agent";
import {
  mailboxDiscoveryInput,
  MAILBOX_RESEARCH_VERSION,
} from "@cubby/schemas/mailbox-research";
import { agentFailureCode } from "@cubby/schemas/purchase-agent-services";
import {
  runTargetOutcomeReceipt,
  runPurpose,
  runStatus,
  mailResearchRunInput,
  MAIL_IMPORT_SKILL_REVISION,
  type MailResearchSelection,
} from "@cubby/schemas/run-fields";
import {
  ENDED_RUN_STATUSES,
  runStatusEnded,
} from "@cubby/schemas/run-work-progress";
import { shipmentTrackingComparisonKey } from "@cubby/schemas/shipment-fields";
import { feedbackAuthority } from "@cubby/schemas/suggestion";
import { QUIET_HOURS_END } from "@cubby/schemas/values/client-constants";
import { sha256Hex, sha256Uuid } from "@cubby/schemas/values/sha256";
import {
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  gt,
  gte,
  lt,
  lte,
  inArray,
  isNotNull,
  isNull,
  ne,
  notInArray,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { z } from "zod";

import { emailReviewsForEmailSql } from "~/domains/email/server/repo/email-decision-sql";
import { readEmailAcceptedSourceOrders } from "~/domains/email/server/repo/email-purchase-associations";
import { emailLinkedPurchaseEvidenceSql } from "~/domains/email/server/repo/email-purchase-links";
import {
  hydrateRetainedMailRow,
  hydrateRetainedMailRows,
  matchesPreloadedMail,
  readRetainedMail,
  readRetainedMailRows,
  type RetainedMail,
  type RetainedMailRow,
} from "~/domains/mail/server/repo/retained-mail";
import {
  CONTROLLED_MAIL_SOURCE_STATUSES,
  controlledVendorIds,
  provenControlledVendor,
  readControlledSellers,
} from "~/domains/purchase-import/server/repo/controlled-mail-import";
import { retainedEmailImportContentCondition } from "~/domains/purchase-import/server/repo/email-content";
import { withEmailEvidenceWrite } from "~/domains/purchase-import/server/repo/email-evidence-write-scope";
import {
  emailHasProtectingIntentSql,
  readEmailProtectingIntent,
} from "~/domains/purchase-import/server/repo/email-review-intent";
import { recordEmailRetrievalFailure } from "~/domains/purchase-import/server/repo/gmail/observations";
import { listMemberMailboxes } from "~/domains/purchase-import/server/repo/gmail/targets";
import {
  mailImportEnabled,
  readMailImportSettings,
} from "~/domains/purchase-import/server/repo/mail-import-settings";
import {
  CLASSIFICATION_RUN_PURPOSES,
  countImportAttempt,
  importAttemptsExhausted,
  importAttemptsExhaustedSql,
  transferMailRunSources,
  mailSourceTransferReceipt,
  mailHolderColumns,
  MAIL_SOURCE_TRANSFER_OPERATION,
  orderKeyAdmissionGroups,
} from "~/domains/purchase-import/server/repo/mail-run-membership";
import {
  assertMailSourceIdentityReady,
  HISTORICAL_MAIL_SOURCE_IDENTITY_VERSION,
  mailSourceIdentityBlocked,
} from "~/domains/purchase-import/server/repo/mail-source-identity";
import { learnAcceptedSenders } from "~/domains/purchase-import/server/repo/sender-attribution";
import {
  acceptedOrdersBoundTo,
  acceptedOrdersBoundToSql,
} from "~/domains/purchase-money/server/repo/accepted-order-read";
import { purchaseOwnerMatchesPartySql } from "~/domains/purchase-money/server/repo/fulfillment-owner-sql";
import {
  normalizeOrderKey,
  vendorOrderIdsSql,
} from "~/domains/purchase-money/server/repo/order-identity";
import {
  matchingOrderIdSql,
  normalizedOrderIdSql,
} from "~/domains/purchase-money/server/repo/order-identity-sql";
import { readKeyedOrderTargets } from "~/domains/purchase-money/server/repo/order-purchase-review";
import { readSenderAttributions } from "~/domains/purchase-money/server/repo/sender-attribution-read";
import {
  actorSnapshot,
  assertRunParent,
} from "~/domains/run/server/repo/ensure-run";
import { scheduleCoordinatorExecution } from "~/domains/run/server/repo/run-control";
import { insertOperation } from "~/domains/run/server/repo/run-operation";
import { shipmentTrackingComparisonKeySql } from "~/domains/shipment/server/repo/shipment-identity-sql";
import { mapConcurrently } from "~/lib/concurrency-limiter";
import {
  admissionClockOffset,
  householdDateTime,
  householdDaysAgo,
  householdLocalDate,
} from "~/lib/household-date";
import { settleAll } from "~/lib/settle-all";
import { broadcastSender, senderAddress } from "~/lib/vendor/domains";
import type { Database, DrizzleTransaction } from "~/server/db";
import { user } from "~/server/db/auth.schema";
import {
  boundTransaction,
  getDb,
  databaseForTransaction,
  isTransaction,
  unwrapDb,
  withTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { textArrayParam, uuidArrayParam } from "~/server/db/helpers/query";
import { requestedRows } from "~/server/db/helpers/requested";
import { senderAddressSql } from "~/server/db/helpers/sender-address";
import {
  ledgerParty,
  purchase,
  vendor,
  vendorAccount,
  email as emailTable,
  orderMail,
  run,
  runOperation,
} from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { createAppError } from "~/server/errors/app-error";
import { findPgError } from "~/server/errors/db-errors";
import { recordChange } from "~/server/generic/changes/repo/change";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { createLogger } from "~/server/observability/log";
import { wakePurchaseDiscovery } from "~/server/worker/background-jobs";

const log = createLogger("mail-import-run");

type PassDeadline = { deadline: number | Date };
type PassPageTransaction = <T>(
  work: (tx: Database) => Promise<T>,
) => Promise<T>;

class PassPageBudgetError extends Error {
  constructor() {
    super("Pass page time budget exhausted");
    this.name = "PassPageBudgetError";
  }
}

const passDeadlineMs = ({ deadline }: PassDeadline): number =>
  deadline instanceof Date ? deadline.getTime() : deadline;

function passPageTimeLeft(claim?: PassDeadline): boolean {
  return !claim || Date.now() < passDeadlineMs(claim);
}

function checkPassPageTime(claim?: PassDeadline): void {
  if (!passPageTimeLeft(claim)) throw new PassPageBudgetError();
}

async function limitPassPageTransaction(
  tx: Database,
  statementTimeoutMs: number,
  transactionTimeoutMs?: number,
): Promise<void> {
  const transactionTimeout =
    transactionTimeoutMs === undefined
      ? sql``
      : sql`, set_config('transaction_timeout', ${String(transactionTimeoutMs)}, true)`;
  await getDb(tx).execute(
    sql`SELECT set_config('statement_timeout', ${String(statementTimeoutMs)}, true)${transactionTimeout}`,
  );
}

function withPassPageTransaction<T>(
  db: Database,
  work: (tx: Database) => Promise<T>,
  claim: PassDeadline | undefined,
  statementTimeoutMs: number,
  transactionTimeoutMs?: number,
): Promise<T> {
  checkPassPageTime(claim);
  return withTransaction(db, async (tx) => {
    const txDb = databaseForTransaction(tx);
    await limitPassPageTransaction(
      txDb,
      statementTimeoutMs,
      boundTransaction(db) ? undefined : transactionTimeoutMs,
    );
    return work(txDb);
  });
}

function rethrowPassPageControl(error: unknown): void {
  if (error instanceof PassPageBudgetError) throw error;
}

const MAIL_IMPORT_SOURCE_CAP = 50;

import { mailReadContent } from "./gmail/read-content";
import { releaseNonPendingMailAttempts } from "./mail-attempts";
import {
  needsAmazonOrderKeyRefresh,
  readEmailMailKeys,
  readEmailMailKeysForMails,
} from "./mail-rule-evidence";
import { readStandingPurchaserRecheck } from "./purchaser-evidence";
import { authorizeReceiptRepairSource } from "./receipt-repair-handoff";

/** A member's own stop (`controlRun` cancel or abort), not a Run failure. */
const MEMBER_STOP_FAILURE_CODES = ["user_cancelled", "dispatch_aborted"];

/** Statuses an ended holder can leave an Email in without settling it. */
const HELD_UNSETTLED_STATUSES: (typeof emailTable.$inferSelect.status)[] = [
  "unsettled",
  "pending",
];

/**
 * An Email its ended holder left unsettled. A held Email reading `pending`
 * counts only when that holder's newest outcome for its current checksum is
 * unresolved; a paused or outcome-free holder keeps its pending Emails.
 */
const heldUnsettledSql = () =>
  sql<boolean>`(${emailTable.status} = ${"unsettled"} OR (${emailTable.status} = ${"pending"} AND EXISTS (${newestUnresolvedOutcome})))`;

/** The Email fields admission decides from; the row lock covers the whole row. */
const lockedMailSourceFields = {
  id: emailTable.id,
  mailboxId: emailTable.mailboxId,
  messageId: emailTable.messageId,
  orderMailId: emailTable.orderMailId,
  checksum: emailTable.checksum,
  status: emailTable.status,
  runId: emailTable.runId,
  importAttempts: emailTable.importAttempts,
  shortcode: emailTable.shortcode,
};
type LockedMailSource = {
  [
    K in keyof typeof lockedMailSourceFields
  ]: (typeof emailTable.$inferSelect)[K];
};

/**
 * A controlled child skips Emails outside its parent's statuses; an excluded,
 * deleted or changed Email is refused.
 */
function skipsSource(
  message: LockedMailSource | undefined,
  source: Pick<RetainedMailRow, "id" | "rawChecksum">,
  controlledParentRunId: RunId | undefined,
) {
  if (!message) return false;
  if (
    controlledParentRunId &&
    !CONTROLLED_MAIL_SOURCE_STATUSES.some((status) => status === message.status)
  )
    return true;
  if (["excluded", "deleted"].includes(message.status))
    throw new Error(
      "Mail source was excluded or deleted from the connected mailbox.",
    );
  if (
    message.orderMailId !== source.id ||
    message.checksum !== source.rawChecksum
  )
    throw new Error("Mail import ledger differs from its retained original.");
  return false;
}

/**
 * An ended Mail import holder that left this Email unsettled works on it no
 * more; a member selecting the Email admits it afresh instead of being handed
 * the ended Run back.
 */
async function endedHolderLeftUnsettled(
  tx: MailSourceReader,
  owner: NonNullable<Awaited<ReturnType<typeof readMailSourceHolderRun>>>,
  message: LockedMailSource | undefined,
) {
  if (
    !message ||
    owner.purpose !== "mail_import" ||
    owner.live ||
    !runStatusEnded(owner.status) ||
    !readmissibleHeldStatus(message.status, false)
  )
    return false;
  // An undo leaves an Email unsettled after its holder's last outcome.
  const [held] = await unwrapDb(tx)
    .select({ id: emailTable.id })
    .from(emailTable)
    .innerJoin(run, eq(run.id, emailTable.runId))
    .where(
      and(
        eq(emailTable.id, message.id),
        eq(run.id, owner.id),
        heldUnsettledSql(),
      ),
    )
    .limit(1);
  return Boolean(held);
}

/** Admission reads a holder under its locks; a report reads it without any. */
type MailSourceReader = Database | DrizzleTransaction;

/** Changed bytes reopen a pending Email; unchanged ones need it still held unsettled. */
const readmissibleHeldStatus = (
  status: typeof emailTable.$inferSelect.status | undefined,
  sourceChanged: boolean,
) =>
  sourceChanged
    ? status === "pending"
    : status !== undefined && HELD_UNSETTLED_STATUSES.includes(status);

type MailImportAdmission = {
  ledgerPartyId: string;
  userId: string;
  /** Acquisition may constrain a mailbox; each Email keeps its own. */
  mailboxId?: string;
  /** Retained OrderMail UUIDs, not Gmail message ids. */
  messageIds: readonly string[];
  expectedChecksums?: readonly { orderMailId: string; checksum: string }[];
  parentRunId?: RunId;
  automatic?: boolean;
  /** The parent runs on a member's request, which a Run this starts inherits. */
  memberRequested?: boolean;
  /** A manual repair delegates precisely one retained original, for one order. */
  receiptRepair?: z.output<typeof mailResearchRunInput>["receiptRepair"];
  /** A newly verified identity can revisit an untouched automatic unresolved outcome once. */
  senderRecheck?: {
    sender: string;
    vendorId: string;
    purchase?: PurchaseRecheck;
  };
  /** A retained original changed after an automatic unresolved outcome. */
  sourceRecheck?: true;
  /** The evidence that can settle an unresolved outcome's wait. */
  waitRecheck?: {
    outcomeId: string;
    settledAt: Date;
    evidence: string;
    orderKey?: string;
    preexistingOrder?: true;
    /** Each grouped original must still have its own verified exact wait. */
    group?: {
      outcomes: ReadonlyMap<string, string>;
      settledAt: string;
    };
  };
  /** An agent-routed gap was recorded under an older importer revision. */
  capabilityRecheck?: true;
  /** Why automatic admission picked this source set; persisted only on `runInput`. */
  selection?: MailResearchSelection;
};

function resolveMailSelection(
  input: MailImportAdmission,
  memberSelected: boolean,
): MailResearchSelection | undefined {
  if (memberSelected || input.receiptRepair) return undefined;
  if (input.selection) return input.selection;
  const isRecheck = Boolean(
    input.sourceRecheck ||
    input.waitRecheck ||
    input.capabilityRecheck ||
    input.senderRecheck?.purchase,
  );
  const isConfirmedSender = Boolean(
    input.senderRecheck && !input.senderRecheck.purchase,
  );
  if (isRecheck && !isConfirmedSender) return "recheck";
  if (isConfirmedSender && !isRecheck) return "confirmed_sender";
  return undefined;
}

type PurchaseRecheck = {
  purchaseId: string;
  orderId: string;
  evidenceFingerprint: string;
};

/** Accepted source revisions, rather than Purchase edits or clock time, reopen a gap. */
async function importedPurchaseRechecks(
  db: Database,
  partyId: LedgerPartyId,
  requested:
    | { purchaseId: string }
    | { orderIds: readonly string[]; vendorIds: readonly string[] },
  options?: {
    /**
     * Also require the Purchase's effective owner (`purchaserOverrideId`, else
     * `vendorAccount.ledgerPartyId`) to match `partyId`, matching `ownAccount`
     * in `readKeyedOrderTargets` / `verifyLockedSenderRecheck`. Used by the
     * read-only bucket resolver without altering importer candidate selection.
     */
    requireEffectiveOwner?: boolean;
  },
) {
  if (
    "orderIds" in requested &&
    (!requested.orderIds.length || !requested.vendorIds.length)
  )
    return [];
  const client = getDb(db);
  const requestedPurchases = client
    .select({ id: purchase.id })
    .from(purchase)
    .innerJoin(vendor, eq(vendor.id, purchase.vendorId))
    .where(
      and(
        notDeleted(purchase),
        notDeleted(vendor),
        "purchaseId" in requested
          ? eq(purchase.shortcode, requested.purchaseId)
          : and(
              vendorOrderIdsSql(purchase.orderId, requested.orderIds),
              inArray(vendor.shortcode, [...requested.vendorIds]),
            ),
      ),
    );
  const sources = acceptedOrdersBoundTo(
    (id) => sql`${id} IN (${requestedPurchases})`,
  );
  const rows = await client
    .select({
      purchaseId: purchase.shortcode,
      orderId: purchase.orderId,
      vendorId: vendor.shortcode,
      vendorUuid: vendor.id,
      sourceId: sources.id,
      checksum: sources.checksum,
      outputFingerprint: sources.contentFingerprint,
      evidenceAt: sources.createdAt,
    })
    .from(sources)
    .innerJoin(purchase, eq(purchase.id, sources.purchaseId))
    .innerJoin(vendor, eq(vendor.id, purchase.vendorId))
    .innerJoin(
      vendorAccount,
      and(
        eq(vendorAccount.id, purchase.vendorAccountId),
        eq(vendorAccount.vendorId, purchase.vendorId),
      ),
    )
    .where(
      and(
        eq(vendorAccount.ledgerPartyId, partyId),
        options?.requireEffectiveOwner
          ? purchaseOwnerMatchesPartySql({
              purchaserOverrideId: purchase.purchaserOverrideId,
              accountPartyId: vendorAccount.ledgerPartyId,
              partyId: sql`${partyId}::uuid`,
              mode: "requireKnownOwner",
            })
          : undefined,
        isNotNull(purchase.orderId),
        notDeleted(purchase),
        notDeleted(vendor),
        notDeleted(vendorAccount),
      ),
    )
    .orderBy(asc(sources.id));
  const groups = new Map<string, typeof rows>();
  for (const row of rows)
    groups.set(row.purchaseId, [...(groups.get(row.purchaseId) ?? []), row]);
  return Promise.all(
    [...groups.values()].map(async (sources) => {
      const first = sources[0];
      if (!first?.orderId) return null;
      return {
        purchaseId: first.purchaseId,
        orderId: first.orderId,
        vendorId: first.vendorId,
        vendorUuid: first.vendorUuid,
        evidenceAt: new Date(
          Math.max(...sources.map((source) => source.evidenceAt.getTime())),
        ).toISOString(),
        evidenceFingerprint: await sha256Hex(
          JSON.stringify(
            sources.map(({ sourceId, checksum, outputFingerprint }) => ({
              sourceId,
              checksum,
              outputFingerprint,
            })),
          ),
        ),
      };
    }),
  ).then((values) => values.filter((value) => value !== null));
}

async function lockMailSources(
  tx: DrizzleTransaction,
  input: MailImportAdmission,
  partyId: NonNullable<typeof run.$inferSelect.ledgerPartyId>,
): Promise<RetainedMailRow[]> {
  const sources = await readRetainedMailRows(
    tx,
    {
      ledgerPartyIds: [partyId],
      mailboxId: input.mailboxId,
      orderMailIds: input.messageIds,
    },
    "update",
  );
  if (sources.length !== input.messageIds.length)
    throw new Error("Mail source was not found for this member and mailbox.");
  for (const expected of input.expectedChecksums ?? [])
    if (
      sources.find((source) => source.id === expected.orderMailId)
        ?.rawChecksum !== expected.checksum
    )
      throw new Error(
        "Mail source evidence changed; refresh before importing.",
      );
  for (const source of sources) await assertMailSourceIdentityReady(tx, source);
  return sources;
}

const senderRecheckRevision = (identity: {
  sender: string;
  vendorId: string;
  purchase?: PurchaseRecheck;
}) =>
  sha256Hex(
    JSON.stringify(
      identity.purchase
        ? [identity.sender, identity.vendorId, identity.purchase]
        : [identity.sender, identity.vendorId],
    ),
  );

/**
 * A member cancelled the holder. Only the member's retry or restart, or
 * evidence that appeared after the cancel (changed bytes, accepted order
 * evidence newer than its end), readmits its Emails; a sender mapping that
 * already existed is not new.
 */
const memberStoppedHolder = sql`coalesce(${run.failureCode}, '') IN (${sql.join(
  MEMBER_STOP_FAILURE_CODES.map((code) => sql`${code}`),
  sql`, `,
)})`;

/** A page passes its per-row instant as SQL; admission passes a Date. */
const evidenceInstant = (at: Date | SQL) =>
  at instanceof Date ? sql`${at.toISOString()}::timestamp` : at;

/**
 * Sender and importer rechecks read the holder's attempt, not the newest one,
 * so a later judgment also counts when an agent recorded it for a member, when
 * a member's edit elsewhere made Cubby reopen the question, or when another
 * Run settled the Email. Only a purchaser answer leaves the gap open. A
 * reopened question leaves `Email.updatedAt` alone, so that cannot stand in for
 * this check. A Decision at the same instant counts, as it does in reconcile.
 */
const noJudgmentSince = (since: SQL, laterOutcome: SQL) => sql`NOT EXISTS (
  SELECT 1 FROM "Decision" d
  WHERE d.subject = 'email:' || ${emailTable.id}::text
    AND d.slot <> ${"purchaser"}
    AND (d."actorKind" <> ${"system"} OR d.slot LIKE 'outcome:%')
    AND d.at >= ${since})
  AND NOT EXISTS (
  SELECT 1 FROM "RunOperation" later
  WHERE later.kind = 'target_outcome' AND later.state = ${sqlEnumConstant(runStatus, runStatus.enum.completed)}
    AND later."targetEntityKind" = ${sqlEnumConstant(entitySchema, entitySchema.enum.email)}
    AND later."targetEntityId" = ${emailTable.id}
    AND ${laterOutcome})`;

/**
 * The holder recorded no outcome, so every judgment since it started stands:
 * another Run can settle the Email before the holder fails.
 */
const noJudgmentSinceHolderStarted = noJudgmentSince(
  sql`${run.startedAt}`,
  sql`later."completedAt" >= ${run.startedAt}`,
);

const outcomeFreeAttempt = (
  sourceChanged: boolean,
  newEvidenceAt?: Date | SQL,
) =>
  sql`(${run.endedAt} IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM "RunOperation" outcome
    WHERE outcome."runId" = ${run.id} AND outcome.kind = ${"target_outcome"}
      AND outcome."targetEntityId" = ${emailTable.id})
  AND EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(${run.input}->'sources', '[]'::jsonb)) frozen
    WHERE frozen->>'orderMailId' = ${emailTable.orderMailId}::text
      AND frozen->>'checksum' ${sourceChanged ? sql`<>` : sql`=`} ${emailTable.checksum})
  AND ${sourceChanged ? sql`true` : noJudgmentSinceHolderStarted}
  AND ${newEvidenceAt ? sql`${run.endedAt} < ${evidenceInstant(newEvidenceAt)}` : sql`true`})`;

/**
 * A re-fetch also moves `Email.updatedAt`, so a wait stays touched only by a
 * member's later decision. Their purchaser answer is what a wait wakes for, and
 * a decision at the same instant is the reading's own.
 */
const noLaterMemberDecision = sql`NOT EXISTS (
  SELECT 1 FROM "Decision" d
  WHERE d.subject = 'email:' || ${emailTable.id}::text
    AND d."actorKind" = ${"member"} AND d.slot <> ${"purchaser"}
    AND d.at > outcome."completedAt")`;

const noJudgmentSinceOutcome = noJudgmentSince(
  sql`outcome."completedAt"`,
  sql`(later."completedAt", later.id) > (outcome."completedAt", outcome.id)`,
);

const unresolvedOutcome = (
  sourceChanged: boolean,
  newEvidenceAt?: Date | SQL,
  wait = false,
) =>
  sql`EXISTS (
  SELECT 1 FROM "RunOperation" outcome
  WHERE outcome."runId" = ${run.id}
    AND outcome.kind = 'target_outcome' AND outcome.state = ${sqlEnumConstant(runStatus, runStatus.enum.completed)}
    AND outcome."targetEntityKind" = ${"email"}
    AND outcome."targetEntityId" = ${emailTable.id}
    AND outcome.result->${runTargetOutcomeReceipt.keyof().enum.target}::text->>'state' = ${"unresolved"}
    AND ${
      sourceChanged
        ? sql`outcome.result->${runTargetOutcomeReceipt.keyof().enum.target}::text->>'targetFingerprint' <> ${emailTable.checksum}
      AND EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(${run.input}->'sources', '[]'::jsonb)) frozen
        WHERE frozen->>'orderMailId' = ${emailTable.orderMailId}::text
        AND frozen->>'checksum' = outcome.result->${runTargetOutcomeReceipt.keyof().enum.target}::text->>'targetFingerprint')`
        : sql`outcome.result->${runTargetOutcomeReceipt.keyof().enum.target}::text->>'targetFingerprint' = ${emailTable.checksum}
        AND ${wait ? sql`(outcome."completedAt" >= ${emailTable.updatedAt} OR ${noLaterMemberDecision})` : noJudgmentSinceOutcome}`
    }
    AND NOT EXISTS (SELECT 1 FROM "RunOperation" newer
      WHERE newer."runId" = outcome."runId" AND newer.kind = 'target_outcome'
        AND newer."targetEntityId" = ${emailTable.id}
        AND (newer."completedAt", newer.id) > (outcome."completedAt", outcome.id))
    AND ${newEvidenceAt ? sql`outcome."completedAt" < ${evidenceInstant(newEvidenceAt)}` : sql`true`}
)`;

/**
 * The holder Run left this Email unsettled: an automatic unresolved outcome,
 * or (a Run that failed or stopped after claiming it) no outcome at all, with
 * the holder's frozen roster binding the attempted checksum and its end as the
 * attempt instant. A later member edit/review, changed bytes, or newer outcome
 * prevents reopening.
 * Raw SQL instants use UTC ISO text, never pg's host-local Date encoding.
 */
const untouchedAutomaticUnresolved = (
  sourceChanged = false,
  newEvidenceAt?: Date | SQL,
  /** Evidence recovery's page defers the member-stop check to admission. */
  memberStop = true,
  wait = false,
) => sql`(${unresolvedOutcome(sourceChanged, newEvidenceAt, wait)} OR ${outcomeFreeAttempt(sourceChanged, newEvidenceAt)}) AND ${
  memberStop
    ? sql`(NOT ${memberStoppedHolder} OR ${
        sourceChanged
          ? sql`true`
          : newEvidenceAt
            ? sql`${run.endedAt} < ${evidenceInstant(newEvidenceAt)}`
            : sql`false`
      })`
    : sql`true`
} AND NOT EXISTS (
  SELECT 1 FROM ${emailReviewsForEmailSql(sql`${emailTable.id}`)} reviewed
  WHERE reviewed.family = ${emailEvidenceKind.enum.mail_import_outcome}
    AND reviewed."emailId" = ${emailTable.id} AND reviewed.authority = ${feedbackAuthority.enum.member}
) AND NOT ${emailHasProtectingIntentSql(sql`${emailTable.id}`, sql`${emailTable.orderMailId}`)}`;

/**
 * Shared final holder eligibility checked by `partitionOwnership` before
 * admitting any automatic recheck (`capabilityRecheck`, `waitRecheck`,
 * `senderRecheck`, `sourceRecheck`) on an Email held by an ended/retired
 * `mail_import` Run.
 */
const recheckHolderEligibleSql = (options: {
  revision: SQL;
  sourceChanged: boolean;
  newEvidenceAt?: Date | SQL;
  waitOutcome: boolean;
  /** The same check resolved beforehand, for reads over many Emails. */
  unattempted?: SQL;
}) =>
  and(
    untouchedAutomaticUnresolved(
      options.sourceChanged,
      options.newEvidenceAt,
      true,
      options.waitOutcome,
    ),
    options.sourceChanged ? undefined : heldUnsettledSql(),
    options.unattempted ?? unattemptedSenderMapping(options.revision),
  );

/**
 * Shared revision hash for `waitRecheck` (exact-order waits and waiting-on /
 * purchaser waits). Used by `admissionRevision` and bucket verification.
 */
const waitRecheckRevision = (
  wait: Pick<
    NonNullable<MailImportAdmission["waitRecheck"]>,
    "outcomeId" | "evidence" | "orderKey"
  >,
) =>
  sha256Hex(
    JSON.stringify(
      wait.orderKey
        ? ["order-wait", wait.orderKey, wait.evidence]
        : ["waiting-on", wait.outcomeId, wait.evidence],
    ),
  );

/**
 * Frozen inputs retain attempted source/revision pairs even after ownership
 * moves or a release clears the Run's replay key.
 */
// includes-deleted: disposed Run inputs still prove that this source/mapping was attempted.
const unattemptedSenderMapping = (revision: SQL) => sql`NOT EXISTS (
 SELECT 1 FROM "Run" attempted, jsonb_array_elements(coalesce(attempted.input->'sources', '[]'::jsonb)) source
 WHERE attempted."ledgerPartyId" = ${emailTable.ledgerPartyId}
 AND attempted.input->>'evidenceRevision' = ${revision}
 AND source->>'orderMailId' = ${emailTable.orderMailId}::text
 AND source->>'checksum' = ${emailTable.checksum}
)`;

/**
 * A prior Run assignment and whether it still holds the Email. A deleted
 * Run or one of another member cannot hold it.
 */
async function readMailSourceHolderRun(
  tx: MailSourceReader,
  partyId: NonNullable<typeof run.$inferSelect.ledgerPartyId>,
  message: LockedMailSource | undefined,
) {
  if (!message?.runId) return undefined;
  const [owner] = await unwrapDb(tx)
    .select({ ...getTableColumns(run), live: mailHolderColumns.live })
    .from(run)
    .where(
      and(
        eq(run.id, runEntityId.parse(message.runId)),
        or(
          eq(run.ledgerPartyId, partyId),
          and(
            eq(run.purpose, "mail_import"),
            sql`${run.input} ? 'receiptRepair'`,
            sql`${run.input}->'sources' @> jsonb_build_array(jsonb_build_object('orderMailId', ${message.orderMailId}::text))`,
          ),
        ),
        notDeleted(run),
      ),
    )
    .limit(1);
  return owner;
}

/**
 * Automatic admission respects a previous assignment to bound repeated work
 * at the same evidence revision, even after the Run stops holding the Email.
 */
type MailSourceHolder =
  | { class: "unowned" }
  | { class: "ended_unsettled" | "held"; owner: typeof run.$inferSelect };

async function classifyMailSourceHolder(
  tx: MailSourceReader,
  owner: Awaited<ReturnType<typeof readMailSourceHolderRun>>,
  message: LockedMailSource | undefined,
): Promise<MailSourceHolder> {
  if (
    !owner ||
    owner.retiredAt ||
    CLASSIFICATION_RUN_PURPOSES.includes(owner.purpose) ||
    (!owner.live && owner.purpose !== "mail_import")
  )
    return { class: "unowned" };
  return {
    class: (await endedHolderLeftUnsettled(tx, owner, message))
      ? "ended_unsettled"
      : "held",
    owner,
  };
}

/** What a member's own import found holding one retained Email. */
export type StandaloneMailSourceFence = {
  emailId: string;
  orderMailId: string;
  checksum: string;
  /** Null for the whole `unowned` class, whatever the Email's Run stamp. */
  holder: {
    runId: RunId;
    ownerStatus: typeof run.$inferSelect.status;
    sourceStatus: typeof emailTable.$inferSelect.status;
  } | null;
};

/**
 * A member's own import of retained Email locks each Email's holder Run, then
 * the Email, and refuses one a Run still holds. An unchanged Email a finished
 * Mail import settled passes without a holder. An Email an ended Mail import
 * of the same member left unresolved is reported for takeover, unless a
 * member decision protects it. The caller holds the household write gate and
 * its own Run's lock; the locks taken here last for its transaction.
 */
export async function fenceStandaloneMailSources(
  db: Database,
  input: {
    /** The importing Run, which holds nothing against itself. */
    importRunId: RunId;
    ledgerPartyId: LedgerPartyId;
    actorUserId: string;
    mails: readonly Pick<RetainedMail, "id" | "emailId" | "rawChecksum">[];
  },
): Promise<StandaloneMailSourceFence[]> {
  const mails = [
    ...new Map(input.mails.map((mail) => [mail.id, mail])).values(),
  ];
  if (!mails.length) return [];
  const stale = () =>
    createAppError(
      "MAIL_EVIDENCE_STALE",
      "Email ownership changed while importing; read it again and retry.",
    );
  return withTransaction(db, async (tx) => {
    const ids = mails.map((mail) => emailId.parse(mail.emailId));
    const seen = await tx
      .select({ id: emailTable.id, runId: emailTable.runId })
      .from(emailTable)
      .where(inArray(emailTable.id, ids));
    const holderIds = [
      ...new Set(seen.flatMap((row) => (row.runId ? [row.runId] : []))),
    ];
    // Settlement and Gmail publication lock a holder Run before its Email.
    if (holderIds.length)
      await tx
        .select({ id: run.id })
        .from(run)
        .where(inArray(run.id, holderIds))
        .orderBy(asc(run.id))
        .for("no key update");
    const locked: LockedMailSource[] = await tx
      .select(lockedMailSourceFields)
      .from(emailTable)
      .where(
        and(
          inArray(emailTable.id, ids),
          eq(emailTable.ledgerPartyId, input.ledgerPartyId),
        ),
      )
      .orderBy(asc(emailTable.id))
      .for("update");
    const fences: StandaloneMailSourceFence[] = [];
    for (const mail of mails) {
      const message = locked.find((row) => row.id === mail.emailId);
      if (
        !message ||
        message.orderMailId !== mail.id ||
        message.runId !==
          (seen.find((row) => row.id === message.id)?.runId ?? null)
      )
        throw stale();
      const owner = await readMailSourceHolderRun(
        tx,
        input.ledgerPartyId,
        message,
      );
      if (
        !owner ||
        owner.retiredAt ||
        CLASSIFICATION_RUN_PURPOSES.includes(owner.purpose) ||
        owner.id === input.importRunId ||
        (!owner.live &&
          (owner.purpose === "mail_import" ||
            owner.actorUserId === input.actorUserId) &&
          message.status === "completed" &&
          message.checksum === mail.rawChecksum)
      ) {
        fences.push({
          emailId: message.id,
          orderMailId: mail.id,
          checksum: message.checksum,
          holder: null,
        });
        continue;
      }
      if (owner.live)
        throw createAppError(
          "MAIL_SOURCE_HELD_BY_RUN",
          `Run ${owner.shortcode} (${owner.status}) holds ${message.shortcode}; it stays with that Run until that Run settles it or a member resumes, retries or stops it. Retrying this import does not change that.`,
        );
      if (
        owner.actorUserId !== input.actorUserId ||
        message.checksum !== mail.rawChecksum ||
        !readmissibleHeldStatus(message.status, false)
      )
        throw createAppError(
          "MAIL_SOURCE_ADMISSION_REFUSED",
          `Email ${message.shortcode} cannot transfer from Run ${owner.shortcode} (${owner.status}); its owner, evidence or status requires review.`,
        );
      const intent = await readEmailProtectingIntent(
        databaseForTransaction(tx),
        emailId.parse(message.id),
      );
      if (intent.status !== "captured" || intent.feedbackIds.length)
        throw createAppError(
          "MAIL_SOURCE_ADMISSION_REFUSED",
          `A member decision protects Email ${message.shortcode}, which Run ${owner.shortcode} (${owner.status}) left unresolved; settle it from that Run's review instead of importing it here.`,
        );
      fences.push({
        emailId: message.id,
        orderMailId: mail.id,
        checksum: message.checksum,
        holder: {
          runId: owner.id,
          ownerStatus: owner.status,
          sourceStatus: message.status,
        },
      });
    }
    return fences;
  });
}

/**
 * A member-selected re-import may reopen an Email left unsettled by an ended
 * holder or previously completed without an accepted live Purchase booking
 * (for instance, a linked-only final receipt from an ended discovery Run),
 * while refusing to reopen an already-booked live Purchase or deferring to any
 * live Run that owns the Email.
 */
async function memberReopenHolderRunId(
  tx: MailSourceReader,
  holder: MailSourceHolder,
  owner: Awaited<ReturnType<typeof readMailSourceHolderRun>>,
  message: LockedMailSource | undefined,
): Promise<RunId | null> {
  if (holder.class === "ended_unsettled") return holder.owner.id;
  if (
    holder.class !== "held" ||
    !owner ||
    owner.live ||
    owner.purpose !== "mail_import" ||
    message?.status !== "completed"
  ) {
    return null;
  }
  const accepted = await readEmailAcceptedSourceOrders(
    tx,
    emailId.parse(message.id),
  );
  if (
    accepted.some(
      (entry) =>
        !entry.purchaseDeleted && entry.source.checksum === message.checksum,
    )
  ) {
    return null;
  }
  return holder.owner.id;
}

/**
 * The replay identity of one source set. A reopened source is keyed by the
 * holder it left, so it never replays that ended Run for the same source set.
 */
const mailImportClientKey = async (
  partyId: string,
  scope: string,
  reopened: ReadonlySet<RunId>,
  sourceSet: z.output<typeof mailResearchRunInput>,
) =>
  `mail-research:${partyId}:${scope}${
    reopened.size ? `reopened:${[...reopened].sort().join(",")}:` : ""
  }${await sha256Hex(JSON.stringify([MAILBOX_RESEARCH_VERSION, sourceSet]))}`;

/**
 * Whether a member selecting this one Email starts a Run for it, by the rules
 * `startMailImport` admits it under: false when that would be refused, or
 * would only hand back a Run that already holds or read it. The caller checks
 * that the original is retained and relevant.
 */
export async function memberSelectionStartsImport(
  db: Database,
  id: EmailId,
): Promise<boolean> {
  const client = getDb(db);
  const [message] = await client
    .select({
      ...lockedMailSourceFields,
      ledgerPartyId: emailTable.ledgerPartyId,
    })
    .from(emailTable)
    .where(and(eq(emailTable.id, id), notDeleted(emailTable)))
    .limit(1);
  if (
    !message?.orderMailId ||
    !message.checksum ||
    ["excluded", "deleted"].includes(message.status)
  )
    return false;
  const { ledgerPartyId, orderMailId, checksum } = message;
  if (
    await mailSourceIdentityBlocked(client, {
      ...message,
      id: orderMailId,
    })
  )
    return false;
  const owner = await readMailSourceHolderRun(db, ledgerPartyId, message);
  const holder = await classifyMailSourceHolder(db, owner, message);
  const reopened = await memberReopenHolderRunId(db, holder, owner, message);
  if (!reopened && holder.class !== "unowned") return false;
  const clientKey = await mailImportClientKey(
    ledgerPartyId,
    "",
    new Set(reopened ? [reopened] : []),
    mailResearchRunInput.parse({
      kind: "mail_research",
      sources: [{ orderMailId, checksum }],
    }),
  );
  // includes-deleted: admission replays whichever Run has the key.
  const [replayed] = await client
    .select({ id: run.id })
    .from(run)
    .where(eq(run.clientKey, clientKey))
    .limit(1);
  return !replayed;
}

/**
 * Emails another live Mail import Run already owns stay with it; the rest
 * are fresh. An excluded, deleted or changed Email is refused.
 */
async function partitionOwnership(
  tx: DrizzleTransaction,
  partyId: NonNullable<typeof run.$inferSelect.ledgerPartyId>,
  sources: RetainedMailRow[],
  controlledParentRunId?: RunId,
  senderRevision?: string,
  sourceChanged = false,
  newEvidenceAt?: Date,
  /** Unattended admission of unchanged evidence honours the attempt bound. */
  bounded = false,
  /** A member's own selection, which may reopen what an ended holder left. */
  memberSelection = false,
  /** Wait evidence: eligibility reads the Run that recorded the newest wait. */
  waitOutcome = false,
) {
  const pairs = requestedRows(
    [
      ...new Map(
        sources.map((source) => [
          JSON.stringify([source.provider, source.mailboxId, source.messageId]),
          {
            provider: source.provider,
            mailbox: source.mailboxId,
            message: source.messageId,
          },
        ]),
      ).values(),
    ],
    { provider: "text", mailbox: "text", message: "text" },
    "requested_mail",
  );
  // The provider completes the (party, provider, mailbox, message) unique key so
  // each tuple is a point probe.
  const messages: LockedMailSource[] = await tx
    .select(lockedMailSourceFields)
    .from(emailTable)
    .innerJoin(
      pairs.from,
      and(
        eq(emailTable.provider, pairs.col("provider")),
        eq(emailTable.mailboxId, pairs.col("mailbox")),
        eq(emailTable.messageId, pairs.col("message")),
      ),
    )
    .where(eq(emailTable.ledgerPartyId, partyId))
    .for("update", { of: emailTable });
  const owners = new Map<string, typeof run.$inferSelect>();
  const fresh: RetainedMailRow[] = [];
  const transfers = new Map<RunId, RetainedMailRow[]>();
  const reopened = new Set<RunId>();
  for (const source of sources) {
    const message = messages.find(
      (candidate) =>
        candidate.mailboxId === source.mailboxId &&
        candidate.messageId === source.messageId,
    );
    if (skipsSource(message, source, controlledParentRunId)) continue;
    // The locked row and retained source agree on the bytes. Automatic
    // rediscovery cannot reopen a completed import of those bytes.
    if (message?.status === "completed" && !memberSelection) continue;
    const owner = await readMailSourceHolderRun(tx, partyId, message);
    // A new evidence revision readmits an unsettled Email from any ended holder,
    // failed and retired ones included; the per-revision guard below is what
    // keeps one revision from paying for more than one attempt.
    if (
      senderRevision &&
      owner?.purpose === "mail_import" &&
      (owner.retiredAt || runStatusEnded(owner.status)) &&
      message &&
      readmissibleHeldStatus(message.status, sourceChanged) &&
      mailResearchRunInput.safeParse(owner.input).data?.evidenceRevision !==
        senderRevision
    ) {
      const [eligible] = await tx
        .select({ id: emailTable.id })
        .from(emailTable)
        .innerJoin(
          run,
          waitOutcome
            ? sql`${run.id} = coalesce((SELECT wait."runId" FROM (${newestUnresolvedAnyRun}) wait), ${emailTable.runId})`
            : eq(run.id, emailTable.runId),
        )
        .where(
          and(
            eq(emailTable.id, message.id),
            recheckHolderEligibleSql({
              revision: sql`${senderRevision}`,
              sourceChanged,
              newEvidenceAt,
              waitOutcome,
            }),
          ),
        );
      const intent = await readEmailProtectingIntent(
        databaseForTransaction(tx),
        emailId.parse(message.id),
      );
      if (
        eligible &&
        intent.status === "captured" &&
        intent.feedbackIds.length === 0 &&
        !owner.live
      ) {
        // A retired coordinator holds nothing to transfer; admit it afresh.
        if (owner.retiredAt) fresh.push(source);
        else
          transfers.set(owner.id, [...(transfers.get(owner.id) ?? []), source]);
        continue;
      }
      if (owner.retiredAt) continue;
    }
    const holder = await classifyMailSourceHolder(tx, owner, message);
    const reopenedRunId = memberSelection
      ? await memberReopenHolderRunId(tx, holder, owner, message)
      : null;
    if (reopenedRunId) {
      fresh.push(source);
      reopened.add(reopenedRunId);
      continue;
    }
    if (sourceChanged && (!owner || owner.retiredAt)) continue;
    if (holder.class !== "unowned") {
      // A Run already holding this Email keeps it, whoever asked for it next.
      owners.set(holder.owner.id, holder.owner);
    } else if (!(bounded && message && importAttemptsExhausted(message)))
      fresh.push(source);
  }
  return { owners, fresh, transfers, reopened };
}

// After the gate wait, an isolated admission has an eight-second database
// transaction timeout. A single slow statement can spend three seconds.
const RETAINED_STATEMENT_MS = 3_000;
const RETAINED_PAGE_TRANSACTION_MS = 8_000;
const PREEXISTING_ORDER_WAIT_LIMIT = 5;

/** Each slot is the immutable primary key of the Run it admits. The gate
 * serializes slot selection and Run creation, including after a Pass restart. */
async function freeOrderWaitRunIds(
  tx: Pick<DrizzleTransaction, "select">,
  startedAt: Date,
) {
  const local = new Date(startedAt.getTime() + admissionClockOffset());
  const day = householdLocalDate(local);
  const window =
    local < householdDateTime(day, QUIET_HOURS_END * 60)
      ? householdDaysAgo(1, local)
      : day;
  const slots = await Promise.all(
    Array.from({ length: PREEXISTING_ORDER_WAIT_LIMIT }, async (_, index) =>
      runEntityId.parse(await sha256Uuid(`mail-order-wait:${window}:${index}`)),
    ),
  );
  // includes-deleted: every acknowledged admission consumes its slot for the window.
  const occupied = await tx
    .select({ id: run.id })
    .from(run)
    .where(inArray(run.id, slots));
  return slots.filter((id) => !occupied.some((row) => row.id === id));
}

async function limitRetainedAdmission(
  tx: Database,
  callerOwnsTransaction: boolean,
  claim?: PassDeadline,
) {
  if (!claim) return;
  checkPassPageTime(claim);
  await limitPassPageTransaction(
    tx,
    RETAINED_STATEMENT_MS,
    callerOwnsTransaction ? undefined : RETAINED_PAGE_TRANSACTION_MS,
  );
}

async function admitStandingPurchaserWait(
  db: Database,
  sources: readonly Pick<RetainedMailRow, "emailId" | "rawChecksum">[],
  wait: MailImportAdmission["waitRecheck"],
) {
  if (!wait?.evidence.startsWith("standing-purchaser:")) return true;
  const [source, other] = sources;
  if (!source || other) return false;
  const standing = await readStandingPurchaserRecheck(
    db,
    source.emailId,
    source.rawChecksum,
    wait.outcomeId,
  );
  return standing?.evidence === wait.evidence;
}

async function admissionRevision(
  input: MailImportAdmission,
  sources: readonly Pick<RetainedMailRow, "id" | "rawChecksum">[],
) {
  if (input.senderRecheck) return senderRecheckRevision(input.senderRecheck);
  if (input.sourceRecheck)
    return sha256Hex(
      JSON.stringify([
        "retained-source",
        sources
          .map((source) => [source.id, source.rawChecksum] as const)
          .sort(
            (a, b) =>
              a[0].localeCompare(b[0]) ||
              String(a[1]).localeCompare(String(b[1])),
          ),
      ]),
    );
  if (input.waitRecheck) return waitRecheckRevision(input.waitRecheck);
  if (input.capabilityRecheck) return capabilityRevision();
}

/**
 * A member's explicit selection never adopts an automatic Run through source
 * ownership or replay identity: that Run keeps its own execution authority,
 * frozen roster and discovery batch, so the selection is refused by its name.
 */
function refuseAutomaticHolders(
  memberSelected: boolean,
  holders: Iterable<typeof run.$inferSelect>,
) {
  if (!memberSelected) return;
  for (const held of holders) {
    if (
      held.cause === "member_request" ||
      held.trigger === "foreground" ||
      held.trigger === "manual"
    )
      continue;
    throw createAppError(
      "MAIL_SOURCE_HELD_BY_RUN",
      `Automatic Run ${held.shortcode} (${held.status.replaceAll("_", " ")}) already holds a selected Email. Open that Run to review, resume or retry it; selecting the Email again does not move it to a new Run.`,
    );
  }
}

/** Match MAX_COORDINATOR_SLOTS (4) so Cubby never queues dozens of runs ahead of the 4-slot cap. */
const MAX_ACTIVE_MAIL_IMPORT_RUNS = 4;

/** Order in which automatic mail import picks its next batch of saved emails. */
export const MAIL_IMPORT_NEXT_ITEM_RULE =
  "Newest pending mail, then recently confirmed senders, then the rest in ID order.";

class MailImportCapacityReachedError extends Error {
  constructor() {
    super("Active mail_import run capacity reached");
  }
}

async function activeMailImportRunCount(db: Database): Promise<number> {
  const [row] = await getDb(db)
    .select({ count: sql<number>`count(*)::int` })
    .from(run)
    .where(
      and(
        eq(run.purpose, "mail_import"),
        eq(run.status, "running"),
        notDeleted(run),
        isNull(run.retiredAt),
      ),
    );
  return row?.count ?? 0;
}

export async function hasMailImportRunCapacity(db: Database): Promise<boolean> {
  return (await activeMailImportRunCount(db)) < MAX_ACTIVE_MAIL_IMPORT_RUNS;
}

async function canAdmitAutomaticMailImport(
  db: Database | DrizzleTransaction,
  input: MailImportAdmission,
  controlled: unknown,
  { lock, capacityOwed }: { lock: boolean; capacityOwed: boolean },
): Promise<boolean> {
  if (!input.automatic || controlled) return true;
  if (!input.mailboxId) return false;
  if (!(await mailImportEnabled(db, input.mailboxId, lock))) return false;
  const database = "rollback" in db ? databaseForTransaction(db) : db;
  if (!input.memberRequested && !(await hasMailImportRunCapacity(database))) {
    // Another import took the last slot since the page looked; this one is owed.
    if (capacityOwed) throw new MailImportCapacityReachedError();
    return false;
  }
  return true;
}

// After the member lock. A plain read would keep the snapshot from before
// that wait. Sharing the Vendor row makes an exclusion that committed
// during the wait abort this attempt; the retry reads the new proof.
const lockSenderAttributions = async (
  tx: DrizzleTransaction,
  senders: string[],
) => {
  await tx
    .select({ id: vendor.id })
    .from(vendor)
    .where(
      and(
        notDeleted(vendor),
        or(
          sql`EXISTS (SELECT 1 FROM unnest(${vendor.orderEmailSenders}) AS known(address) WHERE lower(trim(known.address)) = ANY(${textArrayParam(senders)}))`,
          sql`${vendor.orderEmailSenderPolicies} ?| ${textArrayParam(senders)}`,
        ),
      ),
    )
    .for("share");
  return readSenderAttributions(tx, senders);
};

async function eligibleWaitSources(
  db: Database | DrizzleTransaction,
  sources: RetainedMailRow[],
  input: MailImportAdmission,
  senderRevision: string | undefined,
  lock = true,
) {
  const wait = input.waitRecheck;
  if (wait?.group) {
    if (!input.mailboxId || !wait.orderKey || !senderRevision) return [];
    const senders = [
      ...new Set(
        sources.flatMap((source) => {
          const sender = senderAddress(source.sender);
          return sender ? [sender] : [];
        }),
      ),
    ];
    const attributions =
      lock && "rollback" in db
        ? await lockSenderAttributions(db, senders)
        : await readSenderAttributions(db, senders);
    const verified = new Map(
      attributions
        .filter((identity) => identity.state === "verified")
        .map((identity) => [identity.sender, identity.vendorId]),
    );
    return currentExactOrderWaits(db, sources, wait, senderRevision, verified);
  } else if (wait?.orderKey) {
    if (sources.length !== 1 || !senderRevision) return [];
    return currentExactOrderWaits(db, sources, wait, senderRevision);
  }
  return wait?.preexistingOrder ? [] : sources;
}

async function preflightEvidenceWriteAdmission(
  db: Database,
  input: MailImportAdmission,
  partyId: NonNullable<typeof run.$inferSelect.ledgerPartyId>,
  actorId: ReturnType<typeof userId.parse>,
  preloadedById: Map<string, RetainedMail>,
  capacityOwed: boolean,
): Promise<boolean> {
  const [preflightParty] = await getDb(db)
    .select({ id: ledgerParty.id })
    .from(ledgerParty)
    .where(
      and(
        eq(ledgerParty.id, partyId),
        eq(ledgerParty.userId, actorId),
        eq(ledgerParty.kind, "member"),
        notDeleted(ledgerParty),
      ),
    )
    .limit(1);
  if (!preflightParty) return true;
  const [preflightParent] = input.parentRunId
    ? await getDb(db)
        .select({
          purpose: run.purpose,
          input: sql<unknown>`${run.input} - 'scopedQueries'`,
        })
        .from(run)
        .where(eq(run.id, input.parentRunId))
    : [];
  const preflightParentPolicy = mailboxDiscoveryInput
    .omit({ scopedQueries: true })
    .safeParse(preflightParent?.input);
  const preflightControlled =
    preflightParent?.purpose === "mail_discovery" &&
    preflightParentPolicy.success
      ? preflightParentPolicy.data.controlled
      : undefined;
  if (
    !(await canAdmitAutomaticMailImport(db, input, preflightControlled, {
      lock: false,
      capacityOwed,
    }))
  )
    return false;
  if (input.parentRunId) return true;

  const preflightSelected = await readRetainedMailRows(db, {
    ledgerPartyIds: [partyId],
    mailboxId: input.mailboxId,
    orderMailIds: input.messageIds,
  });
  const checksumsMatch = (input.expectedChecksums ?? []).every(
    (expected) =>
      preflightSelected.find((source) => source.id === expected.orderMailId)
        ?.rawChecksum === expected.checksum,
  );
  if (preflightSelected.length !== input.messageIds.length || !checksumsMatch)
    return true;
  for (const source of preflightSelected) {
    if (await mailSourceIdentityBlocked(getDb(db), source)) return true;
  }
  if (
    !(await admitStandingPurchaserWait(
      db,
      preflightSelected,
      input.waitRecheck,
    ))
  )
    return false;
  const preflightRevision = await admissionRevision(input, preflightSelected);
  const preflightWaitSources = await eligibleWaitSources(
    db,
    preflightSelected,
    input,
    preflightRevision,
    false,
  );
  if (!preflightWaitSources.length) return false;
  if (!input.senderRecheck) return true;

  const [senderIdentity] = await readSenderAttributions(db, [
    input.senderRecheck.sender,
  ]);
  if (
    senderIdentity?.state !== "verified" ||
    senderIdentity.vendorId !== input.senderRecheck.vendorId ||
    preflightWaitSources.some(
      (source) => senderAddress(source.sender) !== input.senderRecheck?.sender,
    )
  )
    return false;
  if (!input.senderRecheck.purchase) return true;

  const expected = input.senderRecheck.purchase;
  const current = (
    await importedPurchaseRechecks(db, partyId, {
      purchaseId: expected.purchaseId,
    })
  ).find((candidate) => candidate.purchaseId === expected.purchaseId);
  if (
    !current ||
    current.evidenceFingerprint !== expected.evidenceFingerprint ||
    current.orderId !== expected.orderId ||
    current.vendorId !== input.senderRecheck.vendorId
  )
    return false;
  // Fetch R2 content outside `withEmailEvidenceWrite`; inside the lock,
  // `matchesPreloadedMail` revalidates `rawChecksum` and content identity.
  const hydratedSources = await hydrateRetainedMailRows(preflightWaitSources);
  for (const hydrated of hydratedSources) {
    preloadedById.set(hydrated.id, hydrated);
    const content = mailReadContent(hydrated.content, {});
    if (content.truncated || content.nextByteOffset !== null) return false;
    const candidates = await readKeyedOrderTargets(db, {
      ledgerPartyId: partyId,
      vendorId: current.vendorUuid,
      // Derive in-memory only during preflight; persist strictly inside the
      // locked `withEmailEvidenceWrite` transaction.
      orderKeys: (await readEmailMailKeys(db, hydrated, { persist: false }))
        .orderKeys,
    });
    if (
      !candidates.some(
        (candidate) =>
          candidate.purchaseId === expected.purchaseId &&
          candidate.ownAccount &&
          candidate.importedSource,
      )
    )
      return false;
  }
  return true;
}

async function preloadStaleFirstAutomaticSources(
  db: Database,
  input: MailImportAdmission,
  partyId: NonNullable<typeof run.$inferSelect.ledgerPartyId>,
  preloadedById: Map<string, RetainedMail>,
): Promise<void> {
  const stored = await getDb(db)
    .select({
      orderMailId: emailTable.orderMailId,
      sender: emailTable.sender,
      subject: emailTable.subject,
      orderKeys: emailTable.orderKeys,
      trackingKeys: emailTable.trackingKeys,
      structuredSignals: emailTable.structuredSignals,
      mailKeysChecksum: emailTable.mailKeysChecksum,
      checksum: emailTable.checksum,
    })
    .from(emailTable)
    .where(
      and(
        eq(emailTable.ledgerPartyId, partyId),
        inArray(emailTable.orderMailId, [...input.messageIds]),
      ),
    );
  const staleIds = stored
    .filter((row) => {
      if (!row.orderKeys || !row.trackingKeys) return true;
      if (row.mailKeysChecksum !== row.checksum) return true;
      const signals = emailStructuredSignals.safeParse(row.structuredSignals);
      return (
        !signals.success ||
        signals.data.trackingIndexVersion !== 2 ||
        needsAmazonOrderKeyRefresh({ ...row, structuredSignals: signals.data })
      );
    })
    .flatMap((row) => (row.orderMailId ? [row.orderMailId] : []));
  if (!staleIds.length) return;
  const hydrated = await readRetainedMail(db, {
    ledgerPartyIds: [partyId],
    mailboxId: input.mailboxId,
    orderMailIds: staleIds,
  });
  for (const mail of hydrated) preloadedById.set(mail.id, mail);
}

async function verifyLockedSenderRecheck(
  tx: DrizzleTransaction,
  partyId: NonNullable<typeof run.$inferSelect.ledgerPartyId>,
  sources: readonly RetainedMailRow[],
  senderRecheck: NonNullable<MailImportAdmission["senderRecheck"]>,
  preloadedById: ReadonlyMap<string, RetainedMail>,
): Promise<{ ok: true; newEvidenceAt?: Date } | { ok: false }> {
  const [senderIdentity] = await lockSenderAttributions(tx, [
    senderRecheck.sender,
  ]);
  if (
    senderIdentity?.state !== "verified" ||
    senderIdentity.vendorId !== senderRecheck.vendorId ||
    sources.some(
      (source) => senderAddress(source.sender) !== senderRecheck.sender,
    )
  )
    return { ok: false };
  if (!senderRecheck.purchase) return { ok: true };

  const expected = senderRecheck.purchase;
  const current = (
    await importedPurchaseRechecks(databaseForTransaction(tx), partyId, {
      purchaseId: expected.purchaseId,
    })
  ).find((candidate) => candidate.purchaseId === expected.purchaseId);
  if (
    !current ||
    current.evidenceFingerprint !== expected.evidenceFingerprint ||
    current.orderId !== expected.orderId ||
    current.vendorId !== senderRecheck.vendorId
  )
    return { ok: false };
  const newEvidenceAt = new Date(current.evidenceAt);
  for (const source of sources) {
    const preloaded = preloadedById.get(source.id);
    const hydrated: RetainedMail =
      preloaded && matchesPreloadedMail(source, preloaded)
        ? { ...source, content: preloaded.content }
        : await hydrateRetainedMailRow(source);
    const content = mailReadContent(hydrated.content, {});
    if (content.truncated || content.nextByteOffset !== null)
      return { ok: false };
    const candidates = await readKeyedOrderTargets(databaseForTransaction(tx), {
      ledgerPartyId: partyId,
      vendorId: current.vendorUuid,
      orderKeys: (await readEmailMailKeys(databaseForTransaction(tx), hydrated))
        .orderKeys,
    });
    if (
      !candidates.some(
        (candidate) =>
          candidate.purchaseId === expected.purchaseId &&
          candidate.ownAccount &&
          candidate.importedSource,
      )
    )
      return { ok: false };
  }
  return { ok: true, newEvidenceAt };
}

export async function admitMailImport(
  db: Database,
  input: MailImportAdmission,
  discoveryClaim?: PassDeadline,
) {
  if (input.messageIds.length === 0) return [];
  if (
    input.messageIds.length > 50 ||
    new Set(input.messageIds).size !== input.messageIds.length
  )
    throw new Error("Choose at most fifty distinct retained mail sources.");
  const partyId = parseEntityId("ledgerParty", input.ledgerPartyId);
  const actorId = userId.parse(input.userId);
  const selectedSources = new Set(
    input.expectedChecksums?.map((source) => source.orderMailId),
  );
  const memberSelected =
    !input.automatic &&
    (!input.parentRunId || input.receiptRepair !== undefined) &&
    input.messageIds.every((id) => selectedSources.has(id));
  if (
    input.receiptRepair &&
    (!memberSelected || !input.parentRunId || input.messageIds.length !== 1)
  )
    throw new Error("A receipt repair requires exactly one selected original.");
  const needsEvidenceWrite = Boolean(
    input.senderRecheck ||
    input.sourceRecheck ||
    input.waitRecheck ||
    input.capabilityRecheck,
  );
  // First admission groups one order's Emails. Rechecks validate each original independently.
  const firstAutomatic = Boolean(input.automatic && !needsEvidenceWrite);
  const inCallerTx = isTransaction(db) || boundTransaction(db) !== undefined;
  // A discovery page retries what a full pool refused; other callers get no Run.
  const capacityOwed = discoveryClaim !== undefined && !inCallerTx;
  const preloadedById = new Map<string, RetainedMail>();

  if (!inCallerTx && needsEvidenceWrite) {
    if (
      !(await preflightEvidenceWriteAdmission(
        db,
        input,
        partyId,
        actorId,
        preloadedById,
        capacityOwed,
      ))
    )
      return [];
  } else if (!inCallerTx && firstAutomatic) {
    await preloadStaleFirstAutomaticSources(db, input, partyId, preloadedById);
  }

  let overflow = false;
  const admit = (writeDb: Database) =>
    withTransaction(writeDb, async (tx) => {
      await tx.execute(sql`SELECT set_config('lock_timeout', '2000', true)`);
      await limitRetainedAdmission(
        databaseForTransaction(tx),
        inCallerTx,
        discoveryClaim,
      );
      const [parent] = input.parentRunId
        ? await tx
            .select({
              purpose: run.purpose,
              coordinatorModel: run.coordinatorModel,
              // Admission reads the parent's policy, never its query roster.
              input: sql<unknown>`${run.input} - 'scopedQueries'`,
              vendorId: run.vendorId,
            })
            .from(run)
            .where(eq(run.id, input.parentRunId))
        : [];
      const parentPolicy = mailboxDiscoveryInput
        .omit({ scopedQueries: true })
        .safeParse(parent?.input);
      const discoveryParent =
        parent?.purpose === "mail_discovery" && parentPolicy.success
          ? parentPolicy.data
          : null;
      const controlled = discoveryParent?.controlled;
      const [party] = await tx
        .select()
        .from(ledgerParty)
        .where(
          and(
            eq(ledgerParty.id, partyId),
            eq(ledgerParty.userId, actorId),
            eq(ledgerParty.kind, "member"),
            notDeleted(ledgerParty),
          ),
        )
        // Serialize admission while allowing source claims to reference this member.
        .for("no key update");
      if (!party) throw new Error("Mail import requires the owning member.");
      // Serialize the switch with automatic admission; already admitted Runs keep their controls.
      if (
        !(await canAdmitAutomaticMailImport(tx, input, controlled, {
          lock: true,
          capacityOwed,
        }))
      )
        return [];
      if (input.parentRunId) {
        await assertRunParent(tx, input.parentRunId, {
          actorUserId: actorId,
          ledgerPartyId: partyId,
        });
        if (
          parent?.purpose === "mail_discovery" &&
          (!parentPolicy.success ||
            parentPolicy.data.executionPolicy === "classification_only")
        )
          throw new Error(
            "Classification-only discovery cannot admit Emails to Pi.",
          );
      }
      const repair =
        input.receiptRepair && input.parentRunId
          ? await authorizeReceiptRepairSource(databaseForTransaction(tx), {
              parentRunId: input.parentRunId,
              actor: actorId,
              party: partyId,
              seal: input.receiptRepair,
              source: input.expectedChecksums?.find(
                (source) => source.orderMailId === input.messageIds[0],
              ),
            })
          : null;
      const sourceParty = repair?.original.ledgerPartyId ?? partyId;
      const selected = await lockMailSources(tx, input, sourceParty);
      const controlledVendorOf =
        parent && discoveryParent?.controlled
          ? await controlledVendorPartition(
              databaseForTransaction(tx),
              controlledVendorIds(parent, discoveryParent.controlled),
              selected,
              discoveryParent.mailboxId,
            )
          : undefined;
      let sources = await admissionSources(
        tx,
        partyId,
        selected,
        { controlledVendorOf, firstAutomatic },
        preloadedById,
      );
      if (
        !sources.length ||
        !(await admitStandingPurchaserWait(
          databaseForTransaction(tx),
          sources,
          input.waitRecheck,
        ))
      )
        return [];
      const senderRevision = await admissionRevision(input, sources);
      const oldOrder = input.waitRecheck?.preexistingOrder === true;
      const wait = input.waitRecheck;
      sources = await eligibleWaitSources(
        tx,
        sources,
        input,
        senderRevision,
        true,
      );
      if (!sources.length) return [];
      let newEvidenceAt: Date | undefined = oldOrder
        ? undefined
        : wait?.settledAt;
      if (input.senderRecheck) {
        const verified = await verifyLockedSenderRecheck(
          tx,
          partyId,
          sources,
          input.senderRecheck,
          preloadedById,
        );
        if (!verified.ok) return [];
        if (verified.newEvidenceAt) newEvidenceAt = verified.newEvidenceAt;
      }
      const { owners, fresh, transfers, reopened } = await partitionOwnership(
        tx,
        sourceParty,
        sources,
        controlled ? input.parentRunId : undefined,
        senderRevision,
        input.sourceRecheck,
        newEvidenceAt,
        Boolean(input.automatic && !controlled && !senderRevision),
        !input.automatic && !controlled,
        Boolean(input.waitRecheck),
      );
      refuseAutomaticHolders(memberSelected, owners.values());
      if (input.receiptRepair && owners.size)
        throw createAppError(
          "MAIL_SOURCE_HELD_BY_RUN",
          "Another Mail Run holds this original. Review its result before repairing this order.",
        );
      const existing = [...owners.values()].map((row) => ({
        created: false,
        row,
      }));
      const start = async (
        freshSources: RetainedMailRow[],
        transferredSources: ReadonlyMap<RunId, RetainedMailRow[]> = new Map(),
        controlledVendorId: VendorId | null = null,
      ) => {
        const admittedSources = [
          ...freshSources,
          ...[...transferredSources.values()].flat(),
        ];
        const sourceSet = mailResearchRunInput.parse({
          kind: "mail_research",
          receiptRepair: input.receiptRepair,
          sources: admittedSources.map((source) => ({
            orderMailId: source.id,
            checksum: source.rawChecksum,
          })),
        });
        const clientKey = await mailImportClientKey(
          party.id,
          `${senderRevision ? `sender-proof:${senderRevision}:` : ""}${controlled ? `controlled:${input.parentRunId}:` : ""}${input.receiptRepair ? `repair:${input.parentRunId}:` : ""}`,
          reopened,
          sourceSet,
        );
        const [replayed] = await tx
          .select()
          .from(run)
          .where(eq(run.clientKey, clientKey))
          .limit(1);
        if (replayed) {
          refuseAutomaticHolders(memberSelected, [replayed]);
          return [{ created: false, row: replayed }];
        }
        if (
          input.automatic &&
          !controlled &&
          !input.memberRequested &&
          !(await hasMailImportRunCapacity(databaseForTransaction(tx)))
        ) {
          overflow = true;
          return [];
        }
        const startedAt = new Date();
        const id = oldOrder
          ? (await freeOrderWaitRunIds(tx, startedAt))[0]
          : runEntityId.parse(crypto.randomUUID());
        if (!id) return [];
        const snapshot = await actorSnapshot(tx, actorId);
        const selection = resolveMailSelection(input, memberSelected);
        const runInput = mailResearchRunInput.parse({
          ...sourceSet,
          ...(senderRevision ? { evidenceRevision: senderRevision } : {}),
          ...(selection ? { selection } : {}),
        });
        const row = await insertWithShortcode(tx, "run", {
          id,
          ledgerPartyId: party.id,
          purpose: "mail_import",
          trigger: memberSelected ? "foreground" : "discovery",
          status: "running",
          channel: "system",
          actorUserId: actorId,
          actorName: snapshot.actorName,
          actorEmail: snapshot.actorEmail,
          actorLedgerPartyShortcode: snapshot.ledgerPartyShortcode,
          actorLedgerPartyName: snapshot.ledgerPartyName,
          actorLedgerPartyKind: snapshot.ledgerPartyKind,
          parentRunId: input.parentRunId ?? null,
          // One Vendor per child: its link and search limits depend on it. The
          // account slot stays free; siblings of one request would collide.
          vendorId: controlledVendorId,
          cause: memberSelected ? "member_request" : "source_discovered",
          coordinatorModel: input.receiptRepair
            ? (parent?.coordinatorModel ??
              coordinatorModelFor("purchase_repair"))
            : coordinatorModelFor("mail_import"),
          skillRevision: MAIL_IMPORT_SKILL_REVISION,
          input: runInput,
          clientKey,
          startedAt,
          dispatchEventId: crypto.randomUUID(),
          agentSessionId: importRunAgentIdentity(id, "mail_import"),
        });
        for (const [transferFrom, transferred] of transferredSources) {
          await transferMailRunSources(
            tx,
            transferFrom,
            id,
            transferred.map((source) => source.id),
            input.sourceRecheck
              ? new Map(
                  transferred.map((source) => [source.id, source.rawChecksum]),
                )
              : undefined,
            { exactAdmission: Boolean(wait?.group) },
          );
          const receipt = mailSourceTransferReceipt.parse({
            toRunId: id,
            sources: transferred.map((source) => ({
              orderMailId: source.id,
              checksum: source.rawChecksum,
            })),
          });
          await insertOperation(tx, {
            runId: transferFrom,
            operationId: `sender-transfer:${id}`,
            kind: MAIL_SOURCE_TRANSFER_OPERATION,
            inputFingerprint: await sha256Hex(JSON.stringify(receipt)),
            state: "completed",
            result: receipt,
          });
        }
        if (freshSources.length) {
          const selected = requestedRows(
            freshSources.map((source) => ({
              party: source.ledgerPartyId,
              provider: source.provider,
              mailbox: source.mailboxId,
              message: source.messageId,
              mail: source.id,
              checksum: source.rawChecksum,
            })),
            {
              party: "uuid",
              provider: "text",
              mailbox: "text",
              message: "text",
              mail: "uuid",
              checksum: "text",
            },
            "requested_mail",
          );
          // The provider completes the (party, provider, mailbox, message) unique key.
          const assigned = await tx
            .update(emailTable)
            .set({
              status: "researching",
              runId: id,
              importAttempts: countImportAttempt(senderRevision),
            })
            .from(selected.from)
            .where(
              and(
                eq(emailTable.ledgerPartyId, selected.col("party")),
                eq(emailTable.provider, selected.col("provider")),
                eq(emailTable.mailboxId, selected.col("mailbox")),
                eq(emailTable.messageId, selected.col("message")),
                eq(emailTable.orderMailId, selected.col("mail")),
                eq(emailTable.checksum, selected.col("checksum")),
              ),
            )
            .returning({ id: emailTable.id });
          if (assigned.length !== freshSources.length)
            throw new Error("Mail source ownership assignment is incomplete.");
          // Only a member can pay for another reading of the same evidence.
          if (memberSelected)
            await releaseNonPendingMailAttempts(
              databaseForTransaction(tx),
              freshSources.map(
                ({ ledgerPartyId, mailboxId, messageId, rawChecksum }) => ({
                  ledgerPartyId,
                  mailboxId,
                  messageId,
                  checksum: rawChecksum,
                }),
              ),
            );
        }
        await recordChange(tx, { kind: "source", categories: ["email"] });
        // The investigation works this single claim in its own conversation.
        if (!input.receiptRepair)
          await scheduleCoordinatorExecution(databaseForTransaction(tx), {
            runId: row.id,
            purpose: row.purpose,
            trigger: row.trigger,
            memberRequested: input.memberRequested,
            isNewRun: true,
          });
        return [{ created: true, row }];
      };
      const admitted = [...existing];
      if (wait?.group) {
        if (fresh.length || transfers.size)
          admitted.push(...(await start(fresh, transfers)));
      } else if (controlledVendorOf) {
        const byVendor = new Map<VendorId, RetainedMailRow[]>();
        for (const source of fresh) {
          const vendorId = controlledVendorOf(source);
          if (vendorId)
            byVendor.set(vendorId, [...(byVendor.get(vendorId) ?? []), source]);
        }
        for (const [vendorId, owned] of byVendor)
          admitted.push(...(await start(owned, new Map(), vendorId)));
      } else {
        if (fresh.length) admitted.push(...(await start(fresh)));
        for (const [fromRunId, transferred] of transfers)
          admitted.push(
            ...(await start([], new Map([[fromRunId, transferred]]))),
          );
      }
      return admitted;
    });
  const admitted = needsEvidenceWrite
    ? await withEmailEvidenceWrite(db, admit)
    : await admit(db);
  // Preserve admitted Runs and let the discovery Pass revisit the untouched suffix.
  if (overflow && capacityOwed) throw new MailImportCapacityReachedError();
  return admitted;
}

/** Admission and its dispatch intent commit together. */
export async function startMailImport(
  db: Database,
  input: MailImportAdmission,
) {
  return (await admitMailImport(db, input)).map(({ row }) => ({
    runId: row.id,
    status: row.status,
  }));
}

/** How long automatic admission waits after a Run fails transiently. */
const TRANSIENT_FAILURE_BACKOFF_MS = 60 * 60 * 1000;

/**
 * Automatic admission waits while a Run waits for AI funding, or after the
 * latest settled Run failed transiently (provider, gateway or database
 * outage, or a dispatch that never started): admitting again at once would
 * spin, as 540 fifty-Email Runs failed in two hours when no funding could
 * answer. A deterministic failure says nothing about the next Run's Emails,
 * so it holds nothing back; its own claimed Emails stay held as `unsettled`.
 */
async function mailImportHeldBack(db: Database, ledgerPartyId: LedgerPartyId) {
  const party = parseEntityId("ledgerParty", ledgerPartyId);
  const ownMailImports = and(
    eq(run.ledgerPartyId, party),
    eq(run.purpose, "mail_import"),
    notDeleted(run),
  );
  const [paused] = await getDb(db)
    .select({ id: run.id })
    .from(run)
    .where(
      and(
        ownMailImports,
        eq(run.status, runStatus.enum.paused_auth),
        eq(run.failureCode, "execution_limit"),
      ),
    )
    .limit(1);
  if (paused) return true;
  const [latest] = await getDb(db)
    .select({
      status: run.status,
      failureCode: run.failureCode,
      endedAt: run.endedAt,
    })
    .from(run)
    .where(and(ownMailImports, isNotNull(run.endedAt)))
    .orderBy(sql`${run.endedAt} DESC NULLS LAST`)
    .limit(1);
  return (
    (latest?.failureCode === agentFailureCode.enum.agent_transient ||
      latest?.status === runStatus.enum.dispatch_failed) &&
    latest.endedAt !== null &&
    Date.now() - latest.endedAt.getTime() < TRANSIENT_FAILURE_BACKOFF_MS
  );
}

/**
 * A Mail import coordinator already read this Email at its checksum with the
 * sender attributed to this Vendor: the mapping is not new evidence for it.
 * Literal kind and state let a generic plan use the partial claim index.
 */
const claimedWithSenderVendor = (vendorShortcode: SQL) => sql`EXISTS (
  SELECT 1 FROM "RunOperation" claim
  JOIN "Run" claimer ON claimer.id = claim."runId"
  WHERE claimer."ledgerPartyId" = ${emailTable.ledgerPartyId}
    AND claimer.purpose = ${runPurpose.enum.mail_import} AND ${notDeleted("claimer")}
    AND claim.kind = 'claim_next_work' AND claim.state = ${sqlEnumConstant(runStatus, runStatus.enum.completed)}
    AND claim.result #>> '{email,mailboxId}' = ${emailTable.mailboxId}
    AND claim.result #>> '{email,messageId}' = ${emailTable.messageId}
    AND claim.result #>> '{email,checksum}' = ${emailTable.checksum}
    AND claim.result #>> '{known,senderVendor,id}' = ${vendorShortcode}
)`;

/**
 * Gaps an agent settles, and Evidence waits that name nothing to wait on: an
 * importer that learns more may settle them itself.
 */
const AGENT_GAP_CATEGORIES = Object.entries(MAIL_IMPORT_GAP_EXECUTOR).flatMap(
  ([category, executor]) => (executor === "agent" ? [category] : []),
);
const recheckedGapSql = sql`(coalesce(newest.result #>> '{mailOutcome,judgment,category}', ${"unknown"}) IN (${sql.join(
  AGENT_GAP_CATEGORIES.map((category) => sql`${category}`),
  sql`, `,
)}) OR (newest.result #>> '{mailOutcome,judgment,category}' = ${"missing_evidence"}
  AND jsonb_typeof(newest.result #> '{mailOutcome,judgment,waitingOn}') IS DISTINCT FROM 'object'))`;
const capabilityRevision = () =>
  sha256Hex(JSON.stringify(["importer", MAIL_IMPORT_SKILL_REVISION]));

/** The holder Run's newest outcome for the Email, when it is an unresolved one at the current checksum. */
export const newestUnresolvedOutcome = sql`SELECT o.result, o."completedAt" FROM "RunOperation" o
  WHERE o."runId" = ${run.id} AND o.kind = 'target_outcome' AND o.state = ${sqlEnumConstant(runStatus, runStatus.enum.completed)}
    AND o."hasMailOutcome" = true
    AND o."targetEntityId" = ${emailTable.id}
    AND o.result #>> '{mailOutcome,checksum}' = ${emailTable.checksum}
    AND o.result #>> '{mailOutcome,judgment,kind}' = ${"unresolved"}
    AND NOT EXISTS (SELECT 1 FROM "RunOperation" newer
      WHERE newer."runId" = o."runId" AND newer.kind = 'target_outcome'
        AND newer."targetEntityId" = ${emailTable.id}
        AND (newer."completedAt", newer.id) > (o."completedAt", o.id))
  ORDER BY o."completedAt" DESC, o.id DESC LIMIT 1`;

const newestUnresolvedOf = (
  narrow: SQL,
) => sql`SELECT o."runId", o.result, o."completedAt" FROM "RunOperation" o
  WHERE o.kind = 'target_outcome' AND o.state = ${sqlEnumConstant(runStatus, runStatus.enum.completed)}
    AND o."hasMailOutcome" = true
    AND o."targetEntityId" = ${emailTable.id}
    AND o.result #>> '{mailOutcome,checksum}' = ${emailTable.checksum}
    AND o.result #>> '{mailOutcome,judgment,kind}' = ${"unresolved"}
    AND ${narrow}
    AND NOT EXISTS (SELECT 1 FROM "RunOperation" newer
      WHERE newer.kind = 'target_outcome' AND newer.state = ${sqlEnumConstant(runStatus, runStatus.enum.completed)}
        AND newer."targetEntityKind" = ${sqlEnumConstant(entitySchema, entitySchema.enum.email)}
        AND newer."targetEntityId" = ${emailTable.id}
        AND (newer."completedAt", newer.id) > (o."completedAt", o.id))
  ORDER BY o."completedAt" DESC, o.id DESC LIMIT 1`;
const newestWaitOutcome = newestUnresolvedOf(
  sql`jsonb_typeof(o.result #> '{mailOutcome,judgment,waitingOn}') = 'object'`,
);
/** The Email's newest outcome from any Run, when it asks who bought it. */
const newestPurchaserQuestion = newestUnresolvedOf(
  sql`o.result #>> '{mailOutcome,judgment,question}' = ${"purchaser"}`,
);
/** The newest unresolved outcome from any Run: the one a recheck reopens. */
const newestUnresolvedAnyRun = newestUnresolvedOf(sql`true`);

/**
 * A member's purchaser answer for the Email at its current checksum, as
 * wait evidence: `purchaser:<decision id>`, at the answer's time.
 */
const purchaserAnsweredSql = sql`SELECT * FROM (
  SELECT d.at, 'purchaser:' || d.id::text AS evidence
  FROM "Decision" d
  WHERE d.subject = 'email:' || ${emailTable.id}::text AND d.channel = ${"assignment"}
    AND d.slot = ${"purchaser"} AND d.kind = ${"set"} AND d."actorKind" = ${"member"}
    AND d.value->>'checksum' = ${emailTable.checksum}
  UNION ALL
  SELECT account."updatedAt" AS at, 'standing-purchaser:' || account.id::text || ':' || account."updatedAt"::text AS evidence
  FROM "VendorAccount" account
  WHERE account."ledgerPartyId" = ${emailTable.ledgerPartyId}
    AND account."ledgerPartyId"::text = newest.result #>> '{mailOutcome,purchaserGroup,partyId}'
    AND account."vendorId"::text = newest.result #>> '{mailOutcome,purchaserGroup,vendorId}'
    AND account."standingMailPurchaser" AND ${notDeleted("account")}
  ) matched ORDER BY at DESC, evidence DESC LIMIT 1`;

const canRecoverPurchaserGroup = sql`
  newest.result #> '{mailOutcome,purchaserGroup}' IS NULL
  AND EXISTS (SELECT FROM "VendorAccount" account
    WHERE account."ledgerPartyId" = ${emailTable.ledgerPartyId}
      AND account."standingMailPurchaser" AND ${notDeleted("account")})`;

/** No live Mail import holds the Email: its stamp names none, or an ended one. */
const noLiveMailImportHolder = sql`NOT EXISTS (SELECT 1 FROM "Run" holder
  WHERE holder.id = ${emailTable.runId} AND holder.purpose = ${"mail_import"}
    AND ${notDeleted("holder")}
    AND holder.status NOT IN (${sql.join(
      ENDED_RUN_STATUSES.map((status) => sql`${status}`),
      sql`, `,
    )}))`;

/**
 * `sha256Hex(JSON.stringify(["waiting-on", outcomeId, evidence]))`,
 * admission's waitRecheck revision: each piece of evidence at each revision
 * re-admits a wait once.
 */
const waitRecheckRevisionSql = sql`encode(sha256(convert_to('["waiting-on",' || to_json(newest.result #>> '{mailOutcome,id}')::text || ',' || to_json(settled.evidence)::text || ']', 'UTF8')), 'hex')`;

const waitingOn = (field: string) =>
  sql.raw(`newest.result #>> '{mailOutcome,judgment,waitingOn,${field}}'`);

/** Whether this is the awaited Vendor, or the wait names none. */
const atAwaitedVendor = (vendorId: SQL) =>
  sql`(${waitingOn("vendorId")} IS NULL OR coalesce(${vendorId} = ${waitingOn("vendorId")}, false))`;

const exactOrderWait = sql<boolean>`(${waitingOn("kind")} = ${"order"}
  AND ${waitingOn("vendorId")} IS NOT NULL)`;
const preexistingOrderWait = sql<boolean>`(${exactOrderWait} AND settled.at <= newest."completedAt")`;
// The store that holds the order, so a repeated wait naming another has this key.
const exactOrderKey = sql`settled."vendorId" || ':' || ${normalizedOrderIdSql(waitingOn("orderId"))}`;
// An exact wait can move from newer to preexisting after its successor
// repeats the wait. Both paths spend the same Purchase evidence revision.
const exactOrderRevision = sql`encode(sha256(convert_to('["order-wait",' || to_json(${exactOrderKey})::text || ',' || to_json(settled.evidence)::text || ']', 'UTF8')), 'hex')`;

/**
 * The newest evidence that settles what an unresolved outcome waits on, with
 * when it settled and its identity at that revision: a live, owner-eligible
 * Purchase holding the awaited order was created, first got that number or
 * gained an accepted source, or is the member's own at another Vendor (this
 * counts once, and only while the awaited Vendor has none); the awaited Email
 * was imported or linked; a live accepted bank transaction of the awaited
 * signed amount (on the awaited account when named) posted within 14 days of
 * the awaited date; the awaited Purchase gained an accepted source or a bank
 * allocation; or a live Purchase at the awaited Vendor and date with the
 * awaited total was created or gained an accepted source. No row while none
 * has.
 */
const waitedSourceSettledSql = sql`SELECT at, evidence, "vendorId" FROM (
  SELECT greatest(p."createdAt", newest_accepted."createdAt", numbered."createdAt") AS at,
    'purchase:' || p.id::text || ':' || CASE WHEN ${atAwaitedVendor(sql`p."vendorId"::text`)}
      THEN coalesce(newest_accepted.id::text, '') ELSE '' END AS evidence,
    coalesce(p."vendorId"::text, '') AS "vendorId"
  FROM ${purchase} p
  LEFT JOIN LATERAL (SELECT accepted.id, accepted."createdAt" FROM ${acceptedOrdersBoundToSql((id) => sql`${id} = p.id`)} accepted
    ORDER BY accepted."createdAt" DESC, accepted.id DESC LIMIT 1) newest_accepted ON true
  LEFT JOIN LATERAL (SELECT min(a."createdAt") AS "createdAt" FROM "AuditLog" a
    WHERE a."entityKind" = ${sqlEnumConstant(entitySchema, entitySchema.enum.purchase)}
      AND a."entityId" = p.id AND a.action = ${"update"}
      AND ${matchingOrderIdSql(sql`a.changes->'orderId'->>'to'`, waitingOn("orderId"))}) numbered ON true
  LEFT JOIN ${vendorAccount} account ON account.id = p."vendorAccountId" AND ${notDeleted("account")}
  WHERE ${waitingOn("kind")} = ${"order"}
    AND ${notDeleted("p")}
    AND ${matchingOrderIdSql(sql`p."orderId"`, waitingOn("orderId"))}
    AND ((coalesce(p."purchaserOverrideId", account."ledgerPartyId") IS NULL
        AND ${atAwaitedVendor(sql`p."vendorId"::text`)})
      OR coalesce(p."purchaserOverrideId", account."ledgerPartyId") = ${emailTable.ledgerPartyId})
  UNION ALL
  -- Late arrivals: a platform or order-status id recorded on a
  -- Purchase whose own order id differs, a ShopOrder printing the order, or a
  -- Shipment joining the Purchase that holds it. Each evidence string
  -- re-admits a wait once.
  SELECT x."createdAt", 'external-id:' || x.id::text, ${waitingOn("vendorId")}
  FROM "EntityExternalId" x
  JOIN ${purchase} p ON p.id = x."entityId" AND x."entityKind" = ${"purchase"} AND ${notDeleted("p")}
  LEFT JOIN ${vendorAccount} account ON account.id = p."vendorAccountId" AND ${notDeleted("account")}
  WHERE ${waitingOn("kind")} = ${"order"}
    AND ${notDeleted("x")}
    AND x.kind IN (${"platform_order_id"}, ${"order_status_token"})
    AND ${matchingOrderIdSql(sql`x."externalId"`, waitingOn("orderId"))}
    AND NOT ${matchingOrderIdSql(sql`coalesce(p."orderId", '')`, waitingOn("orderId"))}
    AND (${waitingOn("vendorId")} IS NULL OR p."vendorId"::text = ${waitingOn("vendorId")})
    AND (coalesce(p."purchaserOverrideId", account."ledgerPartyId") IS NULL
      OR coalesce(p."purchaserOverrideId", account."ledgerPartyId") = ${emailTable.ledgerPartyId})
  UNION ALL
  SELECT so."updatedAt", 'shop-order:' || so.id::text || ':' || coalesce(so."linkedPurchaseId"::text, ''), ${waitingOn("vendorId")}
  FROM "ShopOrder" so
  WHERE ${waitingOn("kind")} = ${"order"}
    AND ${notDeleted("so")}
    AND so."ledgerPartyId" = ${emailTable.ledgerPartyId}
    AND (${matchingOrderIdSql(sql`so."displayName"`, waitingOn("orderId"))}
      OR ${matchingOrderIdSql(sql`so."shopOrderId"`, waitingOn("orderId"))})
    AND (${waitingOn("vendorId")} IS NULL OR so."vendorId"::text = ${waitingOn("vendorId")})
  UNION ALL
  SELECT s."createdAt", 'shipment:' || s.id::text || ':' || p.id::text, ${waitingOn("vendorId")}
  FROM "Shipment" s
  JOIN ${purchase} p ON p.id = s."purchaseId" AND ${notDeleted("p")}
  LEFT JOIN ${vendorAccount} account ON account.id = p."vendorAccountId" AND ${notDeleted("account")}
  WHERE ${waitingOn("kind")} = ${"order"}
    AND ${notDeleted("s")}
    AND ${matchingOrderIdSql(sql`p."orderId"`, waitingOn("orderId"))}
    AND (${waitingOn("vendorId")} IS NULL OR p."vendorId"::text = ${waitingOn("vendorId")})
    AND (coalesce(p."purchaserOverrideId", account."ledgerPartyId") IS NULL
      OR coalesce(p."purchaserOverrideId", account."ledgerPartyId") = ${emailTable.ledgerPartyId})
  UNION ALL
  SELECT awaited."completedAt", 'email-outcome:' || awaited.id::text, ${waitingOn("vendorId")} FROM "RunOperation" awaited
  WHERE ${waitingOn("kind")} = ${"email"}
    AND awaited.kind = ${"target_outcome"} AND awaited.state = ${runStatus.enum.completed}
    AND awaited."hasMailOutcome" = true
    AND awaited."targetEntityId" = NULLIF(${waitingOn("emailId")}, '')::uuid
    AND awaited.result #>> '{mailOutcome,judgment,kind}' IN (${"imported"}, ${"linked"})
  UNION ALL
  SELECT greatest(t."createdAt", observation."createdAt", posted_audit."createdAt"),
    'transaction:' || t.id::text || ':' || coalesce(o."currentObservationId"::text, '') || ':posted' || coalesce(':' || posted_audit.id::text, ''), ${waitingOn("vendorId")}
  FROM "FinancialTransaction" t
  JOIN "SourceTransactionRecord" o ON o.id = o."eventId" AND o."retiredAt" IS NULL AND o."acceptedTransactionId" = t.id AND o."withdrawnAt" IS NULL
  LEFT JOIN "SourceTransactionRecord" observation ON observation.id = o."currentObservationId"
  LEFT JOIN LATERAL (
    SELECT a.id, a."createdAt" FROM "AuditLog" a
    WHERE a."entityKind" = ${sqlEnumConstant(entitySchema, entitySchema.enum.financialTransaction)}
      AND a."entityId" = t.id
      AND a.action = ${"update"}
      AND a.changes->'status'->>'to' = ${sqlEnumConstant(financialTransactionStatus, financialTransactionStatus.enum.posted)}
    ORDER BY a."createdAt" DESC, a.id DESC LIMIT 1
  ) posted_audit ON true
  WHERE ${waitingOn("kind")} = ${"payment"}
    AND ${notDeleted("t")}
    AND t.status = ${sqlEnumConstant(financialTransactionStatus, financialTransactionStatus.enum.posted)}
    AND t."amountMinor" = (${waitingOn("amountMinor")})::bigint
    AND coalesce(t."postedDate", t."transactionDate") BETWEEN (${waitingOn("on")})::date - 14 AND (${waitingOn("on")})::date + 14
    AND (${waitingOn("accountId")} IS NULL OR t."accountId"::text = ${waitingOn("accountId")})
  UNION ALL
  SELECT greatest(newest_accepted."createdAt", newest_allocation."createdAt"),
    'purchase:' || p.id::text || ':' || coalesce(newest_accepted.id::text, '') || ':' || coalesce(newest_allocation.id::text, ''), ${waitingOn("vendorId")}
  FROM ${purchase} p
  LEFT JOIN LATERAL (SELECT accepted.id, accepted."createdAt" FROM ${acceptedOrdersBoundToSql((id) => sql`${id} = p.id`)} accepted
    ORDER BY accepted."createdAt" DESC, accepted.id DESC LIMIT 1) newest_accepted ON true
  LEFT JOIN LATERAL (SELECT allocation.id, allocation."createdAt" FROM "FinancialTransactionAllocation" allocation
    WHERE allocation."purchaseId" = p.id AND ${notDeleted("allocation")}
    ORDER BY allocation."createdAt" DESC, allocation.id DESC LIMIT 1) newest_allocation ON true
  WHERE ${waitingOn("kind")} = ${"purchase"}
    AND ${notDeleted("p")} AND p.id = NULLIF(${waitingOn("purchaseId")}, '')::uuid
  UNION ALL
  SELECT greatest(p."createdAt", newest_accepted."createdAt"),
    'purchase:' || p.id::text || ':' || coalesce(newest_accepted.id::text, ''), ${waitingOn("vendorId")}
  FROM ${purchase} p
  LEFT JOIN LATERAL (SELECT accepted.id, accepted."createdAt" FROM ${acceptedOrdersBoundToSql((id) => sql`${id} = p.id`)} accepted
    ORDER BY accepted."createdAt" DESC, accepted.id DESC LIMIT 1) newest_accepted ON true
  WHERE ${waitingOn("kind")} = ${"receipt"}
    AND ${notDeleted("p")}
    AND p."vendorId"::text = ${waitingOn("vendorId")}
    AND p.date = (${waitingOn("on")})::date
    AND coalesce(p."statedTotalMinor", (SELECT sum(line."costMinor") FROM "Expense" line
      WHERE line."purchaseId" = p.id AND ${notDeleted("line")})) = (${waitingOn("totalMinor")})::bigint
) source WHERE at IS NOT NULL
  ORDER BY ${atAwaitedVendor(sql`source."vendorId"`)} DESC, at DESC, evidence LIMIT 1`;

/** Revalidate each original's exact wait under the admission write gate. */
async function currentExactOrderWaits(
  db: Database | DrizzleTransaction,
  sources: readonly RetainedMailRow[],
  wait: NonNullable<MailImportAdmission["waitRecheck"]>,
  revision: string,
  verified?: ReadonlyMap<string, string | null>,
) {
  const client = "rollback" in db ? db : getDb(db);
  const expected = requestedRows(
    sources.map((source) => ({
      email: source.emailId,
      checksum: source.rawChecksum,
      outcome: wait.group
        ? (wait.group.outcomes.get(source.id) ?? null)
        : wait.outcomeId,
    })),
    { email: "uuid", checksum: "text", outcome: "text" },
    "expected_wait",
  );
  const current = await client
    .select({ id: emailTable.id, vendorCode: vendor.shortcode })
    .from(emailTable)
    .innerJoin(expected.from, eq(emailTable.id, expected.col("email")))
    .innerJoin(sql`LATERAL (${newestWaitOutcome}) newest`, sql`true`)
    .innerJoin(run, sql`${run.id} = newest."runId"`)
    .innerJoin(sql`LATERAL (${waitedSourceSettledSql}) settled`, sql`true`)
    .leftJoin(
      vendor,
      and(
        sql`${vendor.id}::text = ${waitingOn("vendorId")}`,
        notDeleted(vendor),
      ),
    )
    .where(
      and(
        eq(emailTable.checksum, expected.col("checksum")),
        heldUnsettledSql(),
        noLiveMailImportHolder,
        notDeleted(emailTable),
        sql`newest.result #>> '{mailOutcome,id}' = ${expected.col("outcome")}`,
        exactOrderWait,
        wait.preexistingOrder
          ? preexistingOrderWait
          : sql`settled.at > newest."completedAt"`,
        sql`${exactOrderKey} = ${wait.orderKey}`,
        sql`settled.evidence = ${wait.evidence}`,
        wait.group
          ? sql`settled.at = ${wait.group.settledAt}::timestamp`
          : undefined,
        unattemptedSenderMapping(sql`${revision}`),
        inArray(run.purpose, ["mail_import", "file_import"]),
        inArray(run.status, ENDED_RUN_STATUSES),
        notDeleted(run),
        untouchedAutomaticUnresolved(
          false,
          wait.preexistingOrder ? undefined : sql`settled.at`,
          true,
          true,
        ),
      ),
    );
  const vendorsByEmail = new Map(
    current.map(({ id, vendorCode }) => [id, vendorCode]),
  );
  return sources.filter((source) => {
    if (!vendorsByEmail.has(source.emailId)) return false;
    if (!verified) return true;
    const sender = senderAddress(source.sender);
    const vendorCode = vendorsByEmail.get(source.emailId);
    return Boolean(sender && vendorCode && verified.get(sender) === vendorCode);
  });
}

const UNREADABLE_ORIGINAL = "The stored original could not be read.";
const UNREADABLE_RETRY_SECONDS = 60 * 60;

/** Tried again after an hour, then after as long as it has been unreadable, up to a day. */
const recentlyUnreadable = sql`coalesce((
  SELECT statement_timestamp() - max(failure."createdAt") < least(interval '1 day',
    greatest(interval '1 hour', max(failure."createdAt") - min(failure."createdAt")))
  FROM "EmailRetrievalFailure" failure
  WHERE failure."emailId" = ${emailTable.id} AND failure.error = ${UNREADABLE_ORIGINAL}), false)`;

/** The originals that can be read. Each other one is reported on its Email. */
async function readableOriginals(
  db: Database,
  rows: RetainedMailRow[],
  errors: unknown[],
): Promise<RetainedMail[]> {
  try {
    return await hydrateRetainedMailRows(rows);
  } catch (error) {
    const [row] = rows;
    if (!row) return [];
    if (rows.length > 1) {
      const half = rows.length >> 1;
      return [
        ...(await readableOriginals(db, rows.slice(0, half), errors)),
        ...(await readableOriginals(db, rows.slice(half), errors)),
      ];
    }
    errors.push(error);
    await recordEmailRetrievalFailure(db, {
      ledgerPartyId: row.ledgerPartyId,
      mailboxId: row.mailboxId,
      messageId: row.messageId,
      httpStatus: null,
      error: UNREADABLE_ORIGINAL,
    });
    return [];
  }
}

/**
 * Derives each pending Email's order keys before admission (storing keys a
 * claim would otherwise derive later) and splits the Emails into admission
 * groups: one group per order, without Emails whose order a live Mail import
 * already researches. Those wait for it, so a shipping notice never searches
 * for a confirmation another Run holds. Unreadable Emails are left out.
 */
async function orderKeyAdmission<
  Row extends {
    id: string;
    checksum: string;
    orderKeys: readonly string[] | null;
    keysChecksum: string | null;
    trackingKeys: typeof emailTable.$inferSelect.trackingKeys;
    sender: string | null;
    subject: string | null;
    structuredSignals: unknown;
  },
>(
  db: Database,
  transaction: PassPageTransaction,
  ledgerPartyId: string,
  pending: readonly Row[],
  errors: unknown[],
  claim: PassDeadline | undefined,
) {
  const partyId = parseEntityId("ledgerParty", ledgerPartyId);
  const stale = pending.filter((row) => {
    const signals = emailStructuredSignals.safeParse(row.structuredSignals);
    return (
      !row.orderKeys ||
      !row.trackingKeys ||
      row.keysChecksum !== row.checksum ||
      !signals.success ||
      signals.data.trackingIndexVersion !== 2 ||
      needsAmazonOrderKeyRefresh({ ...row, structuredSignals: signals.data })
    );
  });
  const staleIds = new Set(stale.map((row) => row.id));
  const derived = new Map<string, readonly string[]>();
  const unreadable = new Set<string>();
  if (stale.length) {
    const rows = await transaction((tx) =>
      readRetainedMailRows(tx, {
        ledgerPartyIds: [partyId],
        orderMailIds: stale.map((row) => row.id),
      }),
    );
    const originals = await readableOriginals(db, rows, errors);
    for (const { id } of rows)
      if (!originals.some((mail) => mail.id === id)) unreadable.add(id);
    // When a first failure's hold ends. After a longer one, the next sweep
    // retries. A sweep that begins before then still leaves these Emails out.
    if (unreadable.size)
      await wakePurchaseDiscovery("unreadable_original", "repair", {
        delaySeconds: UNREADABLE_RETRY_SECONDS,
        at: Date.now() + UNREADABLE_RETRY_SECONDS * 1000,
      });
    for (const [id, keys] of await transaction((tx) =>
      readEmailMailKeysForMails(tx, originals),
    ))
      derived.set(id, keys.orderKeys);
  }
  const keysOf = (row: Row) =>
    derived.get(row.id) ?? (staleIds.has(row.id) ? [] : (row.orderKeys ?? []));
  const printed = [...new Set(pending.flatMap(keysOf))];
  checkPassPageTime(claim);
  const held = printed.length
    ? await transaction((tx) => liveHeldOrderKeys(tx, partyId, printed))
    : [];
  return orderKeyAdmissionGroups(
    pending.filter((row) => !unreadable.has(row.id)),
    keysOf,
    new Set(held.flatMap((row) => row.orderKeys)),
  );
}

/**
 * Emails a live Mail import holds that print any of these order keys. Only
 * keys derived from the Email's current checksum count; stale keys may name
 * an order the Email no longer prints.
 */
async function liveHeldOrderKeys(
  db: Database,
  partyId: NonNullable<typeof run.$inferSelect.ledgerPartyId>,
  printed: readonly string[],
) {
  if (!printed.length) return [];
  const rows = await getDb(db)
    .select({
      orderMailId: emailTable.orderMailId,
      orderKeys: emailTable.orderKeys,
    })
    .from(emailTable)
    .innerJoin(run, eq(run.id, emailTable.runId))
    .where(
      and(
        eq(emailTable.ledgerPartyId, partyId),
        eq(run.purpose, "mail_import"),
        notInArray(run.status, [...ENDED_RUN_STATUSES]),
        notDeleted(run),
        notDeleted(emailTable),
        eq(emailTable.mailKeysChecksum, emailTable.checksum),
        sql`${emailTable.orderKeys} ?| ${textArrayParam(printed)}`,
      ),
    );
  return rows.map((row) => ({
    orderMailId: row.orderMailId,
    orderKeys: row.orderKeys ?? [],
  }));
}

/** Reads which selected Vendor, if any, each controlled source is proven to belong to. */
async function controlledVendorPartition(
  db: Database,
  vendorIds: readonly VendorId[],
  selected: readonly RetainedMailRow[],
  mailboxId: string,
): Promise<(source: RetainedMailRow) => VendorId | null> {
  if (
    !vendorIds.length ||
    selected.some((source) => source.mailboxId !== mailboxId)
  )
    throw new Error(
      "A controlled import admits only its selected Vendors' mailbox sources.",
    );
  const sellers = await readControlledSellers(db, vendorIds);
  return (source) => provenControlledVendor(vendorIds, sellers, source);
}

/**
 * A controlled import admits only sources proven to belong to one of its
 * Vendors, and leaves the rest retained for review; a first automatic
 * admission leaves out sources whose order a live Mail import holds.
 */
function admissionSources(
  tx: DrizzleTransaction,
  partyId: NonNullable<typeof run.$inferSelect.ledgerPartyId>,
  selected: RetainedMailRow[],
  scope: {
    controlledVendorOf?: (source: RetainedMailRow) => VendorId | null;
    firstAutomatic: boolean;
  },
  preloadedById?: ReadonlyMap<string, RetainedMail>,
) {
  const { controlledVendorOf } = scope;
  if (controlledVendorOf)
    return selected.filter((source) => controlledVendorOf(source) !== null);
  return scope.firstAutomatic
    ? withoutHeldOrders(tx, partyId, selected, preloadedById)
    : selected;
}

/**
 * Automatic admission rechecks order holders under the member lock: a Run
 * created after the pass read its order keys may now research a source's
 * order. Sources joined to a held order, transitively, wait for that Run; a
 * source the live Run already holds stays for ownership to settle.
 */
async function withoutHeldOrders(
  tx: DrizzleTransaction,
  partyId: NonNullable<typeof run.$inferSelect.ledgerPartyId>,
  sources: RetainedMailRow[],
  preloadedById?: ReadonlyMap<string, RetainedMail>,
) {
  const db = databaseForTransaction(tx);
  const stored = new Map(
    (
      await tx
        .select({
          orderMailId: emailTable.orderMailId,
          sender: emailTable.sender,
          subject: emailTable.subject,
          orderKeys: emailTable.orderKeys,
          trackingKeys: emailTable.trackingKeys,
          structuredSignals: emailTable.structuredSignals,
          checksum: emailTable.mailKeysChecksum,
        })
        .from(emailTable)
        .where(
          inArray(
            emailTable.orderMailId,
            sources.map((source) => source.id),
          ),
        )
    ).map((row) => [row.orderMailId, row]),
  );
  const keysById = new Map<string, readonly string[]>();
  const stale: RetainedMailRow[] = [];
  for (const source of sources) {
    const row = stored.get(source.id);
    const signals = emailStructuredSignals.safeParse(row?.structuredSignals);
    if (
      row?.orderKeys &&
      row.trackingKeys &&
      signals.success &&
      signals.data.trackingIndexVersion === 2 &&
      row.checksum === source.rawChecksum &&
      !needsAmazonOrderKeyRefresh({ ...row, structuredSignals: signals.data })
    ) {
      keysById.set(source.id, row.orderKeys);
    } else {
      stale.push(source);
    }
  }
  if (stale.length) {
    const hydratedStale = await Promise.all(
      stale.map(async (source): Promise<RetainedMail> => {
        const preloaded = preloadedById?.get(source.id);
        return preloaded && matchesPreloadedMail(source, preloaded)
          ? { ...source, content: preloaded.content }
          : hydrateRetainedMailRow(source);
      }),
    );
    const derived = await readEmailMailKeysForMails(db, hydratedStale);
    for (const [id, entry] of derived) keysById.set(id, entry.orderKeys);
  }
  const keysOf = (source: RetainedMailRow) => keysById.get(source.id) ?? [];
  const held = await liveHeldOrderKeys(db, partyId, [
    ...new Set(sources.flatMap(keysOf)),
  ]);
  if (!held.length) return sources;
  const holding = new Set(held.map((row) => row.orderMailId));
  const waiting = new Set(
    orderKeyAdmissionGroups(
      sources,
      keysOf,
      new Set(held.flatMap((row) => row.orderKeys)),
    ).deferred.map((source) => source.id),
  );
  return sources.filter(
    (source) => holding.has(source.id) || !waiting.has(source.id),
  );
}

/**
 * One read of the retained recheck page. It returns the admission its rows
 * need, to run after the read transaction ends, or null when it found none.
 */
type RetainedPageStep = {
  stage: number;
  read: (tx: Database) => Promise<(() => Promise<void>) | null>;
};

export const retainedAdmissionCursor = z.object({
  through: z.uuid(),
  mailbox: z.string().nullable(),
  stage: z.number().int().min(0).max(5),
  finished: z.array(z.string()),
  timedOut: z.array(z.string()).default([]),
});

/** The retained original at the Email's current checksum. */
export const readyOrderMailJoin = and(
  eq(orderMail.id, emailTable.orderMailId),
  eq(orderMail.rawChecksum, emailTable.checksum),
);

/**
 * Shared first-admission predicate for a live, never-imported related Email
 * whose retained content automatic import can pick up now (mailbox switches
 * aside). Needs `"OrderMail"` joined by `readyOrderMailJoin` and `"Run"`
 * left-joined on `"Email"."runId"`; a classification stamp holds nothing.
 * `pendingOnly` narrows to `status = 'pending'` (used by the newest-first pass
 * and queue stats); stage 0 of the sweep also picks up unowned `unsettled`
 * rows (`pendingOnly: false`).
 */
export const firstAdmissionEligibleSql = (options?: {
  storedSince?: Date;
  pendingOnly?: boolean;
}) =>
  and(
    notDeleted(emailTable),
    options?.storedSince
      ? gte(emailTable.createdAt, options.storedSince)
      : undefined,
    options?.pendingOnly !== false
      ? eq(emailTable.status, "pending")
      : notInArray(emailTable.status, ["excluded", "deleted"]),
    eq(emailTable.classification, "related"),
    or(
      isNull(emailTable.classificationVersion),
      ne(
        emailTable.classificationVersion,
        HISTORICAL_MAIL_SOURCE_IDENTITY_VERSION,
      ),
    ),
    retainedEmailImportContentCondition(),
    or(
      isNull(emailTable.runId),
      and(
        inArray(run.purpose, CLASSIFICATION_RUN_PURPOSES),
        eq(run.ledgerPartyId, emailTable.ledgerPartyId),
      ),
    ),
    sql`NOT ${importAttemptsExhaustedSql}`,
    sql`NOT ${recentlyUnreadable}`,
  );

/**
 * A live, never-imported related Email whose retained content first admission
 * can take now (mailbox switches aside). Needs `orderMail` joined by
 * `readyOrderMailJoin` and `run` left-joined on `Email.runId`; a
 * classification stamp holds nothing. `storedSince` leaves out older Emails.
 */
export const readyForMailImport = (storedSince?: Date) =>
  firstAdmissionEligibleSql({ storedSince, pendingOnly: true });

/** Stage 1 predicate: retained bytes changed after an untouched unresolved outcome. */
const changedEvidenceRecheckWhereSql = () =>
  and(
    eq(emailTable.status, "pending"),
    eq(emailTable.classification, "related"),
    eq(run.purpose, "mail_import"),
    inArray(run.status, ENDED_RUN_STATUSES),
    notDeleted(run),
    notDeleted(emailTable),
    retainedEmailImportContentCondition(),
    untouchedAutomaticUnresolved(true),
  );

/** Stage 2a predicate: a waited-on source settled after an unresolved wait outcome. */
const settledWaitRecheckWhereSql = () =>
  and(
    heldUnsettledSql(),
    eq(emailTable.classification, "related"),
    inArray(run.purpose, ["mail_import", "file_import"]),
    inArray(run.status, ENDED_RUN_STATUSES),
    notDeleted(run),
    noLiveMailImportHolder,
    notDeleted(emailTable),
    retainedEmailImportContentCondition(),
    sql`(settled.at > newest."completedAt" OR (${preexistingOrderWait}))`,
    // Admission's own eligibility: without it, a row admission refuses
    // is re-admitted on every discovery pass.
    sql`CASE WHEN ${preexistingOrderWait}
      THEN ${untouchedAutomaticUnresolved(false, undefined, true, true)}
      ELSE ${untouchedAutomaticUnresolved(false, sql`settled.at`, true, true)}
      END`,
    unattemptedSenderMapping(
      sql`CASE WHEN ${exactOrderWait} THEN ${exactOrderRevision}
        ELSE ${waitRecheckRevisionSql} END`,
    ),
  );

/** Stage 2b predicate: a member answered or a standing purchaser can settle a purchaser hold. */
const purchaserAnswerRecheckWhereSql = () =>
  and(
    heldUnsettledSql(),
    eq(emailTable.classification, "related"),
    inArray(run.purpose, ["mail_import", "file_import"]),
    inArray(run.status, ENDED_RUN_STATUSES),
    notDeleted(run),
    noLiveMailImportHolder,
    notDeleted(emailTable),
    retainedEmailImportContentCondition(),
    sql`((settled.evidence IS NULL AND (${canRecoverPurchaserGroup}))
      OR ((settled.at > newest."completedAt")
        AND (${unattemptedSenderMapping(waitRecheckRevisionSql)})))`,
  );

/** Stage 3 predicate: an agent-routed gap recorded under an older importer skill revision. */
const capabilityRecheckWhereSql = (
  importerRevision: string,
  unattempted: SQL = unattemptedSenderMapping(sql`${importerRevision}`),
) =>
  and(
    heldUnsettledSql(),
    eq(emailTable.classification, "related"),
    eq(run.purpose, "mail_import"),
    inArray(run.status, ENDED_RUN_STATUSES),
    ne(run.skillRevision, MAIL_IMPORT_SKILL_REVISION),
    notDeleted(run),
    notDeleted(emailTable),
    retainedEmailImportContentCondition(),
    recheckedGapSql,
    unattempted,
  );

/**
 * Matches `readMailSourceHolderRun`'s ownership criteria (caller supplies
 * `notDeleted(holderAlias)` in the enclosing `EXISTS`/`NOT EXISTS` predicate):
 * a Run at `emailTable.runId` belonging to the Email's party, or a
 * receipt-repair `mail_import` Run whose frozen sources include this original.
 */
const readMailSourceHolderMatchSql = (holderAlias: string) => {
  const h = sql.raw(holderAlias);
  return sql`${h}.id = ${emailTable.runId}
    AND (${h}."ledgerPartyId" = ${emailTable.ledgerPartyId}
      OR (${h}.purpose = ${"mail_import"}
        AND ${h}.input ? 'receiptRepair'
        AND ${h}.input->'sources' @> jsonb_build_array(jsonb_build_object('orderMailId', ${emailTable.orderMailId}::text))))`;
};

/** Whether `emailTable.runId` is an ended or retired `mail_import` holder. */
const endedMailImportHolderExistsSql = () => sql`EXISTS (
  SELECT 1 FROM "Run" holder
  WHERE ${notDeleted("holder")}
    AND ${readMailSourceHolderMatchSql("holder")}
    AND holder.purpose = ${"mail_import"}
    AND (holder."retiredAt" IS NOT NULL OR holder.status IN (${sql.join(
      ENDED_RUN_STATUSES.map((status) => sql`${status}`),
      sql`, `,
    )}))
)`;

/**
 * Whether `emailTable.runId` classifies as `"unowned"` in
 * `classifyMailSourceHolder` when `partitionOwnership` does not take the
 * ended/retired `mail_import` transfer branch. Because rechecks always carry a
 * `senderRevision`, `partitionOwnership` runs with `bounded = false` and does
 * not apply `importAttemptsExhausted`.
 */
const unownedRecheckHolderSql = () => sql`NOT EXISTS (
  SELECT 1 FROM "Run" holder
  WHERE ${notDeleted("holder")}
    AND ${readMailSourceHolderMatchSql("holder")}
    AND holder."retiredAt" IS NULL
    AND holder.purpose NOT IN (${sql.join(
      CLASSIFICATION_RUN_PURPOSES.map((purpose) => sql`${purpose}`),
      sql`, `,
    )})
    AND (holder.purpose = ${"mail_import"} OR holder.status NOT IN (${sql.join(
      ENDED_RUN_STATUSES.map((status) => sql`${status}`),
      sql`, `,
    )}))
)`;

/** Shared holder eligibility for purchaser-answer wait rechecks, matching `partitionOwnership`. */
const purchaserWaitHolderEligibleSql = (
  revisionSql: SQL,
  settledAtSql: SQL,
) => sql`CASE WHEN ${endedMailImportHolderExistsSql()} THEN (
  coalesce((SELECT holder.input->>'evidenceRevision' FROM "Run" holder WHERE holder.id = ${emailTable.runId}), '') <> ${revisionSql}
  AND ${recheckHolderEligibleSql({
    revision: revisionSql,
    sourceChanged: false,
    newEvidenceAt: settledAtSql,
    waitOutcome: true,
  })}
) ELSE (
  ${unownedRecheckHolderSql()}
) END`;

/**
 * Holder eligibility for Stage 2a settled-wait rechecks on top of
 * `settledWaitRecheckWhereSql` (which already enforces `recheckHolderEligibleSql`),
 * matching `partitionOwnership`'s ended-holder revision check and unowned branch.
 */
const settledWaitHolderEligibleSql = (revisionSql: SQL) =>
  sql`CASE WHEN ${endedMailImportHolderExistsSql()} THEN (
  coalesce((SELECT holder.input->>'evidenceRevision' FROM "Run" holder WHERE holder.id = ${emailTable.runId}), '') <> ${revisionSql}
) ELSE (
  ${unownedRecheckHolderSql()}
) END`;

/**
 * Shared attempt-instant expression for Stage 4 purchase-evidence retries:
 * an outcome-free attempt dates from its holder's end; evidence must also
 * postdate a member's cancel.
 */
const senderRecheckOutcomeAtSql = () =>
  sql<Date | null>`greatest(coalesce((SELECT max(prior."completedAt") FROM "RunOperation" prior
    WHERE prior."runId" = ${run.id} AND prior.kind = ${"target_outcome"} AND prior.state = ${runStatus.enum.completed}
    AND prior."targetEntityId" = ${emailTable.id}
    AND prior.result->${runTargetOutcomeReceipt.keyof().enum.target}::text->>'state' = ${"unresolved"}), ${run.endedAt}), CASE WHEN ${memberStoppedHolder} THEN ${run.endedAt} END)`;

/** Shared purchase-evidence matcher for Stage 4 retries (`importPendingEmails` + bucket context). */
function matchPurchaseEvidenceRechecks<
  T extends { vendorId: string; orderId: string; evidenceAt: string },
>(
  row: { vendorId: string; outcomeAt: Date | null },
  printed: ReadonlySet<string>,
  imported: readonly T[],
): T[] {
  return imported.filter(
    (candidate) =>
      candidate.vendorId === row.vendorId &&
      printed.has(normalizeOrderKey(candidate.orderId)) &&
      row.outcomeAt !== null &&
      new Date(candidate.evidenceAt) > row.outcomeAt,
  );
}

/** Shared context for `mailEmailImportBucketSql`, loaded by `loadMailImportBucketContext`. */
export type MailImportBucketContext = {
  importerRevision: string;
  /** Emails a Run already tried at `importerRevision`. */
  importerAttemptedEmailIds: readonly string[];
  enabledMailboxKeys: readonly string[];
  verifiedSenderEmailIds: readonly string[];
  verifiedStandingPurchaserEmailIds: readonly string[];
  verifiedPurchaseEvidenceEmailIds: readonly string[];
};

const emailMailboxKeySql = sql`(${emailTable.ledgerPartyId}::text || ':' || coalesce(${emailTable.mailboxId}, ''))`;

/**
 * Disjoint, complete 4-bucket classification for every live, related, unlinked
 * `"Email"` (including finished statuses `completed`, `excluded`, `deleted`),
 * expecting `"OrderMail"` left-joined by `readyOrderMailJoin` and `"Run"`
 * left-joined on `"Email"."runId"`.
 *
 * Explicit precedence (highest to lowest):
 * 1. Finished statuses: `excluded`/`deleted` -> `notImportable`; `completed`
 *    without a link -> `triedNoOrder`.
 * 2. `waiting`: genuinely active imports (`status = 'researching'` or held by
 *    a live `mail_import` Run), OR (when the Email's `(ledgerPartyId, mailboxId)`
 *    is a connected, enabled member mailbox) eligible for any automatic
 *    admission/recheck stage after final admission checks (Stage 0 first
 *    admission, Stage 1 changed evidence, Stage 2 settled wait / verified
 *    purchaser answer, Stage 3 importer capability revision with member-review
 *    protections, Stage 4 verified new sender mapping or purchase-evidence
 *    retry).
 * 3. `failed`: not finished and not `waiting`, and `Email."funnelFailed"` is true.
 * 4. `triedNoOrder`: not finished, not `waiting`, and not `failed`, and an
 *    ended import read it without finding an order (`status = 'unsettled'` or
 *    held unsettled by an ended `mail_import` Run).
 * 5. `notImportable`: everything else (missing/disposed original, attempts
 *    exhausted, recently unreadable, identity-blocked, disabled/disconnected
 *    mailbox never-imported mail, or non-admissible hold).
 */
export function mailEmailImportBucketSql(
  options: MailImportBucketContext,
): SQL {
  const mailboxGateSql =
    options.enabledMailboxKeys.length > 0
      ? sql`${emailMailboxKeySql} = ANY(${textArrayParam(options.enabledMailboxKeys)})`
      : sql`false`;
  const settledWaitRevisionSql = sql`CASE WHEN ${exactOrderWait} THEN ${exactOrderRevision}
    ELSE ${waitRecheckRevisionSql} END`;
  const settledWaitExists = sql`EXISTS (
    SELECT 1
    FROM LATERAL (${newestWaitOutcome}) newest
    JOIN "Run" ON "Run".id = newest."runId" AND ${notDeleted("Run")}
    JOIN LATERAL (${waitedSourceSettledSql}) settled ON true
    WHERE ${settledWaitRecheckWhereSql()}
      AND ${settledWaitHolderEligibleSql(settledWaitRevisionSql)}
  )`;
  const directPurchaserAnswerExists = sql`EXISTS (
    SELECT 1
    FROM LATERAL (${newestPurchaserQuestion}) newest
    JOIN "Run" ON "Run".id = newest."runId" AND ${notDeleted("Run")}
    LEFT JOIN LATERAL (${purchaserAnsweredSql}) settled ON true
    WHERE ${purchaserAnswerRecheckWhereSql()}
      AND settled.evidence IS NOT NULL
      AND settled.evidence NOT LIKE ${"standing-purchaser:%"}
      AND ${purchaserWaitHolderEligibleSql(waitRecheckRevisionSql, sql`settled.at`)}
  )`;
  const verifiedStandingPurchaserSql =
    options.verifiedStandingPurchaserEmailIds.length > 0
      ? sql`${emailTable.id} = ANY(${uuidArrayParam(options.verifiedStandingPurchaserEmailIds)})`
      : sql`false`;
  const importerUnattempted =
    options.importerAttemptedEmailIds.length > 0
      ? sql`NOT (${emailTable.id} = ANY(${uuidArrayParam(options.importerAttemptedEmailIds)}))`
      : sql`true`;
  const capabilityRecheckExists = sql`EXISTS (
    SELECT 1
    FROM LATERAL (${newestUnresolvedOutcome}) newest
    WHERE ${capabilityRecheckWhereSql(options.importerRevision, importerUnattempted)}
      AND coalesce(${run.input}->>'evidenceRevision', '') <> ${options.importerRevision}
      AND ${recheckHolderEligibleSql({
        revision: sql`${options.importerRevision}`,
        sourceChanged: false,
        waitOutcome: false,
        unattempted: importerUnattempted,
      })}
  )`;
  const verifiedSenderRecheck =
    options.verifiedSenderEmailIds.length > 0
      ? sql`${emailTable.id} = ANY(${uuidArrayParam(options.verifiedSenderEmailIds)})`
      : sql`false`;
  const verifiedPurchaseEvidenceSql =
    options.verifiedPurchaseEvidenceEmailIds.length > 0
      ? sql`${emailTable.id} = ANY(${uuidArrayParam(options.verifiedPurchaseEvidenceEmailIds)})`
      : sql`false`;

  return sql`CASE
    WHEN ${emailTable.status} IN (${"excluded"}, ${"deleted"}) THEN ${"notImportable"}
    WHEN ${emailTable.status} = ${"completed"} THEN ${"triedNoOrder"}
    WHEN (
      ${emailTable.status} = ${"researching"}
      OR NOT (${noLiveMailImportHolder})
      OR (
        ${mailboxGateSql}
        AND ${orderMail.id} IS NOT NULL
        AND (
          (${firstAdmissionEligibleSql({ pendingOnly: false })})
          OR (${changedEvidenceRecheckWhereSql()})
          OR (${settledWaitExists})
          OR (${directPurchaserAnswerExists})
          OR (${verifiedStandingPurchaserSql})
          OR (${capabilityRecheckExists})
          OR (${verifiedSenderRecheck})
          OR (${verifiedPurchaseEvidenceSql})
        )
      )
    ) THEN ${"waiting"}
    WHEN ${emailTable.funnelFailed} THEN ${"failed"}
    WHEN (
      ${emailTable.status} = ${"unsettled"}
      OR (
        ${run.id} IS NOT NULL
        AND ${run.purpose} = ${"mail_import"}
        AND ${notDeleted(run)}
        AND ${inArray(run.status, ENDED_RUN_STATUSES)}
        AND (${heldUnsettledSql()})
      )
    ) THEN ${"triedNoOrder"}
    ELSE ${"notImportable"}
  END`;
}

/** Candidate senders of unlinked related non-finished emails held by ended mail_import Runs (exported for EXPLAIN tests). */
export function buildMailImportBucketSendersSql(
  unlinkedStates: readonly string[],
  options?: {
    enabledMailboxKeys?: readonly string[];
    ledgerPartyId?: LedgerPartyId;
  },
) {
  const mailboxFilter = options?.enabledMailboxKeys
    ? options.enabledMailboxKeys.length > 0
      ? sql`AND (e."ledgerPartyId"::text || ':' || coalesce(e."mailboxId", '')) = ANY(${textArrayParam(options.enabledMailboxKeys)})`
      : sql`AND false`
    : sql``;
  const partyFilter = options?.ledgerPartyId
    ? sql`AND e."ledgerPartyId" = ${options.ledgerPartyId}::uuid`
    : sql``;
  return sql`
    SELECT DISTINCT ${senderAddressSql(sql`e.sender`)} AS sender
    FROM "Email" e
    JOIN "Run" r ON r.id = e."runId"
    WHERE ${notDeleted("e")}
      AND e."linkState" = ANY(${textArrayParam(unlinkedStates)})
      AND e.classification = ${"related"}
      AND e.status IN (${"pending"}, ${"unsettled"})
      AND e."orderMailId" IS NOT NULL
      AND ${notDeleted("r")}
      AND r.purpose = ${"mail_import"}
      AND r.status IN (${sql.join(
        ENDED_RUN_STATUSES.map((status) => sql`${status}`),
        sql`, `,
      )})
      AND ${senderAddressSql(sql`e.sender`)} IS NOT NULL
      ${mailboxFilter}
      ${partyFilter}
  `;
}

/**
 * The Emails `unattemptedSenderMapping` refuses at one revision, read from its
 * Runs once. Most rechecks share the importer revision, so testing each Email
 * against every one of those Runs took 20 seconds at household scale.
 */
// includes-deleted: disposed Run inputs still prove that this source was attempted.
async function attemptedEmailIdsAtRevision(
  db: Database,
  revision: string,
  ledgerPartyId?: LedgerPartyId,
): Promise<string[]> {
  const { rows } = await getDb(db).execute<{ id: string }>(sql`
    WITH attempted_sources AS MATERIALIZED (
      SELECT DISTINCT attempted."ledgerPartyId", source->>'orderMailId' AS "orderMailId", source->>'checksum' AS checksum
      FROM "Run" attempted, jsonb_array_elements(coalesce(attempted.input->'sources', '[]'::jsonb)) source
      WHERE attempted.input->>'evidenceRevision' = ${revision}
        ${ledgerPartyId ? sql`AND attempted."ledgerPartyId" = ${ledgerPartyId}::uuid` : sql``}
    )
    SELECT e.id
    FROM attempted_sources source
    JOIN "Email" e ON e."orderMailId"::text = source."orderMailId"
      AND e."ledgerPartyId" = source."ledgerPartyId"
      AND e.checksum = source.checksum`);
  return rows.map((row) => row.id);
}

/** Connected member mailboxes whose mail import switch is currently enabled. */
async function enabledMemberMailboxKeys(
  db: Database,
  ledgerPartyId?: LedgerPartyId,
): Promise<string[]> {
  const [mailboxes, settings] = await settleAll([
    listMemberMailboxes(db),
    readMailImportSettings(db),
  ]);
  const enabled = new Set(settings.enabledMailboxes);
  return mailboxes.flatMap((row) =>
    row.userId &&
    enabled.has(row.mailboxId) &&
    (!ledgerPartyId || row.ledgerPartyId === ledgerPartyId)
      ? [mailboxKey(row)]
      : [],
  );
}

/** Bounded concurrency for R2 original reads during a read-only overview bucket load. */
const BUCKET_ORIGINAL_READ_CONCURRENCY = 4;

/**
 * Fixed cap on stored-original reads per bucket resolver during a single
 * overview page load, so a large backlog cannot stall or time out the
 * read-only overview. Past it, the DB checks alone decide.
 */
const BUCKET_ORIGINAL_READ_CAP = 20;

/**
 * Resolve bounded standing-purchaser wait recheck candidates using the exact
 * same `readStandingPurchaserRecheck` proof and `partitionOwnership` holder
 * checks that `importPendingEmails` + `admitMailImport` enforce.
 *
 * All DB-only checks run first (verified member address, recorded
 * `purchaserGroup` revision/holder eligibility, and standing-account timestamp
 * / holder upper bounds for recovery candidates) so only viable candidates
 * touch stored originals. Surviving reads run with bounded concurrency
 * (`BUCKET_ORIGINAL_READ_CONCURRENCY`) and a fixed cap
 * (`BUCKET_ORIGINAL_READ_CAP`) per load. Past the cap, a candidate whose
 * purchaser group is recorded counts as waiting on its DB checks alone; one
 * whose group only its original can prove stays not-waiting. Unreadable
 * originals are omitted without failing the overview while DB errors propagate.
 */
async function resolveVerifiedStandingPurchaserEmailIds(
  db: Database,
  unlinkedStates: readonly string[],
  enabledMailboxKeys: readonly string[],
  ledgerPartyId?: LedgerPartyId,
): Promise<string[]> {
  if (enabledMailboxKeys.length === 0) return [];
  const standingParties = await getDb(db)
    .selectDistinct({ ledgerPartyId: vendorAccount.ledgerPartyId })
    .from(vendorAccount)
    .where(
      and(
        eq(vendorAccount.standingMailPurchaser, true),
        notDeleted(vendorAccount),
        ledgerPartyId
          ? eq(vendorAccount.ledgerPartyId, ledgerPartyId)
          : undefined,
      ),
    );
  if (standingParties.length === 0) return [];
  const standingBoundsSql = sql`SELECT max(account."updatedAt") AS "maxUpdatedAt"
    FROM "VendorAccount" account
    WHERE account."ledgerPartyId" = ${emailTable.ledgerPartyId}
      AND account."standingMailPurchaser"
      AND ${notDeleted("account")}
      AND (${orderMail.vendorId} IS NULL OR account."vendorId" = ${orderMail.vendorId})
      AND account."updatedAt" > newest."completedAt"`;
  const candidates = await getDb(db)
    .select({
      emailId: emailTable.id,
      rawChecksum: orderMail.rawChecksum,
      outcomeId: sql<string>`newest.result #>> '{mailOutcome,id}'`,
      evidence: sql<string | null>`settled.evidence`,
    })
    .from(emailTable)
    .innerJoin(orderMail, readyOrderMailJoin)
    .innerJoin(sql`LATERAL (${newestPurchaserQuestion}) newest`, sql`true`)
    .innerJoin(run, sql`${run.id} = newest."runId"`)
    .leftJoin(sql`LATERAL (${purchaserAnsweredSql}) settled`, sql`true`)
    .leftJoin(
      sql`LATERAL (${standingBoundsSql}) standing_bounds`,
      sql`settled.evidence IS NULL`,
    )
    .where(
      and(
        sql`${emailTable.linkState} = ANY(${textArrayParam(unlinkedStates)})`,
        inArray(emailTable.status, HELD_UNSETTLED_STATUSES),
        inArray(
          emailTable.ledgerPartyId,
          standingParties.map((row) => row.ledgerPartyId),
        ),
        sql`${emailMailboxKeySql} = ANY(${textArrayParam(enabledMailboxKeys)})`,
        purchaserAnswerRecheckWhereSql(),
        sql`EXISTS (
          SELECT 1 FROM "LedgerParty" lp
          JOIN ${user} u ON u.id = lp."userId"
          WHERE lp.id = ${emailTable.ledgerPartyId}
            AND lp.kind = ${"member"}
            AND ${notDeleted("lp")}
            AND u.email_verified = true
        )`,
        sql`(
          (settled.evidence LIKE ${"standing-purchaser:%"}
            AND ${purchaserWaitHolderEligibleSql(waitRecheckRevisionSql, sql`settled.at`)})
          OR (settled.evidence IS NULL
            AND standing_bounds."maxUpdatedAt" IS NOT NULL
            AND CASE WHEN ${endedMailImportHolderExistsSql()}
              THEN (${untouchedAutomaticUnresolved(false, sql`standing_bounds."maxUpdatedAt"`, true, true)} AND ${heldUnsettledSql()})
              ELSE (${unownedRecheckHolderSql()})
            END)
        )`,
      ),
    )
    .orderBy(asc(emailTable.id));
  if (candidates.length === 0) return [];

  if (candidates.length > BUCKET_ORIGINAL_READ_CAP) {
    log.warn("Standing purchaser bucket check hit original read cap", {
      cap: BUCKET_ORIGINAL_READ_CAP,
      candidateCount: candidates.length,
      unreadCount: candidates.length - BUCKET_ORIGINAL_READ_CAP,
    });
  }
  // A group with no recorded proof is only known from its original, so those
  // use the reads first.
  const ordered = [
    ...candidates.filter((row) => row.evidence === null),
    ...candidates.filter((row) => row.evidence !== null),
  ];
  const toCheck = ordered.slice(0, BUCKET_ORIGINAL_READ_CAP);

  const verifiedRecordedIds: string[] = ordered
    .slice(BUCKET_ORIGINAL_READ_CAP)
    .flatMap((row) => (row.evidence === null ? [] : [row.emailId]));
  const verifiedRecovered: {
    emailId: string;
    revision: string;
    settledAt: string;
  }[] = [];
  const checked = await mapConcurrently(
    toCheck,
    BUCKET_ORIGINAL_READ_CONCURRENCY,
    async (row) => {
      const standing = await readStandingPurchaserRecheck(
        db,
        row.emailId,
        row.rawChecksum,
        row.outcomeId,
        {
          onUnreadableOriginal: (error) => {
            log.warn(
              "Skipping standing-purchaser bucket candidate with unreadable original",
              {
                errorName: error instanceof Error ? error.name : typeof error,
              },
            );
          },
        },
      );
      if (!standing) return null;
      if (row.evidence !== null) {
        if (standing.evidence !== row.evidence) return null;
        return { kind: "recorded" as const, emailId: row.emailId };
      }
      return {
        kind: "recovered" as const,
        emailId: row.emailId,
        revision: await waitRecheckRevision({
          outcomeId: row.outcomeId,
          evidence: standing.evidence,
        }),
        settledAt: standing.updatedAt.toISOString(),
      };
    },
  );
  for (const item of checked) {
    if (!item) continue;
    if (item.kind === "recorded") verifiedRecordedIds.push(item.emailId);
    else verifiedRecovered.push(item);
  }
  if (verifiedRecovered.length === 0) return verifiedRecordedIds;

  const checks = requestedRows(
    verifiedRecovered,
    { emailId: "uuid", revision: "text", settledAt: "timestamp" },
    "standing_check",
  );
  const admittedRecovered = await getDb(db)
    .selectDistinct({ id: emailTable.id })
    .from(emailTable)
    .innerJoin(checks.from, eq(emailTable.id, checks.col("emailId")))
    .innerJoin(
      run,
      sql`${run.id} = coalesce((SELECT wait."runId" FROM (${newestUnresolvedAnyRun}) wait), ${emailTable.runId})`,
    )
    .where(
      and(
        unattemptedSenderMapping(checks.col("revision")),
        purchaserWaitHolderEligibleSql(
          checks.col("revision"),
          checks.col("settledAt"),
        ),
      ),
    );
  return [...verifiedRecordedIds, ...admittedRecovered.map((row) => row.id)];
}

/**
 * Stage 4 emails whose sender has a new verified mapping, matched as one set:
 * testing every Email against the identity list inside the bucket expression
 * took seconds at household scale.
 */
async function resolveVerifiedSenderEmailIds(
  db: Database,
  unlinkedStates: readonly string[],
  enabledMailboxKeys: readonly string[],
  verifiedSenderIdentities: readonly SenderRecheckIdentity[],
  ledgerPartyId?: LedgerPartyId,
): Promise<string[]> {
  if (verifiedSenderIdentities.length === 0) return [];
  const rows = await getDb(db)
    .selectDistinct({ id: emailTable.id })
    .from(emailTable)
    .innerJoin(orderMail, readyOrderMailJoin)
    .innerJoin(run, eq(run.id, emailTable.runId))
    .innerJoin(emailSenderOnce(), sql`true`)
    .innerJoin(
      senderIdentityRows(verifiedSenderIdentities),
      sql`email_sender.sender = sender_identity.sender`,
    )
    .where(
      and(
        sql`${emailTable.linkState} = ANY(${textArrayParam(unlinkedStates)})`,
        inArray(emailTable.status, HELD_UNSETTLED_STATUSES),
        sql`${emailMailboxKeySql} = ANY(${textArrayParam(enabledMailboxKeys)})`,
        ledgerPartyId ? eq(emailTable.ledgerPartyId, ledgerPartyId) : undefined,
        senderRecheckable(),
        newSenderMapping(),
      ),
    );
  return rows.map((row) => row.id);
}

/**
 * Resolve bounded Stage 4 purchase-evidence retries using the exact same order-key, `importedPurchaseRechecks` + effective-owner
 * (`purchaseOwnerMatchesPartySql`), revision, and `recheckHolderEligibleSql`
 * rules as `importPendingEmails` + `verifyLockedSenderRecheck` (read-only).
 *
 * All DB checks (including effective ownership, revision, and holder
 * eligibility) run before any stored original is hydrated. Surviving R2 reads
 * run with bounded concurrency (`BUCKET_ORIGINAL_READ_CONCURRENCY`) and a
 * fixed cap (`BUCKET_ORIGINAL_READ_CAP`) per load: candidates past the cap
 * count as waiting on the DB checks alone, and unreadable/truncated originals
 * are omitted without failing the overview.
 *
 * `purchaseMatchedSenders` holds each Email (with its sender) whose order
 * matches newer purchase evidence, whoever owns it: Stage 4 then retries only
 * on that purchase, never on the sender mapping alone.
 */
async function resolveVerifiedPurchaseEvidenceEmailIds(
  db: Database,
  unlinkedStates: readonly string[],
  enabledMailboxKeys: readonly string[],
  verifiedSenderIdentities: readonly SenderRecheckIdentity[],
  ledgerPartyId?: LedgerPartyId,
): Promise<{
  waitingEmailIds: string[];
  purchaseMatchedSenders: ReadonlyMap<string, string>;
}> {
  const purchaseMatchedSenders = new Map<string, string>();
  const none = { waitingEmailIds: [], purchaseMatchedSenders };
  if (
    enabledMailboxKeys.length === 0 ||
    verifiedSenderIdentities.length === 0
  ) {
    return none;
  }
  const senderRows = await getDb(db)
    .select({
      emailId: emailTable.id,
      id: orderMail.id,
      ledgerPartyId: emailTable.ledgerPartyId,
      checksum: emailTable.checksum,
      sender: sql<string>`sender_identity.sender`,
      vendorId: sql<string>`sender_identity."vendorId"`,
      subject: emailTable.subject,
      receivedAt: emailTable.receivedAt,
      orderKeys: emailTable.orderKeys,
      trackingKeys: emailTable.trackingKeys,
      structuredSignals: emailTable.structuredSignals,
      mailKeysChecksum: emailTable.mailKeysChecksum,
      contentObjectKey: orderMail.contentObjectKey,
      headers: orderMail.headers,
      ownerEvidenceRevision: sql<
        string | null
      >`${run.input}->>'evidenceRevision'`,
      outcomeAt: senderRecheckOutcomeAtSql().mapWith(runOperation.completedAt),
    })
    .from(emailTable)
    .innerJoin(orderMail, readyOrderMailJoin)
    .innerJoin(run, eq(run.id, emailTable.runId))
    .innerJoin(emailSenderOnce(), sql`true`)
    .innerJoin(
      senderIdentityRows(verifiedSenderIdentities),
      sql`email_sender.sender = sender_identity.sender`,
    )
    .where(
      and(
        sql`${emailTable.linkState} = ANY(${textArrayParam(unlinkedStates)})`,
        inArray(emailTable.status, HELD_UNSETTLED_STATUSES),
        sql`${emailMailboxKeySql} = ANY(${textArrayParam(enabledMailboxKeys)})`,
        ledgerPartyId ? eq(emailTable.ledgerPartyId, ledgerPartyId) : undefined,
        senderRecheckable(),
      ),
    )
    .orderBy(asc(emailTable.id));
  if (senderRows.length === 0) return none;

  const isCompleteReadableOriginal = async (row: {
    contentObjectKey: string | null;
    headers: Record<string, string> | null;
  }) => {
    try {
      const hydrated = await hydrateRetainedMailRow(row);
      const content = mailReadContent(hydrated.content, {});
      return !content.truncated && content.nextByteOffset === null;
    } catch (error) {
      log.warn(
        "Skipping purchase-evidence bucket candidate with unreadable original",
        {
          errorName: error instanceof Error ? error.name : typeof error,
        },
      );
      return false;
    }
  };

  type PreparedRow = (typeof senderRows)[number] & {
    printed: ReadonlySet<string>;
  };
  const byParty = new Map<LedgerPartyId, PreparedRow[]>();
  const rowByEmailId = new Map<string, PreparedRow>();
  for (const row of senderRows) {
    if (!row.outcomeAt) continue;
    const signals = emailStructuredSignals.safeParse(row.structuredSignals);
    const hasFreshKeys =
      Boolean(row.orderKeys) &&
      Boolean(row.trackingKeys) &&
      signals.success &&
      signals.data.trackingIndexVersion === 2 &&
      row.mailKeysChecksum === row.checksum &&
      !needsAmazonOrderKeyRefresh({
        sender: row.sender,
        subject: row.subject,
        orderKeys: row.orderKeys,
        structuredSignals: signals.data,
      });

    // Mail not indexed yet counts as tried until it is: a page load must not
    // read stored originals in bulk.
    if (!hasFreshKeys) continue;
    const keys = row.orderKeys ?? [];
    if (keys.length === 0) continue;
    const prepared: PreparedRow = { ...row, printed: new Set(keys) };
    const list = byParty.get(row.ledgerPartyId) ?? [];
    list.push(prepared);
    byParty.set(row.ledgerPartyId, list);
    rowByEmailId.set(row.emailId, prepared);
  }
  if (byParty.size === 0) return none;

  const pendingChecks: {
    emailId: string;
    revision: string;
    evidenceAt: string;
  }[] = [];
  for (const [partyId, partyRows] of byParty) {
    const orderIds = [...new Set(partyRows.flatMap((row) => [...row.printed]))];
    const vendorIds = [...new Set(partyRows.map((row) => row.vendorId))];
    const requested = { orderIds, vendorIds };
    const [matched, imported] = await settleAll([
      importedPurchaseRechecks(db, partyId, requested),
      importedPurchaseRechecks(db, partyId, requested, {
        requireEffectiveOwner: true,
      }),
    ]);
    if (matched.length === 0) continue;
    for (const row of partyRows) {
      if (matchPurchaseEvidenceRechecks(row, row.printed, matched).length > 0)
        purchaseMatchedSenders.set(row.emailId, row.sender);
      const relevant = matchPurchaseEvidenceRechecks(
        row,
        row.printed,
        imported,
      );
      if (relevant.length === 0) continue;
      for (const candidate of relevant) {
        const purchase = {
          purchaseId: candidate.purchaseId,
          orderId: candidate.orderId,
          evidenceFingerprint: candidate.evidenceFingerprint,
        };
        const revision = await senderRecheckRevision({
          sender: row.sender,
          vendorId: row.vendorId,
          purchase,
        });
        if (row.ownerEvidenceRevision === revision) continue;
        pendingChecks.push({
          emailId: row.emailId,
          revision,
          evidenceAt: candidate.evidenceAt,
        });
      }
    }
  }
  if (pendingChecks.length === 0) return none;

  const checks = requestedRows(
    pendingChecks,
    { emailId: "uuid", revision: "text", evidenceAt: "timestamp" },
    "purchase_recheck",
  );
  const admitted = await getDb(db)
    .selectDistinct({ id: emailTable.id })
    .from(emailTable)
    .innerJoin(checks.from, eq(emailTable.id, checks.col("emailId")))
    .innerJoin(run, eq(run.id, emailTable.runId))
    .where(
      and(
        sql`coalesce(${run.input}->>'evidenceRevision', '') <> ${checks.col("revision")}`,
        recheckHolderEligibleSql({
          revision: checks.col("revision"),
          sourceChanged: false,
          newEvidenceAt: checks.col("evidenceAt"),
          waitOutcome: false,
        }),
      ),
    )
    .orderBy(asc(emailTable.id));
  if (admitted.length === 0) return none;

  const noObjectReadIds: string[] = [];
  const needsObjectRead: PreparedRow[] = [];
  for (const { id } of admitted) {
    const row = rowByEmailId.get(id);
    if (!row) continue;
    if (row.contentObjectKey) needsObjectRead.push(row);
    else noObjectReadIds.push(id);
  }
  if (needsObjectRead.length > BUCKET_ORIGINAL_READ_CAP) {
    log.warn("Purchase-evidence bucket check hit original read cap", {
      cap: BUCKET_ORIGINAL_READ_CAP,
      candidateCount: needsObjectRead.length,
      unreadCount: needsObjectRead.length - BUCKET_ORIGINAL_READ_CAP,
    });
  }
  const toRead = needsObjectRead.slice(0, BUCKET_ORIGINAL_READ_CAP);
  const readableIds = (
    await mapConcurrently(
      toRead,
      BUCKET_ORIGINAL_READ_CONCURRENCY,
      async (row) =>
        (await isCompleteReadableOriginal(row)) ? row.emailId : null,
    )
  ).filter((id): id is EmailId => id !== null);
  return {
    waitingEmailIds: [
      ...noObjectReadIds,
      ...readableIds,
      ...needsObjectRead
        .slice(BUCKET_ORIGINAL_READ_CAP)
        .map((row) => row.emailId),
    ],
    purchaseMatchedSenders,
  };
}

/**
 * Load the shared inputs needed by `mailEmailImportBucketSql`: the current
 * importer capability revision, connected & enabled member mailboxes, verified
 * sender-recheck identities, and bounded standing-purchaser / purchase-evidence
 * retry sets.
 */
export async function loadMailImportBucketContext(
  db: Database,
  unlinkedStates: readonly string[],
  options?: { ledgerPartyId?: LedgerPartyId },
): Promise<MailImportBucketContext> {
  const importerRevision = await capabilityRevision();
  const [enabledMailboxKeys, importerAttemptedEmailIds] = await settleAll([
    enabledMemberMailboxKeys(db, options?.ledgerPartyId),
    attemptedEmailIdsAtRevision(db, importerRevision, options?.ledgerPartyId),
  ]);
  if (enabledMailboxKeys.length === 0) {
    return {
      importerRevision,
      importerAttemptedEmailIds,
      enabledMailboxKeys,
      verifiedSenderEmailIds: [],
      verifiedStandingPurchaserEmailIds: [],
      verifiedPurchaseEvidenceEmailIds: [],
    };
  }
  const [senderRows, verifiedStandingPurchaserEmailIds] = await settleAll([
    getDb(db)
      .execute<{ sender: string }>(
        buildMailImportBucketSendersSql(unlinkedStates, {
          enabledMailboxKeys,
          ledgerPartyId: options?.ledgerPartyId,
        }),
      )
      .then((res) => res.rows),
    resolveVerifiedStandingPurchaserEmailIds(
      db,
      unlinkedStates,
      enabledMailboxKeys,
      options?.ledgerPartyId,
    ),
  ]);
  const candidateSenders = senderRows
    .map((row) => row.sender)
    .filter((sender) => sender && !broadcastSender(sender));
  if (candidateSenders.length === 0) {
    return {
      importerRevision,
      importerAttemptedEmailIds,
      enabledMailboxKeys,
      verifiedSenderEmailIds: [],
      verifiedStandingPurchaserEmailIds,
      verifiedPurchaseEvidenceEmailIds: [],
    };
  }
  const attributions = await readSenderAttributions(db, candidateSenders);
  const verifiedSenderIdentities = await Promise.all(
    attributions
      .filter(
        (
          row,
        ): row is (typeof attributions)[number] & {
          vendorId: NonNullable<(typeof attributions)[number]["vendorId"]>;
        } => row.state === "verified" && row.vendorId !== null,
      )
      .map(async (row) => ({
        sender: row.sender,
        vendorId: row.vendorId,
        revision: await senderRecheckRevision({
          sender: row.sender,
          vendorId: row.vendorId,
        }),
      })),
  );
  const [senderEmailIds, { waitingEmailIds, purchaseMatchedSenders }] =
    await settleAll([
      resolveVerifiedSenderEmailIds(
        db,
        unlinkedStates,
        enabledMailboxKeys,
        verifiedSenderIdentities,
        options?.ledgerPartyId,
      ),
      resolveVerifiedPurchaseEvidenceEmailIds(
        db,
        unlinkedStates,
        enabledMailboxKeys,
        verifiedSenderIdentities,
        options?.ledgerPartyId,
      ),
    ]);
  // The front-of-queue pass retries a recently changed Vendor's senders on the
  // mapping alone, whatever purchase the Email matches.
  const prioritySenders = new Set(
    purchaseMatchedSenders.size > 0
      ? (await recentSenderMappings(db)).flatMap(({ sender, vendorId }) =>
          verifiedSenderIdentities.some(
            (row) => row.sender === sender && row.vendorId === vendorId,
          )
            ? [sender]
            : [],
        )
      : [],
  );
  return {
    importerRevision,
    importerAttemptedEmailIds,
    enabledMailboxKeys,
    verifiedSenderEmailIds: senderEmailIds.filter((id) => {
      const sender = purchaseMatchedSenders.get(id);
      return sender === undefined || prioritySenders.has(sender);
    }),
    verifiedStandingPurchaserEmailIds,
    verifiedPurchaseEvidenceEmailIds: waitingEmailIds,
  };
}

/** Whether any Email waits for first Mail import admission. */
export async function hasEmailReadyForMailImport(
  db: Database,
  storedSince?: Date,
) {
  const [row] = await getDb(db)
    .select({ id: emailTable.id })
    .from(emailTable)
    .innerJoin(orderMail, readyOrderMailJoin)
    .leftJoin(run, eq(run.id, emailTable.runId))
    .where(readyForMailImport(storedSince))
    .limit(1);
  return row !== undefined;
}

/** Sender mappings to try, as rows. `priority` orders the front-of-queue pass. */
type SenderRecheckIdentity = {
  sender: string;
  vendorId: string;
  revision: string;
  priority?: number;
};
const senderIdentityRows = (identities: readonly SenderRecheckIdentity[]) =>
  sql`jsonb_to_recordset(${JSON.stringify(identities)}::jsonb) AS sender_identity(sender text, "vendorId" text, revision text, priority int)`;

/**
 * The Email's normalized sender, computed once. As a join filter it ran for
 * every Email × identity pair.
 */
const emailSenderOnce = () =>
  sql`LATERAL (SELECT ${senderAddressSql(emailTable.sender)} AS sender OFFSET 0) email_sender`;

/**
 * An Email an ended Mail import left unsettled, with no purchase evidence
 * since. Needs `run` joined on `Email.runId`. The retained sender recheck and
 * the front-of-queue pass both read it, so they never disagree.
 */
const senderRecheckable = () =>
  and(
    heldUnsettledSql(),
    eq(emailTable.classification, "related"),
    or(
      isNull(emailTable.classificationVersion),
      ne(
        emailTable.classificationVersion,
        HISTORICAL_MAIL_SOURCE_IDENTITY_VERSION,
      ),
    ),
    eq(run.purpose, "mail_import"),
    inArray(run.status, ENDED_RUN_STATUSES),
    notDeleted(run),
    notDeleted(emailTable),
    retainedEmailImportContentCondition(),
    untouchedAutomaticUnresolved(false, undefined, false),
    sql`NOT ${recentlyUnreadable}`,
    sql`NOT EXISTS (SELECT 1 FROM (${emailLinkedPurchaseEvidenceSql()}) evidence WHERE evidence.kind IN (${emailLinkEvidenceKind.enum.accepted}, ${emailLinkEvidenceKind.enum.linked}))`,
  );

/** The joined `sender_identity` alone is new evidence for the Email. */
const newSenderMapping = () =>
  sql<boolean>`(${unattemptedSenderMapping(sql`sender_identity.revision`)} AND coalesce(${run.input}->>'evidenceRevision', '') <> sender_identity.revision AND NOT ${memberStoppedHolder} AND NOT ${claimedWithSenderVendor(sql`sender_identity."vendorId"`)})`;

/** How recently a Vendor changed for its senders to go to the front of the queue. */
const PRIORITY_SENDER_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const PRIORITY_VENDOR_LIMIT = 25;

/** Senders of recently changed Vendors, the newest change first. */
async function recentSenderMappings(
  db: Database,
  updatedSince = new Date(Date.now() - PRIORITY_SENDER_WINDOW_MS),
) {
  const vendors = await getDb(db)
    .select({ vendorId: vendor.shortcode, senders: vendor.orderEmailSenders })
    .from(vendor)
    .where(
      and(
        notDeleted(vendor),
        sql`cardinality(${vendor.orderEmailSenders}) > 0`,
        gte(vendor.updatedAt, updatedSince),
      ),
    )
    .orderBy(desc(vendor.updatedAt), asc(vendor.id))
    .limit(PRIORITY_VENDOR_LIMIT);
  const vendorOf = new Map<string, string>();
  for (const { vendorId, senders } of vendors)
    for (const value of senders) {
      const sender = senderAddress(value);
      if (sender && !broadcastSender(sender) && !vendorOf.has(sender))
        vendorOf.set(sender, vendorId);
    }
  return Promise.all(
    [...vendorOf].map(async ([sender, vendorId], priority) => ({
      sender,
      vendorId,
      priority,
      revision: await senderRecheckRevision({ sender, vendorId }),
    })),
  );
}

type PrioritySenderMapping = Awaited<
  ReturnType<typeof recentSenderMappings>
>[number];

/** Emails the given sender mappings unblock. */
const prioritySenderEmails = (identities: readonly PrioritySenderMapping[]) =>
  and(
    // Reads `Email_sender_address_idx`.
    sql`${senderAddressSql(emailTable.sender)} = ANY(${textArrayParam(identities.map(({ sender }) => sender))})`,
    senderRecheckable(),
    newSenderMapping(),
  );

/**
 * The recent mappings that unblock an Email in an open mailbox and whose
 * sender names that one Vendor. One read finds the senders with such an Email
 * and one read attributes them all, however many are disputed. Senders without
 * one are never attributed: that reads every accepted source, and most pages
 * have none waiting.
 */
async function verifiedPrioritySenders(
  tx: Database,
  mappings: readonly PrioritySenderMapping[],
  claim?: PassDeadline,
): Promise<{ identities: PrioritySenderMapping[]; mailboxes: OpenMailbox[] }> {
  const none = { identities: [], mailboxes: [] };
  if (!mappings.length) return none;
  const waiting = await getDb(tx)
    .selectDistinct({
      sender: sql<string>`sender_identity.sender`,
      ledgerPartyId: emailTable.ledgerPartyId,
      mailboxId: emailTable.mailboxId,
    })
    .from(emailTable)
    .innerJoin(orderMail, readyOrderMailJoin)
    .innerJoin(run, eq(run.id, emailTable.runId))
    .innerJoin(emailSenderOnce(), sql`true`)
    .innerJoin(
      senderIdentityRows(mappings),
      sql`email_sender.sender = sender_identity.sender`,
    )
    .where(prioritySenderEmails(mappings));
  if (!waiting.length) return none;
  const mailboxes = await openMemberMailboxes(tx, claim);
  const open = new Set(mailboxes.map(mailboxKey));
  const senders = [
    ...new Set(
      waiting.flatMap((row) => (open.has(mailboxKey(row)) ? [row.sender] : [])),
    ),
  ];
  if (!senders.length) return none;
  checkPassPageTime(claim);
  const vendorOf = new Map(
    (await readSenderAttributions(tx, senders)).flatMap((row) =>
      row.state === "verified" ? [[row.sender, row.vendorId] as const] : [],
    ),
  );
  return {
    identities: mappings.filter(
      ({ sender, vendorId }) => vendorOf.get(sender) === vendorId,
    ),
    mailboxes,
  };
}

/** Emails a recent sender mapping unblocks, the newest mapping first. */
async function readPrioritySenderRechecks(
  tx: Database,
  mappings: readonly PrioritySenderMapping[],
  skipped: ReadonlySet<string>,
  claim?: PassDeadline,
  limit = MAIL_IMPORT_SOURCE_CAP,
) {
  if (limit <= 0) return [];
  const { identities, mailboxes } = await verifiedPrioritySenders(
    tx,
    mappings,
    claim,
  );
  if (!identities.length) return [];
  checkPassPageTime(claim);
  const mailboxOf = new Map(
    mailboxes.map((mailbox) => [mailboxKey(mailbox), mailbox]),
  );
  const rows = await getDb(tx)
    .select({
      id: orderMail.id,
      emailId: emailTable.id,
      ledgerPartyId: emailTable.ledgerPartyId,
      mailboxId: emailTable.mailboxId,
      sender: sql<string>`sender_identity.sender`,
      vendorId: sql<string>`sender_identity."vendorId"`,
      revision: sql<string>`sender_identity.revision`,
    })
    .from(emailTable)
    .innerJoin(orderMail, readyOrderMailJoin)
    .innerJoin(run, eq(run.id, emailTable.runId))
    .innerJoin(emailSenderOnce(), sql`true`)
    .innerJoin(
      senderIdentityRows(identities),
      sql`email_sender.sender = sender_identity.sender`,
    )
    .where(
      and(
        sql`(${emailTable.ledgerPartyId}::text || ':' || ${emailTable.mailboxId}) = ANY(${textArrayParam([...mailboxOf.keys()])})`,
        prioritySenderEmails(identities),
        skipped.size
          ? sql`NOT (${emailTable.id} = ANY(${uuidArrayParam([...skipped])}))`
          : undefined,
      ),
    )
    .orderBy(
      sql`sender_identity.priority`,
      sql`${emailTable.receivedAt} DESC NULLS LAST`,
      asc(emailTable.id),
    )
    .limit(limit);
  return rows.flatMap((row) => {
    const mailbox = mailboxOf.get(mailboxKey(row));
    return mailbox ? [{ ...row, mailbox }] : [];
  });
}

/**
 * Whether a sender mapping changed since `updatedSince` (by default, in the
 * whole priority window) unblocks an Email the front-of-queue pass can admit.
 */
export async function hasPrioritySenderRecheckCandidates(
  db: Database,
  updatedSince?: Date,
): Promise<boolean> {
  const mappings = await recentSenderMappings(db, updatedSince);
  if (!mappings.length) return false;
  const { identities } = await withPassPageTransaction(
    db,
    (tx) => verifiedPrioritySenders(tx, mappings),
    undefined,
    RETAINED_STATEMENT_MS,
    RETAINED_PAGE_TRANSACTION_MS,
  );
  return identities.length > 0;
}

/**
 * The Mail import queue as the newest-first pass sees it: Emails ready for
 * first admission with their received-time span, live Run slots, and per-member
 * breakdown keyed by LedgerParty shortcode.
 */
export async function readMailImportQueue(db: Database) {
  const readyRows = await getDb(db)
    .select({
      ledgerPartyId: ledgerParty.shortcode,
      count: sql<number>`count(*)::int`,
      oldest: sql<Date | null>`min(${emailTable.receivedAt})`.mapWith(
        emailTable.receivedAt,
      ),
      newest: sql<Date | null>`max(${emailTable.receivedAt})`.mapWith(
        emailTable.receivedAt,
      ),
    })
    .from(emailTable)
    .innerJoin(orderMail, readyOrderMailJoin)
    .innerJoin(ledgerParty, eq(ledgerParty.id, emailTable.ledgerPartyId))
    .leftJoin(run, eq(run.id, emailTable.runId))
    .where(readyForMailImport())
    .groupBy(ledgerParty.shortcode);
  const activeRows = await getDb(db)
    .select({
      ledgerPartyId: ledgerParty.shortcode,
      count: sql<number>`count(*)::int`,
    })
    .from(run)
    .leftJoin(ledgerParty, eq(ledgerParty.id, run.ledgerPartyId))
    .where(
      and(
        eq(run.purpose, "mail_import"),
        eq(run.status, "running"),
        notDeleted(run),
        isNull(run.retiredAt),
      ),
    )
    .groupBy(ledgerParty.shortcode);
  let readyToImport = 0;
  let oldestReadyReceivedAt: Date | null = null;
  let newestReadyReceivedAt: Date | null = null;
  const byMember = new Map<
    string,
    { readyToImport: number; activeRuns: number }
  >();
  for (const row of readyRows) {
    readyToImport += row.count;
    if (
      row.oldest &&
      (!oldestReadyReceivedAt || row.oldest < oldestReadyReceivedAt)
    ) {
      oldestReadyReceivedAt = row.oldest;
    }
    if (
      row.newest &&
      (!newestReadyReceivedAt || row.newest > newestReadyReceivedAt)
    ) {
      newestReadyReceivedAt = row.newest;
    }
    byMember.set(row.ledgerPartyId, {
      readyToImport: row.count,
      activeRuns: 0,
    });
  }
  let activeRuns = 0;
  for (const row of activeRows) {
    activeRuns += row.count;
    if (row.ledgerPartyId) {
      const existing = byMember.get(row.ledgerPartyId) ?? {
        readyToImport: 0,
        activeRuns: 0,
      };
      existing.activeRuns += row.count;
      byMember.set(row.ledgerPartyId, existing);
    }
  }
  return {
    readyToImport,
    oldestReadyReceivedAt,
    newestReadyReceivedAt,
    activeRuns,
    maxActiveRuns: MAX_ACTIVE_MAIL_IMPORT_RUNS,
    byMember,
  };
}

/**
 * Position of the newest-first pending pass: the last fully walked page's
 * final `(receivedAt, id)`, Emails of the current page that already failed
 * admission, and whether the pass drained. `receivedAt` keeps Postgres's own
 * text so microsecond timestamps compare exactly.
 */
export const pendingAdmissionCursor = z.object({
  receivedAt: z.string().nullable().default(null),
  afterId: z.uuid().nullable().default(null),
  skipped: z.array(z.uuid()).default([]),
  done: z.boolean().default(false),
});

type PendingAdmissionCursor = z.infer<typeof pendingAdmissionCursor>;

/**
 * This many Emails that cannot be admitted end the confirmed-sender pass and
 * leave the rest to the sweep, so its cursor always fits a queue message.
 */
const PRIORITY_SENDER_SKIP_LIMIT = 500;

/**
 * Progress of the confirmed-sender pass. An admitted Email leaves the pass's
 * query by itself, so only the ones it could not admit need remembering.
 */
export const prioritySenderCursor = z
  .object({
    /** Emails that failed or were refused, left to the recheck sweep. */
    skipped: z.array(z.uuid()).default([]),
    /** Emails whose admission used up a whole page: each is next tried alone. */
    alone: z.array(z.uuid()).default([]),
    done: z.boolean().default(false),
  })
  .transform(({ skipped, alone, done }) => {
    const uniqueSkipped = [...new Set(skipped)].slice(
      0,
      PRIORITY_SENDER_SKIP_LIMIT,
    );
    if (done || uniqueSkipped.length >= PRIORITY_SENDER_SKIP_LIMIT) {
      return {
        skipped: uniqueSkipped,
        alone: [],
        done: true,
      };
    }
    const skippedSet = new Set(uniqueSkipped);
    const uniqueAlone = [...new Set(alone)]
      .filter((id) => !skippedSet.has(id))
      .slice(0, MAIL_IMPORT_SOURCE_CAP);
    return {
      skipped: uniqueSkipped,
      alone: uniqueAlone,
      done: false,
    };
  });

type PrioritySenderCursor = z.infer<typeof prioritySenderCursor>;

/** Fresh Emails read per newest-first page. */
const PENDING_PAGE_SIZE = 50;

/**
 * Fresh Emails pack into Runs of this size, so a wave of pending mail fills
 * every coordinator slot (4 × 8) while keeping each Run well under the
 * ten-minute capacity wait window and Cloudflare DO memory budget. One order's
 * group still stays whole, up to the fifty-source cap.
 */
const PENDING_ADMISSION_BATCH_SIZE = 8;

/** Packs order groups into batches of `size`; a larger group keeps its own batch. */
function packAdmissionBatches<Row>(
  groups: readonly (readonly Row[])[],
  size: number,
): Row[][] {
  const groupLimit = MAIL_IMPORT_SOURCE_CAP;
  const batches: Row[][] = [];
  let batch: Row[] = [];
  for (const group of groups)
    for (let start = 0; start < group.length; start += groupLimit) {
      const part = group.slice(start, start + groupLimit);
      if (batch.length && batch.length + part.length > size) {
        batches.push(batch);
        batch = [];
      }
      batch.push(...part);
    }
  if (batch.length) batches.push(batch);
  return batches;
}

const afterPendingPosition = (cursor: PendingAdmissionCursor) => {
  if (!cursor.afterId) return undefined;
  const id = emailId.parse(cursor.afterId);
  if (cursor.receivedAt === null)
    return and(isNull(emailTable.receivedAt), lt(emailTable.id, id));
  const at = sql`${cursor.receivedAt}::timestamp`;
  return or(
    sql`${emailTable.receivedAt} < ${at}`,
    and(sql`${emailTable.receivedAt} = ${at}`, lt(emailTable.id, id)),
    isNull(emailTable.receivedAt),
  );
};

const mailboxKey = (row: { ledgerPartyId: string; mailboxId: string | null }) =>
  `${row.ledgerPartyId}:${row.mailboxId ?? ""}`;

type OpenMailbox = {
  ledgerPartyId: LedgerPartyId;
  mailboxId: string;
  userId: string;
};

/** Member mailboxes that automatic admission may take Emails from now. */
async function openMemberMailboxes(
  tx: Database,
  claim: PassDeadline | undefined,
): Promise<OpenMailbox[]> {
  const open: OpenMailbox[] = [];
  for (const {
    userId: actorId,
    ledgerPartyId,
    mailboxId,
  } of await listMemberMailboxes(tx)) {
    if (!actorId) continue;
    checkPassPageTime(claim);
    if (!(await mailImportEnabled(tx, mailboxId))) continue;
    checkPassPageTime(claim);
    if (await mailImportHeldBack(tx, ledgerPartyId)) continue;
    open.push({ ledgerPartyId, mailboxId, userId: actorId });
  }
  return open;
}

/** Admits one recheck batch, unless the page is out of time or slots. */
async function admitRecheck(
  db: Database,
  input: MailImportAdmission,
  claim: PassDeadline | undefined,
) {
  checkPassPageTime(claim);
  if (!(await hasMailImportRunCapacity(db)))
    throw new MailImportCapacityReachedError();
  return admitMailImport(db, input, claim);
}

/**
 * Admits never-imported `pending` Emails newest first, ahead of the UUID
 * recheck sweep, so fresh mail never waits behind old unsettled backlog. It
 * keeps the first-admission rules: one order's Emails share a Run and orders
 * a live Mail import researches wait for it. `progress` holds the resumable
 * position when capacity or the page budget interrupts the pass.
 */
async function admitNewestPendingEmails(
  db: Database,
  transaction: PassPageTransaction,
  progress: { cursor: PendingAdmissionCursor },
  claim: PassDeadline | undefined,
  errors: unknown[],
): Promise<void> {
  const targets = await transaction((tx) => openMemberMailboxes(tx, claim));
  const drained = { receivedAt: null, afterId: null, skipped: [], done: true };
  if (!targets.length) {
    progress.cursor = drained;
    return;
  }
  const targetOf = new Map(
    targets.map((target) => [mailboxKey(target), target]),
  );
  const skipped = new Set(progress.cursor.skipped);
  for (;;) {
    const position = progress.cursor;
    const page = await transaction((tx) =>
      getDb(tx)
        .select({
          id: orderMail.id,
          emailId: emailTable.id,
          checksum: orderMail.rawChecksum,
          orderKeys: emailTable.orderKeys,
          trackingKeys: emailTable.trackingKeys,
          sender: emailTable.sender,
          subject: emailTable.subject,
          structuredSignals: emailTable.structuredSignals,
          keysChecksum: emailTable.mailKeysChecksum,
          ledgerPartyId: emailTable.ledgerPartyId,
          mailboxId: emailTable.mailboxId,
          receivedAt: sql<string | null>`${emailTable.receivedAt}::text`,
        })
        .from(emailTable)
        .innerJoin(orderMail, readyOrderMailJoin)
        .leftJoin(run, eq(run.id, emailTable.runId))
        .where(
          and(
            sql`(${emailTable.ledgerPartyId}::text || ':' || ${emailTable.mailboxId}) = ANY(${textArrayParam(targets.map(mailboxKey))})`,
            readyForMailImport(),
            afterPendingPosition(position),
            skipped.size
              ? sql`NOT (${emailTable.id} = ANY(${uuidArrayParam([...skipped])}))`
              : undefined,
          ),
        )
        .orderBy(
          sql`${emailTable.receivedAt} DESC NULLS LAST`,
          desc(emailTable.id),
        )
        .limit(PENDING_PAGE_SIZE),
    );
    // Newest first within each mailbox; mailboxes in order of their newest Email.
    const byTarget = new Map<string, typeof page>();
    for (const row of page) {
      const key = mailboxKey(row);
      byTarget.set(key, [...(byTarget.get(key) ?? []), row]);
    }
    for (const [key, rows] of byTarget) {
      const target = targetOf.get(key);
      if (!target) continue;
      const { groups } = await orderKeyAdmission(
        db,
        transaction,
        target.ledgerPartyId,
        rows,
        errors,
        claim,
      );
      const groupOf = new Map(
        groups.flatMap((group) => group.map((row) => [row.id, group[0]!.id])),
      );
      await admitBatchesWithSplit(
        packAdmissionBatches(groups, PENDING_ADMISSION_BATCH_SIZE),
        {
          groupOf: (row) => groupOf.get(row.id) ?? row.id,
          beforeAttempt: async () => {
            checkPassPageTime(claim);
            if (!(await hasMailImportRunCapacity(db)))
              throw new MailImportCapacityReachedError();
          },
          admitItems: async (items) => {
            await admitMailImport(
              db,
              {
                ledgerPartyId: target.ledgerPartyId,
                userId: target.userId,
                mailboxId: target.mailboxId,
                automatic: true,
                selection: "backlog",
                messageIds: items.map(({ id }) => id),
              },
              claim,
            );
          },
          onSingletonError: (item, error) => {
            errors.push(error);
            skipped.add(item.emailId);
            progress.cursor = { ...position, skipped: [...skipped] };
          },
        },
      );
    }
    const last = page.at(-1);
    if (!last || page.length < PENDING_PAGE_SIZE) {
      progress.cursor = drained;
      return;
    }
    skipped.clear();
    progress.cursor = {
      receivedAt: last.receivedAt,
      afterId: last.emailId,
      skipped: [],
      done: false,
    };
  }
}

/**
 * Admits rows in batches. A failed batch retries group by group, then row by
 * row so one failing item never blocks the rest.
 */
async function admitBatchesWithSplit<Row>(
  batches: readonly (readonly Row[])[],
  options: {
    groupOf: (row: Row) => string;
    beforeAttempt?: () => Promise<void>;
    admitItems: (items: readonly Row[]) => Promise<void>;
    onSingletonError: (item: Row, error: unknown) => void;
  },
): Promise<void> {
  const admitOrSplit = async (items: readonly Row[]): Promise<void> => {
    await options.beforeAttempt?.();
    try {
      await options.admitItems(items);
    } catch (error) {
      if (error instanceof MailImportCapacityReachedError) throw error;
      rethrowPassPageControl(error);
      if (items.length === 1) {
        options.onSingletonError(items[0]!, error);
        return;
      }
      const split = new Map<string, Row[]>();
      for (const row of items) {
        const group = options.groupOf(row);
        split.set(group, [...(split.get(group) ?? []), row]);
      }
      const parts =
        split.size > 1 ? [...split.values()] : items.map((row) => [row]);
      for (const part of parts) await admitOrSplit(part);
    }
  };
  for (const batch of batches) await admitOrSplit(batch);
}

/** What one page's batches share: what they finished, and what failed. */
function batchAdmission({
  finished,
  timedOut,
  errors,
}: {
  finished: Set<string>;
  timedOut: Set<string>;
  errors: unknown[];
}) {
  const recordItemError = (id: string, error: unknown) => {
    errors.push(error);
    const code = findPgError(error)?.code;
    if (code === "57014" || code === "57P05" || code === "25P04")
      timedOut.add(id);
  };
  /**
   * Admits rows in batches. Rows of one group share a batch whenever the
   * group fits, and a failed batch retries group by group, then row by row.
   */
  return async <Row extends { id: string }>(
    rows: readonly Row[],
    admitItems: (items: readonly Row[]) => Promise<object>,
    revision = "",
    groupOf: (row: Row) => string = (row) => row.id,
  ) => {
    const key = (row: Row) => `${revision}:${row.id}`;
    const remaining = rows.filter(
      (row) => !timedOut.has(row.id) && !finished.has(key(row)),
    );
    const groups = new Map<string, Row[]>();
    for (const row of remaining)
      groups.set(groupOf(row), [...(groups.get(groupOf(row)) ?? []), row]);
    // A resumed page keeps its frozen boundary. Its individual publications
    // can still shrink without losing the unprocessed suffix.
    const batches = packAdmissionBatches(
      [...groups.values()],
      MAIL_IMPORT_SOURCE_CAP,
    );
    await admitBatchesWithSplit(batches, {
      groupOf,
      admitItems: async (items) => {
        await admitItems(items);
        for (const row of items) finished.add(key(row));
      },
      onSingletonError: (item, error) => {
        recordItemError(item.id, error);
        finished.add(key(item));
      },
    });
  };
}

/** Half of what is left of the page. */
const halfPassPage = (claim: PassDeadline): PassDeadline => {
  const now = Date.now();
  return { deadline: now + (passDeadlineMs(claim) - now) / 2 };
};

/**
 * Admits the Emails that a recent sender mapping unblocks, ahead of the UUID
 * recheck sweep, so a confirmed sender never waits behind an importer
 * revision's backlog. An Email that admission refuses or fails is skipped for
 * the rest of the pass and stays with the sweep's own sender recheck. A pass
 * cut off by its time or by full slots resumes from the returned cursor.
 */
async function admitPrioritySenderRechecks(
  db: Database,
  cursor: PrioritySenderCursor,
  claim: PassDeadline | undefined,
  errors: unknown[],
  /** Leave the sweep half the page, so refusals cannot keep it from moving. */
  sharesPage: boolean,
): Promise<{
  cursor: PrioritySenderCursor;
  stopped: "interrupted" | "capacity" | null;
}> {
  const drained = { skipped: [], alone: [], done: true };
  const skipped = new Set<string>();
  for (const id of cursor.skipped) {
    if (skipped.size >= PRIORITY_SENDER_SKIP_LIMIT) break;
    skipped.add(id);
  }
  const capReached = (): PrioritySenderCursor => ({
    skipped: [...skipped],
    alone: [],
    done: true,
  });
  if (skipped.size >= PRIORITY_SENDER_SKIP_LIMIT)
    return { cursor: capReached(), stopped: null };
  let alone = cursor.alone;
  /** The Emails of the last admission this page began. */
  let begun: readonly string[] = [];
  let progressed = false;
  const skip = (emailIds: readonly string[]) => {
    for (const id of emailIds) {
      if (skipped.size >= PRIORITY_SENDER_SKIP_LIMIT) break;
      skipped.add(id);
    }
    progressed = true;
  };
  try {
    const mappings = await recentSenderMappings(db);
    if (!mappings.length) return { cursor: drained, stopped: null };
    const passClaim = claim && sharesPage ? halfPassPage(claim) : claim;
    while (skipped.size < PRIORITY_SENDER_SKIP_LIMIT) {
      const batchLimit = Math.min(
        MAIL_IMPORT_SOURCE_CAP,
        PRIORITY_SENDER_SKIP_LIMIT - skipped.size,
      );
      if (batchLimit <= 0) return { cursor: capReached(), stopped: null };
      const rows = await withPassPageTransaction(
        db,
        (tx) =>
          readPrioritySenderRechecks(
            tx,
            mappings,
            skipped,
            passClaim,
            batchLimit,
          ),
        passClaim,
        RETAINED_STATEMENT_MS,
        RETAINED_PAGE_TRANSACTION_MS,
      );
      const groups = new Map<string, typeof rows>();
      for (const row of rows) {
        const key = alone.includes(row.emailId)
          ? row.emailId
          : `${row.revision}:${mailboxKey(row)}`;
        groups.set(key, [...(groups.get(key) ?? []), row]);
      }
      const admitBatch = batchAdmission({
        finished: new Set(),
        timedOut: new Set(),
        errors,
      });
      for (const group of groups.values()) {
        if (skipped.size >= PRIORITY_SENDER_SKIP_LIMIT) break;
        const { mailbox, sender, vendorId } = group[0]!;
        await admitBatch(group, async (items) => {
          if (skipped.size >= PRIORITY_SENDER_SKIP_LIMIT) return [];
          // Emails the page had no time to begin are not held against them.
          checkPassPageTime(passClaim);
          begun = items.map(({ emailId }) => emailId);
          try {
            const runs = await admitRecheck(
              db,
              {
                ...mailbox,
                automatic: true,
                selection: "confirmed_sender",
                messageIds: items.map(({ id }) => id),
                senderRecheck: { sender, vendorId },
              },
              passClaim,
            );
            const admitted = new Set(
              runs.flatMap(({ created, row }) =>
                created
                  ? mailResearchRunInput
                      .parse(row.input)
                      .sources.map(({ orderMailId }) => orderMailId)
                  : [],
              ),
            );
            skip(
              items.flatMap(({ id, emailId }) =>
                admitted.has(id) ? [] : [emailId],
              ),
            );
            return runs;
          } catch (error) {
            // A larger batch is retried in parts, which find the one at fault.
            if (
              items.length === 1 &&
              !(error instanceof MailImportCapacityReachedError) &&
              !(error instanceof PassPageBudgetError)
            )
              skip(begun);
            throw error;
          }
        });
      }
      if (skipped.size >= PRIORITY_SENDER_SKIP_LIMIT)
        return { cursor: capReached(), stopped: null };
      if (rows.length < batchLimit) break;
    }
    return {
      cursor:
        skipped.size >= PRIORITY_SENDER_SKIP_LIMIT ? capReached() : drained,
      stopped: null,
    };
  } catch (error) {
    const interrupted = error instanceof PassPageBudgetError;
    if (!interrupted && !(error instanceof MailImportCapacityReachedError)) {
      // An extra pass never ends the sweep, whose recheck covers these Emails.
      errors.push(error);
      return { cursor: drained, stopped: null };
    }
    // One admission used up the page. Tried again the same way it could use up
    // every page, so its Emails go one by one, and one that does so alone is
    // skipped.
    if (interrupted && !progressed && begun.length) {
      if (begun.length === 1 && alone.includes(begun[0]!)) skip(begun);
      else alone = [...begun];
    }
    if (skipped.size >= PRIORITY_SENDER_SKIP_LIMIT) {
      return {
        cursor: capReached(),
        stopped: interrupted ? null : "capacity",
      };
    }
    return {
      cursor: {
        skipped: [...skipped],
        alone: alone
          .filter((id) => !skipped.has(id))
          .slice(0, MAIL_IMPORT_SOURCE_CAP),
        done: false,
      },
      stopped: interrupted ? "interrupted" : "capacity",
    };
  }
}

/**
 * One discovery page of Mail import admission: first the newest-first pass
 * over never-imported `pending` Emails, then (once it drains) the Emails a
 * recent sender mapping unblocks, then one page of the UUID-ordered sweep
 * that also rechecks unsettled Emails. The first two are the front of the
 * queue, finished once `pending.done` and `prioritySenders.done`. A sender pass
 * that used up its half of the page leaves the sweep the other half, so the
 * sweep can reach its end (`sweepDone`) while confirmed senders still wait.
 */
export async function importPendingEmails(
  db: Database,
  options: {
    after?: string | null;
    learnSenders?: boolean;
    resume?: z.infer<typeof retainedAdmissionCursor> | null;
    pending?: PendingAdmissionCursor | null;
    prioritySenders?: PrioritySenderCursor | null;
    /** Run the front of the queue alone, without the recheck sweep. */
    newestOnly?: boolean;
    /** Restrict the unsettled recheck pass to these exact Email IDs (targeted mode). */
    targetEmailIds?: readonly EmailId[];
    /** Skip deploy-only capability upgrades when running a targeted change check. */
    skipCapabilityRecheck?: boolean;
    claim?: PassDeadline;
  } = {},
) {
  const targeted = options.targetEmailIds !== undefined;
  const pendingStart = targeted
    ? pendingAdmissionCursor.parse({ done: true })
    : (options.pending ?? pendingAdmissionCursor.parse({}));
  const priorityStart = targeted
    ? prioritySenderCursor.parse({ done: true })
    : prioritySenderCursor.parse(options.prioritySenders ?? {});
  if (targeted && options.targetEmailIds!.length === 0) {
    return {
      errors: [],
      after: null,
      resume: null,
      pending: pendingStart,
      prioritySenders: priorityStart,
      sweepDone: true,
      capacityReached: false,
    };
  }
  if (!(await hasMailImportRunCapacity(db))) {
    return {
      errors: [],
      after: options.after ?? null,
      resume: options.resume ?? null,
      pending: pendingStart,
      prioritySenders: priorityStart,
      sweepDone: false,
      capacityReached: true,
    };
  }
  const transaction: PassPageTransaction = (work) =>
    withPassPageTransaction(
      db,
      work,
      options.claim,
      RETAINED_STATEMENT_MS,
      RETAINED_PAGE_TRANSACTION_MS,
    );
  const errors: unknown[] = [];
  const progress = { cursor: pendingStart };
  if (!pendingStart.done) {
    try {
      await admitNewestPendingEmails(
        db,
        transaction,
        progress,
        options.claim,
        errors,
      );
    } catch (error) {
      if (
        !(error instanceof PassPageBudgetError) &&
        !(error instanceof MailImportCapacityReachedError)
      )
        throw error;
      return {
        errors,
        after: options.after ?? null,
        resume: options.resume ?? null,
        pending: progress.cursor,
        prioritySenders: priorityStart,
        sweepDone: false,
        capacityReached: error instanceof MailImportCapacityReachedError,
      };
    }
  }
  const pending = progress.cursor;
  const { cursor: prioritySenders, stopped } = priorityStart.done
    ? { cursor: priorityStart, stopped: null }
    : await admitPrioritySenderRechecks(
        db,
        priorityStart,
        options.claim,
        errors,
        !options.newestOnly,
      );
  if (options.newestOnly || stopped === "capacity")
    return {
      errors,
      after: options.newestOnly ? null : (options.after ?? null),
      resume: options.newestOnly ? null : (options.resume ?? null),
      pending,
      prioritySenders,
      sweepDone: false,
      capacityReached: stopped === "capacity",
    };
  const size = MAIL_IMPORT_SOURCE_CAP;
  // Walk only live related emails with retained content that can still be
  // admitted or rechecked (backed by `Email_discovery_candidate_idx`).
  const readPage = () =>
    transaction(async (tx) => {
      const page = await getDb(tx)
        .select({
          id: emailTable.id,
          sender: emailTable.sender,
          mailboxId: emailTable.mailboxId,
          ledgerPartyId: emailTable.ledgerPartyId,
          orderMailId: emailTable.orderMailId,
        })
        .from(emailTable)
        .where(
          and(
            notDeleted(emailTable),
            isNotNull(emailTable.orderMailId),
            eq(emailTable.classification, "related"),
            or(
              notInArray(emailTable.status, [
                "completed",
                "excluded",
                "deleted",
              ]),
              isNull(emailTable.runId),
            ),
            options.targetEmailIds
              ? inArray(emailTable.id, [...options.targetEmailIds])
              : undefined,
            options.after
              ? gt(emailTable.id, emailId.parse(options.after))
              : undefined,
            options.resume
              ? lte(emailTable.id, emailId.parse(options.resume.through))
              : undefined,
          ),
        )
        .orderBy(emailTable.id)
        .limit(size);
      const senders = [
        ...new Set(
          page.flatMap(({ sender }) => {
            const address = senderAddress(sender);
            // A broadcast address never names one seller, so no step below uses it.
            return address && !broadcastSender(address) ? [address] : [];
          }),
        ),
      ];
      // Out of time, the page still gets a checkpoint to resume from.
      if (senders.length && !passPageTimeLeft(options.claim))
        return { page, knownAttributions: null };
      return {
        page,
        knownAttributions: senders.length
          ? await readSenderAttributions(tx, senders)
          : [],
      };
    });
  let read: Awaited<ReturnType<typeof readPage>>;
  try {
    read = await readPage();
  } catch (error) {
    if (!(error instanceof PassPageBudgetError)) throw error;
    // The front of the queue used up this page; the next one starts here.
    return {
      errors,
      after: options.after ?? null,
      resume: options.resume ?? null,
      pending,
      prioritySenders,
      sweepDone: false,
      capacityReached: false,
    };
  }
  const { page, knownAttributions } = read;
  const after =
    options.resume?.through ?? (page.length === size ? page.at(-1)!.id : null);
  const last = page.at(-1);
  if (!last)
    return {
      errors,
      after,
      resume: null,
      pending,
      prioritySenders,
      sweepDone: after === null,
      capacityReached: false,
    };
  const checkpoint = options.resume
    ? { ...options.resume }
    : { through: last.id, mailbox: null, stage: 0, finished: [], timedOut: [] };
  const finished = new Set(checkpoint.finished);
  const timedOut = new Set(checkpoint.timedOut);
  const pageIds = sql`${emailTable.id} = ANY(${uuidArrayParam(page.map(({ id }) => id))})`;
  let unsettledAdmitted = 0;
  const admit = async (input: MailImportAdmission) => {
    const runs = await admitRecheck(db, input, options.claim);
    for (const entry of runs) {
      if (!entry.created) continue;
      const parsed = mailResearchRunInput.safeParse(entry.row.input);
      unsettledAdmitted += parsed.success ? parsed.data.sources.length : 1;
    }
    return runs;
  };
  const admitBatch = batchAdmission({ finished, timedOut, errors });
  let steps: RetainedPageStep[] = [];
  /** A checkpoint stage ends with its last step, so a resume repeats it whole. */
  const completeStep = () => {
    const completed = steps.shift();
    if (!completed || steps[0]?.stage === completed.stage) return;
    checkpoint.stage = steps[0]?.stage ?? 5;
    finished.clear();
  };

  try {
    if (!knownAttributions) throw new PassPageBudgetError();
    if (
      options.learnSenders &&
      checkpoint.mailbox === null &&
      // Learning starts from an unmapped sender's accepted evidence.
      knownAttributions.some(
        (row) => row.state === "unmapped" && row.evidence.length > 0,
      )
    ) {
      const learned = await transaction((tx) =>
        learnAcceptedSenders(tx, systemActor(), knownAttributions),
      );
      // These senders were unmapped in the page snapshot. Recheck their
      // committed proof before grouping waits or admitting a sender retry.
      if (learned.length)
        knownAttributions.push(
          ...(await transaction((tx) => readSenderAttributions(tx, learned))),
        );
    }
    const identities = knownAttributions.filter(
      (
        row,
      ): row is (typeof knownAttributions)[number] & {
        vendorId: NonNullable<(typeof knownAttributions)[number]["vendorId"]>;
      } => row.state === "verified" && row.vendorId !== null,
    );
    const recheckIdentities = await Promise.all(
      identities.map(async (row) => ({
        sender: row.sender,
        vendorId: row.vendorId,
        revision: await senderRecheckRevision({
          sender: row.sender,
          vendorId: row.vendorId,
        }),
      })),
    );
    const importerRevision = await capabilityRevision();
    type MemberMailbox = Awaited<
      ReturnType<typeof listMemberMailboxes>
    >[number];
    const mailboxSteps = (
      target: MemberMailbox,
      actorId: string,
    ): RetainedPageStep[] => [
      {
        stage: 0,
        read: async (tx) => {
          const pending = await getDb(tx)
            .select({
              id: orderMail.id,
              checksum: orderMail.rawChecksum,
              orderKeys: emailTable.orderKeys,
              trackingKeys: emailTable.trackingKeys,
              sender: emailTable.sender,
              subject: emailTable.subject,
              structuredSignals: emailTable.structuredSignals,
              keysChecksum: emailTable.mailKeysChecksum,
            })
            .from(emailTable)
            .innerJoin(orderMail, readyOrderMailJoin)
            .leftJoin(run, eq(run.id, emailTable.runId))
            .where(
              and(
                pageIds,
                eq(emailTable.ledgerPartyId, target.ledgerPartyId),
                eq(emailTable.mailboxId, target.mailboxId),
                firstAdmissionEligibleSql({ pendingOnly: false }),
              ),
            )
            .orderBy(asc(emailTable.createdAt), asc(emailTable.id));
          if (!pending.length) {
            // Out of time, a resume looks for first admissions again.
            checkPassPageTime(options.claim);
            return null;
          }
          return async () => {
            const { groups } = await orderKeyAdmission(
              db,
              transaction,
              target.ledgerPartyId,
              pending,
              errors,
              options.claim,
            );
            const groupOf = new Map(
              groups.flatMap((group) =>
                group.map((row) => [row.id, group[0]!.id]),
              ),
            );
            await admitBatch(
              groups.flat(),
              (items) =>
                admit({
                  ledgerPartyId: target.ledgerPartyId,
                  userId: actorId,
                  mailboxId: target.mailboxId,
                  automatic: true,
                  selection: "backlog",
                  messageIds: items.map(({ id }) => id),
                }),
              "",
              (row) => groupOf.get(row.id) ?? row.id,
            );
          };
        },
      },
      {
        stage: 1,
        read: async (tx) => {
          const changed = await getDb(tx)
            .select({ id: orderMail.id, checksum: orderMail.rawChecksum })
            .from(emailTable)
            .innerJoin(orderMail, readyOrderMailJoin)
            .innerJoin(run, eq(run.id, emailTable.runId))
            .where(
              and(
                pageIds,
                eq(emailTable.ledgerPartyId, target.ledgerPartyId),
                eq(emailTable.mailboxId, target.mailboxId),
                changedEvidenceRecheckWhereSql(),
              ),
            )
            .orderBy(asc(emailTable.createdAt), asc(emailTable.id));
          if (!changed.length) return null;
          return () =>
            admitBatch(changed, (items) =>
              admit({
                ledgerPartyId: target.ledgerPartyId,
                userId: actorId,
                mailboxId: target.mailboxId,
                automatic: true,
                selection: "recheck",
                sourceRecheck: true,
                messageIds: items.map((row) => row.id),
                expectedChecksums: items.map((row) => ({
                  orderMailId: row.id,
                  checksum: row.checksum,
                })),
              }),
            );
        },
      },
      {
        stage: 2,
        read: async (tx) => {
          const waiting = await getDb(tx)
            .select({
              id: orderMail.id,
              sender: emailTable.sender,
              vendorCode: vendor.shortcode,
              rawChecksum: orderMail.rawChecksum,
              outcomeId: sql<string>`newest.result #>> '{mailOutcome,id}'`.as(
                "outcomeId",
              ),
              settledAt: sql<string>`settled.at::text`.as("settledAt"),
              evidence: sql<string>`settled.evidence`.as("evidence"),
              orderKey: sql<string | null>`CASE WHEN ${exactOrderWait}
                THEN ${exactOrderKey} END`.as("orderKey"),
              preexistingOrder: preexistingOrderWait.as("preexistingOrder"),
            })
            .from(emailTable)
            .innerJoin(orderMail, readyOrderMailJoin)
            .innerJoin(sql`LATERAL (${newestWaitOutcome}) newest`, sql`true`)
            // The Run that recorded the wait: an ended Mail import, or a
            // Member session's receipt Run.
            .innerJoin(run, sql`${run.id} = newest."runId"`)
            .innerJoin(
              sql`LATERAL (${waitedSourceSettledSql}) settled`,
              sql`true`,
            )
            .leftJoin(
              vendor,
              and(
                sql`${vendor.id}::text = ${waitingOn("vendorId")}`,
                notDeleted(vendor),
              ),
            )
            .where(
              and(
                pageIds,
                eq(emailTable.ledgerPartyId, target.ledgerPartyId),
                eq(emailTable.mailboxId, target.mailboxId),
                settledWaitRecheckWhereSql(),
              ),
            )
            .orderBy(asc(emailTable.createdAt), asc(emailTable.id));
          if (!waiting.length) return null;
          return async () => {
            const verified = new Map(
              identities.map((row) => [row.sender, row.vendorId]),
            );
            const groups = new Map<string, typeof waiting>();
            // Preserve priority for newer evidence and the first occurrence of
            // each group in the page's existing age order.
            const ordered = [
              ...waiting.filter((row) => !row.preexistingOrder),
              ...waiting.filter((row) => row.preexistingOrder),
            ];
            for (const row of ordered) {
              const sender = senderAddress(row.sender);
              const key =
                row.orderKey &&
                row.vendorCode &&
                sender &&
                verified.get(sender) === row.vendorCode
                  ? JSON.stringify([
                      row.orderKey,
                      row.evidence,
                      row.settledAt,
                      row.preexistingOrder,
                    ])
                  : row.id;
              const group = groups.get(key);
              if (group) group.push(row);
              else groups.set(key, [row]);
            }
            for (const group of groups.values()) {
              const first = group[0]!;
              if (
                first.preexistingOrder &&
                !(await transaction(
                  async (tx) =>
                    (await freeOrderWaitRunIds(getDb(tx), new Date())).length,
                ))
              )
                break;
              await admitBatch(group, (items) => {
                const row = items[0]!;
                return admit({
                  ledgerPartyId: target.ledgerPartyId,
                  userId: actorId,
                  mailboxId: target.mailboxId,
                  automatic: true,
                  selection: "recheck",
                  messageIds: items.map(({ id }) => id),
                  expectedChecksums: items.map(({ id, rawChecksum }) => ({
                    orderMailId: id,
                    checksum: rawChecksum,
                  })),
                  waitRecheck: {
                    outcomeId: row.outcomeId,
                    settledAt: new Date(row.settledAt.replace(" ", "T") + "Z"),
                    evidence: row.evidence,
                    ...(row.orderKey ? { orderKey: row.orderKey } : {}),
                    ...(row.preexistingOrder ? { preexistingOrder: true } : {}),
                    ...(group.length > 1
                      ? {
                          group: {
                            settledAt: row.settledAt,
                            outcomes: new Map(
                              items.map((item) => [item.id, item.outcomeId]),
                            ),
                          },
                        }
                      : {}),
                  },
                });
              });
            }
          };
        },
      },
      // A member's purchaser answer reopens the identity hold it settles,
      // once per answer.
      {
        stage: 2,
        read: async (tx) => {
          const answered = await getDb(tx)
            .select({
              id: orderMail.id,
              emailId: emailTable.id,
              rawChecksum: orderMail.rawChecksum,
              outcomeId: sql<string>`newest.result #>> '{mailOutcome,id}'`.as(
                "outcomeId",
              ),
              settledAt: sql<string | null>`settled.at::text`.as("settledAt"),
              evidence: sql<string | null>`settled.evidence`.as("evidence"),
            })
            .from(emailTable)
            .innerJoin(orderMail, readyOrderMailJoin)
            .innerJoin(
              sql`LATERAL (${newestPurchaserQuestion}) newest`,
              sql`true`,
            )
            .innerJoin(run, sql`${run.id} = newest."runId"`)
            .leftJoin(sql`LATERAL (${purchaserAnsweredSql}) settled`, sql`true`)
            .where(
              and(
                pageIds,
                eq(emailTable.ledgerPartyId, target.ledgerPartyId),
                eq(emailTable.mailboxId, target.mailboxId),
                purchaserAnswerRecheckWhereSql(),
              ),
            )
            .orderBy(asc(emailTable.createdAt), asc(emailTable.id));
          if (!answered.length) return null;
          return async () => {
            for (const row of answered)
              await admitBatch([row], async () => {
                let evidence = row.evidence;
                let settledAt = row.settledAt
                  ? new Date(row.settledAt.replace(" ", "T") + "Z")
                  : null;
                if (!evidence) {
                  const standing = await readStandingPurchaserRecheck(
                    db,
                    row.emailId,
                    row.rawChecksum,
                    row.outcomeId,
                  );
                  if (!standing) return [];
                  evidence = standing.evidence;
                  settledAt = standing.updatedAt;
                }
                if (!settledAt) return [];
                return admit({
                  ledgerPartyId: target.ledgerPartyId,
                  userId: actorId,
                  mailboxId: target.mailboxId,
                  automatic: true,
                  selection: "recheck",
                  messageIds: [row.id],
                  expectedChecksums: [
                    { orderMailId: row.id, checksum: row.rawChecksum },
                  ],
                  waitRecheck: {
                    outcomeId: row.outcomeId,
                    settledAt,
                    evidence,
                  },
                });
              });
          };
        },
      },
      {
        stage: 3,
        read: async (tx) => {
          const outdated = await getDb(tx)
            .select({ id: orderMail.id, checksum: orderMail.rawChecksum })
            .from(emailTable)
            .innerJoin(orderMail, readyOrderMailJoin)
            .innerJoin(run, eq(run.id, emailTable.runId))
            .innerJoin(
              sql`LATERAL (${newestUnresolvedOutcome}) newest`,
              sql`true`,
            )
            .where(
              and(
                pageIds,
                eq(emailTable.ledgerPartyId, target.ledgerPartyId),
                eq(emailTable.mailboxId, target.mailboxId),
                capabilityRecheckWhereSql(importerRevision),
              ),
            )
            .orderBy(asc(emailTable.createdAt), asc(emailTable.id));
          if (!outdated.length) return null;
          return () =>
            admitBatch(outdated, (items) =>
              admit({
                ledgerPartyId: target.ledgerPartyId,
                userId: actorId,
                mailboxId: target.mailboxId,
                automatic: true,
                selection: "recheck",
                capabilityRecheck: true,
                messageIds: items.map((row) => row.id),
                expectedChecksums: items.map((row) => ({
                  orderMailId: row.id,
                  checksum: row.checksum,
                })),
              }),
            );
        },
      },
      {
        stage: 4,
        read: async (tx) => {
          const senderRows = await getDb(tx)
            .select({
              id: orderMail.id,
              sender: sql<string>`sender_identity.sender`,
              vendorId: sql<string>`sender_identity."vendorId"`,
              revision: sql<string>`sender_identity.revision`,
              senderEligible: newSenderMapping(),
              // An outcome-free attempt dates from its holder's end; evidence must
              // also postdate a member's cancel.
              outcomeAt: senderRecheckOutcomeAtSql().mapWith(
                runOperation.completedAt,
              ),
            })
            .from(emailTable)
            .innerJoin(orderMail, readyOrderMailJoin)
            .innerJoin(run, eq(run.id, emailTable.runId))
            .innerJoin(emailSenderOnce(), sql`true`)
            .innerJoin(
              senderIdentityRows(recheckIdentities),
              sql`email_sender.sender = sender_identity.sender`,
            )
            .where(
              and(
                pageIds,
                eq(emailTable.ledgerPartyId, target.ledgerPartyId),
                eq(emailTable.mailboxId, target.mailboxId),
                senderRecheckable(),
              ),
            )
            .orderBy(asc(emailTable.id));
          if (!senderRows.length) return null;
          checkPassPageTime(options.claim);
          const originalRows = await readRetainedMailRows(tx, {
            ledgerPartyIds: [target.ledgerPartyId],
            orderMailIds: senderRows.map((row) => row.id),
          });
          return async () => {
            const originals = await readableOriginals(db, originalRows, errors);
            const complete = originals.filter((original) => {
              const content = mailReadContent(original.content, {});
              return !content.truncated && content.nextByteOffset === null;
            });
            const identifiers = new Map(
              [
                ...(await transaction((tx) =>
                  readEmailMailKeysForMails(tx, complete),
                )),
              ].map(([id, keys]) => [id, keys.orderKeys]),
            );
            const orderIds = [...new Set([...identifiers.values()].flat())];
            checkPassPageTime(options.claim);
            const imported = orderIds.length
              ? await transaction((tx) =>
                  importedPurchaseRechecks(tx, target.ledgerPartyId, {
                    orderIds,
                    vendorIds: [
                      ...new Set(senderRows.map((row) => row.vendorId)),
                    ],
                  }),
                )
              : [];
            const candidates: {
              id: string;
              sender: string;
              vendorId: string;
              revision: string;
              purchase?: PurchaseRecheck;
            }[] = [];
            for (const row of senderRows) {
              const printed = new Set(identifiers.get(row.id) ?? []);
              const relevant = matchPurchaseEvidenceRechecks(
                row,
                printed,
                imported,
              );
              for (const candidate of relevant) {
                const purchase = {
                  purchaseId: candidate.purchaseId,
                  orderId: candidate.orderId,
                  evidenceFingerprint: candidate.evidenceFingerprint,
                };
                candidates.push({
                  id: row.id,
                  sender: row.sender,
                  vendorId: row.vendorId,
                  purchase,
                  revision: await senderRecheckRevision({
                    sender: row.sender,
                    vendorId: row.vendorId,
                    purchase,
                  }),
                });
              }
              if (!relevant.length && row.senderEligible)
                candidates.push({
                  id: row.id,
                  sender: row.sender,
                  vendorId: row.vendorId,
                  revision: row.revision,
                });
            }
            const groups = new Map<string, typeof candidates>();
            for (const row of candidates)
              groups.set(row.revision, [
                ...(groups.get(row.revision) ?? []),
                row,
              ]);
            for (const group of groups.values()) {
              const identity = group[0]!;
              await admitBatch(
                group,
                (items) =>
                  admit({
                    ledgerPartyId: target.ledgerPartyId,
                    userId: actorId,
                    mailboxId: target.mailboxId,
                    automatic: true,
                    selection: identity.purchase
                      ? "recheck"
                      : "confirmed_sender",
                    messageIds: items.map((row) => row.id),
                    senderRecheck: {
                      sender: identity.sender,
                      vendorId: identity.vendorId,
                      ...(identity.purchase
                        ? { purchase: identity.purchase }
                        : {}),
                    },
                  }),
                identity.revision,
              );
            }
          };
        },
      },
    ];
    let mailboxes: MemberMailbox[] | undefined;
    // Each statement reads what committed before it, as separate transactions
    // would. The transaction ends at the first step with rows, so admission
    // never runs inside it and the next step reads what admission changed.
    const readNextAdmission = async (tx: Database) => {
      mailboxes ??= (await listMemberMailboxes(tx))
        .filter(
          (target) =>
            (checkpoint.mailbox === null ||
              mailboxKey(target).localeCompare(checkpoint.mailbox) >= 0) &&
            page.some(
              (row) =>
                row.orderMailId &&
                row.ledgerPartyId === target.ledgerPartyId &&
                row.mailboxId === target.mailboxId,
            ),
        )
        .sort((a, b) => mailboxKey(a).localeCompare(mailboxKey(b)));
      for (;;) {
        for (let step = steps[0]; step; step = steps[0]) {
          checkPassPageTime(options.claim);
          const admitFound = await step.read(tx);
          if (admitFound) return admitFound;
          completeStep();
        }
        const target = mailboxes.shift();
        if (!target) return null;
        const key = mailboxKey(target);
        if (key !== checkpoint.mailbox) {
          checkpoint.mailbox = key;
          checkpoint.stage = 0;
          finished.clear();
        }
        const actorId = target.userId;
        if (!actorId || checkpoint.stage === 5) continue;
        checkPassPageTime(options.claim);
        if (!(await mailImportEnabled(tx, target.mailboxId))) continue;
        checkPassPageTime(options.claim);
        if (await mailImportHeldBack(tx, target.ledgerPartyId)) continue;
        steps = mailboxSteps(target, actorId).filter(
          ({ stage }) =>
            stage >= checkpoint.stage &&
            (!options.skipCapabilityRecheck || stage !== 3) &&
            // The sender recheck has nothing to read without an identity.
            (stage !== 4 || recheckIdentities.length > 0),
        );
      }
    };
    for (;;) {
      const admitFound = await transaction(readNextAdmission);
      if (!admitFound) break;
      await admitFound();
      completeStep();
      if (!steps.length && !mailboxes?.length) break;
    }
    return {
      errors,
      after,
      resume: null,
      pending,
      prioritySenders,
      sweepDone: after === null,
      capacityReached: false,
      unsettledAdmitted,
    };
  } catch (error) {
    if (
      !(error instanceof PassPageBudgetError) &&
      !(error instanceof MailImportCapacityReachedError)
    )
      throw error;
    return {
      errors,
      after: options.after ?? null,
      resume: {
        ...checkpoint,
        finished: [...finished],
        timedOut: [...timedOut],
      },
      pending,
      prioritySenders,
      sweepDone: false,
      capacityReached: error instanceof MailImportCapacityReachedError,
      unsettledAdmitted,
    };
  }
}

type TargetedUnsettledEmailHints = {
  emailIds?: readonly EmailId[];
  senders?: readonly string[];
  orderKeys?: readonly string[];
  trackingNumbers?: readonly string[];
  vendorIds?: readonly VendorId[];
  purchaseIds?: readonly string[];
  shopOrderIds?: readonly ShopOrderId[];
  transactionIds?: readonly string[];
};

type ExpandedTargetedEmailHints = {
  directEmailIds: EmailId[];
  uniqueSenders: Set<string>;
  uniqueOrderKeys: string[];
  trackingKeys: string[];
  uniqueVendorIds: VendorId[];
  uniquePurchaseIds: string[];
  transactionIds: string[];
};

async function expandTargetedUnsettledEmailHints(
  db: Database,
  hints: TargetedUnsettledEmailHints,
): Promise<ExpandedTargetedEmailHints | null> {
  const directEmailIds = [...new Set(hints.emailIds ?? [])];
  const senders = [
    ...new Set(
      (hints.senders ?? [])
        .map((value) => senderAddress(value))
        .filter((value): value is string => Boolean(value)),
    ),
  ];
  const orderKeys = [
    ...new Set(
      (hints.orderKeys ?? [])
        .map((value) => normalizeOrderKey(value))
        .filter((value) => value.length > 0),
    ),
  ];
  const trackingKeys = [
    ...new Set(
      (hints.trackingNumbers ?? [])
        .map((value) => shipmentTrackingComparisonKey(value))
        .filter((value) => value.length > 0),
    ),
  ];
  const vendorIds = [...new Set(hints.vendorIds ?? [])];
  const purchaseIds = [...new Set(hints.purchaseIds ?? [])];
  const shopOrderIds = [...new Set(hints.shopOrderIds ?? [])];
  const transactionIds = [...new Set(hints.transactionIds ?? [])];

  if (
    !directEmailIds.length &&
    !senders.length &&
    !orderKeys.length &&
    !trackingKeys.length &&
    !vendorIds.length &&
    !purchaseIds.length &&
    !shopOrderIds.length &&
    !transactionIds.length
  ) {
    return null;
  }

  if (shopOrderIds.length) {
    const { rows: soRows } = await getDb(db).execute<{
      display_name: string | null;
      shop_order_id: string | null;
      shopify_order_id: string | null;
      vendor_id: string | null;
      linked_purchase_id: string | null;
      raw_order_number: string | null;
    }>(sql`
      SELECT
        so."displayName" AS display_name,
        so."shopOrderId" AS shop_order_id,
        so."shopifyOrderId" AS shopify_order_id,
        so."vendorId"::text AS vendor_id,
        so."linkedPurchaseId"::text AS linked_purchase_id,
        coalesce(
          so."rawPayload"->>'order_number',
          so."rawPayload"->>'orderNumber',
          so."rawPayload"->>'name'
        ) AS raw_order_number
      FROM "ShopOrder" so
      WHERE so.id = ANY(${uuidArrayParam(shopOrderIds)})
    `);
    for (const row of soRows) {
      for (const candidate of [
        row.display_name,
        row.shop_order_id,
        row.shopify_order_id,
        row.raw_order_number,
      ]) {
        const key = candidate?.trim() ? normalizeOrderKey(candidate) : "";
        if (key) orderKeys.push(key);
      }
      if (row.vendor_id) vendorIds.push(parseEntityId("vendor", row.vendor_id));
      if (row.linked_purchase_id) purchaseIds.push(row.linked_purchase_id);
    }
  }

  const uniquePurchaseIds = [...new Set(purchaseIds)];
  if (uniquePurchaseIds.length) {
    const { rows: pRows } = await getDb(db).execute<{
      order_id: string | null;
      vendor_id: string | null;
    }>(sql`
      SELECT p."orderId" AS order_id, p."vendorId"::text AS vendor_id
      FROM "Purchase" p
      WHERE p.id = ANY(${uuidArrayParam(uniquePurchaseIds)})
    `);
    for (const row of pRows) {
      const key = row.order_id?.trim() ? normalizeOrderKey(row.order_id) : "";
      if (key) orderKeys.push(key);
      if (row.vendor_id) vendorIds.push(parseEntityId("vendor", row.vendor_id));
    }
  }

  const uniqueOrderKeys = [...new Set(orderKeys)];
  const uniqueVendorIds = [...new Set(vendorIds)];
  const uniqueSenders = new Set(senders);
  if (uniqueVendorIds.length) {
    const { rows: vRows } = await getDb(db).execute<{
      senders: string[] | null;
    }>(sql`
      SELECT v."orderEmailSenders" AS senders
      FROM "Vendor" v
      WHERE v.id = ANY(${uuidArrayParam(uniqueVendorIds)})
    `);
    for (const row of vRows) {
      for (const s of row.senders ?? []) {
        const norm = senderAddress(s);
        if (norm) uniqueSenders.add(norm);
      }
    }
  }

  return {
    directEmailIds,
    uniqueSenders,
    uniqueOrderKeys,
    trackingKeys,
    uniqueVendorIds,
    uniquePurchaseIds,
    transactionIds,
  };
}

function buildTargetedUnsettledEmailPredicates(
  expanded: ExpandedTargetedEmailHints,
): SQL[] {
  const {
    directEmailIds,
    uniqueSenders,
    uniqueOrderKeys,
    trackingKeys,
    uniqueVendorIds,
    uniquePurchaseIds,
    transactionIds,
  } = expanded;
  const predicates: SQL[] = [];
  if (directEmailIds.length) {
    predicates.push(sql`e.id = ANY(${uuidArrayParam(directEmailIds)})`);
  }
  if (uniqueSenders.size) {
    // Uses `Email_sender_address_idx`.
    predicates.push(
      sql`${senderAddressSql(sql`e.sender`)} = ANY(${textArrayParam([...uniqueSenders])})`,
    );
  }
  if (uniqueOrderKeys.length) {
    predicates.push(
      sql`(jsonb_typeof(e."orderKeys") = 'array' AND e."orderKeys" ?| ${textArrayParam(uniqueOrderKeys)})`,
    );
  }
  if (trackingKeys.length) {
    predicates.push(sql`EXISTS (
      SELECT 1
      FROM "EmailTrackingRef" etr
      WHERE etr."emailId" = e.id
        AND ${shipmentTrackingComparisonKeySql(sql`etr."normalizedNumber"`)} = ANY(${textArrayParam(trackingKeys)})
    )`);
  }

  // Match every `waitingOn` evidence kind from the Email's newest completed
  // `target_outcome` (`mailOutcome.judgment.waitingOn`), mirroring
  // `newestWaitOutcome` so keyless waits never silently miss.
  const waitPredicates: SQL[] = [];
  if (uniqueVendorIds.length) {
    waitPredicates.push(
      sql`o.result #>> '{mailOutcome,judgment,waitingOn,vendorId}' = ANY(${textArrayParam(uniqueVendorIds)})`,
    );
  }
  if (uniqueOrderKeys.length) {
    waitPredicates.push(
      sql`(o.result #>> '{mailOutcome,judgment,waitingOn,kind}' = ${"order"}
        AND ${normalizedOrderIdSql(sql`coalesce(o.result #>> '{mailOutcome,judgment,waitingOn,orderId}', '')`)} = ANY(${textArrayParam(uniqueOrderKeys)}))`,
    );
  }
  if (uniquePurchaseIds.length) {
    waitPredicates.push(
      sql`(o.result #>> '{mailOutcome,judgment,waitingOn,kind}' = ${"purchase"}
        AND o.result #>> '{mailOutcome,judgment,waitingOn,purchaseId}' = ANY(${textArrayParam(uniquePurchaseIds)}))`,
    );
  }
  if (directEmailIds.length) {
    waitPredicates.push(
      sql`(o.result #>> '{mailOutcome,judgment,waitingOn,kind}' = ${"email"}
        AND o.result #>> '{mailOutcome,judgment,waitingOn,emailId}' = ANY(${textArrayParam(directEmailIds)}))`,
    );
  }
  if (transactionIds.length) {
    waitPredicates.push(sql`(
      o.result #>> '{mailOutcome,judgment,waitingOn,kind}' = ${"payment"}
      AND o.result #>> '{mailOutcome,judgment,waitingOn,amountMinor}' IS NOT NULL
      AND o.result #>> '{mailOutcome,judgment,waitingOn,on}' IS NOT NULL
      AND EXISTS (
        SELECT 1
        FROM "FinancialTransaction" t
        WHERE t.id = ANY(${uuidArrayParam(transactionIds)})
          AND ${notDeleted("t")}
          AND t."amountMinor" = (o.result #>> '{mailOutcome,judgment,waitingOn,amountMinor}')::bigint
          AND coalesce(t."postedDate", t."transactionDate")
            BETWEEN (o.result #>> '{mailOutcome,judgment,waitingOn,on}')::date - 14
            AND (o.result #>> '{mailOutcome,judgment,waitingOn,on}')::date + 14
          AND (
            o.result #>> '{mailOutcome,judgment,waitingOn,accountId}' IS NULL
            OR t."accountId"::text = o.result #>> '{mailOutcome,judgment,waitingOn,accountId}'
          )
      )
    )`);
  }
  if (waitPredicates.length) {
    predicates.push(sql`EXISTS (
      SELECT 1
      FROM "RunOperation" o
      WHERE o.kind = 'target_outcome'
        AND o.state = ${sqlEnumConstant(runStatus, runStatus.enum.completed)}
        AND o."hasMailOutcome" = true
        AND o."targetEntityId" = e.id
        AND o.result #>> '{mailOutcome,checksum}' = e.checksum
        AND o.result #>> '{mailOutcome,judgment,kind}' = ${"unresolved"}
        AND jsonb_typeof(o.result #> '{mailOutcome,judgment,waitingOn}') = 'object'
        AND NOT EXISTS (
          SELECT 1
          FROM "RunOperation" newer
          WHERE newer.kind = 'target_outcome'
            AND newer.state = ${sqlEnumConstant(runStatus, runStatus.enum.completed)}
            AND newer."targetEntityKind" = ${sqlEnumConstant(entitySchema, entitySchema.enum.email)}
            AND newer."targetEntityId" = e.id
            AND (newer."completedAt", newer.id) > (o."completedAt", o.id)
        )
        AND (${sql.join(waitPredicates, sql` OR `)})
    )`);
  }
  return predicates;
}

/**
 * Targeted equivalent of the `unsettled_emails` sweep: resolves only live,
 * non-completed related Emails matching changed senders, order keys, tracking
 * numbers, vendors, purchases, shop orders, transactions, or direct Email IDs
 * (using indexed lookups and the authoritative `target_outcome` `waitingOn`
 * structure) and runs the exact same per-page admission stages (0, 1, 2a, 2b,
 * 4) as `importPendingEmails`.
 */
export async function recheckTargetedUnsettledEmails(
  db: Database,
  hints: TargetedUnsettledEmailHints,
  claim?: PassDeadline,
): Promise<{
  emailsChecked: number;
  errors: readonly unknown[];
  capacityReached: boolean;
  incomplete: boolean;
}> {
  const expanded = await expandTargetedUnsettledEmailHints(db, hints);
  if (!expanded) {
    return {
      emailsChecked: 0,
      errors: [],
      capacityReached: false,
      incomplete: false,
    };
  }
  const predicates = buildTargetedUnsettledEmailPredicates(expanded);
  if (!predicates.length) {
    return {
      emailsChecked: 0,
      errors: [],
      capacityReached: false,
      incomplete: false,
    };
  }

  const MAX_TARGETED_EMAILS = 250;
  const { rows: matchedRows } = await getDb(db).execute<{ id: string }>(sql`
    SELECT DISTINCT e.id::text AS id
    FROM "Email" e
    WHERE ${notDeleted("e")}
      AND e."orderMailId" IS NOT NULL
      AND e.classification = ${"related"}
      AND (e.status <> ALL(${textArrayParam(["completed", "excluded", "deleted"])}) OR e."runId" IS NULL)
      AND (${sql.join(predicates, sql` OR `)})
    ORDER BY id
    LIMIT ${MAX_TARGETED_EMAILS + 1}
  `);
  const hitRowCap = matchedRows.length > MAX_TARGETED_EMAILS;
  const matchedIds = matchedRows
    .slice(0, MAX_TARGETED_EMAILS)
    .map((row) => parseEntityId("email", row.id));
  if (!matchedIds.length) {
    return {
      emailsChecked: 0,
      errors: [],
      capacityReached: false,
      incomplete: false,
    };
  }

  const errors: unknown[] = [];
  let capacityReached = false;
  let incomplete = hitRowCap;
  const deadlineMs = claim
    ? claim.deadline instanceof Date
      ? claim.deadline.getTime()
      : claim.deadline
    : null;
  // Keep each targeted batch strictly below `MAIL_IMPORT_SOURCE_CAP` so
  // `importPendingEmails` never mistakes a full batch for an unfinished page.
  const TARGETED_MAIL_BATCH_SIZE = Math.max(1, MAIL_IMPORT_SOURCE_CAP - 1);
  for (
    let offset = 0;
    offset < matchedIds.length;
    offset += TARGETED_MAIL_BATCH_SIZE
  ) {
    if (deadlineMs !== null && Date.now() >= deadlineMs) {
      incomplete = true;
      break;
    }
    const batch = matchedIds.slice(offset, offset + TARGETED_MAIL_BATCH_SIZE);
    const result = await importPendingEmails(db, {
      targetEmailIds: batch,
      skipCapabilityRecheck: true,
      learnSenders: true,
      after: null,
      claim,
    });
    errors.push(...result.errors);
    if (result.errors.length > 0) {
      incomplete = true;
    }
    if (result.capacityReached) {
      capacityReached = true;
      incomplete = true;
      break;
    }
    if (
      !result.sweepDone ||
      !result.pending.done ||
      !result.prioritySenders.done
    ) {
      incomplete = true;
      break;
    }
  }
  return {
    emailsChecked: matchedIds.length,
    errors,
    capacityReached,
    incomplete,
  };
}
