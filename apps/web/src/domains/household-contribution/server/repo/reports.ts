import {
  financialTransactionKind,
  financialTransactionStatus,
} from "@cubby/schemas/financial-transaction-fields";
import {
  type HouseholdContributionLedgerInput,
  type HouseholdContributionLedgerOut,
  householdContributionLedgerOut,
  type HouseholdContributionTermEvidenceInput,
  type HouseholdContributionTermEvidenceOut,
  householdContributionTermEvidenceOut,
  type ProjectContributionInput,
  type ProjectContributionOut,
  projectContributionOut,
} from "@cubby/schemas/household-contribution";
import type {
  ExpenseId,
  LedgerPartyId,
  ProjectId,
} from "@cubby/schemas/identifiers";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { minorToMoney as money } from "@cubby/schemas/values/money";
import { and, gte, lte, sql } from "drizzle-orm";

import { expenseDerivedCostsSql } from "~/domains/expense/server/repo/expense-derived-read";
import {
  TRANSFER_PAIR_KINDS,
  TRANSFER_WINDOW_DAYS,
} from "~/domains/ledger-transfer/server/policy/transfer-kind";
import { loadProjectSubtreeIds } from "~/domains/project/server/repo/subtree";
import { unpricedForeignExpenseSql } from "~/domains/purchase-money/server/repo/writer-policy";
import { householdLocalDate } from "~/lib/household-date";
import type { Database, DrizzleTransaction } from "~/server/db";
import { actualExpense } from "~/server/db/computed/expense-aggregate-sql";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import {
  expense,
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
  ledgerParty,
  ledgerTransfer,
  purchase,
} from "~/server/db/schema";
import { sqlEnumList } from "~/server/db/sql-enum";
import { createAppError } from "~/server/errors/app-error";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { splitExpenseSpend } from "~/server/lib/spend";

import {
  type ExpenseAllocationRow,
  type ExpenseAllocationScope,
  loadExpenseAllocations,
} from "./allocation";

type Party = HouseholdContributionLedgerOut["parties"][number]["party"];
type Gap = HouseholdContributionLedgerOut["gaps"][number];

const sum = (values: Iterable<bigint>): bigint => {
  let total = 0n;
  for (const value of values) total += value;
  return total;
};

type PartyDirectory = {
  parties: Map<LedgerPartyId, Party>;
  guestPartyIds: Set<LedgerPartyId>;
};

async function loadPartyDirectory(
  db: Database | DrizzleTransaction,
): Promise<PartyDirectory> {
  // Include soft-deleted guests in `guestPartyIds` so retained attributions or
  // transfers referencing a deleted guest remain excluded rather than falling
  // back into unattributed totals or counterparty lookups.
  const rows = await unwrapDb(db)
    .select({
      id: ledgerParty.id,
      shortcode: ledgerParty.shortcode,
      name: ledgerParty.name,
      kind: ledgerParty.kind,
      deletedAt: ledgerParty.deletedAt,
    })
    .from(ledgerParty);

  const parties = new Map<LedgerPartyId, Party>();
  const guestPartyIds = new Set<LedgerPartyId>();
  for (const row of rows) {
    if (row.kind === "guest") {
      guestPartyIds.add(row.id);
      continue;
    }
    if (row.deletedAt !== null) continue;
    parties.set(row.id, {
      id: parseShortcodeFor("ledgerParty", row.shortcode),
      name: row.name,
      kind: row.kind,
    });
  }
  return { parties, guestPartyIds };
}

type ExpenseFact = {
  shortcode: string;
  date: string | null;
  costCents: string | null;
  future: boolean;
  unpricedAccountedFor: boolean;
};

