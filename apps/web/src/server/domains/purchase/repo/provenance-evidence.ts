/**
 * Purchase evidence shared by provenance adapters: the purchasers, bank
 * settlements and member-visible order observations behind purchases.
 */
import { parseEntityId } from "@cubby/schemas/identifiers";
import { and, desc, eq, inArray, sql } from "drizzle-orm";

import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
  ledgerParty,
  purchase,
  sourceOrderObservation,
  vendorAccount,
} from "~/server/db/schema";
import { purchasePurchasersSql } from "~/server/domains/purchase/repo/purchase-purchaser";
import type { EntityKernelContext } from "~/server/entity-kernel/adapter";
import {
  type ObservationVisibility,
  type PurchaserResolution,
  type SettlementSummary,
  opaqueRef,
} from "~/server/generic/field-explanation/repo/provenance-kit";

export async function loadPurchasersForPurchaseIds(
  db: EntityKernelContext["db"],
  purchaseIds: readonly ReturnType<typeof parseEntityId<"purchase">>[],
): Promise<Map<string, PurchaserResolution>> {
  const result = new Map<string, PurchaserResolution>();
  if (purchaseIds.length === 0) return result;
  const client = unwrapDb(db);
  const purchaseSelection = sql`
    SELECT p.id, p."vendorAccountId", p."purchaserOverrideId", p.date, p."deletedAt"
    FROM "Purchase" p
    WHERE p.id = ANY(ARRAY[${sql.join(
      purchaseIds.map((id) => sql`${id}::uuid`),
      sql`, `,
    )}])
      AND ${notDeleted("p")}
  `;
  const [resolvedRows, purchaseRows] = await Promise.all([
    client.execute<{ id: string; value: string | null }>(
      purchasePurchasersSql(purchaseSelection),
    ),
    client
      .select({
        id: purchase.id,
        shortcode: purchase.shortcode,
        purchaserOverrideId: purchase.purchaserOverrideId,
        vendorAccountCode: vendorAccount.shortcode,
        overrideCode: ledgerParty.shortcode,
        overrideName: ledgerParty.name,
      })
      .from(purchase)
      .leftJoin(
        vendorAccount,
        and(
          eq(vendorAccount.id, purchase.vendorAccountId),
          notDeleted(vendorAccount),
        ),
      )
      .leftJoin(
        ledgerParty,
        and(
          eq(ledgerParty.id, purchase.purchaserOverrideId),
          notDeleted(ledgerParty),
        ),
      )
      .where(and(inArray(purchase.id, [...purchaseIds]), notDeleted(purchase))),
  ]);

  const resolvedShortcodes = new Set<string>();
  const resolvedByPurchase = new Map<string, string | null>();
  for (const row of resolvedRows.rows) {
    resolvedByPurchase.set(row.id, row.value);
    if (row.value) resolvedShortcodes.add(row.value);
  }
  const partyByCode = new Map<string, string>();
  if (resolvedShortcodes.size > 0) {
    const parties = await client
      .select({ shortcode: ledgerParty.shortcode, name: ledgerParty.name })
      .from(ledgerParty)
      .where(
        and(
          inArray(ledgerParty.shortcode, [...resolvedShortcodes]),
          notDeleted(ledgerParty),
        ),
      );
    for (const party of parties) partyByCode.set(party.shortcode, party.name);
  }

  for (const row of purchaseRows) {
    const effectiveCode = resolvedByPurchase.get(row.id) ?? null;
    const isOverride = Boolean(row.overrideCode);
    result.set(row.id, {
      purchaserShortcode: effectiveCode,
      purchaserName: effectiveCode
        ? (partyByCode.get(effectiveCode) ?? effectiveCode)
        : null,
      overrideShortcode: row.overrideCode ?? null,
      overrideName: row.overrideName ?? null,
      sourceLayer: isOverride
        ? "manual"
        : row.vendorAccountCode
          ? "order"
          : "bank",
      sourceLabel: isOverride
        ? "Member override"
        : row.vendorAccountCode
          ? `Account ${row.vendorAccountCode}`
          : "Payment card & order evidence",
      sourceRef: isOverride
        ? { entityKind: "purchase", entityId: row.shortcode }
        : row.vendorAccountCode
          ? { entityKind: "vendorAccount", entityId: row.vendorAccountCode }
          : { entityKind: "purchase", entityId: row.shortcode },
    });
  }
  return result;
}

