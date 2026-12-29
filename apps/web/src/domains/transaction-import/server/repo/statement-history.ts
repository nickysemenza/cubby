import type { ActorContext } from "@cubby/schemas/context";
import type { FinancialAccountIdentity } from "@cubby/schemas/financial-account-fields";
import type { FinancialTransactionKind } from "@cubby/schemas/financial-transaction";
import {
  financialTransactionProofTier,
  financialTransactionStatus,
  type FinancialTransactionProofTier,
} from "@cubby/schemas/financial-transaction-fields";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { sourceTransactionRecordProviderStatus } from "@cubby/schemas/source-transaction-record-fields";
import type { StandingRuleRecord } from "@cubby/schemas/standing-rule";
import {
  statementHistorySelector,
  statementHistoryOut,
} from "@cubby/schemas/statement-decision";
import { parseShortcodeFor } from "@cubby/schemas/values/shortcode";
import { and, eq, isNull, sql, type SQL } from "drizzle-orm";
import type { z } from "zod";

import {
  isStoredValueP2pAccount,
  paymentAppVendorName,
} from "~/domains/financial-transaction/server/policy/p2p-stored-value";
import { withinPostingDateWindow } from "~/domains/financial-transaction/server/policy/settlement-window";
import { matchStatementAccount } from "~/domains/financial-transaction/server/policy/statement-account";
import {
  assumedBookingSignal,
  assumedSignalDescriptor,
  collectBankReconcileAiPrompts,
  loadBankReconcilePageCache,
  loadLiveEnrichedAccounts,
  openBookingSignals,
  p2pRowHasCounterpartyAndMemo,
  reconcileBankTransaction,
  type EnrichedAccount,
  type ReconcileBankTransactionResult,
} from "~/domains/financial-transaction/server/repo/reconcile-bank-transaction";
import { matchTransferPair } from "~/domains/ledger-transfer/server/repo/match-transfer-pair";
import { reconcilePurchaseOrder } from "~/domains/purchase-money/server/repo/reconcile-purchase-order";
import { financeClusterKey } from "~/domains/standing-rules/server/policy/match-standing-rule";
import { loadActiveStandingRules } from "~/domains/standing-rules/server/repo/standing-rules";
import { statementProviderAccountId } from "~/domains/transaction-import/server/policy/source-transaction-record-identity";
import {
  statementEffectiveMovement,
  statementLoanInput,
} from "~/domains/transaction-import/server/policy/statement-effective-movement";
import { statementTransactionKind } from "~/domains/transaction-import/server/policy/statement-transaction-kind";
import type { BankTriagePrompts } from "~/server/ai/policy/triage-features";
import type { Database } from "~/server/db";
import { sourceOccurrenceHasUnresolvedHistory } from "~/server/db/computed/source-occurrence-history-sql";
import { notDeleted } from "~/server/db/helpers/predicates";
import { textArrayParam } from "~/server/db/helpers/query";
import { withMoneyLock } from "~/server/db/money-lock";
import {
  repositoryQueries,
  repositoryTransactionDatabase,
} from "~/server/db/repository-access.boundary";
import { financialTransaction } from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { decision } from "~/server/db/tables/field-provenance";
import { needsYouQuestionStatus } from "~/server/db/tables/needs-you";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";

import {
  promotableStatementOwner,
  statementRowIsHold,
  unbookedStatementOwner,
  statementRejected,
} from "./source-observation-state";

/** Candidate heads per page. */
const PAGE_SIZE = 100;
/** Raw occurrences read per query while filling a page. */
const SCAN_BATCH = 256;
/** Raw occurrences one call may scan before returning a cursor. */
const SCAN_CAP = 1024;

type HistoryRow = {
  id: string;
  shortcode: string;
  head: string | null;
  source: string;
  descriptor: string;
  provider: string | null;
  providerData: unknown;
  date: string;
  amount: string;
  providerAmount: string | null;
  merchant: string | null;
  rawDescription: string | null;
  sourceCategory: string | null;
  acceptedAmount: string | null;
  account: string | null;
  assigned: boolean;
  booked: boolean;
  postedNonPostedAccepted: boolean;
  reason: string | null;
};

type Selector = z.infer<typeof statementHistorySelector>;
type HistoryOut = z.infer<typeof statementHistoryOut>;

/** What one history page booked, by proof tier, and the cards it raised. */
export type BookingTally = {
  proofTierCounts: Record<FinancialTransactionProofTier, number>;
  alertsOpened: number;
  missingFactsOpened: number;
};

/** An empty {@link BookingTally}. */
export const emptyBookingTally = (): BookingTally => ({
  proofTierCounts: { member_pinned: 0, proven: 0, inferred: 0, assumed: 0 },
  alertsOpened: 0,
  missingFactsOpened: 0,
});

/** Counts one new booking's proof tier and the alerts and missing facts it raised. */
export function tallyBooking(
  tally: BookingTally,
  booking: Extract<ReconcileBankTransactionResult, { kind: "created" }>,
): void {
  tally.proofTierCounts[booking.proofTier]++;
  for (const signal of booking.signals) {
    if (signal.urgency === "alert") tally.alertsOpened++;
    else tally.missingFactsOpened++;
  }
}

/**
 * Reconcile options a caller adds on top of what history acceptance sets
 * itself, such as active standing rules, the AI triage judge and book-always.
 */
