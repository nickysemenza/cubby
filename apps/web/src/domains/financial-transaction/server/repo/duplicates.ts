import {
  parseEntityId,
  parseShortcodeFor,
  type FinancialTransactionId,
} from "@cubby/schemas/identifiers";
import { minorToMoney } from "@cubby/schemas/values/money";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { and, asc, eq, exists, gt, inArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import {
  buildFinancialTransactionDuplicateCandidates,
  evaluateFinancialTransactionDuplicateEvidence,
  type FinancialTransactionDuplicateCandidate,
  type FinancialTransactionDuplicateEvidence,
} from "~/domains/financial-transaction/server/policy/duplicates";
import { POSTING_WINDOW_DAYS } from "~/domains/financial-transaction/server/policy/settlement-window";
import {
  effectiveDate,
  loadDistinctFinancePairs,
  loadTwinGroupCandidates,
  twinEligible,
} from "~/domains/financial-transaction/server/repo/finance-duplicate-convergence";
import { mergeFinancialTransactionsCore } from "~/domains/financial-transaction/server/repo/merge-financial-transactions";
import { formatPlainDate } from "~/lib/date-format";
import { formatCurrency } from "~/lib/number-format";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { financialTransaction } from "~/server/db/schema";
import {
  clampSweepLimit,
  defineDuplicateDetector,
  type DuplicateCandidateBatch,
  type DuplicateScope,
} from "~/server/generic/duplicates/core";
import {
  defineDuplicateType,
  type DuplicateMemberDisplay,
} from "~/server/generic/duplicates/registry";

const STATUS_LABELS: Readonly<Record<string, string>> = {
  expected: "Expected",
  observed: "Observed",
  pending: "Pending",
  posted: "Posted",
  void: "Void",
};

type LinkedPurchase = {
  readonly vendorName: string | null;
  readonly orderId: string | null;
  readonly purchaseDate: string | null;
};

function summarizeLinkedPurchases(links: readonly LinkedPurchase[]): string {
  if (links.length === 0) return "None";
  if (links.length > 2)
    return countLabel(links.length, "purchase", { formatted: true });
  const link = links[0]!;
  const base = link.vendorName?.trim() || "Linked purchase";
  const first = link.orderId?.trim()
    ? `${base} (#${link.orderId.trim()})`
    : link.purchaseDate
      ? `${base} (${formatPlainDate(link.purchaseDate)})`
      : base;
  return links.length === 1 ? first : `${first} + ${links.length - 1} more`;
}

/** Set-based candidate loader for bank transaction duplicates. */
export async function loadFinancialTransactionDuplicateCandidates(
  db: Database,
  scope: DuplicateScope<FinancialTransactionId>,
): Promise<
  DuplicateCandidateBatch<
    FinancialTransactionDuplicateCandidate,
    FinancialTransactionId
  >
> {
  const q = repositoryQueries(db);
  const peer = alias(financialTransaction, "peer");
  const anchorCols = {
    id: financialTransaction.id,
    accountId: financialTransaction.accountId,
    amount: financialTransaction.amount,
  };
  let anchors: {
    id: FinancialTransactionId;
    accountId: string;
    amount: bigint;
  }[];
  let nextCursor: { readonly afterId: FinancialTransactionId } | null = null;

  if (scope.kind === "sweep") {
    const limit = clampSweepLimit(scope.limit);
    const rows = await q
      .select(anchorCols)
      .from(financialTransaction)
      .where(
        and(
          twinEligible(financialTransaction),
          scope.afterId
            ? gt(financialTransaction.id, scope.afterId)
            : undefined,
          exists(
            q
              .select({ id: peer.id })
              .from(peer)
              .where(
                and(
                  eq(peer.accountId, financialTransaction.accountId),
                  eq(peer.amount, financialTransaction.amount),
                  gt(peer.id, financialTransaction.id),
                  sql`abs(${effectiveDate(peer)} - ${effectiveDate(financialTransaction)}) <= ${POSTING_WINDOW_DAYS}`,
                  twinEligible(peer),
                ),
              ),
          ),
        ),
      )
      .orderBy(asc(financialTransaction.id))
      .limit(limit + 1);
    const hasMore = rows.length > limit;
    anchors = hasMore ? rows.slice(0, limit) : rows;
    if (hasMore && anchors.length > 0)
      nextCursor = { afterId: anchors.at(-1)!.id };
  } else {
    const uniqueIds = [...new Set(scope.ids)];
    if (uniqueIds.length === 0) return { candidates: [], nextCursor: null };
    anchors = await q
      .select(anchorCols)
      .from(financialTransaction)
      .where(
        and(
          inArray(financialTransaction.id, uniqueIds),
          twinEligible(financialTransaction),
        ),
      );
  }
  if (anchors.length === 0) return { candidates: [], nextCursor };

  const distinctGroups = new Map(
    anchors.map((r) => [
      `${r.accountId}:${r.amount}`,
      { accountId: r.accountId, amount: String(r.amount) },
    ]),
  );
  const [groupRows, distinctPairs] = await Promise.all([
    loadTwinGroupCandidates(
      db,
      [...distinctGroups.values()],
      POSTING_WINDOW_DAYS,
    ),
    loadDistinctFinancePairs(db),
  ]);
  if (groupRows.length < 2) return { candidates: [], nextCursor };

  const anchorIds = new Set<FinancialTransactionId>(anchors.map((r) => r.id));
  const byGroup = new Map<string, typeof groupRows>();
  for (const row of groupRows) {
    const key = `${row.accountId}:${row.amountMinor}`;
    const list = byGroup.get(key);
    if (list) list.push(row);
    else byGroup.set(key, [row]);
  }
  const candidates = [...byGroup.values()].flatMap((group) =>
    buildFinancialTransactionDuplicateCandidates({
      group,
      anchorIds,
      enforceOrdered: scope.kind === "sweep",
      distinctPairs,
    }),
  );
  return { candidates, nextCursor };
}

export const financialTransactionDuplicateDetector = defineDuplicateDetector<
  "financialTransaction",
  FinancialTransactionDuplicateCandidate,
  FinancialTransactionDuplicateEvidence,
  FinancialTransactionId
>({
  entity: "financialTransaction",
  candidates: loadFinancialTransactionDuplicateCandidates,
  evidence: evaluateFinancialTransactionDuplicateEvidence,
});

type BankDisplayRow = {
  id: string;
  shortcode: string;
  account_name: string | null;
  posted_date: string | null;
  transaction_date: string | null;
  amount_minor: string;
  merchant: string | null;
  raw_description: string | null;
  status: string;
  created_at: Date | string;
  source_count: number;
  linked_purchases: LinkedPurchase[];
};

/** Display facts for Bank transactions: account, date, amount, description, status, linked Purchase. */
export async function loadFinancialTransactionDuplicateDisplay(
  db: Database,
  ids: readonly FinancialTransactionId[],
): Promise<ReadonlyMap<FinancialTransactionId, DuplicateMemberDisplay>> {
  const uniqueIds = [...new Set(ids)];
  if (uniqueIds.length === 0) return new Map();

  const { rows } = await repositoryQueries(db).execute<BankDisplayRow>(sql`
    SELECT
      ft.id::text AS id,
      ft.shortcode,
      fa.name AS account_name,
      ft."postedDate"::text AS posted_date,
      ft."transactionDate"::text AS transaction_date,
      ft."amountMinor"::text AS amount_minor,
      ft.merchant,
      ft."rawDescription" AS raw_description,
      ft.status,
      ft."createdAt" AS created_at,
      (
        SELECT count(*)::int FROM "SourceTransactionRecord" str
        WHERE str."acceptedTransactionId" = ft.id
          AND ${notDeleted("str")} AND str."withdrawnAt" IS NULL
      ) AS source_count,
      coalesce((
        SELECT jsonb_agg(
          jsonb_build_object(
            'vendorName', v.name,
            'orderId', p."orderId",
            'purchaseDate', p.date::text
          ) ORDER BY p.date, p.id
        )
        FROM "FinancialTransactionAllocation" a
        JOIN "Purchase" p ON p.id = a."purchaseId" AND ${notDeleted("p")}
        LEFT JOIN "Vendor" v ON v.id = p."vendorId" AND ${notDeleted("v")}
        WHERE a."transactionId" = ft.id AND ${notDeleted("a")}
      ), '[]'::jsonb) AS linked_purchases
    FROM "FinancialTransaction" ft
    LEFT JOIN "FinancialAccount" fa ON fa.id = ft."accountId" AND ${notDeleted("fa")}
    WHERE ft.id = ANY(${uuidArrayParam(uniqueIds)}) AND ${notDeleted("ft")}
  `);

  const display = new Map<FinancialTransactionId, DuplicateMemberDisplay>();
  for (const row of rows) {
    const id = parseEntityId("financialTransaction", row.id);
    const date = row.posted_date ?? row.transaction_date;
    const links = row.linked_purchases ?? [];
    const createdAt =
      row.created_at instanceof Date
        ? row.created_at.toISOString()
        : new Date(row.created_at).toISOString();
    display.set(id, {
      id,
      shortcode: row.shortcode,
      label: row.merchant?.trim() || row.raw_description?.trim() || null,
      connectionCount: links.length + row.source_count,
      createdAt,
      facts: [
        {
          key: "account",
          label: "Account",
          value: row.account_name?.trim() || "—",
        },
        {
          key: "date",
          label: "Date",
          value: date ? formatPlainDate(date) : "No date",
        },
        {
          key: "amount",
          label: "Amount",
          value: formatCurrency(minorToMoney(BigInt(row.amount_minor))),
        },
        {
          key: "description",
          label: "Description",
          value: row.raw_description?.trim() || row.merchant?.trim() || "—",
        },
        {
          key: "status",
          label: "Status",
          value: STATUS_LABELS[row.status] ?? row.status,
        },
        {
          key: "linkedPurchase",
          label: "Purchase",
          value: summarizeLinkedPurchases(links),
        },
      ],
    });
  }
  return display;
}

/** Cap on open Bank transaction duplicate rows at any time. */
export const FINANCIAL_TRANSACTION_DUPLICATE_OPEN_CAP = 200;

export const financialTransactionDuplicateType = defineDuplicateType({
  entity: "financialTransaction",
  label: "Bank transactions",
  singularLabel: "Bank transaction",
  active: true,
  volumeBudget: FINANCIAL_TRANSACTION_DUPLICATE_OPEN_CAP,
  detector: financialTransactionDuplicateDetector,
  loadDisplay: loadFinancialTransactionDuplicateDisplay,
  merge: async (db, { targetShortcode, donorShortcodes, actor }) => {
    const { keepEntityId, receiptId } = await mergeFinancialTransactionsCore(
      db,
      {
        keepId: parseShortcodeFor("financialTransaction", targetShortcode),
        mergeIds: donorShortcodes.map((code) =>
          parseShortcodeFor("financialTransaction", code),
        ),
      },
      actor,
      { preserveLikelyDuplicates: true },
    );
    const [survivor] = await repositoryQueries(db)
      .select({
        shortcode: financialTransaction.shortcode,
        merchant: financialTransaction.merchant,
        rawDescription: financialTransaction.rawDescription,
      })
      .from(financialTransaction)
      .where(eq(financialTransaction.id, keepEntityId))
      .limit(1);
    return {
      receiptId,
      survivor: {
        shortcode: survivor?.shortcode ?? targetShortcode,
        label:
          survivor?.merchant?.trim() ||
          survivor?.rawDescription?.trim() ||
          null,
      },
    };
  },
});
