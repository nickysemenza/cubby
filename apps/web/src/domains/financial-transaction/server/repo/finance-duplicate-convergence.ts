import { entitySchema } from "@cubby/schemas/entity";
import { expenseEconomicRoleSchema } from "@cubby/schemas/expense-fields";
import { decisionChannel, decisionKind } from "@cubby/schemas/field-provenance";
import {
  financialTransactionKind,
  financialTransactionStatus,
} from "@cubby/schemas/financial-transaction-fields";
import {
  parseEntityId,
  type FinancialTransactionId,
} from "@cubby/schemas/identifiers";
import { purchaseLifecycleDisposition } from "@cubby/schemas/purchase-fields";
import {
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  gt,
  inArray,
  isNotNull,
  isNull,
  like,
  ne,
  or,
  sql,
  sum,
} from "drizzle-orm";
import { alias, type AnyPgColumn } from "drizzle-orm/pg-core";
import { z } from "zod";

import {
  identitySubjectPairKey,
  type PurchaseDuplicateCandidate,
  type TwinTransactionCandidate,
} from "~/domains/financial-transaction/server/policy/finance-duplicate-convergence";
import type { ProofTier } from "~/domains/financial-transaction/server/policy/fungible-dedup";
import { isReplaceableBankLumpPurchase } from "~/domains/purchase-money/server/policy/order-enrichment";
import { arePurchasersCompatible } from "~/domains/purchase-money/server/policy/order-match";
import { nothingDueSql } from "~/domains/purchase-money/server/repo/open-order-charge";
import { loadProtectedExpenseIds } from "~/domains/purchase-money/server/repo/reconcile-purchase-order";
import type { Database } from "~/server/db/database";
import { entityIdentity } from "~/server/db/entity-identity-schema";
import { notDeleted } from "~/server/db/helpers/predicates";
import { requestedRows } from "~/server/db/helpers/requested";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  expense,
  financialTransaction,
  needsYouQuestion,
  purchase,
  sourceTransactionRecord,
  vendor,
} from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { decision } from "~/server/db/tables/field-provenance";
import { financialTransactionAllocation } from "~/server/db/tables/finance";
import { needsYouQuestionStatus } from "~/server/db/tables/needs-you";

/** Purchase candidate rows per discovery pass. */
const CANDIDATE_ROW_LIMIT = 2_000;
const uuidSchema = z.uuid();

/**
 * Pairs a member's latest identity decision keeps apart, as
 * `identityPairKey` strings, for Transactions and Purchases. A later `same`
 * or `release` answer on a pair supersedes its `distinct`.
 */
export async function loadDistinctFinancePairs(
  db: Database,
): Promise<Set<string>> {
  const rows = await repositoryQueries(db)
    .select({
      subject: decision.subject,
      slot: decision.slot,
      kind: decision.kind,
    })
    .from(decision)
    .where(
      and(
        eq(decision.channel, decisionChannel.enum.identity),
        or(
          like(decision.subject, "financialTransaction:%"),
          like(decision.subject, "purchase:%"),
        ),
      ),
    )
    .orderBy(asc(decision.at), asc(decision.id));
  const latest = new Map<string, string>();
  for (const row of rows) {
    latest.set(identitySubjectPairKey(row.subject, row.slot), row.kind);
  }
  const distinct = new Set(
    [...latest].flatMap(([key, kind]) =>
      kind === decisionKind.enum.distinct ? [key] : [],
    ),
  );
  // A charge kept off a Purchase keeps the Purchase that holds it apart too.
  const { rows: holders } = await repositoryQueries(db).execute<{
    holder: string;
    other: string;
  }>(sql`
    SELECT 'purchase:' || a."purchaseId" AS holder, d.slot AS other
    FROM "DecisionCurrentState" d
    LEFT JOIN "Entity" merged ON merged.id::text = d."subjectKey"
    JOIN "FinancialTransactionAllocation" a ON ${notDeleted("a")}
      AND coalesce(merged."mergedIntoId"::text, d."subjectKey") = a."transactionId"::text
    WHERE d."subjectType" = ${entitySchema.enum.financialTransaction}
      AND d.channel = ${decisionChannel.enum.identity}
      AND d.kind = ${decisionKind.enum.distinct} AND d.slot LIKE 'purchase:%'`);
  for (const { holder, other } of holders)
    distinct.add(identitySubjectPairKey(holder, other));

  // A folded record's distinct decision still constrains its surviving keeper.
  const subjects = [...distinct].flatMap((key) => key.split("|"));
  const ids = [
    ...new Set(
      subjects.flatMap((subject) => {
        const [, id] = subject.split(":");
        return id && uuidSchema.safeParse(id).success ? [id] : [];
      }),
    ),
  ];
  if (!ids.length) return distinct;
  const redirects = await repositoryQueries(db)
    .select({ id: entityIdentity.id, keeperId: entityIdentity.mergedIntoId })
    .from(entityIdentity)
    .where(
      and(
        inArray(entityIdentity.id, ids),
        isNotNull(entityIdentity.mergedIntoId),
      ),
    );
  const keeperById = new Map<string, string>(
    redirects.map(({ id, keeperId }) => [id, keeperId!]),
  );
  const redirected = (subject: string) => {
    const [type, id] = subject.split(":");
    const keeper = id ? keeperById.get(id) : undefined;
    return keeper ? `${type}:${keeper}` : subject;
  };
  const redirectedPairs: string[] = [];
  for (const key of distinct) {
    const [subject, other] = key.split("|");
    if (subject && other)
      redirectedPairs.push(
        identitySubjectPairKey(redirected(subject), redirected(other)),
      );
  }
  for (const key of redirectedPairs) distinct.add(key);
  return distinct;
}