export type HistoryReconcileOptions = Omit<
  NonNullable<Parameters<typeof reconcileBankTransaction>[2]>,
  | "actor"
  | "skipDownstream"
  | "preloadedAccounts"
  | "requireHistoricalAttach"
  | "pageCache"
> & {
  /** Override the default 100-head page size (smaller for AI-assisted pages). */
  pageSize?: number;
  /** Counts the page's new bookings by proof tier and the cards they raised. */
  tally?: BookingTally;
};

/**
 * The page predicate for one selected account: heads stored on it, heads
 * intake could not resolve yet, and heads whose account a member assigned
 * (the assignment wins over the stored column, so the row check decides).
 */
export function selectedAccountSql(accountId: string | null): SQL {
  if (!accountId) return sql``;
  return sql`AND (o."accountId" = ${accountId}::uuid OR o."accountId" IS NULL
    OR EXISTS (SELECT 1 FROM "Decision" d
      WHERE d.subject IN ('bank:' || o.id, 'sourceTransactionRecord:' || o.id)
        AND d.channel = ${"assignment"} AND d.slot = 'accountId'))`;
}

/** A retained occurrence on a resolved account, as the preview neighbor check sees it. */
export type HistoryNeighbor = {
  occurrenceId: string;
  accountId: string;
  source: string;
  date: string;
  /** Absolute provider amount in minor units. */
  amount: string;
};

type HistoryHead = HistoryNeighbor & {
  observationId: string;
  code: string;
  ownershipConflict: boolean;
  promotesPosted?: boolean;
};

/**
 * Reads occurrences in shortcode order after `after` until `pageSize` rows
 * are visited as heads, `scanCap` rows are scanned, or the selection ends.
 * `nextAfter` is the last scanned shortcode while rows remain, else null.
 */
export async function scanHistoryPage<R extends { shortcode: string }>(
  read: (after: string | null, limit: number) => Promise<readonly R[]>,
  visit: (row: R) => boolean,
  after: string | null,
  {
    pageSize = PAGE_SIZE,
    batchSize = SCAN_BATCH,
    scanCap = SCAN_CAP,
  }: { pageSize?: number; batchSize?: number; scanCap?: number } = {},
): Promise<{ nextAfter: string | null }> {
  let scanned = 0;
  let heads = 0;
  let cursor = after;
  for (;;) {
    const limit = Math.min(batchSize, scanCap - scanned);
    const batch = await read(cursor, limit + 1);
    for (const [index, row] of batch.slice(0, limit).entries()) {
      scanned++;
      cursor = row.shortcode;
      if (visit(row) && ++heads === pageSize)
        return { nextAfter: index < batch.length - 1 ? cursor : null };
    }
    if (batch.length <= limit) return { nextAfter: null };
    if (scanned >= scanCap) return { nextAfter: cursor };
  }
}

/**
 * Same-account, equal-absolute-amount neighbors of one head. Neighbors include
 * booked occurrences and occurrences outside the selected dates.
 */
export function previewNeighborFlags(
  head: HistoryNeighbor,
  neighbors: readonly HistoryNeighbor[],
) {
  const matches = neighbors.filter(
    (n) =>
      n.occurrenceId !== head.occurrenceId &&
      n.accountId === head.accountId &&
      n.amount === head.amount,
  );
  const near = matches.filter((n) =>
    withinPostingDateWindow(head.date, n.date),
  );
  return {
    selectionCollision: near.length > 0,
    otherSourceWithin3Days: near.some((n) => n.source !== head.source),
    otherSourceBeyond3Days: matches.some(
      (n) =>
        n.source !== head.source &&
        !withinPostingDateWindow(head.date, n.date) &&
        withinPostingDateWindow(head.date, n.date, 7),
    ),
  };
}

type AcceptedOutcome = Extract<
  ReconcileBankTransactionResult,
  { kind: "created" | "updated" | "attached" }
>;

function historySkipKey(
  outcome: Exclude<ReconcileBankTransactionResult, AcceptedOutcome>,
): string {
  if (outcome.kind === "skipped") return outcome.reason;
  // Review reasons are usually prose; only slug reasons become their own key.
  if (outcome.kind === "needs_review")
    return /^[a-z][a-z0-9_]*$/.test(outcome.reason)
      ? outcome.reason
      : "needs_review";
  return outcome.kind;
}

/**
 * Reconciles each head and reports which ones the bank reconciler accepted.
 * Callers record acceptance only for `acceptedHeads`, so a held head never
 * carries an acceptance decision.
 */
export async function applyHistoryHeads<H>(
  heads: readonly H[],
  reconcile: (head: H) => Promise<ReconcileBankTransactionResult>,
  onAccepted: (head: H, outcome: AcceptedOutcome) => Promise<void>,
): Promise<{ acceptedHeads: H[]; skipped: Record<string, number> }> {
  const acceptedHeads: H[] = [];
  const skipped: Record<string, number> = {};
  for (const head of heads) {
    const outcome = await reconcile(head);
    if (
      outcome.kind === "created" ||
      outcome.kind === "updated" ||
      outcome.kind === "attached"
    ) {
      acceptedHeads.push(head);
      await onAccepted(head, outcome);
      continue;
    }
    const key = historySkipKey(outcome);
    skipped[key] = (skipped[key] ?? 0) + 1;
  }
  return { acceptedHeads, skipped };
}