export async function loadSettlementsForPurchases(
  db: EntityKernelContext["db"],
  purchaseIds: readonly ReturnType<typeof parseEntityId<"purchase">>[],
): Promise<Map<string, SettlementSummary>> {
  const result = new Map<string, SettlementSummary>();
  if (purchaseIds.length === 0) return result;
  const client = unwrapDb(db);
  const rows = await client
    .select({
      purchaseId: financialTransactionAllocation.purchaseId,
      purchaseShortcode: purchase.shortcode,
      amountMinor: financialTransactionAllocation.amountMinor,
      txShortcode: financialTransaction.shortcode,
      txDate: financialTransaction.transactionDate,
      postedDate: financialTransaction.postedDate,
      accountShortcode: financialAccount.shortcode,
      accountName: financialAccount.name,
      cardholderShortcode: ledgerParty.shortcode,
      cardholderName: ledgerParty.name,
    })
    .from(financialTransactionAllocation)
    .innerJoin(
      purchase,
      and(
        eq(purchase.id, financialTransactionAllocation.purchaseId),
        notDeleted(purchase),
      ),
    )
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
    .innerJoin(
      financialAccount,
      and(
        eq(financialAccount.id, financialTransaction.accountId),
        notDeleted(financialAccount),
      ),
    )
    .leftJoin(
      ledgerParty,
      and(
        eq(ledgerParty.id, financialAccount.ledgerPartyId),
        notDeleted(ledgerParty),
      ),
    )
    .where(
      and(
        inArray(financialTransactionAllocation.purchaseId, [...purchaseIds]),
        notDeleted(financialTransactionAllocation),
      ),
    )
    .limit(50);

  for (const row of rows) {
    const existing = result.get(row.purchaseId) ?? {
      purchaseId: row.purchaseId,
      purchaseShortcode: row.purchaseShortcode,
      totalAllocatedMinor: 0n,
      transactions: [],
    };
    existing.totalAllocatedMinor += row.amountMinor;
    existing.transactions.push({
      txShortcode: row.txShortcode,
      accountShortcode: row.accountShortcode,
      accountName: row.accountName,
      cardholderShortcode: row.cardholderShortcode,
      cardholderName: row.cardholderName,
      amountMinor: row.amountMinor,
      date: row.txDate ?? row.postedDate ?? null,
    });
    result.set(row.purchaseId, existing);
  }
  return result;
}

export async function loadAuthorizedObservationsForPurchases(
  db: EntityKernelContext["db"],
  actorUserId: string,
  purchaseIds: readonly ReturnType<typeof parseEntityId<"purchase">>[],
): Promise<ObservationVisibility> {
  if (purchaseIds.length === 0) return { authorized: [], redactedCount: 0 };
  const client = unwrapDb(db);
  const rows = await client
    .select({
      id: sourceOrderObservation.id,
      sourceKind: sourceOrderObservation.sourceKind,
      createdAt: sourceOrderObservation.createdAt,
      visible: sql<boolean>`coalesce((${sourceOrderObservation.ledgerPartyId} IS NULL OR (SELECT owner."userId" FROM "LedgerParty" owner WHERE owner.id=${sourceOrderObservation.ledgerPartyId} AND ${notDeleted("owner")}) = ${actorUserId}), false)`,
      purchaseShortcode: purchase.shortcode,
    })
    .from(sourceOrderObservation)
    .leftJoin(
      purchase,
      and(
        eq(purchase.id, sourceOrderObservation.purchaseId),
        notDeleted(purchase),
      ),
    )
    .where(inArray(sourceOrderObservation.purchaseId, [...purchaseIds]))
    .orderBy(desc(sourceOrderObservation.createdAt))
    .limit(25);

  const authorized: ObservationVisibility["authorized"] = [];
  let redactedCount = 0;
  for (const row of rows) {
    if (!row.visible) {
      redactedCount += 1;
      continue;
    }
    authorized.push({
      evidenceRef: opaqueRef("obs", row.id),
      sourceKind: row.sourceKind,
      observedAt: row.createdAt.toISOString(),
      purchaseShortcode: row.purchaseShortcode ?? null,
    });
  }
  return { authorized, redactedCount };
}