/** The FinancialTransaction columns a twin read filters on, table or alias. */
type TransactionColumns = Record<
  | "postedDate"
  | "transactionDate"
  | "kind"
  | "amount"
  | "status"
  | "ledgerTransferId"
  | "deletedAt",
  AnyPgColumn
>;

export const effectiveDate = (table: TransactionColumns) =>
  sql<string>`coalesce(${table.postedDate}, ${table.transactionDate})`;

/** A live, unpaired, non-void purchase charge with a date. */
export const twinEligible = (table: TransactionColumns) =>
  and(
    notDeleted(table),
    eq(table.kind, financialTransactionKind.enum.purchase),
    gt(table.amount, 0n),
    ne(table.status, financialTransactionStatus.enum.void),
    isNull(table.ledgerTransferId),
    sql`${effectiveDate(table)} IS NOT NULL`,
  );

export function loadChargeSources(db: Database, ids: FinancialTransactionId[]) {
  const q = repositoryQueries(db);
  return q
    .select({
      transactionId: sourceTransactionRecord.acceptedTransactionId,
      source: sourceTransactionRecord.source,
      physicalImportId: sourceTransactionRecord.physicalImportId,
      providerTransactionId: sourceTransactionRecord.providerTransactionId,
      importBatchId: sourceTransactionRecord.batchId,
    })
    .from(sourceTransactionRecord)
    .where(
      and(
        inArray(sourceTransactionRecord.acceptedTransactionId, ids),
        notDeleted(sourceTransactionRecord),
        isNull(sourceTransactionRecord.withdrawnAt),
      ),
    );
}

/**
 * Hydrate all `twinEligible` transactions in the requested `(accountId, amount)`
 * groups that have a peer within `windowDays`, along with their live statement
 * sources and allocations.
 */
export async function loadTwinGroupCandidates(
  db: Database,
  groups: readonly { accountId: string; amount: string }[],
  windowDays = 1,
): Promise<
  (TwinTransactionCandidate & { readonly id: FinancialTransactionId })[]