/** One selected page of statement history and how it was read. */
type StatementHistoryPage = {
  /** The live account roster that resolved the page and serves its reconcile. */
  roster: EnrichedAccount[];
  heads: HistoryHead[];
  skipped: Record<string, number>;
  alreadyBooked: number;
  nextAfter: HistoryOut["nextAfter"];
  /** Retained occurrences near the page's heads, for the preview's neighbor check. */
  readNeighbors(): Promise<HistoryNeighbor[]>;
};

/**
 * Selects one page of statement history heads: resolves each scanned
 * occurrence's account, counts booked and held rows, and returns the heads a
 * preview counts or an apply reconciles. Apply (no `preview`) scans open,
 * ready, unbooked occurrences and open, ready booked occurrences whose posted
 * head matches the accepted transaction's signed amount. Places no write.
 */
async function selectStatementHistoryPage(
  tx: Database,
  history: Selector,
  pageSize?: number,
): Promise<StatementHistoryPage> {
  const q = repositoryQueries(tx);
  // One roster serves account resolution here and every head's reconcile.
  const roster = await loadLiveEnrichedAccounts(tx);
  const selectedAccount =
    "accountId" in history
      ? (roster.find((a) => a.shortcode === history.accountId)?.id ?? null)
      : null;
  const selectedDates = sql`true
    ${history.from ? sql`AND r."statementDate" >= ${history.from}::date` : sql``}
    ${history.to ? sql`AND r."statementDate" <= ${history.to}::date` : sql``}`;

  // `filter` narrows `o` (and may read `r`) before the per-row Decision and
  // history probes, so they run only for the page instead of every
  // actionable occurrence. Without an `r` predicate Postgres drops the
  // page CTE's unique `r` join entirely.
  const currentObservation = sql`LEFT JOIN "SourceTransactionRecord" r ON r.id=o."currentObservationId" AND r."eventId"=o.id AND ${notDeleted("r")}`;
  const readRows = (filter: SQL) =>
    q.execute<HistoryRow>(sql`
    WITH page AS MATERIALIZED (
      SELECT o.id, o.shortcode, o."accountId", o."acceptedTransactionId", o."withdrawnAt",
        o."supersededByEventId", o."replacementObservationId", o.disposition, o."reviewState",
        o."currentObservationId"
      FROM "SourceTransactionRecord" o
      ${currentObservation}
      WHERE o.id=o."eventId" AND o."retiredAt" IS NULL
      ${filter}
    )
    SELECT o.id, o.shortcode, r.id AS head, r.source, r."accountDescriptor" AS descriptor,
      r."providerAccountId" AS provider, r."providerData" AS "providerData",
      r."statementDate" AS date, abs(r."providerAmountMinor")::text AS amount,
      r."providerAmountMinor"::text AS "providerAmount",
      r.merchant AS merchant,
      r."rawDescription" AS "rawDescription",
      r."sourceCategory" AS "sourceCategory",
      accepted_ft."amountMinor"::text AS "acceptedAmount",
      CASE WHEN account.id IS NULL THEN COALESCE(o."accountId", accepted_ft."accountId")::text ELSE account.value #>> '{}' END AS account,
      account.id IS NOT NULL AS assigned,
      (o."acceptedTransactionId" IS NOT NULL) AS booked,
      (o."acceptedTransactionId" IS NOT NULL
        AND r."providerStatus" = ${sourceTransactionRecordProviderStatus.enum.posted}
        AND accepted_ft.id IS NOT NULL
        AND accepted_ft.status IN (
          ${sqlEnumConstant(financialTransactionStatus, financialTransactionStatus.enum.expected)},
          ${sqlEnumConstant(financialTransactionStatus, financialTransactionStatus.enum.observed)},
          ${sqlEnumConstant(financialTransactionStatus, financialTransactionStatus.enum.pending)}
        )) AS "postedNonPostedAccepted",
      CASE WHEN o."withdrawnAt" IS NOT NULL THEN 'withdrawn'
        WHEN o."supersededByEventId" IS NOT NULL OR o."replacementObservationId" IS NOT NULL THEN ${"superseded"}
        WHEN o.disposition <> ${"open"} THEN o.disposition
        WHEN o."reviewState" <> ${"ready"} THEN o."reviewState"
        WHEN r.id IS NULL THEN 'no_current_observation'
        WHEN o."acceptedTransactionId" IS NULL AND ${statementRowIsHold} THEN ${"authorization_hold"}
        WHEN ${statementRejected} THEN ${"rejected"}
        WHEN ${sourceOccurrenceHasUnresolvedHistory(sql`o.id`, sql`o."acceptedTransactionId"`)} THEN ${"ownership_conflict"}
        END AS reason
    FROM page o
    ${currentObservation}
    LEFT JOIN "FinancialTransaction" accepted_ft
      ON accepted_ft.id = o."acceptedTransactionId" AND ${notDeleted("accepted_ft")}
    LEFT JOIN LATERAL (
      SELECT d.id, d.value, d.kind FROM "Decision" d
      WHERE d.subject IN ('bank:' || o.id, 'sourceTransactionRecord:' || o.id)
        AND d.channel=${"assignment"} AND d.slot='accountId'
      ORDER BY d.at DESC, d.id DESC LIMIT 1
    ) account ON account.kind <> ${"release"}
    ORDER BY o.shortcode`);

  // Apply books open, ready, unbooked occurrences and promotes already-booked non-posted transactions whose head posted.
  const actionable = history.preview
    ? sql``
    : sql`AND ((${unbookedStatementOwner}) OR (${promotableStatementOwner}))`;
  const readBatch = async (after: string | null, limit: number) =>
    (
      await readRows(
        sql`AND (${selectedDates}) ${actionable} ${selectedAccountSql(selectedAccount)} ${after ? sql`AND o.shortcode > ${after}` : sql``}
        ORDER BY o.shortcode LIMIT ${limit}`,
      )
    ).rows;

  const resolveAccount = (row: HistoryRow) => {
    let account = roster.find(
      (a) => a.id === row.account || a.shortcode === row.account,
    );
    if (!account && !row.assigned && row.head) {
      const match = matchStatementAccount(
        {
          source: row.source,
          descriptor: row.descriptor,
          providerAccountId: statementProviderAccountId(
            row.source,
            row.provider,
            row.providerData,
          ),
          date: row.date,
        },
        roster,
        { recoverDescriptor: true },
      );
      if (match.kind === "matched") account = match.account;
    }
    return account;
  };

  const skipped: Record<string, number> = {};
  let alreadyBooked = 0;
  const heads: HistoryHead[] = [];

  const visit = (row: HistoryRow): boolean => {
    const account = resolveAccount(row);
    if ("accountId" in history && account?.shortcode !== history.accountId)
      return false;
    let promotesPosted = false;
    if (row.booked) {
      if (!row.postedNonPostedAccepted) {
        alreadyBooked++;
        return false;
      }
      const holdReason =
        row.reason ??
        (!account
          ? "unresolved_account"
          : !row.head
            ? "no_current_observation"
            : null);
      if (holdReason) {
        skipped[holdReason] = (skipped[holdReason] ?? 0) + 1;
        return false;
      }
      if (row.providerAmount === null || row.acceptedAmount === null) {
        skipped["amount_mismatch"] = (skipped["amount_mismatch"] ?? 0) + 1;
        return false;
      }
      const providerAccountId = statementProviderAccountId(
        row.source,
        row.provider,
        row.providerData,
      );
      const movement = statementEffectiveMovement({
        providerAmountMinor: BigInt(row.providerAmount),
        description: row.rawDescription,
        merchant: row.merchant,
        sourceCategory: row.sourceCategory,
        loan: statementLoanInput(
          {
            source: row.source,
            account: row.descriptor,
            providerAccountId,
          },
          account,
          roster,
          [{ providerAccountId }],
        ),
      });
      if (movement.reviewReason) {
        skipped["needs_review"] = (skipped["needs_review"] ?? 0) + 1;
        return false;
      }
      if (movement.effectiveAmountMinor !== BigInt(row.acceptedAmount)) {
        skipped["amount_mismatch"] = (skipped["amount_mismatch"] ?? 0) + 1;
        return false;
      }
      promotesPosted = true;
    }
    const reason = row.reason ?? (!account ? "unresolved_account" : null);
    const historicalAttachCandidate =
      !history.preview && !row.booked && reason === "ownership_conflict";
    if ((reason && !historicalAttachCandidate) || !account || !row.head) {
      const key = reason ?? "no_current_observation";
      skipped[key] = (skipped[key] ?? 0) + 1;
      return false;
    }
    heads.push({
      occurrenceId: row.id,
      observationId: row.head,
      accountId: account.id,
      code: account.shortcode,
      date: row.date,
      source: row.source,
      amount: row.amount,
      ownershipConflict: historicalAttachCandidate,
      ...(promotesPosted ? { promotesPosted: true } : {}),
    });
    return true;
  };

  const scan = await scanHistoryPage(
    readBatch,
    visit,
    history.after ?? null,
    pageSize ? { pageSize } : undefined,
  );

  const readNeighbors = async (): Promise<HistoryNeighbor[]> => {
    if (!heads.length) return [];
    const previewHeads = sql`jsonb_to_recordset(${JSON.stringify(heads)}::jsonb)
      AS h("occurrenceId" uuid, "accountId" uuid, source text, date date, amount bigint)`;
    const nearby = await readRows(sql`AND EXISTS (
        SELECT 1 FROM ${previewHeads}
        WHERE r."providerAmountMinor" IN (h.amount, -h.amount)
          AND r."statementDate" BETWEEN h.date - 7 AND h.date + 7)`);
    // Booked and out-of-range occurrences are neighbors too: a duplicate can
    // already own a transaction or sit across the selection boundary.
    return nearby.rows.flatMap((row): HistoryNeighbor[] => {
      if (!row.head || (!row.booked && row.reason)) return [];
      const account = resolveAccount(row);
      return account
        ? [
            {
              occurrenceId: row.id,
              accountId: account.id,
              source: row.source,
              date: row.date,
              amount: row.amount,
            },
          ]
        : [];
    });
  };

  return {
    roster,
    heads,
    skipped,
    alreadyBooked,
    nextAfter: scan.nextAfter
      ? parseShortcodeFor("sourceTransactionRecord", scan.nextAfter)
      : null,
    readNeighbors,
  };
}

