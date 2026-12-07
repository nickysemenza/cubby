/** The Inventory provenance adapter. */
import type { EntityRef } from "@cubby/schemas/entity";
import {
  type ProvenanceFactCandidate,
  type ProvenanceFactRow,
  type ProvenanceLayerKey,
} from "@cubby/schemas/field-explanation";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { and, eq } from "drizzle-orm";

import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  expense,
  inventoryEntry,
  ledgerParty,
  location,
  purchase,
} from "~/server/db/schema";
import { loadAttributionsForExpenses } from "~/server/domains/expense/repo/provenance";
import { loadStoredInventoryOwnershipTraces } from "~/server/domains/inventory/repo/ownership";
import {
  loadAuthorizedObservationsForPurchases,
  loadPurchasersForPurchaseIds,
  loadSettlementsForPurchases,
} from "~/server/domains/purchase/repo/provenance-evidence";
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
} from "~/server/generic/field-explanation/repo/provenance-kit";

function buildInventoryAcquisitionFact(
  code: string,
  entryRow: {
    sourceExpenseShortcode: string | null;
    sourceExpenseCost: bigint | null;
    sourcePurchaseShortcode: string | null;
  },
): ProvenanceFactRow {
  const candidates: ProvenanceFactCandidate[] = [];
  if (entryRow.sourceExpenseShortcode) {
    candidates.push(
      makeCandidate({
        idSeed: `${code}:acq:expense`,
        layerKey: "order",
        sourceLabel: `Expense ${entryRow.sourceExpenseShortcode}`,
        value:
          entryRow.sourceExpenseCost !== null
            ? formatMinorDollars(entryRow.sourceExpenseCost)
            : entryRow.sourceExpenseShortcode,
        status: "won",
        reason: "Durable physical-copy acquisition link",
        entityRef: {
          entityKind: "expense",
          entityId: entryRow.sourceExpenseShortcode,
        },
      }),
    );
  }
  if (entryRow.sourcePurchaseShortcode) {
    candidates.push(
      makeCandidate({
        idSeed: `${code}:acq:purchase`,
        layerKey: "order",
        sourceLabel: `Purchase ${entryRow.sourcePurchaseShortcode}`,
        value: entryRow.sourcePurchaseShortcode,
        status: entryRow.sourceExpenseShortcode ? "fallback" : "won",
        entityRef: {
          entityKind: "purchase",
          entityId: entryRow.sourcePurchaseShortcode,
        },
      }),
    );
  }
  if (candidates.length === 0) {
    candidates.push(
      makeCandidate({
        idSeed: `${code}:acq:unset`,
        layerKey: "order",
        sourceLabel: "Acquisition correspondence",
        value: "No direct expense link recorded",
        status: "unset",
      }),
    );
  }
  return makeFactRow({
    id: "acquisition-link",
    label: "Acquisition link",
    effectiveValue: entryRow.sourceExpenseShortcode
      ? `${entryRow.sourceExpenseShortcode}${entryRow.sourceExpenseCost !== null ? ` (${formatMinorDollars(entryRow.sourceExpenseCost)})` : ""}`
      : (entryRow.sourcePurchaseShortcode ?? null),
    whyField: null,
    candidates,
  });
}