async function loadExpenseFacts(
  db: Database | DrizzleTransaction,
  scope: ExpenseAllocationScope,
): Promise<ExpenseFact[]> {
  if (scope.projectIds?.length === 0) return [];
  const result = await unwrapDb(db).execute<ExpenseFact>(sql`
    SELECT
      ${expense.shortcode} AS shortcode,
      ${expense.date}::text AS date,
      ${scope.projectIds ? sql`derived_cost."costCents"::text` : sql`${expense.cost}::text`} AS "costCents",
      ${expense.future} AS future,
      CASE
        WHEN ${expense.cost} IS NULL THEN (
          ${unpricedForeignExpenseSql({
            id: sql`${expense.id}`,
            purchaseId: sql`${expense.purchaseId}`,
            lineKind: sql`${expense.lineKind}`,
            cost: sql`${expense.cost}`,
          })}
          OR (
            ${expense.purchaseId} IS NOT NULL
            AND EXISTS (
              SELECT 1
              FROM ${purchase} p
              WHERE p.id = ${expense.purchaseId}
                AND ${notDeleted("p")}
                AND p."statedTotalMinor" IS NOT NULL
                AND (
                  p."statedTotalMinor" = 0
                  OR EXISTS (
                    SELECT 1
                    FROM ${expense} sib
                    WHERE sib."purchaseId" = p.id
                      AND ${notDeleted("sib")}
                      AND sib."costMinor" IS NOT NULL
                  )
                )
                AND (
                  SELECT coalesce(sum(sib."costMinor"), 0)
                  FROM ${expense} sib
                  WHERE sib."purchaseId" = p.id
                    AND ${notDeleted("sib")}
                    AND sib."costMinor" IS NOT NULL
                ) = p."statedTotalMinor"
            )
          )
        )
        ELSE false
      END AS "unpricedAccountedFor"
    FROM ${expense}
    ${scope.projectIds ? sql`JOIN (${expenseDerivedCostsSql({ projectIds: scope.projectIds })}) derived_cost ON derived_cost."expenseId" = ${expense.id}` : sql``}
    WHERE ${and(
      notDeleted(expense),
      scope.since ? gte(expense.date, scope.since) : undefined,
      scope.asOf ? lte(expense.date, scope.asOf) : undefined,
      scope.includeFuture ? undefined : actualExpense(),
    )}
  `);
  return result.rows;
}

/**
 * Turn allocation rows into user-facing gaps.
 *
 * The `recorded`/`unknown` branch is the pre-existing behaviour, untouched:
 * an explicit null-party row alongside a real one is `partial_*`, a wholly
 * unattributed role is `missing_*`. The two derived bases are independent
 * checks on top.
 *
 * `assumed_household` is AGGREGATED by the caller — it can cover thousands of
 * expenses and enumerating them is the noise this work removes — while
 * `unowned_account` keeps its targets, because there the specific expense (and
 * the account behind it) is worth opening.
 */
function attributionGaps(
  rows: ExpenseAllocationRow[],
  dates: ReadonlyMap<string, string>,
): Gap[] {
  const grouped = new Map<string, ExpenseAllocationRow[]>();
  for (const row of rows) {
    const key = `${row.expenseId}:${row.role}`;
    const bucket = grouped.get(key);
    if (bucket) bucket.push(row);
    else grouped.set(key, [row]);
  }
  const gaps: Gap[] = [];
  let assumedCount = 0;
  let assumedCents = 0n;
  let notYetPaidCount = 0;
  let notYetPaidCents = 0n;
  for (const bucket of grouped.values()) {
    const first = bucket[0];
    if (!first) continue;
    const target = parseShortcodeFor("expense", first.expenseShortcode);
    const date = dates.get(first.expenseShortcode);

    // Scoped to the two bases that predate derivation, so the legacy
    // missing/partial distinction keeps meaning exactly what it did.
    const attributable = bucket.filter(
      (row) => row.basis === "recorded" || row.basis === "unknown",
    );
    const nullRows = attributable.filter((row) => !row.ledgerPartyId);
    const nullCents = sum(nullRows.map((row) => row.cents));
    // A zero-cost line (e.g. a free-tier usage line) has nothing to attribute.
    if (nullCents !== 0n) {
      const unknown = nullRows.some((row) => row.basis === "unknown");
      gaps.push({
        code:
          first.role === "beneficiary"
            ? unknown
              ? "missing_beneficiaries"
              : "partial_beneficiaries"
            : unknown
              ? "missing_funders"
              : "partial_funders",
        amount: money(nullCents),
        targetIds: [target],
        date,
      });
    }

    // Household is the final beneficiary fallback, so an assumed row is always
    // the whole beneficiary allocation for that expense.
    const assumed = bucket.filter((row) => row.basis === "assumed_household");
    if (assumed.length > 0) {
      assumedCount += 1;
      assumedCents += sum(assumed.map((row) => row.cents));
    }

    // Same aggregation, same reason: a scheduled instalment is a status, not a
    // worklist entry. Only the project report can produce these — the household
    // ledger scopes future rows out before allocation.
    const notYetPaid = bucket.filter((row) => row.basis === "not_yet_paid");
    if (notYetPaid.length > 0) {
      notYetPaidCount += 1;
      notYetPaidCents += sum(notYetPaid.map((row) => row.cents));
    }

    // Can legitimately coexist with `derived_from_payment` rows when one order
    // was part-paid from an owned card and part from an orphan account, so sum
    // only the unowned rows rather than the whole bucket.
    const unowned = bucket.filter((row) => row.basis === "unowned_account");
    if (unowned.length > 0) {
      gaps.push({
        code: "funder_account_unowned",
        amount: money(sum(unowned.map((row) => row.cents))),
        targetIds: [target],
        date,
      });
    }
  }
  if (assumedCount > 0) {
    gaps.push({
      code: "beneficiary_assumed_household",
      amount: money(assumedCents),
      count: assumedCount,
      targetIds: [],
    });
  }
  if (notYetPaidCount > 0) {
    gaps.push({
      code: "funder_not_yet_paid",
      amount: money(notYetPaidCents),
      count: notYetPaidCount,
      targetIds: [],
    });
  }
  return gaps;
}