/** A history selector without `preview`, kept per union member. */
type ApplySelector = Selector extends infer S
  ? S extends unknown
    ? Omit<S, "preview">
    : never
  : never;

/**
 * Plans the model questions the next apply page of `history` would ask,
 * outside the money lock: selects the page exactly as
 * {@link acceptStatementHistory} does and reads its heads through the bank
 * reconciler's own read-only inspection. Places no write and no model call.
 */
export async function planStatementHistoryAiPrompts(
  db: Database,
  history: ApplySelector,
  options: {
    pageSize?: number;
    standingRules: readonly StandingRuleRecord[];
  },
): Promise<BankTriagePrompts> {
  const selected = await selectStatementHistoryPage(
    db,
    history,
    options.pageSize,
  );
  return collectBankReconcileAiPrompts(db, selected.heads, {
    accounts: selected.roster,
    standingRules: options.standingRules,
  });
}

/**
 * Direct transactional statement history acceptance (ADR 0036).
 * Each call handles one page; repeat with `after` set to `nextAfter` until it
 * is null. Apply scans open, ready, unbooked occurrences and open, ready booked
 * occurrences whose posted head matches the accepted transaction's signed amount.
 */
export async function acceptStatementHistory(
  db: Database,
  actor: ActorContext,
  history: Selector,
  reconcileOptions: HistoryReconcileOptions = {},
): Promise<HistoryOut> {
  const { pageSize, tally, ...headReconcileOptions } = reconcileOptions;
  const runPage = async (tx: Database): Promise<HistoryOut> => {
    const { roster, heads, skipped, alreadyBooked, nextAfter, readNeighbors } =
      await selectStatementHistoryPage(tx, history, pageSize);

    if (history.preview) {
      const previewAccounts: NonNullable<HistoryOut["preview"]>["accounts"] =
        Object.fromEntries(
          roster
            .filter(
              (a) =>
                !("accountId" in history) || a.shortcode === history.accountId,
            )
            .map((a) => [
              a.shortcode,
              {
                wouldAccept: 0,
                provenCopies: 0,
                duplicateHolds: 0,
                newBookings: 0,
                selectionCollisions: 0,
                otherSourceWithin3Days: 0,
                otherSourceBeyond3Days: 0,
                waitingForEvidence: 0,
              },
            ]),
        );
      const neighbors = await readNeighbors();
      for (const head of heads) {
        const counts = previewAccounts[head.code]!;
        if (head.promotesPosted) {
          counts.wouldAccept++;
          continue;
        }
        const flags = previewNeighborFlags(head, neighbors);
        if (flags.selectionCollision) counts.selectionCollisions++;
        if (flags.otherSourceWithin3Days) counts.otherSourceWithin3Days++;
        if (flags.otherSourceBeyond3Days) counts.otherSourceBeyond3Days++;
        counts.wouldAccept++;
        if (!flags.selectionCollision && !flags.otherSourceBeyond3Days)
          counts.newBookings++;
      }
      return {
        accepted: 0,
        alreadyBooked,
        skipped,
        nextAfter,
        preview: { accounts: previewAccounts, nextAfter },
      };
    }

    const q = repositoryQueries(tx);
    const actorKind =
      actor.channel === "system"
        ? ("system" as const)
        : actor.agentId
          ? ("agent" as const)
          : ("member" as const);
    const actorId = actor.agentId ?? actor.userId;

    // One prefetch serves every head's reads; reconcile keeps it in step.
    const pageCache = await loadBankReconcilePageCache(tx, heads);
    // One rule read serves the page; reconcile otherwise rereads per head.
    const standingRules =
      reconcileOptions.standingRules ??
      (heads.length ? await loadActiveStandingRules(tx, "finance") : []);
    let attached = 0;
    const applied = await applyHistoryHeads(
      heads,
      (head) =>
        reconcileBankTransaction(tx, head.observationId, {
          ...headReconcileOptions,
          standingRules,
          actor,
          skipDownstream: true,
          preloadedAccounts: roster,
          requireHistoricalAttach: head.ownershipConflict,
          pageCache,
        }),
      async (_head, outcome) => {
        if (outcome.kind === "attached") attached++;
        if (outcome.needsPurchaseReconcile)
          await reconcilePurchaseOrder(
            tx,
            { kind: "transaction", transactionId: outcome.transactionId },
            { actor },
          );
        if (outcome.kind !== "created") return;
        // Opened after the purchase pass, which dismisses the transaction's cards.
        await openBookingSignals(tx, outcome.signals);
        if (tally) tallyBooking(tally, outcome);
      },
    );
    if (applied.acceptedHeads.length) {
      await q.insert(decision).values(
        applied.acceptedHeads.map((head) => ({
          channel: "assignment" as const,
          kind: "set" as const,
          subject: `bank:${head.occurrenceId}`,
          slot: "accept",
          field: "accept",
          value: {
            observationId: head.observationId,
            accountId: head.accountId,
          },
          other: null,
          actorKind,
          actorId,
        })),
      );
    }
    for (const [key, count] of Object.entries(applied.skipped))
      skipped[key] = (skipped[key] ?? 0) + count;

    return {
      accepted: applied.acceptedHeads.length,
      attached,
      alreadyBooked,
      skipped,
      nextAfter,
    };
  };

  return history.preview
    ? repositoryTransactionDatabase(db, runPage, {
        isolationLevel: "repeatable read",
        accessMode: "read only",
      })
    : withMoneyLock(db, runPage);
}

