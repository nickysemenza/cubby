import { expenseEconomicRoleSchema } from "@cubby/schemas/expense-fields";
import {
  expenseLineBasisSchema,
  expenseLineKindSchema,
} from "@cubby/schemas/expense-line-kind";
import {
  financialTransactionKind,
  financialTransactionProofTier,
  financialTransactionStatus,
} from "@cubby/schemas/financial-transaction-fields";
import { parseEntityId, type PurchaseId } from "@cubby/schemas/identifiers";
import { purchaseLifecycleDisposition } from "@cubby/schemas/purchase-fields";
import { sql } from "drizzle-orm";

import { purchaseEmailSourcesSql } from "~/domains/email/server/repo/email-sql";
import {
  identitySubjectPairKey,
  twinSnapshotKey,
} from "~/domains/financial-transaction/server/policy/finance-duplicate-convergence";
import {
  loadDistinctFinancePairs,
  loadChargeSources,
} from "~/domains/financial-transaction/server/repo/finance-duplicate-convergence";
import {
  purchaseMembersSql,
  purchaseRowSql,
  settlementConflictSql,
} from "~/domains/financial-transaction/server/repo/settlement-conflicts";
import { loadProtectedExpenseIds } from "~/domains/purchase-money/server/repo/reconcile-purchase-order";
import { readPurchaseBookings } from "~/domains/purchase/server/repo/booking-fold";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";

type Leg = {
  target: string;
  donor: string;
  transaction: string;
  account: string;
  amount: string;
  items: string[];
  eligible: boolean;
};

// Compare multisets. Equal fares for different passengers consume separate
// charges, without pretending we know which charge paid for which seat.
export function completeSplitPayments(rows: Leg[]) {
  const groups = new Map<string, Leg[]>();
  const seen = new Set<string>();
  const contested = new Set<string>();
  for (const row of rows) {
    const group = groups.get(row.target) ?? [];
    group.push(row);
    groups.set(row.target, group);
    if (seen.has(row.transaction)) contested.add(row.transaction);
    seen.add(row.transaction);
  }
  return [...groups.values()].filter((group) => {
    const first = group[0]!;
    const amounts = group.map((row) => row.amount).sort();
    return (
      group.length >= 2 &&
      group.length === first.items.length &&
      new Set(group.map((row) => row.donor)).size === group.length &&
      group.every(
        (row) =>
          row.eligible &&
          row.account === first.account &&
          !contested.has(row.transaction),
      ) &&
      [...first.items].sort().every((amount, i) => amount === amounts[i])
    );
  });
}