const factDates = (facts: readonly ExpenseFact[]) =>
  new Map(
    facts.flatMap((row) => (row.date ? [[row.shortcode, row.date]] : [])),
  );

/** The cap keeps the newest gaps; aggregated statuses carry no date and lead. */
const newestGapsFirst = (gaps: Gap[]) =>
  gaps.toSorted((a, b) => (b.date ?? "9999").localeCompare(a.date ?? "9999"));

type TransferRow = {
  shortcode: string;
  date: string;
  fromPartyId: LedgerPartyId;
  toPartyId: LedgerPartyId;
  cents: string;
  notes: string | null;
  evidenceCount: number;
  hasUnlinkedCounterpart: boolean;
};

const ELIGIBLE_COUNTERPART_STATUSES = [
  "observed",
  "pending",
  "posted",
] as const;

async function loadTransfers(
  db: Database | DrizzleTransaction,
  asOf: string,
  since?: string,
  options?: { checkUnlinkedCounterparts?: boolean },
): Promise<TransferRow[]> {
  if (!options?.checkUnlinkedCounterparts) {
    const result = await unwrapDb(db).execute<
      Omit<TransferRow, "hasUnlinkedCounterpart">
    >(sql`
      SELECT
        t.shortcode,
        t.date::text AS date,
        t."fromPartyId",
        t."toPartyId",
        t."amountMinor"::text AS cents,
        t.notes,
        count(e.id)::int AS "evidenceCount"
      FROM ${ledgerTransfer} t
      LEFT JOIN ${financialTransaction} e
        ON e."ledgerTransferId" = t.id AND ${notDeleted("e")}
      WHERE ${notDeleted("t")}
        AND t.date <= ${asOf}
        ${since ? sql`AND t.date >= ${since}` : sql``}
      GROUP BY t.id
      ORDER BY t.date, t.shortcode
    `);
    return result.rows.map((row) => ({
      ...row,
      hasUnlinkedCounterpart: false,
    }));
  }

  const transferKindsSql = sqlEnumList(
    financialTransactionKind,
    TRANSFER_PAIR_KINDS,
  );
  const eligibleStatusesSql = sqlEnumList(
    financialTransactionStatus,
    ELIGIBLE_COUNTERPART_STATUSES,
  );
  const result = await unwrapDb(db).execute<TransferRow>(sql`
    WITH transfer_summary AS (
      SELECT
        t.id,
        t.shortcode,
        t.date,
        t."fromPartyId",
        t."toPartyId",
        t."amountMinor"::text AS cents,
        t.notes,
        count(e.id)::int AS "evidenceCount"
      FROM ${ledgerTransfer} t
      LEFT JOIN ${financialTransaction} e
        ON e."ledgerTransferId" = t.id AND ${notDeleted("e")}
      WHERE ${notDeleted("t")}
        AND t.date <= ${asOf}
        ${since ? sql`AND t.date >= ${since}` : sql``}
      GROUP BY t.id
    ),
    one_sided_legs AS (
      SELECT
        ts.id AS "transferId",
        ts."fromPartyId",
        ts."toPartyId",
        leg.id AS "legId",
        leg."accountId" AS "legAccountId",
        leg."amountMinor" AS "legAmountMinor",
        coalesce(leg."transactionDate", leg."postedDate", ts.date) AS "legDate"
      FROM transfer_summary ts
      JOIN ${financialTransaction} leg
        ON leg."ledgerTransferId" = ts.id
       AND ${notDeleted("leg")}
      WHERE ts."evidenceCount" = 1
    ),
    linkable AS (
      SELECT DISTINCT l."transferId"
      FROM one_sided_legs l
      JOIN ${financialTransaction} c
        ON c."amountMinor" = -l."legAmountMinor"
       AND ${notDeleted("c")}
       AND c."ledgerTransferId" IS NULL
       AND c.id <> l."legId"
       AND c."accountId" <> l."legAccountId"
       AND c.kind IN (${transferKindsSql})
       AND c.status IN (${eligibleStatusesSql})
       AND coalesce(c."transactionDate", c."postedDate") IS NOT NULL
       AND abs(
         coalesce(c."transactionDate", c."postedDate") - l."legDate"
       ) <= ${TRANSFER_WINDOW_DAYS}
      JOIN ${financialAccount} ca
        ON ca.id = c."accountId"
       AND ${notDeleted("ca")}
       AND ca."ledgerPartyId" = CASE
         WHEN c."amountMinor" > 0 THEN l."fromPartyId"
         ELSE l."toPartyId"
       END
      WHERE NOT EXISTS (
          SELECT 1
          FROM ${financialTransactionAllocation} fta
          WHERE fta."transactionId" = c.id
            AND ${notDeleted("fta")}
        )
        AND NOT EXISTS (
          SELECT 1
          FROM ${expense} booked
          WHERE booked."bookingTransactionCode" = c.shortcode
            AND ${notDeleted("booked")}
        )
    )
    SELECT
      ts.shortcode,
      ts.date::text AS date,
      ts."fromPartyId",
      ts."toPartyId",
      ts.cents,
      ts.notes,
      ts."evidenceCount",
      (lk."transferId" IS NOT NULL) AS "hasUnlinkedCounterpart"
    FROM transfer_summary ts
    LEFT JOIN linkable lk ON lk."transferId" = ts.id
    ORDER BY ts.date, ts.shortcode
  `);
  return result.rows;
}