const transferCardPrefix = "duplicate:transfer:%";
const purchaseCardPrefix = "duplicate:purchase:%";
const txPurchaseCardPrefix = "duplicate:tx-purchase:%";
const orderPurchaseCardPrefix = "duplicate:order-purchase:%";

/** Assumed bookings one drain finalize re-reads. */
const ASSUMED_REVIEW_LIMIT = 1000;

/** An `assumed` booking with the statement evidence it was booked from. */
export type AssumedBooking = {
  kind: FinancialTransactionKind;
  /** Cubby convention: positive is money out of the account. */
  amount: bigint;
  accountKind: FinancialAccountIdentity["kind"];
  sourceCategory: string | null;
  rawDescription: string | null;
  merchant: string | null;
  /** A member or agent `kind` assignment pins the kind; never re-read. */
  hasKindDecision: boolean;
  /** Expense lines or allocations booked against it pin a changed kind. */
  hasDownstream: boolean;
  hasOpenAlert: boolean;
};

/**
 * What a drain finalize does with one `assumed` booking, now that the
 * deterministic rules may cover it: `promote` to `proven` (at the rule's
 * kind, unless that would change the kind under booked spending lines),
 * `quiet` a large-inflow alert that a missing fact now carries, else `keep`.
 */
export function reevaluateAssumedBooking(
  row: AssumedBooking,
):
  | { action: "promote"; kind: FinancialTransactionKind }
  | { action: "quiet" }
  | { action: "keep" } {
  // A loan movement needs its statement class read; leave it as booked.
  if (row.hasKindDecision || row.accountKind === "loan")
    return { action: "keep" };
  const next = statementTransactionKind({
    sourceCategory: row.sourceCategory,
    accountKind: row.accountKind,
    rawDescription: row.rawDescription,
    merchant: row.merchant,
    amountMinor: row.amount,
  });
  if (
    next.kindSource === "rule" &&
    (next.kind === row.kind || !row.hasDownstream)
  )
    return { action: "promote", kind: next.kind };
  if (row.amount < 0n && row.hasOpenAlert) return { action: "quiet" };
  return { action: "keep" };
}