> {
  if (groups.length === 0) return [];
  const q = repositoryQueries(db);
  const twin = alias(financialTransaction, "twin");
  const wanted = requestedRows(
    groups,
    { accountId: "uuid", amount: "numeric" },
    "twin_groups",
  );
  const rows = await q
    .select({
      id: financialTransaction.id,
      shortcode: financialTransaction.shortcode,
      accountId: financialTransaction.accountId,
      amountMinor: financialTransaction.amount,
      date: effectiveDate(financialTransaction),
      merchant: financialTransaction.merchant,
      rawDescription: financialTransaction.rawDescription,
      status: financialTransaction.status,
      proofTier: financialTransaction.proofTier,
      createdAt: financialTransaction.createdAt,
    })
    .from(financialTransaction)
    .where(
      and(
        twinEligible(financialTransaction),
        sql`EXISTS (
          SELECT 1 FROM ${wanted.from}
          WHERE ${wanted.col("accountId")} = ${financialTransaction.accountId}
            AND ${wanted.col("amount")}::bigint = ${financialTransaction.amount}
        )`,
        exists(
          q
            .select({ id: twin.id })
            .from(twin)
            .where(
              and(
                eq(twin.accountId, financialTransaction.accountId),
                eq(twin.amount, financialTransaction.amount),
                ne(twin.id, financialTransaction.id),
                sql`abs(${effectiveDate(twin)} - ${effectiveDate(financialTransaction)}) <= ${windowDays}`,
                twinEligible(twin),
              ),
            ),
        ),
      ),
    )
    .orderBy(
      asc(financialTransaction.accountId),
      asc(financialTransaction.amount),
      asc(effectiveDate(financialTransaction)),
      asc(financialTransaction.id),
    );
  if (rows.length === 0) return [];
  const ids = rows.map((row) => row.id);

  const [records, allocations] = await Promise.all([
    loadChargeSources(db, ids),
    q
      .select({
        transactionId: financialTransactionAllocation.transactionId,
        purchaseId: financialTransactionAllocation.purchaseId,
        purchaseStatedTotalMinor: purchase.statedTotal,
      })
      .from(financialTransactionAllocation)
      .innerJoin(
        purchase,
        and(
          eq(purchase.id, financialTransactionAllocation.purchaseId),
          notDeleted(purchase),
        ),
      )
      .where(
        and(
          inArray(financialTransactionAllocation.transactionId, ids),
          notDeleted(financialTransactionAllocation),
        ),
      ),
  ]);
  const purchaseIds = [...new Set(allocations.map((row) => row.purchaseId))];
  const sums =
    purchaseIds.length === 0
      ? []
      : await q
          .select({
            purchaseId: financialTransactionAllocation.purchaseId,
            total: sum(financialTransactionAllocation.amountMinor),
          })
          .from(financialTransactionAllocation)
          .innerJoin(
            financialTransaction,
            and(
              eq(
                financialTransaction.id,
                financialTransactionAllocation.transactionId,
              ),
              notDeleted(financialTransaction),
            ),
          )
          .where(
            and(
              inArray(financialTransactionAllocation.purchaseId, purchaseIds),
              notDeleted(financialTransactionAllocation),
            ),
          )
          .groupBy(financialTransactionAllocation.purchaseId);
  const sumByPurchase = new Map(
    sums.map((row) => [row.purchaseId, BigInt(row.total ?? "0")]),
  );

  return rows.map((row) => ({
    ...row,
    proofTier: row.proofTier satisfies ProofTier,
    sourceRecords: records.filter((record) => record.transactionId === row.id),
    allocations: allocations
      .filter((allocation) => allocation.transactionId === row.id)
      .map((allocation) => ({
        purchaseId: allocation.purchaseId,
        purchaseStatedTotalMinor: allocation.purchaseStatedTotalMinor,
        purchaseAllocationSum: sumByPurchase.get(allocation.purchaseId) ?? 0n,
      })),
  }));
}

/**
 * Purchase charges sharing an account and amount with another charge at
 * most a day away, with their statement rows and allocations. The self-join
 * leaves every `(accountId, amount)` group of one charge in SQL; merchant
 * keys fold in the policy.
 */
export async function loadTwinTransactionCandidates(
  db: Database,
  scope?: {
    accountId: string;
    amount: string;
    position: "after" | "from" | "exact";
  },
): Promise<{
  candidates: TwinTransactionCandidate[];
  nextGroup: { accountId: string; amount: bigint } | null;
}> {
  const q = repositoryQueries(db);
  const twin = alias(financialTransaction, "twin");
  const groupPageSize = 32;
  const pairedGroups = q
    .selectDistinct({
      accountId: financialTransaction.accountId,
      amount: financialTransaction.amount,
    })
    .from(financialTransaction)
    .innerJoin(
      twin,
      and(
        eq(twin.accountId, financialTransaction.accountId),
        eq(twin.amount, financialTransaction.amount),
        ne(twin.id, financialTransaction.id),
        sql`abs(${effectiveDate(twin)} - ${effectiveDate(financialTransaction)}) <= 1`,
      ),
    )
    .where(
      and(
        twinEligible(financialTransaction),
        twinEligible(twin),
        scope
          ? sql`(${financialTransaction.accountId}, ${financialTransaction.amount})
            ${scope.position === "exact" ? sql`=` : scope.position === "after" ? sql`>` : sql`>=`}
            (${scope.accountId}::uuid, ${scope.amount}::bigint)`
          : undefined,
      ),
    )
    .orderBy(
      asc(financialTransaction.accountId),
      asc(financialTransaction.amount),
    )
    .limit(groupPageSize + 1);
  const groups = await pairedGroups;
  const more = groups.length > groupPageSize;
  if (more) groups.pop();
  const nextGroup = more ? groups.at(-1)! : null;
  if (!groups.length) return { candidates: [], nextGroup };
  const candidates = await loadTwinGroupCandidates(
    db,
    groups.map(({ accountId, amount }) => ({
      accountId,
      amount: String(amount),
    })),
    1,
  );
  return { candidates, nextGroup };
}