export async function householdContributionLedger(
  db: Database,
  input: HouseholdContributionLedgerInput,
): Promise<HouseholdContributionLedgerOut> {
  const since = input.since;
  const asOf = input.asOf ?? householdLocalDate();
  if (since && since > asOf) {
    throw createAppError(
      "INVALID_INPUT",
      "Start date must be on or before as-of date.",
    );
  }
  const scope = {
    since,
    asOf,
    includeFuture: false,
  } satisfies ExpenseAllocationScope;
  const [directory, allocations, expenseFacts, transfers] = await Promise.all([
    loadPartyDirectory(db),
    loadExpenseAllocations(db, scope),
    loadExpenseFacts(db, scope),
    loadTransfers(db, asOf, since, { checkUnlinkedCounterparts: true }),
  ]);

  const balances = new Map<
    LedgerPartyId,
    {
      consumed: bigint;
      initiallyOutlaid: bigint;
      sent: bigint;
      received: bigint;
      internalMoveCount: number;
      internalMoved: bigint;
    }
  >();
  for (const sourceId of directory.parties.keys()) {
    balances.set(sourceId, {
      consumed: 0n,
      initiallyOutlaid: 0n,
      sent: 0n,
      received: 0n,
      internalMoveCount: 0,
      internalMoved: 0n,
    });
  }

  let unattributedConsumption = 0n;
  let unattributedFunding = 0n;
  let guestConsumedCents = 0n;
  let guestFundedCents = 0n;
  for (const row of allocations) {
    if (row.ledgerPartyId && directory.guestPartyIds.has(row.ledgerPartyId)) {
      if (row.role === "beneficiary") guestConsumedCents += row.cents;
      else guestFundedCents += row.cents;
      continue;
    }
    const balance = row.ledgerPartyId
      ? balances.get(row.ledgerPartyId)
      : undefined;
    if (!balance) {
      if (row.role === "beneficiary") unattributedConsumption += row.cents;
      else unattributedFunding += row.cents;
    } else if (row.role === "beneficiary") {
      balance.consumed += row.cents;
    } else {
      balance.initiallyOutlaid += row.cents;
    }
  }

  const transferGaps: Gap[] = [];
  let singleAccountTransferCount = 0;
  let singleAccountTransferCents = 0n;
  for (const transfer of transfers) {
    if (
      directory.guestPartyIds.has(transfer.fromPartyId) ||
      directory.guestPartyIds.has(transfer.toPartyId)
    ) {
      continue;
    }
    const cents = BigInt(transfer.cents);
    const from = balances.get(transfer.fromPartyId);
    const to = balances.get(transfer.toPartyId);
    // An internal move (same sending and receiving party) would add equal
    // sent and received and leave the position unchanged; it is reported
    // apart so transfers sent/received count only money between parties.
    if (transfer.fromPartyId === transfer.toPartyId) {
      if (from) {
        from.internalMoveCount += 1;
        from.internalMoved += cents;
      }
    } else {
      if (from) from.sent += cents;
      if (to) to.received += cents;
    }
    if (Number(transfer.evidenceCount) === 1) {
      if (transfer.hasUnlinkedCounterpart) {
        transferGaps.push({
          code: "transfer_evidence_one_sided",
          amount: money(cents),
          targetIds: [parseShortcodeFor("ledgerTransfer", transfer.shortcode)],
          date: transfer.date,
        });
      } else {
        singleAccountTransferCount += 1;
        singleAccountTransferCents += cents;
      }
    }
  }
  if (singleAccountTransferCount > 0) {
    transferGaps.push({
      code: "transfer_evidence_single_account",
      amount: money(singleAccountTransferCents),
      count: singleAccountTransferCount,
      targetIds: [],
    });
  }

  const fundingParties = [...directory.parties.entries()].map(
    ([sourceId, party]) => {
      const balance = balances.get(sourceId);
      if (!balance)
        throw new Error("Funding party balance was not initialized");
      const netContribution =
        balance.initiallyOutlaid + balance.sent - balance.received;
      return {
        party,
        consumed: money(balance.consumed),
        initiallyOutlaid: money(balance.initiallyOutlaid),
        transfersSent: money(balance.sent),
        transfersReceived: money(balance.received),
        internalMoves: {
          count: balance.internalMoveCount,
          amount: money(balance.internalMoved),
        },
        netContribution: money(netContribution),
        position: money(netContribution - balance.consumed),
      };
    },
  );
  const parties: HouseholdContributionLedgerOut["parties"] = [
    ...fundingParties,
  ].sort((a, b) => a.party.name.localeCompare(b.party.name));

  const rawExpenseTotalCents = sum(
    expenseFacts.flatMap((row) =>
      row.costCents === null ? [] : [BigInt(row.costCents)],
    ),
  );
  const expenseTotalCents = rawExpenseTotalCents - guestConsumedCents;
  const fundedExpenseTotalCents = rawExpenseTotalCents - guestFundedCents;
  const consumedTotalCents = sum(
    [...balances.values()].map((row) => row.consumed),
  );
  const fundedTotalCents = sum(
    [...balances.values()].map((row) => row.initiallyOutlaid),
  );
  const transferNetCents = sum(
    [...balances.values()].map((row) => row.sent - row.received),
  );
  const positionNetCents = sum(
    [...balances.values()].map(
      (row) => row.initiallyOutlaid + row.sent - row.received - row.consumed,
    ),
  );
  const unpricedGaps: Gap[] = expenseFacts
    .filter((row) => row.costCents === null && !row.unpricedAccountedFor)
    .map((row) => ({
      code: "unpriced_expense",
      targetIds: [parseShortcodeFor("expense", row.shortcode)],
      date: row.date ?? undefined,
    }));
  const allGaps = newestGapsFirst([
    ...attributionGaps(allocations, factDates(expenseFacts)),
    ...unpricedGaps,
    ...transferGaps,
  ]);
  const gapLimit = 200;

  return householdContributionLedgerOut.parse({
    since: since ?? null,
    asOf,
    parties,
    unattributed: {
      consumption: money(unattributedConsumption),
      funding: money(unattributedFunding),
    },
    checks: {
      expenseTotal: money(expenseTotalCents),
      fundedExpenseTotal: money(fundedExpenseTotalCents),
      consumedTotal: money(consumedTotalCents),
      fundedTotal: money(fundedTotalCents),
      transferNet: money(transferNetCents),
      positionNet: money(positionNetCents),
    },
    gaps: allGaps.slice(0, gapLimit),
    gapsTruncated: allGaps.length > gapLimit,
  });
}