export async function splitOrderPayments(db: Database, recheck?: PurchaseId) {
  const aliases = { purchase: "p", account: "fa", transaction: "ft" };
  const query = repositoryQueries(db);
  const rows = await query.execute<Leg>(sql`
    WITH orders AS MATERIALIZED (
      SELECT p.id, p."vendorId", p.date, array_agg(e."costMinor"::text) AS items
      FROM "Purchase" p
      JOIN "Expense" e ON e."purchaseId" = p.id AND ${notDeleted("e")}
      WHERE ${notDeleted("p")} AND p."orderId" IS NOT NULL AND p."sourceCurrency" IS NULL
        AND p."lifecycleDisposition" = ${purchaseLifecycleDisposition.enum.active}
        ${recheck ? sql`AND p."vendorId" = (SELECT "vendorId" FROM "Purchase" WHERE id = ${recheck})` : sql``}
        AND coalesce((SELECT sum(a."amountMinor") FROM "FinancialTransactionAllocation" a
          WHERE a."purchaseId" = p.id AND ${notDeleted("a")}),0) < p."statedTotalMinor"
      GROUP BY p.id
      HAVING sum(e."costMinor") = p."statedTotalMinor"
        AND bool_and(e."costMinor" IS NOT NULL AND e."costMinor" > 0 AND NOT e.future
          AND e."lineBasis" = ${expenseLineBasisSchema.enum.item_line}
          AND e."lineKind" = ${expenseLineKindSchema.enum.principal}
          AND e."economicRole" = ${expenseEconomicRoleSchema.enum.vendor})
    ), possible AS MATERIALIZED (
      SELECT o.id AS target, o.items, b.id AS donor, a."transactionId" AS transaction_id, a."amountMinor" AS amount, a."confirmsMerchant" AS confirmed
      FROM orders o
      JOIN "Purchase" b ON b."vendorId" = o."vendorId" AND b.date BETWEEN o.date - 1 AND o.date + 7
        AND ${notDeleted("b")} AND b."orderId" IS NULL
      JOIN "FinancialTransactionAllocation" a ON a."purchaseId" = b.id AND ${notDeleted("a")}
        AND a."amountMinor"::text = ANY(o.items)
    ), mail AS MATERIALIZED (
      SELECT DISTINCT src."purchaseId" FROM (${purchaseEmailSourcesSql(sql`SELECT target AS id FROM possible UNION SELECT donor FROM possible`)}) src
      JOIN "Email" m ON m.id = src."emailId" AND ${notDeleted("m")}
    )
    SELECT g.target, g.donor, ft.id AS "transaction", ft."accountId" AS account,
      g.amount::text AS amount, g.items,
      (g.confirmed AND b."lifecycleDisposition" = ${purchaseLifecycleDisposition.enum.active}
        AND b."statedTotalMinor" IS NULL AND b."sourceCurrency" IS NULL
        AND NOT EXISTS (SELECT FROM "FinancialTransactionAllocation" a WHERE a."purchaseId" = p.id AND ${notDeleted("a")})
        AND (b."purchaserOverrideId" IS NULL OR p."purchaserOverrideId" IS NULL OR b."purchaserOverrideId"=p."purchaserOverrideId")
        AND b."vendorAccountId" IS NULL AND (b."purchaserOverrideId" IS NULL OR b."purchaserOverrideId" =
          (SELECT member FROM (${purchaseMembersSql(purchaseRowSql(sql`p`))}) buyer))
        AND (b."itemizationExpectation" IS NULL OR p."itemizationExpectation" IS NULL OR b."itemizationExpectation"=p."itemizationExpectation")
        AND b.id NOT IN (SELECT "purchaseId" FROM mail)
        AND p.id IN (SELECT "purchaseId" FROM mail)
        AND ft."amountMinor" = g.amount AND ft."ledgerTransferId" IS NULL
        AND ft.kind = ${financialTransactionKind.enum.purchase}
        AND ft.status IN (${financialTransactionStatus.enum.posted}, ${financialTransactionStatus.enum.observed})
        AND ft."proofTier" = ${financialTransactionProofTier.enum.proven}
        AND coalesce(ft."postedDate",ft."transactionDate") BETWEEN p.date - 1 AND p.date + 7
        AND NOT EXISTS (SELECT FROM "FinancialTransactionAllocation" a WHERE a."transactionId"=ft.id AND a."purchaseId"<>b.id AND ${notDeleted("a")})
        AND NOT ${settlementConflictSql("party", aliases)}
        AND NOT ${settlementConflictSql("tender", aliases)}) AS eligible
    FROM possible g JOIN "Purchase" p ON p.id=g.target JOIN "Purchase" b ON b.id=g.donor
    JOIN "FinancialTransaction" ft ON ft.id=g.transaction_id AND ${notDeleted("ft")}
    JOIN "FinancialAccount" fa ON fa.id=ft."accountId" AND ${notDeleted("fa")}
    ORDER BY g.target, g.donor
  `);
  const groups = completeSplitPayments(rows.rows);
  if (!groups.length) return [];
  const ids = groups
    .flatMap((group) => [group[0]!.target, ...group.map((row) => row.donor)])
    .map((id) => parseEntityId("purchase", id));
  const [bookings, distinct, sources] = await Promise.all([
    readPurchaseBookings(db, ids),
    loadDistinctFinancePairs(db),
    loadChargeSources(
      db,
      groups.flatMap((group) =>
        group.map((row) =>
          parseEntityId("financialTransaction", row.transaction),
        ),
      ),
    ),
  ]);
  const edited = await loadProtectedExpenseIds(
    db,
    [...bookings.values()].flatMap((b) => b.lines.map((line) => line.id)),
  );
  return groups.flatMap((group) => {
    // Equal amounts must coexist in one statement snapshot. Two imports
    // of the same charge cannot prove that two seats were paid for.
    for (const amount of new Set(group.map((row) => row.amount))) {
      const legs = group.filter((row) => row.amount === amount);
      if (legs.length < 2) continue;
      const snapshots = legs.map(
        (leg) =>
          new Set(
            sources
              .filter((s) => s.transactionId === leg.transaction)
              .map(twinSnapshotKey),
          ),
      );
      if (
        ![...snapshots[0]!].some((key) =>
          snapshots.every((keys) => keys.has(key)),
        )
      )
        return [];
    }
    const target = bookings.get(parseEntityId("purchase", group[0]!.target));
    if (
      !target ||
      target.allocations.length ||
      target.lines.some((line) => line.bookingTransactionCode)
    )
      return [];
    const donors = group.flatMap((row) => {
      const b = bookings.get(parseEntityId("purchase", row.donor));
      if (
        !b ||
        b.lines.length !== 1 ||
        b.allocations.length !== 1 ||
        b.defaultProjectId ||
        (b.defaultTrade && b.defaultTrade !== "other") ||
        b.spendingCategoryId ||
        b.pointsUsed !== null
      )
        return [];
      const line = b.lines[0]!;
      const payment = b.allocations[0]!;
      if (
        line.lineBasis !== "allocation" ||
        line.lineKind !== "principal" ||
        line.economicRole !== "vendor" ||
        line.future ||
        line.cost !== BigInt(row.amount) ||
        payment.amountMinor !== line.cost ||
        line.bookingTransactionCode !== payment.transactionId ||
        line.projectId ||
        line.productId ||
        line.spendingCategoryId ||
        (line.trade && line.trade !== "other") ||
        line.notes ||
        line.url ||
        line.shares.length ||
        line.decisions.length ||
        line.retirementBlockers.length ||
        edited.has(line.id) ||
        [
          `purchase:${row.donor}`,
          `financialTransaction:${row.transaction}`,
        ].some((peer) =>
          distinct.has(identitySubjectPairKey(`purchase:${target.id}`, peer)),
        )
      )
        return [];
      return [{ id: b.id, shortcode: b.shortcode, amount: line.cost }];
    });
    return donors.length === group.length
      ? [{ id: target.id, shortcode: target.shortcode, donors }]
      : [];
  });
}