/**
 * Active paid+unpaid Purchases sharing an effective total (`statedTotalMinor`,
 * falling back to the sum of live vendor Expenses for bank-lump Purchases that
 * leave `statedTotalMinor` null) within two days, with vendor names and live
 * allocation and Expense counts. Pairing only `paid <> unpaid` in SQL keeps
 * same-day equal-price paid charges from crowding out real duplicate pairs.
 */
export async function loadDuplicatePurchaseCandidates(
  db: Database,
  scope?: { total: bigint; from: string; to: string },
): Promise<PurchaseDuplicateCandidate[]> {
  const q = repositoryQueries(db);
  const activeDisposition = sqlEnumConstant(
    purchaseLifecycleDisposition,
    "active",
  );
  const vendorRole = sqlEnumConstant(expenseEconomicRoleSchema, "vendor");
  const paired = await q.execute<{
    id: string;
    effective_total_minor_text: string;
  }>(sql`
    WITH effective_purchase AS (
      SELECT
        p.id,
        p.date,
        coalesce(
          p."statedTotalMinor",
          sum(e."costMinor") FILTER (WHERE e."economicRole" = ${vendorRole})
        ) AS effective_total_minor,
        EXISTS (
          SELECT 1
          FROM "FinancialTransactionAllocation" fta
          JOIN "FinancialTransaction" ft ON ft.id = fta."transactionId"
          WHERE fta."purchaseId" = p.id
            AND ${notDeleted("fta")}
            AND ${notDeleted("ft")}
        ) AS has_alloc
      FROM "Purchase" p
      LEFT JOIN "Expense" e ON e."purchaseId" = p.id AND ${notDeleted("e")}
      WHERE ${notDeleted("p")}
        AND p."lifecycleDisposition" = ${activeDisposition}
        AND p.date IS NOT NULL
      GROUP BY p.id
    )
    SELECT DISTINCT
      a.id,
      a.date,
      a.effective_total_minor,
      a.effective_total_minor::text AS effective_total_minor_text
    FROM effective_purchase a
    JOIN effective_purchase b
      ON b.effective_total_minor = a.effective_total_minor
     AND b.id <> a.id
     AND abs(b.date - a.date) <= 2
     AND a.has_alloc <> b.has_alloc
    WHERE a.effective_total_minor > 0
      ${scope ? sql`AND a.effective_total_minor = ${scope.total} AND a.date BETWEEN ${scope.from}::date AND ${scope.to}::date` : sql.empty()}
    ORDER BY a.date DESC, a.effective_total_minor DESC, a.id
    ${scope ? sql.empty() : sql`LIMIT ${CANDIDATE_ROW_LIMIT}`}
  `);
  if (paired.rows.length === 0) return [];
  const effectiveTotalById = new Map(
    paired.rows.map((row) => [row.id, BigInt(row.effective_total_minor_text)]),
  );
  const pairedIds = paired.rows.map((row) => parseEntityId("purchase", row.id));
  const rows = await q
    .select({
      id: purchase.id,
      shortcode: purchase.shortcode,
      statedTotalMinor: purchase.statedTotal,
      date: purchase.date,
      orderId: purchase.orderId,
      vendorId: purchase.vendorId,
      vendorName: vendor.name,
      purchaserOverrideId: purchase.purchaserOverrideId,
      nothingDue: nothingDueSql(purchase.id),
    })
    .from(purchase)
    .leftJoin(vendor, and(eq(vendor.id, purchase.vendorId), notDeleted(vendor)))
    .where(inArray(purchase.id, pairedIds))
    .orderBy(desc(purchase.date), asc(purchase.id));
  if (rows.length === 0) return [];
  const ids = rows.map((row) => row.id);

  const [allocationCounts, expenseRows] = await Promise.all([
    q
      .select({
        purchaseId: financialTransactionAllocation.purchaseId,
        count: count(),
      })
      .from(financialTransactionAllocation)
      .innerJoin(
        financialTransaction,
        and(
          eq(
            financialTransaction.id,
            financialTransactionAllocation.transactionId,
          ),
          notDeleted(financialTransaction),
        ),
      )
      .where(
        and(
          inArray(financialTransactionAllocation.purchaseId, ids),
          notDeleted(financialTransactionAllocation),
        ),
      )
      .groupBy(financialTransactionAllocation.purchaseId),
    q
      .select({
        id: expense.id,
        purchaseId: expense.purchaseId,
        lineBasis: expense.lineBasis,
        lineKind: expense.lineKind,
        economicRole: expense.economicRole,
        cost: expense.cost,
        bookingTransactionCode: expense.bookingTransactionCode,
        productId: expense.productId,
        projectId: expense.projectId,
      })
      .from(expense)
      .where(and(inArray(expense.purchaseId, ids), notDeleted(expense))),
  ]);
  const memberEditedExpenseIds = await loadProtectedExpenseIds(
    db,
    expenseRows
      .filter((row) => row.lineBasis === "allocation")
      .map((row) => row.id),
  );
  const allocationsBy = new Map(
    allocationCounts.map((row) => [row.purchaseId, row.count]),
  );
  const expensesBy = new Map<string, (typeof expenseRows)[number][]>();
  for (const row of expenseRows) {
    if (!row.purchaseId) continue;
    const list = expensesBy.get(row.purchaseId) ?? [];
    list.push(row);
    expensesBy.set(row.purchaseId, list);
  }

  return rows.flatMap((row) => {
    const effectiveTotal =
      row.statedTotalMinor ?? effectiveTotalById.get(row.id) ?? null;
    if (effectiveTotal === null || effectiveTotal <= 0n || row.date === null)
      return [];
    const lines = expensesBy.get(row.id) ?? [];
    const itemizedVendorSumMinor = lines.reduce(
      (acc, line) =>
        line.economicRole === "vendor" && line.cost !== null
          ? acc + line.cost
          : acc,
      0n,
    );
    return [
      {
        ...row,
        statedTotalMinor: effectiveTotal,
        date: row.date,
        allocationCount: allocationsBy.get(row.id) ?? 0,
        isReplaceableBankLump: isReplaceableBankLumpPurchase(
          lines,
          memberEditedExpenseIds,
        ),
        hasItemizedLines: lines.some((line) => line.lineBasis === "item_line"),
        itemizedVendorSumMinor,
      },
    ];
  });
}