export async function projectContribution(
  db: Database,
  input: ProjectContributionInput,
  prepared?: { projectIds: ProjectId[] },
): Promise<ProjectContributionOut> {
  let projectIds = prepared?.projectIds;
  if (!projectIds) {
    const projectId = await resolveOrThrow(db, "project", input.projectId);
    projectIds = [projectId];
    if (input.includeSubprojects)
      projectIds = await loadProjectSubtreeIds(db, [projectId]);
  }
  const scope = {
    projectIds,
    includeFuture: true,
  } satisfies ExpenseAllocationScope;
  const [directory, allocations, facts] = await Promise.all([
    loadPartyDirectory(db),
    loadExpenseAllocations(db, scope),
    loadExpenseFacts(db, scope),
  ]);

  const consumed = new Map<LedgerPartyId, bigint>();
  const initiallyFunded = new Map<LedgerPartyId, bigint>();
  const guestConsumedByExpense = new Map<string, bigint>();
  const nonGuestBeneficiaryExpenses = new Set<string>();
  const guestBeneficiaryExpenses = new Set<string>();
  let unattributedConsumption = 0n;
  let unattributedInitialFunding = 0n;
  for (const row of allocations) {
    if (row.ledgerPartyId && directory.guestPartyIds.has(row.ledgerPartyId)) {
      if (row.role === "beneficiary") {
        guestBeneficiaryExpenses.add(row.expenseShortcode);
        guestConsumedByExpense.set(
          row.expenseShortcode,
          (guestConsumedByExpense.get(row.expenseShortcode) ?? 0n) + row.cents,
        );
      }
      continue;
    }
    if (row.role === "beneficiary") {
      nonGuestBeneficiaryExpenses.add(row.expenseShortcode);
      if (row.ledgerPartyId && directory.parties.has(row.ledgerPartyId)) {
        consumed.set(
          row.ledgerPartyId,
          (consumed.get(row.ledgerPartyId) ?? 0n) + row.cents,
        );
      } else {
        unattributedConsumption += row.cents;
      }
    } else if (row.ledgerPartyId && directory.parties.has(row.ledgerPartyId)) {
      initiallyFunded.set(
        row.ledgerPartyId,
        (initiallyFunded.get(row.ledgerPartyId) ?? 0n) + row.cents,
      );
    } else {
      unattributedInitialFunding += row.cents;
    }
  }

  const funders = [...initiallyFunded.entries()]
    .map(([sourceId, cents]) => ({
      party: directory.parties.get(sourceId),
      initiallyFunded: money(cents),
    }))
    .filter((row): row is { party: Party; initiallyFunded: number } =>
      Boolean(row.party),
    )
    .sort((a, b) => a.party.name.localeCompare(b.party.name));
  const householdInitialExposure = sum(
    [...initiallyFunded.entries()].flatMap(([sourceId, cents]) =>
      directory.parties.get(sourceId)?.kind === "household" ? [cents] : [],
    ),
  );
  const gaps: Gap[] = newestGapsFirst([
    ...attributionGaps(allocations, factDates(facts)),
    ...facts
      .filter((row) => row.costCents === null && !row.unpricedAccountedFor)
      .map((row) => ({
        code: "unpriced_expense" as const,
        targetIds: [parseShortcodeFor("expense", row.shortcode)],
        date: row.date ?? undefined,
      })),
  ]);
  // Same cap the household ledger applies so a large project page cannot ship
  // thousands of unaggregated gap rows.
  const gapLimit = 200;

  // Exclude guest-consumed shares from project spend figures so actual,
  // committed, credits, and total cost match household-only spending summaries.
  const householdFacts = facts.flatMap((row) => {
    const isGuestOnly =
      guestBeneficiaryExpenses.has(row.shortcode) &&
      !nonGuestBeneficiaryExpenses.has(row.shortcode);
    if (isGuestOnly) return [];
    const guestCents = guestConsumedByExpense.get(row.shortcode) ?? 0n;
    const adjustedCents =
      row.costCents === null ? null : BigInt(row.costCents) - guestCents;
    return [
      {
        ...row,
        adjustedCents,
      },
    ];
  });
  const spend = splitExpenseSpend(
    householdFacts.map((row) => ({
      cost: row.adjustedCents === null ? null : money(row.adjustedCents),
      future: row.future,
    })),
  );

  return projectContributionOut.parse({
    projectId: input.projectId,
    wholeGroupCost: money(
      sum(
        householdFacts.flatMap((row) =>
          row.adjustedCents === null ? [] : [row.adjustedCents],
        ),
      ),
    ),
    actualSpend: spend.actual,
    committedSpend: spend.committed,
    creditsReceived: spend.credits,
    householdInitialExposure: money(householdInitialExposure),
    unattributedConsumption: money(unattributedConsumption),
    unattributedInitialFunding: money(unattributedInitialFunding),
    householdConsumed: money(
      sum(
        [...consumed.entries()].flatMap(([partyId, cents]) =>
          directory.parties.get(partyId)?.kind === "household" ? [cents] : [],
        ),
      ),
    ),
    parties: [...consumed.entries()]
      .map(([partyId, cents]) => ({
        party: directory.parties.get(partyId),
        consumed: money(cents),
      }))
      .filter((row): row is { party: Party; consumed: number } =>
        Boolean(row.party),
      )
      .sort((a, b) => a.party.name.localeCompare(b.party.name)),
    funders,
    gaps: gaps.slice(0, gapLimit),
    gapsTruncated: gaps.length > gapLimit,
  });
}