function buildInventoryOwnerFact(
  code: string,
  subject: EntityRef,
  explicit: boolean,
  effectiveOwner: { id: string; name: string } | null,
  trace: Awaited<
    ReturnType<typeof loadStoredInventoryOwnershipTraces>
  > extends Map<unknown, infer T>
    ? T | undefined
    : never,
): ProvenanceFactRow {
  const ownerCandidates: ProvenanceFactCandidate[] = [];
  if (explicit) {
    ownerCandidates.push(
      makeCandidate({
        idSeed: `${code}:owner:explicit`,
        layerKey: "manual",
        sourceLabel: "Explicit inventory owner",
        value: effectiveOwner?.name ?? "Household",
        status: "won",
        reason: "Explicitly set on inventory entry",
        entityRef: effectiveOwner
          ? {
              entityKind: "ledgerParty",
              entityId: effectiveOwner.id,
            }
          : subject,
      }),
    );
  }
  for (const step of trace?.steps ?? []) {
    if (step.source === "acquisition") continue;
    const stepLayer: ProvenanceLayerKey =
      step.source === "inherited_payment_account" ? "bank" : "order";
    const stepLabel =
      step.source === "inherited_beneficiary"
        ? "Expense beneficiary"
        : step.source === "inherited_vendor_account"
          ? "Vendor account default"
          : "Payment account default";
    const isWinner = !explicit && step.effect === "used";
    ownerCandidates.push(
      makeCandidate({
        idSeed: `${code}:owner:step:${step.source}`,
        layerKey: stepLayer,
        sourceLabel: stepLabel,
        value: step.owner?.name ?? step.reason,
        status: isWinner
          ? "won"
          : step.effect === "blocked"
            ? "blocked"
            : step.effect === "fallback"
              ? "unset"
              : "overridden",
        reason: step.reason,
        entityRef: step.ref ?? null,
      }),
    );
  }
  const effectiveOwnerName =
    effectiveOwner?.name ?? (explicit ? "Household" : null);
  return makeFactRow({
    id: "owner",
    label: "Physical owner",
    effectiveValue: effectiveOwnerName,
    whyField: "ownerLedgerPartyId",
    candidates:
      ownerCandidates.length > 0
        ? ownerCandidates
        : [
            makeCandidate({
              idSeed: `${code}:owner:unset`,
              layerKey: "policy",
              sourceLabel: "Ownership inheritance",
              value: "Unknown",
              status: "unset",
            }),
          ],
  });
}