/** Revisit all assumed bookings in bounded id pages, including past kept rows. */
async function reconcileAssumedTransactions(
  tx: Database,
  actor: ActorContext,
): Promise<{ assumedUpgraded: number; alertsDowngraded: number }> {
  const q = repositoryQueries(tx);
  const open = sqlEnumConstant(needsYouQuestionStatus, "open");
  const dismissed = sqlEnumConstant(needsYouQuestionStatus, "dismissed");
  const loadPage = (after: string | null) =>
    q.execute<{
      id: string;
      shortcode: string;
      kind: FinancialTransactionKind;
      amount: string;
      accountId: string;
      sourceCategory: string | null;
      rawDescription: string | null;
      merchant: string | null;
      hasKindDecision: boolean;
      hasDownstream: boolean;
      hasOpenAlert: boolean;
    }>(sql`
    SELECT ft.id, ft.shortcode, ft.kind, ft."amountMinor"::text AS amount,
      ft."accountId" AS "accountId",
      coalesce(src."sourceCategory", ft."sourceCategory") AS "sourceCategory",
      coalesce(src."rawDescription", ft."rawDescription") AS "rawDescription",
      coalesce(src.merchant, ft.merchant) AS merchant,
      EXISTS (
        SELECT 1 FROM "Decision" d
        WHERE d.channel = ${"assignment"} AND d.slot = ${"kind"}
          AND d.subject IN ('financialTransaction:' || ft.id,
            'bank:' || src."ownerId", 'sourceTransactionRecord:' || src."ownerId")
      ) AS "hasKindDecision",
      (EXISTS (
        SELECT 1 FROM "Expense" e
        WHERE e."bookingTransactionCode" = ft.shortcode AND ${notDeleted("e")}
      ) OR EXISTS (
        SELECT 1 FROM "FinancialTransactionAllocation" fa
        WHERE fa."transactionId" = ft.id AND ${notDeleted("fa")}
      )) AS "hasDownstream",
      EXISTS (
        SELECT 1 FROM "NeedsYouQuestion" nq
        WHERE nq.status = ${open}
          AND nq."dedupeKey" = 'anomaly:large_assumed_charge:' || ft.id
      ) AS "hasOpenAlert"
    FROM "FinancialTransaction" ft
    LEFT JOIN LATERAL (
      SELECT o.id AS "ownerId", r."sourceCategory", r."rawDescription", r.merchant
      FROM "SourceTransactionRecord" o
      JOIN "SourceTransactionRecord" r
        ON r.id = o."currentObservationId" AND ${notDeleted("r")}
      WHERE o."acceptedTransactionId" = ft.id AND o.id = o."eventId"
        AND o."retiredAt" IS NULL AND o."withdrawnAt" IS NULL
        AND o."supersededByEventId" IS NULL
      ORDER BY o.id LIMIT 1
    ) src ON true
    WHERE ft."proofTier" = ${sqlEnumConstant(financialTransactionProofTier, "assumed")} AND ${notDeleted("ft")}
      AND ft.status <> ${sqlEnumConstant(financialTransactionStatus, "void")}
      ${after ? sql`AND ft.id > ${after}::uuid` : sql``}
    ORDER BY ft.id
    LIMIT ${ASSUMED_REVIEW_LIMIT}`);
  const firstPage = (await loadPage(null)).rows;
  if (!firstPage.length) return { assumedUpgraded: 0, alertsDowngraded: 0 };

  async function* assumedRows() {
    let page = firstPage;
    while (page.length) {
      yield* page;
      if (page.length < ASSUMED_REVIEW_LIMIT) break;
      page = (await loadPage(page.at(-1)!.id)).rows;
    }
  }

  const accounts = new Map<string, EnrichedAccount>(
    (await loadLiveEnrichedAccounts(tx)).map((a) => [a.id, a]),
  );
  const closeCards = (dedupeKeys: string[]) =>
    q.execute<{ id: string }>(sql`
      UPDATE "NeedsYouQuestion" SET status = ${dismissed}, "updatedAt" = now()
      WHERE status = ${open} AND "dedupeKey" = ANY(${textArrayParam(dedupeKeys)})
      RETURNING id`);
  let assumedUpgraded = 0;
  let alertsDowngraded = 0;
  for await (const row of assumedRows()) {
    const account = accounts.get(row.accountId);
    if (!account) continue;
    const amount = BigInt(row.amount);
    const verdict = reevaluateAssumedBooking({
      ...row,
      amount,
      accountKind: account.identity.kind,
    });
    if (verdict.action === "keep") continue;
    if (verdict.action === "promote") {
      const [promoted] = await q
        .update(financialTransaction)
        .set({ proofTier: "proven", kind: verdict.kind, updatedAt: new Date() })
        .where(
          and(
            eq(
              financialTransaction.id,
              parseEntityId("financialTransaction", row.id),
            ),
            // Pairing an earlier row can promote this leg while the page is in memory.
            eq(financialTransaction.proofTier, "assumed"),
            verdict.kind === row.kind
              ? undefined
              : isNull(financialTransaction.ledgerTransferId),
          ),
        )
        .returning({ id: financialTransaction.id });
      if (!promoted) continue;
      await logAuditEntry(tx, actor, {
        entityKind: "financialTransaction",
        entityId: row.id,
        action: "update",
        changes: {
          proofTier: { from: "assumed", to: "proven" },
          ...(verdict.kind === row.kind
            ? {}
            : { kind: { from: row.kind, to: verdict.kind } }),
        },
      });
      await closeCards([
        `anomaly:large_assumed_charge:${row.id}`,
        `missing-fact:row:${row.id}`,
      ]);
      if (
        verdict.kind === "account_transfer" ||
        verdict.kind === "credit_card_payment"
      )
        await matchTransferPair(tx, row.id, { actor });
      assumedUpgraded++;
      continue;
    }
    // An unexplained deposit no longer alerts; its missing fact takes over.
    const closed = await closeCards([`anomaly:large_assumed_charge:${row.id}`]);
    if (!closed.rows.length) continue;
    const names = [
      account.name,
      ...account.institutions,
      ...account.sourceAliases.map((alias) => alias.alias),
    ];
    const p2pApp = isStoredValueP2pAccount({
      kind: account.identity.kind,
      names,
    })
      ? paymentAppVendorName(names)
      : null;
    const descriptor = assumedSignalDescriptor(
      row.merchant,
      row.rawDescription,
    );
    const signal = assumedBookingSignal({
      clusterKey: financeClusterKey({
        accountShortcode: account.shortcode,
        descriptor: row.merchant ?? row.rawDescription ?? "",
        direction: amount > 0n ? "outflow" : "inflow",
      }),
      transaction: { id: row.id, shortcode: row.shortcode },
      transactionKind: row.kind,
      effectiveAmount: amount,
      descriptor,
      accountName: account.name,
      p2pApp,
      hasP2pDetails: p2pApp
        ? p2pRowHasCounterpartyAndMemo({
            merchant: row.merchant,
            rawDescription: row.rawDescription,
            p2pApp,
          })
        : false,
      memberPartyId: account.ledgerPartyId ?? null,
    });
    if (signal) await openBookingSignals(tx, [signal]);
    alertsDowngraded++;
  }
  return { assumedUpgraded, alertsDowngraded };
}