/**
 * Closes open `purchaseDuplicate` NeedsYou cards whose primary or secondary
 * Purchase has already been merged or soft-deleted outside the card, or whose
 * stored purchaser overrides explicitly name different people.
 */
export async function dismissStaleDuplicatePurchaseQuestions(
  db: Database,
): Promise<number> {
  const q = repositoryQueries(db);
  const openRows = await q
    .select({
      id: needsYouQuestion.id,
      primaryEntityId: needsYouQuestion.primaryEntityId,
      secondaryEntityId: needsYouQuestion.secondaryEntityId,
    })
    .from(needsYouQuestion)
    .where(
      and(
        eq(needsYouQuestion.clusterKey, "purchaseDuplicate"),
        eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
      ),
    );
  if (openRows.length === 0) return 0;
  const referencedIds = [
    ...new Set(
      openRows.flatMap((row) => [
        row.primaryEntityId,
        ...(row.secondaryEntityId ? [row.secondaryEntityId] : []),
      ]),
    ),
  ].map((id) => parseEntityId("purchase", id));
  const live = await q
    .select({
      id: purchase.id,
      purchaserOverrideId: purchase.purchaserOverrideId,
    })
    .from(purchase)
    .where(and(inArray(purchase.id, referencedIds), notDeleted(purchase)));
  const liveById = new Map<string, (typeof live)[number]>(
    live.map((row) => [row.id, row]),
  );
  const staleIds = openRows
    .filter((row) => {
      const primary = liveById.get(row.primaryEntityId);
      if (!primary) return true;
      if (row.secondaryEntityId === null) return false;
      const secondary = liveById.get(row.secondaryEntityId);
      if (!secondary) return true;
      return !arePurchasersCompatible(
        primary.purchaserOverrideId,
        secondary.purchaserOverrideId,
      );
    })
    .map((row) => row.id);
  if (staleIds.length === 0) return 0;
  const dismissed = await q
    .update(needsYouQuestion)
    .set({
      status: needsYouQuestionStatus.enum.dismissed,
      updatedAt: new Date(),
    })
    .where(
      and(
        inArray(needsYouQuestion.id, staleIds),
        eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
      ),
    )
    .returning({ id: needsYouQuestion.id });
  return dismissed.length;
}
