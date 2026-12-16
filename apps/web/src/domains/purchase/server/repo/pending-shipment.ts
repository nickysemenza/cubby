import { cardLastFoursOn } from "@cubby/schemas/financial-account";
import type { PurchaseId } from "@cubby/schemas/identifiers";
import { mailEvent } from "@cubby/schemas/mailbox-research";
import { isBrowserReviewHeld } from "@cubby/schemas/purchase-import";
import { minorToMoney } from "@cubby/schemas/values/money";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";

import { normalizeOrderKey } from "~/domains/purchase-money/server/policy/order-identity";
import {
  shipmentCharge,
  statementOrderReference,
  uniqueShipmentLines,
} from "~/domains/purchase-money/server/policy/partial-settlement";
import { matchesPaymentCharge } from "~/domains/purchase-money/server/policy/payment-match";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  repositoryQueries,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
import {
  financialTransaction as ft,
  financialAccount as account,
  financialTransactionAllocation as allocation,
  purchase,
  sourceOrderObservation as observation,
  vendor,
  ledgerParty,
  expense,
} from "~/server/db/schema";

import { purchasePurchaserSql } from "./purchase-purchaser";

/** Read-only evidence for the detail view. Never enters capacity, allocation or spending. */
export async function pendingShipmentEvidence(
  db: RepositoryQueryInput,
  ids: readonly PurchaseId[],
) {
  const result = new Map<PurchaseId, number>();
  if (!ids.length) return result;
  const q = repositoryQueries(db);
  const rows = await q
    .select({
      id: purchase.id,
      order: purchase.orderId,
      extraction: observation.extraction,
      transaction: ft.id,
      amount: ft.amount,
      date: ft.transactionDate,
      description: ft.rawDescription,
      cards: account.cardNumbers,
      identity: account.identity,
    })
    .from(purchase)
    .innerJoin(
      observation,
      and(
        eq(observation.purchaseId, purchase.id),
        eq(observation.vendorId, purchase.vendorId),
      ),
    )
    .innerJoin(
      vendor,
      and(eq(vendor.id, purchase.vendorId), notDeleted(vendor)),
    )
    .innerJoin(
      ledgerParty,
      and(
        eq(ledgerParty.id, observation.ledgerPartyId),
        notDeleted(ledgerParty),
        eq(ledgerParty.shortcode, purchasePurchaserSql),
      ),
    )
    .innerJoin(
      account,
      and(eq(account.ledgerPartyId, ledgerParty.id), notDeleted(account)),
    )
    .innerJoin(
      ft,
      and(
        eq(ft.accountId, account.id),
        eq(ft.status, "pending"),
        eq(ft.kind, "purchase"),
        eq(ft.merchant, vendor.name),
        isNull(ft.ledgerTransferId),
        notDeleted(ft),
      ),
    )
    .where(
      and(
        inArray(purchase.id, [...ids]),
        notDeleted(purchase),
        sql`${purchase.lifecycleDisposition} IS DISTINCT FROM ${"cancelled"}`,
        sql`${observation.extraction}->'candidate'->>'sourceEvent' = ${mailEvent.enum.shipped}`,
        sql`NOT EXISTS (SELECT 1 FROM ${allocation} WHERE ${allocation.transactionId}=${ft.id} AND ${notDeleted(allocation)})`,
        sql`NOT EXISTS (SELECT 1 FROM "SourceOrderObservation" held WHERE held."purchaseId"=${purchase.id} AND held.extraction ? 'browserReviewHold')`,
      ),
    );
  if (!rows.length) return result;
  const lines = await q
    .select({
      purchaseId: expense.purchaseId,
      name: expense.name,
      cost: expense.cost,
      lineKind: expense.lineKind,
    })
    .from(expense)
    .where(
      and(
        inArray(expense.purchaseId, [...new Set(rows.map((row) => row.id))]),
        notDeleted(expense),
        eq(expense.future, false),
        eq(expense.economicRole, "vendor"),
      ),
    );
  const candidates = new Map<PurchaseId, Map<string, bigint>>();
  for (const row of rows) {
    const source = row.extraction;
    if (
      !row.date ||
      !row.order ||
      source.status !== "ready" ||
      !source.candidate ||
      isBrowserReviewHeld(source)
    )
      continue;
    const proof = shipmentCharge(source.candidate);
    if (
      !proof ||
      proof.orderRef !== normalizeOrderKey(row.order) ||
      proof.orderRef !== statementOrderReference(row.description) ||
      !matchesPaymentCharge(proof.payment, {
        id: row.transaction,
        amountMinor: row.amount,
        occurredAt: new Date(row.date + "T12:00:00Z"),
        cardLastFours: cardLastFoursOn(row.cards, row.date),
        storedValue: row.identity.kind === "stored_value",
      }) ||
      !uniqueShipmentLines(
        source.candidate.lines,
        lines.filter((line) => line.purchaseId === row.id),
      )
    )
      continue;
    const matches = candidates.get(row.id) ?? new Map<string, bigint>();
    matches.set(JSON.stringify([row.transaction, proof.tracking]), row.amount);
    candidates.set(row.id, matches);
  }
  for (const [id, matches] of candidates)
    if (matches.size === 1)
      result.set(id, minorToMoney([...matches.values()][0]!));
  return result;
}
