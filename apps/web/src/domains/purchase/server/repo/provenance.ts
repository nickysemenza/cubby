/** The Purchase provenance adapter. */
import type { EntityRef } from "@cubby/schemas/entity";
import {
  type ProvenanceFactCandidate,
  type ProvenanceFactRow,
} from "@cubby/schemas/field-explanation";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { and, asc, eq, sql } from "drizzle-orm";

import { loadAttributionsForExpenses } from "~/domains/expense/server/repo/provenance";
import {
  inventoryAcquisitionPurchaseIdSql,
  loadInventoryOwnershipTraces,
} from "~/domains/inventory/server/repo/ownership";
import {
  loadAuthorizedObservationsForPurchases,
  loadPurchasersForPurchaseIds,
  loadSettlementsForPurchases,
} from "~/domains/purchase/server/repo/provenance-evidence";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  expense,
  inventoryEntry,
  location,
  purchase,
  spendingCategory,
  vendor,
} from "~/server/db/schema";
import type { EntityKernelContext } from "~/server/entity-kernel/adapter";
import {
  type EntityProvenanceContribution,
  buildBeneficiaryRole,
  buildFunderRole,
  buildPartyShares,
  buildPurchaserRole,
  buildSettlementPartyShares,
  formatMinorDollars,
  makeCandidate,
  makeFactRow,
  summarizeShares,
} from "~/server/generic/field-explanation/repo/provenance-kit";

