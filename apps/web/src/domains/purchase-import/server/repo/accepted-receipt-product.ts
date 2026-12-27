import type {
  LedgerPartyId,
  PurchaseId,
  PurchaseShortcode,
  UserId,
} from "@cubby/schemas/identifiers";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { importExtractionOutcome } from "@cubby/schemas/purchase-import";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { and, eq, sql } from "drizzle-orm";

import {
  memberClearedProductLink,
  repairLinkTakenBack,
} from "~/domains/expense/server/repo/product-link-hold";
import {
  canBindProvenGoods,
  canCreateReceiptProduct,
} from "~/domains/purchase-import/server/policy/receipt-product";
import { sameLineTitle } from "~/domains/purchase-money/server/policy/import-lines";
import { acceptedOrderLinesBoundToSql } from "~/domains/purchase-money/server/repo/accepted-order-read";
import { receiptUndoneSql } from "~/domains/purchase-money/server/repo/purchase-itemization";
import { storedInvestigationCandidate } from "~/domains/retailer-capture/server/repo/investigation-receipt";
import { captureProductExpectedSql } from "~/domains/retailer-capture/server/repo/product-link-policy";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { expense, purchase } from "~/server/db/schema";

import { findInvestigationConnection } from "./gmail/investigation";

type SharedReceipt = { userId: UserId; purchaser: LedgerPartyId };

/** Recheck the exact accepted line before saving or replaying its Product link. */
export async function readAcceptedReceiptProductLine(
  db: Database,
  purchaseId: PurchaseId,
  expenseId: string,
  shared?: SharedReceipt,
) {
  const [item] = await readReceiptProductLines(db, purchaseId, {
    expenseId,
    shared,
  });
  return item ?? null;
}

/** Only the receipt lines this investigation can finish, without opening any mail. */
export async function readAcceptedReceiptProductWork(
  db: Database,
  purchaseShortcode: PurchaseShortcode,
  shared?: SharedReceipt,
) {
  const [target] = await getDb(db)
    .select({ id: purchase.id })
    .from(purchase)
    .where(
      and(eq(purchase.shortcode, purchaseShortcode), notDeleted(purchase)),
    );
  if (!target) return undefined;
  const items = await readReceiptProductLines(db, target.id, { shared });
  return items.length
    ? {
        purchaseShortcode,
        lines: items.map(({ shortcode, line }) => ({
          expenseShortcode: parseShortcodeFor("expense", shortcode),
          title: line.title,
          ...(!canCreateReceiptProduct(line) && { reuseOnly: true as const }),
        })),
      }
    : undefined;
}

async function readReceiptProductLines(
  db: Database,
  purchaseId: PurchaseId,
  { expenseId, shared }: { expenseId?: string; shared?: SharedReceipt },
) {
  const accepted = acceptedOrderLinesBoundToSql(
    (id) => sql`${id} = ${purchaseId}::uuid`,
  );
  const { rows } = await getDb(db).execute<{
    observationId: string;
    importReceiptRef: string;
    lineIndex: number;
    extraction: unknown;
    candidate: unknown;
    expenseId: string;
    shortcode: string;
    name: string;
    cost: string | null;
  }>(sql`
    SELECT DISTINCT line."sourceOrderId" AS "observationId",
      line."lineIndex", line.extraction, claim.result AS candidate,
      operation.result #>> '{repairUndo,receiptRef}' AS "importReceiptRef",
      ${expense.id} AS "expenseId", ${expense.shortcode}, ${expense.name}, ${expense.cost}::text AS cost
    FROM ${accepted} line
    JOIN ${expense} ON ${expense.id} = line."expenseId"
      AND ${expense.purchaseId} = ${purchaseId}::uuid
      AND ${notDeleted(expense)}
      AND ${expense.lineKind} = ${"principal"}
    JOIN "SourceOrderObservation" observed ON observed.id = line."sourceOrderId"
    JOIN "Email" original ON original.id = observed."emailId"
      AND original.checksum = observed.checksum
      AND original."ledgerPartyId" = observed."ledgerPartyId"
      AND ${notDeleted("original")} AND original."contentClearedAt" IS NULL
    JOIN "RunOperation" operation ON operation."runId" = observed."runId"
    JOIN "Run" imported ON imported.id = observed."runId"
    LEFT JOIN "RunOperation" claim ON claim."runId" = imported."parentRunId"
      AND claim."operationId" = imported.input #>> '{receiptRepair,candidate}'
      AND claim.state = ${"completed"}
    WHERE ${
      expenseId
        ? sql`line."expenseId" = ${expenseId}::uuid`
        : sql`${expense.productId} IS NULL AND ${captureProductExpectedSql(memberClearedProductLink)} AND NOT ${repairLinkTakenBack}`
    }
      AND operation.kind = ${"commit_purchase_import"}
      AND operation.state = ${"completed"}
      AND operation.result #>> '{repairUndo,observationId}' = observed.id::text
      AND operation.result #>> '{repairUndo,checksum}' = observed.checksum
      ${
        shared
          ? sql`AND imported."actorUserId" = ${shared.userId}
        AND observed."ledgerPartyId" = ${shared.purchaser}::uuid
        AND claim.result #>> '{acquired,emailId}' = original.id::text
        AND claim.result->>'checksum' = original.checksum`
          : sql``
      }
      AND NOT ${receiptUndoneSql(sql`${purchaseId}::uuid`, sql`operation.result #>> '{repairUndo,receiptRef}'`)}
    ORDER BY "expenseId", "observationId", "lineIndex"
    LIMIT 51`);
  // A verified one-off receipt has at most 25 rows. Refuse a truncated roster.
  if (rows.length > 50) return [];
  const counts = new Map<string, number>();
  for (const row of rows)
    counts.set(row.expenseId, (counts.get(row.expenseId) ?? 0) + 1);
  const permissions = new Map<string, boolean>();
  const items = [];
  for (const row of rows) {
    if (counts.get(row.expenseId) !== 1) continue;
    const line = importExtractionOutcome.parse(row.extraction).candidate?.lines[
      row.lineIndex
    ];
    if (
      !line ||
      !canBindProvenGoods(line) ||
      line.amount === null ||
      line.amount <= 0 ||
      row.cost === null ||
      moneyToMinor(line.amount) !== BigInt(row.cost) ||
      !sameLineTitle(line.title, row.name)
    )
      continue;
    if (shared) {
      const candidate = storedInvestigationCandidate.safeParse(
        row.candidate,
      ).data;
      if (!candidate) continue;
      const key = candidate.connectionId;
      if (!permissions.has(key)) {
        const connection = await findInvestigationConnection(
          { db, userId: shared.userId },
          candidate,
          Boolean(expenseId),
        );
        permissions.set(key, connection?.ledgerPartyId === shared.purchaser);
      }
      if (!permissions.get(key)) continue;
    }
    items.push({
      shortcode: row.shortcode,
      line,
      observationId: row.observationId,
      importReceiptRef: row.importReceiptRef,
    });
  }
  return items;
}