export async function loadInventoryProvenance(
  context: EntityKernelContext,
  internalId: string,
  subject: EntityRef,
): Promise<EntityProvenanceContribution> {
  const client = unwrapDb(context.db);
  const inventoryUuid = parseEntityId("inventory", internalId);
  const code = subject.entityId;

  const [entryRow] = await client
    .select({
      id: inventoryEntry.id,
      shortcode: inventoryEntry.shortcode,
      productId: inventoryEntry.productId,
      locationShortcode: location.shortcode,
      locationName: location.name,
      amountValue: inventoryEntry.amountValue,
      amountUnit: inventoryEntry.amountUnit,
      placement: inventoryEntry.placement,
      ownershipMode: inventoryEntry.ownershipMode,
      ownerLedgerPartyId: inventoryEntry.ownerLedgerPartyId,
      ownerShortcode: ledgerParty.shortcode,
      ownerName: ledgerParty.name,
      sourceExpenseId: inventoryEntry.sourceExpenseId,
      sourcePurchaseId: inventoryEntry.sourcePurchaseId,
      sourceExpenseShortcode: expense.shortcode,
      sourceExpenseCost: expense.cost,
      sourcePurchaseShortcode: purchase.shortcode,
    })
    .from(inventoryEntry)
    .innerJoin(location, eq(location.id, inventoryEntry.locationId))
    .leftJoin(
      ledgerParty,
      and(
        eq(ledgerParty.id, inventoryEntry.ownerLedgerPartyId),
        notDeleted(ledgerParty),
      ),
    )
    .leftJoin(
      expense,
      and(eq(expense.id, inventoryEntry.sourceExpenseId), notDeleted(expense)),
    )
    .leftJoin(
      purchase,
      and(
        eq(purchase.id, inventoryEntry.sourcePurchaseId),
        notDeleted(purchase),
      ),
    )
    .where(
      and(eq(inventoryEntry.id, inventoryUuid), notDeleted(inventoryEntry)),
    )
    .limit(1);

  if (!entryRow) return { facts: [], roles: [], redactedSources: 0 };

  const purchaseIds = entryRow.sourcePurchaseId
    ? [entryRow.sourcePurchaseId]
    : [];
  const [ownershipTraces, purchasers, settlements, observations, attributions] =
    await Promise.all([
      loadStoredInventoryOwnershipTraces(context.db, [entryRow]),
      loadPurchasersForPurchaseIds(context.db, purchaseIds),
      loadSettlementsForPurchases(context.db, purchaseIds),
      loadAuthorizedObservationsForPurchases(
        context.db,
        context.actorContext.userId,
        purchaseIds,
      ),
      entryRow.sourceExpenseId
        ? loadAttributionsForExpenses(context.db, [entryRow.sourceExpenseId])
        : Promise.resolve([]),
    ]);

  const trace = ownershipTraces.get(entryRow.id);
  const explicit = entryRow.ownershipMode === "explicit";
  const effectiveOwner =
    trace?.ownership.effectiveOwner ??
    (explicit && entryRow.ownerShortcode && entryRow.ownerName
      ? { id: entryRow.ownerShortcode, name: entryRow.ownerName }
      : null);
  const effectiveOwnerName =
    effectiveOwner?.name ?? (explicit ? "Household" : null);
  const ownerFact = buildInventoryOwnerFact(
    code,
    subject,
    explicit,
    effectiveOwner,
    trace,
  );

  const facts: ProvenanceFactRow[] = [
    makeFactRow({
      id: "location-stock",
      label: "Location & stock",
      effectiveValue: `${entryRow.locationName} · ${entryRow.amountValue} ${entryRow.amountUnit}`,
      whyField: null,
      candidates: [
        makeCandidate({
          idSeed: `${code}:loc`,
          layerKey: "photo",
          sourceLabel: `Location ${entryRow.locationShortcode}`,
          value: `${entryRow.locationName} (${entryRow.placement})`,
          status: "won",
          entityRef: {
            entityKind: "location",
            entityId: entryRow.locationShortcode,
          },
        }),
      ],
    }),
    buildInventoryAcquisitionFact(code, entryRow),
    ownerFact,
  ];

  const purchaserInfo = entryRow.sourcePurchaseId
    ? purchasers.get(entryRow.sourcePurchaseId)
    : undefined;
  const settlement = entryRow.sourcePurchaseId
    ? settlements.get(entryRow.sourcePurchaseId)
    : undefined;
  const funderShares = buildPartyShares(
    attributions.filter((row) => row.role === "funder"),
  );
  const cardShares = buildSettlementPartyShares(settlement?.transactions ?? []);
  const beneficiaryShares = buildPartyShares(
    attributions.filter((row) => row.role === "beneficiary"),
  );

  return {
    facts,
    roles: [
      buildPurchaserRole(purchaserInfo, null),
      buildFunderRole({
        funderShares,
        cardShares,
        fallbackAccount: settlement?.transactions[0] ?? null,
        explicitSourceRef: entryRow.sourceExpenseShortcode
          ? { entityKind: "expense", entityId: entryRow.sourceExpenseShortcode }
          : null,
        whyField: null,
      }),
      buildBeneficiaryRole({
        shares: beneficiaryShares,
        sourceLabel: entryRow.sourceExpenseShortcode
          ? `Expense ${entryRow.sourceExpenseShortcode}`
          : null,
        sourceRef: entryRow.sourceExpenseShortcode
          ? { entityKind: "expense", entityId: entryRow.sourceExpenseShortcode }
          : null,
        whyField: null,
      }),
      {
        role: "physical_owner",
        label: "Physical Owner",
        summary: effectiveOwnerName ?? "Unknown",
        state: effectiveOwner ? "resolved" : explicit ? "household" : "unset",
        tier:
          ownerFact.winningTier ??
          (explicit ? "member_override" : "primary_evidence"),
        layerKey: ownerFact.winningLayer ?? (explicit ? "manual" : "order"),
        sourceLabel: explicit
          ? "Explicit inventory owner"
          : `Inherited (${trace?.ownership.source ?? "unknown"})`,
        sourceRef: subject,
        whyField: "ownerLedgerPartyId",
        shares: effectiveOwner
          ? [
              {
                partyRef: {
                  entityKind: "ledgerParty",
                  entityId: effectiveOwner.id,
                },
                partyName: effectiveOwner.name,
                sharePercent: 100,
                amountMinor: null,
              },
            ]
          : [],
      },
    ],
    redactedSources: observations.redactedCount,
  };
}