export async function loadPurchaseProvenance(
  context: EntityKernelContext,
  internalId: string,
  subject: EntityRef,
): Promise<EntityProvenanceContribution> {
  const client = unwrapDb(context.db);
  const purchaseUuid = parseEntityId("purchase", internalId);
  const code = subject.entityId;
  const facts: ProvenanceFactRow[] = [];

  const [purchaseRow] = await client
    .select({
      id: purchase.id,
      shortcode: purchase.shortcode,
      statedTotal: purchase.statedTotal,
      spendingCategoryOrigin: purchase.spendingCategoryOrigin,
      vendorShortcode: vendor.shortcode,
      vendorName: vendor.name,
      spendingCategoryShortcode: spendingCategory.shortcode,
      spendingCategoryName: spendingCategory.name,
    })
    .from(purchase)
    .innerJoin(vendor, eq(vendor.id, purchase.vendorId))
    .leftJoin(
      spendingCategory,
      and(
        eq(spendingCategory.id, purchase.spendingCategoryId),
        notDeleted(spendingCategory),
      ),
    )
    .where(and(eq(purchase.id, purchaseUuid), notDeleted(purchase)))
    .limit(1);

  const [expenseRows, purchasers, settlements, observations, linkedInventory] =
    await Promise.all([
      client
        .select({
          id: expense.id,
          shortcode: expense.shortcode,
          cost: expense.cost,
        })
        .from(expense)
        .where(and(eq(expense.purchaseId, purchaseUuid), notDeleted(expense)))
        .orderBy(asc(expense.id)),
      loadPurchasersForPurchaseIds(context.db, [purchaseUuid]),
      loadSettlementsForPurchases(context.db, [purchaseUuid]),
      loadAuthorizedObservationsForPurchases(
        context.db,
        context.actorContext.userId,
        [purchaseUuid],
      ),
      client
        .select({
          id: inventoryEntry.id,
          shortcode: inventoryEntry.shortcode,
          productId: inventoryEntry.productId,
          ownershipMode: inventoryEntry.ownershipMode,
          ownerLedgerPartyId: inventoryEntry.ownerLedgerPartyId,
          sourcePurchaseId: inventoryEntry.sourcePurchaseId,
          locationName: location.name,
        })
        .from(inventoryEntry)
        .innerJoin(
          location,
          and(eq(location.id, inventoryEntry.locationId), notDeleted(location)),
        )
        .where(
          and(
            sql`${inventoryAcquisitionPurchaseIdSql()} = ${purchaseUuid}::uuid`,
            notDeleted(inventoryEntry),
          ),
        )
        .orderBy(asc(inventoryEntry.id)),
    ]);

  const [attributions, ownershipTraces] = await Promise.all([
    loadAttributionsForExpenses(
      context.db,
      expenseRows.map((row) => row.id),
    ),
    linkedInventory.length > 0
      ? loadInventoryOwnershipTraces(context.db, linkedInventory)
      : Promise.resolve(new Map()),
  ]);

  const settlement = settlements.get(purchaseUuid);
  const purchaserInfo = purchasers.get(purchaseUuid);

  if (purchaseRow) {
    facts.push(
      makeFactRow({
        id: "vendor",
        label: "Merchant / Vendor",
        effectiveValue: purchaseRow.vendorName,
        whyField: "vendorId",
        candidates: [
          makeCandidate({
            idSeed: `${code}:vendor`,
            layerKey: "order",
            sourceLabel: `Vendor ${purchaseRow.vendorShortcode}`,
            value: purchaseRow.vendorName,
            status: "won",
            entityRef: {
              entityKind: "vendor",
              entityId: purchaseRow.vendorShortcode,
            },
          }),
        ],
      }),
    );

    const expenseNetMinor = expenseRows.reduce(
      (sum, row) => sum + (row.cost ?? 0n),
      0n,
    );
    const totalCandidates: ProvenanceFactCandidate[] = [];
    if (expenseRows.length > 0) {
      totalCandidates.push(
        makeCandidate({
          idSeed: `${code}:total:expenses`,
          layerKey: "order",
          sourceLabel: countLabel(expenseRows.length, "booked expense line"),
          value: formatMinorDollars(expenseNetMinor),
          status: "won",
          entityRef: {
            entityKind: "expense",
            entityId: expenseRows[0]!.shortcode,
          },
        }),
      );
    }
    if (settlement && settlement.transactions.length > 0) {
      totalCandidates.push(
        makeCandidate({
          idSeed: `${code}:total:bank`,
          layerKey: "bank",
          sourceLabel: `Settled via ${settlement.transactions[0]!.accountName}`,
          value: formatMinorDollars(settlement.totalAllocatedMinor),
          status: totalCandidates.length === 0 ? "won" : "overridden",
          reason: "Bank settlement allocation",
          entityRef: {
            entityKind: "financialTransaction",
            entityId: settlement.transactions[0]!.txShortcode,
          },
        }),
      );
    }
    if (purchaseRow.statedTotal !== null) {
      totalCandidates.push(
        makeCandidate({
          idSeed: `${code}:total:stated`,
          layerKey: "order",
          sourceLabel: "Receipt stated total",
          value: formatMinorDollars(purchaseRow.statedTotal),
          status: totalCandidates.length === 0 ? "won" : "overridden",
          entityRef: subject,
        }),
      );
    }
    facts.push(
      makeFactRow({
        id: "order-total",
        label: "Net spend & settlement",
        effectiveValue: totalCandidates[0]?.value ?? null,
        whyField: null,
        candidates: totalCandidates,
      }),
      makeFactRow({
        id: "spending-category",
        label: "Spending category",
        effectiveValue: purchaseRow.spendingCategoryName ?? null,
        whyField: "spendingCategoryId",
        candidates: purchaseRow.spendingCategoryName
          ? [
              makeCandidate({
                idSeed: `${code}:spendingCategory`,
                layerKey:
                  purchaseRow.spendingCategoryOrigin === "manual"
                    ? "manual"
                    : "policy",
                sourceLabel:
                  purchaseRow.spendingCategoryOrigin === "manual"
                    ? "Member spending category"
                    : "Inherited category rule",
                value: purchaseRow.spendingCategoryName,
                status: "won",
                entityRef: purchaseRow.spendingCategoryShortcode
                  ? {
                      entityKind: "spendingCategory",
                      entityId: purchaseRow.spendingCategoryShortcode,
                    }
                  : null,
              }),
            ]
          : [
              makeCandidate({
                idSeed: `${code}:spendingCategory:unset`,
                layerKey: "policy",
                sourceLabel: "Spending classification",
                value: "Uncategorized",
                status: "unset",
              }),
            ],
      }),
    );

    const purchaserCandidates: ProvenanceFactCandidate[] = [];
    if (purchaserInfo?.overrideShortcode && purchaserInfo.overrideName) {
      purchaserCandidates.push(
        makeCandidate({
          idSeed: `${code}:purchaser:override`,
          layerKey: "manual",
          sourceLabel: "Member purchaser override",
          value: purchaserInfo.overrideName,
          status: "won",
          entityRef: {
            entityKind: "ledgerParty",
            entityId: purchaserInfo.overrideShortcode,
          },
        }),
      );
    } else if (
      purchaserInfo?.purchaserShortcode &&
      purchaserInfo.purchaserName
    ) {
      purchaserCandidates.push(
        makeCandidate({
          idSeed: `${code}:purchaser:derived`,
          layerKey: purchaserInfo.sourceLayer,
          sourceLabel: purchaserInfo.sourceLabel ?? "Derived purchaser",
          value: purchaserInfo.purchaserName,
          status: "won",
          entityRef: purchaserInfo.sourceRef,
        }),
      );
    }
    if (settlement?.transactions[0]?.cardholderName) {
      const tx = settlement.transactions[0];
      if (
        !purchaserCandidates.some(
          (c) => c.layerKey === "bank" && c.value === tx.cardholderName,
        )
      ) {
        purchaserCandidates.push(
          makeCandidate({
            idSeed: `${code}:purchaser:card`,
            layerKey: "bank",
            sourceLabel: `Cardholder · ${tx.accountName}`,
            value: tx.cardholderName!,
            status: purchaserCandidates.length === 0 ? "won" : "overridden",
            entityRef: {
              entityKind: "financialAccount",
              entityId: tx.accountShortcode,
            },
          }),
        );
      }
    }
    facts.push(
      makeFactRow({
        id: "purchaser",
        label: "Purchaser",
        effectiveValue: purchaserInfo?.purchaserName ?? null,
        whyField: "purchaserId",
        candidates:
          purchaserCandidates.length > 0
            ? purchaserCandidates
            : [
                makeCandidate({
                  idSeed: `${code}:purchaser:unset`,
                  layerKey: "order",
                  sourceLabel: "Purchaser evidence",
                  value: "Unknown",
                  status: "unset",
                }),
              ],
      }),
    );

    if (linkedInventory.length > 0) {
      facts.push(
        makeFactRow({
          id: "physical-copies",
          label: "Linked physical copies",
          effectiveValue: countLabel(linkedInventory.length, "inventory copy"),
          whyField: null,
          candidates: linkedInventory.slice(0, 4).map((entry, idx) =>
            makeCandidate({
              idSeed: `${code}:inv:${entry.shortcode}`,
              layerKey: "photo",
              sourceLabel: `Inventory ${entry.shortcode}`,
              value: entry.locationName,
              status: idx === 0 ? "won" : "fallback",
              reason:
                entry.sourcePurchaseId === purchaseUuid
                  ? "Explicitly linked to this purchase"
                  : "Inferred from the only recorded acquisition",
              entityRef: { entityKind: "inventory", entityId: entry.shortcode },
            }),
          ),
        }),
      );
    }

    if (observations.authorized.length > 0) {
      facts.push(
        makeFactRow({
          id: "source-observations",
          label: "Retained source captures",
          effectiveValue: countLabel(
            observations.authorizedCount,
            "authorized capture",
          ),
          whyField: null,
          candidates: observations.authorized.slice(0, 4).map((obs, idx) =>
            makeCandidate({
              idSeed: `${code}:obs:${obs.evidenceRef}`,
              layerKey: "order",
              sourceLabel: `Capture (${obs.sourceKind})`,
              value: obs.sourceKind,
              status: idx === 0 ? "won" : "fallback",
              evidenceRef: obs.evidenceRef,
              observedAt: obs.observedAt,
            }),
          ),
        }),
      );
    }
  }

  const funderShares = buildPartyShares(
    attributions.filter((row) => row.role === "funder"),
  );
  const cardShares = buildSettlementPartyShares(settlement?.transactions ?? []);
  const beneficiaryShares = buildPartyShares(
    attributions.filter((row) => row.role === "beneficiary"),
  );
  const invOwnerShares = buildPartyShares(
    linkedInventory.map((entry) => {
      const trace = ownershipTraces.get(entry.id);
      return {
        partyShortcode: trace?.ownership.effectiveOwner?.id ?? null,
        partyName:
          trace?.ownership.effectiveOwner?.name ??
          (entry.ownershipMode === "explicit" ? "Household" : "Unknown"),
        weight: 1,
        costMinor: null,
      };
    }),
  );

  return {
    facts,
    roles: [
      buildPurchaserRole(purchaserInfo, "purchaserId"),
      buildFunderRole({
        funderShares,
        cardShares,
        fallbackAccount: settlement?.transactions[0] ?? null,
        explicitSourceRef: subject,
        whyField: null,
      }),
      buildBeneficiaryRole({
        shares: beneficiaryShares,
        sourceLabel: "ExpenseAttribution (beneficiary)",
        sourceRef: expenseRows[0]
          ? { entityKind: "expense", entityId: expenseRows[0].shortcode }
          : null,
        whyField: null,
      }),
      {
        role: "physical_owner",
        label: "Physical Owner",
        summary: summarizeShares(invOwnerShares),
        state:
          invOwnerShares.length === 0
            ? "unset"
            : invOwnerShares.length === 1
              ? "resolved"
              : "mixed",
        tier: "primary_evidence",
        layerKey: "photo",
        sourceLabel: linkedInventory[0]
          ? `Inventory ${linkedInventory[0].shortcode}`
          : null,
        sourceRef: linkedInventory[0]
          ? { entityKind: "inventory", entityId: linkedInventory[0].shortcode }
          : null,
        whyField: null,
        shares: invOwnerShares,
      },
    ],
    redactedSources: observations.redactedCount,
  };
}