/**
 * After the last page, close the cards the drain left stale: every open card
 * on a statement record whose event is now booked or no longer open, and the
 * legacy transfer-pair cards, whose anchors re-run `matchTransferPair` (which
 * pairs fungible legs and closes the cards on both) before any card left on
 * a leg that is now linked, gone or void closes too; and the legacy
 * purchase-match cards (`duplicate:tx-purchase:` / `duplicate:order-purchase:`),
 * whose bank transactions re-run `reconcilePurchaseOrder` (which allocates the
 * best Purchase and closes the charge's cards) before any card left naming a
 * transaction or Purchase that is now allocated, gone or void closes too.
 * Returns how many closed.
 */
export async function finalizeStatementHistoryDrain(
  tx: Database,
  actor: ActorContext,
): Promise<{
  staleRecordCards: number;
  transferCards: number;
  purchaseCards: number;
  assumedUpgraded: number;
  alertsDowngraded: number;
}> {
  const q = repositoryQueries(tx);
  const open = sqlEnumConstant(needsYouQuestionStatus, "open");
  const dismissed = sqlEnumConstant(needsYouQuestionStatus, "dismissed");
  const stale = await q.execute<{ id: string }>(sql`
    UPDATE "NeedsYouQuestion" nq SET status = ${dismissed}, "updatedAt" = now()
    FROM "SourceTransactionRecord" r
    JOIN "SourceTransactionRecord" o ON o.id = r."eventId"
    WHERE nq.status = ${open}
      AND nq."primaryEntity" = ${"sourceTransactionRecord"}
      AND nq."primaryEntityId" = r.id
      AND (o."acceptedTransactionId" IS NOT NULL OR o.disposition <> ${"open"})
    RETURNING nq.id`);

  const { assumedUpgraded, alertsDowngraded } =
    await reconcileAssumedTransactions(tx, actor);

  const transferCards = sql`nq.status = ${open}
    AND nq.kind = ${"duplicate_or_conflict"}
    AND nq."primaryEntity" = ${"financialTransaction"}
    AND nq."dedupeKey" LIKE ${transferCardPrefix}`;
  const countOpenTransferCards = async () =>
    (
      await q.execute<{ count: number }>(sql`
        SELECT count(*)::int AS count FROM "NeedsYouQuestion" nq
        WHERE ${transferCards}`)
    ).rows[0]?.count ?? 0;
  const openBefore = await countOpenTransferCards();
  const anchors = await q.execute<{ anchorId: string }>(sql`
    SELECT DISTINCT nq."primaryEntityId" AS "anchorId"
    FROM "NeedsYouQuestion" nq WHERE ${transferCards} ORDER BY 1`);
  for (const { anchorId } of anchors.rows)
    await matchTransferPair(tx, anchorId, { actor });
  await q.execute(sql`
    UPDATE "NeedsYouQuestion" nq SET status = ${dismissed}, "updatedAt" = now()
    WHERE ${transferCards}
      AND (
        -- includes-deleted: a deleted leg makes its pair card stale too.
        EXISTS (
          SELECT 1 FROM "FinancialTransaction" t
          WHERE t.id IN (nq."primaryEntityId", nq."secondaryEntityId")
            AND (t."ledgerTransferId" IS NOT NULL OR t."deletedAt" IS NOT NULL
              OR t.status = ${sqlEnumConstant(financialTransactionStatus, "void")})))`);
  const transferCardsClosed = openBefore - (await countOpenTransferCards());

  const purchaseCards = sql`nq.status = ${open}
    AND nq.kind = ${"duplicate_or_conflict"}
    AND nq."primaryEntity" IN (${"purchase"}, ${"financialTransaction"})
    AND (nq."dedupeKey" LIKE ${purchaseCardPrefix}
      OR nq."dedupeKey" LIKE ${txPurchaseCardPrefix}
      OR nq."dedupeKey" LIKE ${orderPurchaseCardPrefix})`;
  const countOpenPurchaseCards = async () =>
    (
      await q.execute<{ count: number }>(sql`
        SELECT count(*)::int AS count FROM "NeedsYouQuestion" nq
        WHERE ${purchaseCards}`)
    ).rows[0]?.count ?? 0;
  const purchaseBefore = await countOpenPurchaseCards();
  const charges = await q.execute<{ transactionId: string }>(sql`
    SELECT DISTINCT t.id AS "transactionId"
    FROM "NeedsYouQuestion" nq
    JOIN "FinancialTransaction" t
      ON (nq."primaryEntity" = ${"financialTransaction"} AND t.id = nq."primaryEntityId")
      OR (nq."secondaryEntity" = ${"financialTransaction"} AND t.id = nq."secondaryEntityId")
    WHERE ${purchaseCards}
      AND ${notDeleted("t")}
      AND t.status <> ${sqlEnumConstant(financialTransactionStatus, "void")}
    ORDER BY 1`);
  for (const { transactionId } of charges.rows)
    await reconcilePurchaseOrder(
      tx,
      { kind: "transaction", transactionId },
      { actor },
    );
  await q.execute(sql`
    UPDATE "NeedsYouQuestion" nq SET status = ${dismissed}, "updatedAt" = now()
    WHERE ${purchaseCards}
      AND (
        -- includes-deleted: a deleted charge makes its purchase card stale too.
        EXISTS (
          SELECT 1 FROM "FinancialTransaction" t
          WHERE (t.id = nq."primaryEntityId" AND nq."primaryEntity" = ${"financialTransaction"}
              OR t.id = nq."secondaryEntityId" AND nq."secondaryEntity" = ${"financialTransaction"})
            AND (t."deletedAt" IS NOT NULL
              OR t.status = ${sqlEnumConstant(financialTransactionStatus, "void")}
              OR EXISTS (
                SELECT 1 FROM "FinancialTransactionAllocation" fa
                WHERE fa."transactionId" = t.id AND ${notDeleted("fa")})))
        -- includes-deleted: a deleted Purchase makes its card stale too.
        OR EXISTS (
          SELECT 1 FROM "Purchase" p
          WHERE (p.id = nq."primaryEntityId" AND nq."primaryEntity" = ${"purchase"}
              OR p.id = nq."secondaryEntityId" AND nq."secondaryEntity" = ${"purchase"})
            AND (p."deletedAt" IS NOT NULL
              OR EXISTS (
                SELECT 1 FROM "FinancialTransactionAllocation" fa
                WHERE fa."purchaseId" = p.id AND ${notDeleted("fa")})))
        -- A referenced row that no longer exists at all.
        OR (nq."primaryEntity" = ${"financialTransaction"}
          -- includes-deleted: only a row gone entirely counts here.
          AND NOT EXISTS (SELECT 1 FROM "FinancialTransaction" t WHERE t.id = nq."primaryEntityId"))
        OR (nq."primaryEntity" = ${"purchase"}
          -- includes-deleted: only a row gone entirely counts here.
          AND NOT EXISTS (SELECT 1 FROM "Purchase" p WHERE p.id = nq."primaryEntityId")))`);
  return {
    staleRecordCards: stale.rows.length,
    transferCards: transferCardsClosed,
    purchaseCards: purchaseBefore - (await countOpenPurchaseCards()),
    assumedUpgraded,
    alertsDowngraded,
  };
}