type ExpenseEvidenceMetaRow = {
  expenseId: ExpenseId;
  name: string;
  date: string;
  costCents: string | null;
  purchaseShortcode: string | null;
  purchaseLabel: string | null;
};

async function loadExpenseEvidenceMeta(
  db: Database | DrizzleTransaction,
  expenseIds: readonly ExpenseId[],
): Promise<Map<ExpenseId, ExpenseEvidenceMetaRow>> {
  if (expenseIds.length === 0) return new Map();
  const result = await unwrapDb(db).execute<ExpenseEvidenceMetaRow>(sql`
    SELECT
      ${expense.id} AS "expenseId",
      ${expense.name} AS name,
      ${expense.date} AS date,
      ${expense.cost}::text AS "costCents",
      ${purchase.shortcode} AS "purchaseShortcode",
      ${purchase.displayLabel} AS "purchaseLabel"
    FROM ${expense}
    LEFT JOIN ${purchase}
      ON ${purchase.id} = ${expense.purchaseId} AND ${notDeleted(purchase)}
    WHERE ${expense.id} = ANY(${uuidArrayParam(expenseIds)})
      AND ${notDeleted(expense)}
  `);
  return new Map(result.rows.map((row) => [row.expenseId, row]));
}

async function loadFallbackParties(
  db: Database | DrizzleTransaction,
  partyIds: readonly LedgerPartyId[],
): Promise<Map<LedgerPartyId, Party>> {
  if (partyIds.length === 0) return new Map();
  const result = await unwrapDb(db).execute<{
    id: LedgerPartyId;
    shortcode: string;
    name: string;
    kind: Party["kind"];
  }>(sql`
    SELECT
      ${ledgerParty.id} AS id,
      ${ledgerParty.shortcode} AS shortcode,
      ${ledgerParty.name} AS name,
      ${ledgerParty.kind} AS kind
    FROM ${ledgerParty}
    WHERE ${ledgerParty.id} = ANY(${uuidArrayParam(partyIds)})
  `);
  const out = new Map<LedgerPartyId, Party>();
  for (const row of result.rows) {
    out.set(row.id, {
      id: parseShortcodeFor("ledgerParty", row.shortcode),
      name: row.name,
      kind: row.kind,
    });
  }
  return out;
}

/**
 * Authoritative role-scoped evidence rows for one term of a party's household
 * contribution equation (`funded`, `consumed`, `transfers_sent`, or
 * `transfers_received`) over `[since, asOf]`.
 *
 * Uses the exact same allocation and transfer loaders as
 * {@link householdContributionLedger} so `totalCents` reconciles to the party's
 * ledger figure to the exact cent.
 */
export async function householdContributionTermEvidence(
  db: Database,
  input: HouseholdContributionTermEvidenceInput,
): Promise<HouseholdContributionTermEvidenceOut> {
  const since = input.since;
  const asOf = input.asOf ?? householdLocalDate();
  if (since && since > asOf) {
    throw createAppError(
      "INVALID_INPUT",
      "Start date must be on or before as-of date.",
    );
  }
  const limit = input.limit ?? 200;
  const offset = input.offset ?? 0;

  const [partyId, directory] = await Promise.all([
    resolveOrThrow(db, "ledgerParty", input.partyId),
    loadPartyDirectory(db),
  ]);
  if (directory.guestPartyIds.has(partyId)) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Guests are excluded from household contribution reports.",
    );
  }
  const party = directory.parties.get(partyId);
  if (!party) {
    throw createAppError(
      "LEDGER_PARTY_NOT_FOUND",
      `Ledger party not found: ${input.partyId}`,
    );
  }

  if (input.term === "funded" || input.term === "consumed") {
    const targetRole = input.term === "funded" ? "funder" : "beneficiary";
    const scope = {
      since,
      asOf,
      includeFuture: false,
    } satisfies ExpenseAllocationScope;
    const allocations = await loadExpenseAllocations(db, scope);

    const roleRowCounts = new Map<ExpenseId, number>();
    const matching: ExpenseAllocationRow[] = [];
    for (const row of allocations) {
      if (row.role !== targetRole) continue;
      roleRowCounts.set(
        row.expenseId,
        (roleRowCounts.get(row.expenseId) ?? 0) + 1,
      );
      if (row.ledgerPartyId === partyId) {
        matching.push(row);
      }
    }

    const totalCents = sum(matching.map((row) => row.cents));
    const distinctExpenseIds = [...new Set(matching.map((r) => r.expenseId))];
    const metaByExpense = await loadExpenseEvidenceMeta(db, distinctExpenseIds);

    const allRows = matching.map((row) => {
      const meta = metaByExpense.get(row.expenseId);
      const expenseTotalCents =
        meta?.costCents != null ? BigInt(meta.costCents) : row.cents;
      const isSplit =
        row.cents !== expenseTotalCents ||
        (roleRowCounts.get(row.expenseId) ?? 1) > 1;
      const expenseId = parseShortcodeFor("expense", row.expenseShortcode);
      return {
        kind: "expense" as const,
        expenseId,
        expenseName: meta?.name ?? expenseId,
        date: meta?.date ?? asOf,
        allocatedCents: Number(row.cents),
        allocatedAmount: money(row.cents),
        expenseTotalCents: Number(expenseTotalCents),
        expenseTotal: money(expenseTotalCents),
        isSplit,
        basis: row.basis,
        purchaseId: meta?.purchaseShortcode
          ? parseShortcodeFor("purchase", meta.purchaseShortcode)
          : null,
        purchaseLabel: meta?.purchaseLabel ?? null,
      };
    });

    allRows.sort(
      (a, b) =>
        b.date.localeCompare(a.date) ||
        Math.abs(b.allocatedCents) - Math.abs(a.allocatedCents) ||
        a.expenseId.localeCompare(b.expenseId),
    );

    const pagedRows = allRows.slice(offset, offset + limit);
    return householdContributionTermEvidenceOut.parse({
      party,
      term: input.term,
      since: since ?? null,
      asOf,
      totalCents: Number(totalCents),
      totalAmount: money(totalCents),
      rowCount: allRows.length,
      distinctRecordCount: distinctExpenseIds.length,
      offset,
      limit,
      hasMore: offset + pagedRows.length < allRows.length,
      rows: pagedRows,
    });
  }

  const transfers = await loadTransfers(db, asOf, since);
  const matchingTransfers = transfers.filter((transfer) => {
    if (transfer.fromPartyId === transfer.toPartyId) return false;
    if (
      directory.guestPartyIds.has(transfer.fromPartyId) ||
      directory.guestPartyIds.has(transfer.toPartyId)
    ) {
      return false;
    }
    return input.term === "transfers_sent"
      ? transfer.fromPartyId === partyId
      : transfer.toPartyId === partyId;
  });

  const missingPartyIds = [
    ...new Set(
      matchingTransfers.flatMap((transfer) => [
        ...(!directory.parties.has(transfer.fromPartyId)
          ? [transfer.fromPartyId]
          : []),
        ...(!directory.parties.has(transfer.toPartyId)
          ? [transfer.toPartyId]
          : []),
      ]),
    ),
  ];
  const fallbackParties = await loadFallbackParties(db, missingPartyIds);
  const partyById = (id: LedgerPartyId): Party => {
    const found = directory.parties.get(id) ?? fallbackParties.get(id);
    if (!found) {
      throw new Error(`Transfer references missing ledger party ${id}`);
    }
    return found;
  };

  const totalCents = sum(
    matchingTransfers.map((transfer) => BigInt(transfer.cents)),
  );
  const allRows = matchingTransfers.map((transfer) => {
    const cents = BigInt(transfer.cents);
    const fromParty = partyById(transfer.fromPartyId);
    const toParty = partyById(transfer.toPartyId);
    const counterparty = input.term === "transfers_sent" ? toParty : fromParty;
    return {
      kind: "transfer" as const,
      transferId: parseShortcodeFor("ledgerTransfer", transfer.shortcode),
      date: transfer.date,
      amountCents: Number(cents),
      amount: money(cents),
      fromParty,
      toParty,
      counterparty,
      notes: transfer.notes,
      evidenceCount: Number(transfer.evidenceCount),
    };
  });

  allRows.sort(
    (a, b) =>
      b.date.localeCompare(a.date) ||
      Math.abs(b.amountCents) - Math.abs(a.amountCents) ||
      a.transferId.localeCompare(b.transferId),
  );

  const pagedRows = allRows.slice(offset, offset + limit);
  return householdContributionTermEvidenceOut.parse({
    party,
    term: input.term,
    since: since ?? null,
    asOf,
    totalCents: Number(totalCents),
    totalAmount: money(totalCents),
    rowCount: allRows.length,
    distinctRecordCount: allRows.length,
    offset,
    limit,
    hasMore: offset + pagedRows.length < allRows.length,
    rows: pagedRows,
  });
}
