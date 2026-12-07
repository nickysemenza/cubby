/** The Inventory provenance adapter. */
import type { EntityRef } from "@cubby/schemas/entity";
import {
  type ProvenanceFactCandidate,
  type ProvenanceFactRow,
  type ProvenanceLayerKey,
} from "@cubby/schemas/field-explanation";
import type {
  ExpenseId,
  ProductId,
  PurchaseId,
} from "@cubby/schemas/identifiers";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { and, eq, lte, sql } from "drizzle-orm";

import { householdLocalDate } from "~/lib/household-date";
import {
  actualExpense,
  expenseAcquisitionSql,
} from "~/server/db/computed/expense-aggregate-sql";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { quotedTable } from "~/server/db/helpers/related";
import {
  expense,
  inventoryEntry,
  ledgerParty,
  location,
  purchase,
} from "~/server/db/schema";
import { loadAttributionsForExpenses } from "~/server/domains/expense/repo/provenance";
import { loadInventoryOwnershipTraces } from "~/server/domains/inventory/repo/ownership";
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

async function loadApplicablePurchaseAcquisitionExpenses(
  client: ReturnType<typeof unwrapDb>,
  purchaseId: PurchaseId,
  productId: ProductId,
): Promise<{ ids: ExpenseId[]; shortcodes: string[] }> {
  const lines = await client
    .select({
      id: expense.id,
      shortcode: expense.shortcode,
      productId: expense.productId,
    })
    .from(expense)
    .where(
      and(
        eq(expense.purchaseId, purchaseId),
        notDeleted(expense),
        actualExpense(),
        lte(expense.date, householdLocalDate()),
        sql.raw(expenseAcquisitionSql(quotedTable(expense))),
      ),
    );
  const productLines = lines.filter((line) => line.productId === productId);
  const applicable =
    productLines.length > 0
      ? productLines
      : lines.filter((line) => line.productId === null);
  return {
    ids: applicable.map((line) => line.id),
    shortcodes: applicable.map((line) => line.shortcode).sort(),
  };
}

function buildInventoryAcquisitionFact(
  code: string,
  entryRow: {
    sourceExpenseShortcode: string | null;
    sourceExpenseCost: bigint | null;
    sourcePurchaseShortcode: string | null;
  },
  inferred: {
    purchaseShortcode: string | null;
    multipleAcquisitions: boolean;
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
        reason: "Explicitly linked to this inventory entry",
        entityRef: {
          entityKind: "purchase",
          entityId: entryRow.sourcePurchaseShortcode,
        },
      }),
    );
  } else if (inferred.purchaseShortcode) {
    candidates.push(
      makeCandidate({
        idSeed: `${code}:acq:inferred-purchase`,
        layerKey: "order",
        sourceLabel: `Purchase ${inferred.purchaseShortcode}`,
        value: inferred.purchaseShortcode,
        status: entryRow.sourceExpenseShortcode ? "fallback" : "won",
        reason: "Inferred from the only recorded acquisition",
        entityRef: {
          entityKind: "purchase",
          entityId: inferred.purchaseShortcode,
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
        value: inferred.multipleAcquisitions
          ? "Multiple acquisitions recorded"
          : "No acquisition purchase recorded",
        status: inferred.multipleAcquisitions ? "blocked" : "unset",
      }),
    );
  }
  const effectivePurchaseShortcode =
    entryRow.sourcePurchaseShortcode ?? inferred.purchaseShortcode;
  return makeFactRow({
    id: "acquisition-link",
    label: "Acquisition link",
    effectiveValue: entryRow.sourceExpenseShortcode
      ? `${entryRow.sourceExpenseShortcode}${entryRow.sourceExpenseCost !== null ? ` (${formatMinorDollars(entryRow.sourceExpenseCost)})` : ""}`
      : (effectivePurchaseShortcode ?? null),
    whyField: "sourcePurchaseId",
    candidates,
  });
}

function buildInventoryOwnerFact(
  code: string,
  subject: EntityRef,
  explicit: boolean,
  effectiveOwner: { id: string; name: string } | null,
  trace: Awaited<ReturnType<typeof loadInventoryOwnershipTraces>> extends Map<
    unknown,
    infer T
  >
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

type InventoryOwnershipTraceValue =
  Awaited<ReturnType<typeof loadInventoryOwnershipTraces>> extends Map<
    unknown,
    infer T
  >
    ? T
    : never;

async function resolveProvenanceAcquisitionContext(
  client: ReturnType<typeof unwrapDb>,
  entryRow: {
    productId: ProductId;
    sourceExpenseId: ExpenseId | null;
    sourceExpenseShortcode: string | null;
    sourcePurchaseId: PurchaseId | null;
    sourcePurchaseShortcode: string | null;
  },
  trace: InventoryOwnershipTraceValue | undefined,
): Promise<{
  effectivePurchaseId: PurchaseId | null;
  inferredPurchaseShortcode: string | null;
  effectiveExpenseIds: ExpenseId[];
  attributionSourceRef: EntityRef | null;
  attributionSourceLabel: string | null;
}> {
  const explicitPurchaseId =
    entryRow.sourcePurchaseId && entryRow.sourcePurchaseShortcode
      ? entryRow.sourcePurchaseId
      : null;
  const inferredPurchaseId = trace?.acquisition?.purchaseId ?? null;
  const inferredPurchaseShortcode =
    trace?.acquisition?.purchaseShortcode ?? null;
  const effectivePurchaseId = explicitPurchaseId ?? inferredPurchaseId;
  const effectivePurchaseShortcode =
    entryRow.sourcePurchaseShortcode ?? inferredPurchaseShortcode;

  let effectiveExpenseIds: ExpenseId[];
  let expenseSourceShortcodes: string[];
  if (entryRow.sourceExpenseId && entryRow.sourceExpenseShortcode) {
    effectiveExpenseIds = [entryRow.sourceExpenseId];
    expenseSourceShortcodes = [entryRow.sourceExpenseShortcode];
  } else if (
    explicitPurchaseId !== null &&
    trace?.acquisition?.purchaseId !== explicitPurchaseId
  ) {
    const linkedExpenses = await loadApplicablePurchaseAcquisitionExpenses(
      client,
      explicitPurchaseId,
      entryRow.productId,
    );
    effectiveExpenseIds = linkedExpenses.ids;
    expenseSourceShortcodes = linkedExpenses.shortcodes;
  } else {
    effectiveExpenseIds = trace?.acquisition?.expenseInternalIds ?? [];
    expenseSourceShortcodes = trace?.acquisition?.expenseIds ?? [];
  }

  const singleExpenseCode =
    expenseSourceShortcodes.length === 1 ? expenseSourceShortcodes[0] : null;
  const attributionSourceRef: EntityRef | null = singleExpenseCode
    ? { entityKind: "expense", entityId: singleExpenseCode }
    : effectivePurchaseShortcode
      ? { entityKind: "purchase", entityId: effectivePurchaseShortcode }
      : null;
  const attributionSourceLabel = singleExpenseCode
    ? `Expense ${singleExpenseCode}`
    : effectivePurchaseShortcode
      ? `Purchase ${effectivePurchaseShortcode}`
      : null;

  return {
    effectivePurchaseId,
    inferredPurchaseShortcode,
    effectiveExpenseIds,
    attributionSourceRef,
    attributionSourceLabel,
  };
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

  const ownershipTraces = await loadInventoryOwnershipTraces(context.db, [
    entryRow,
  ]);
  const trace = ownershipTraces.get(entryRow.id);
  const {
    effectivePurchaseId,
    inferredPurchaseShortcode,
    effectiveExpenseIds,
    attributionSourceRef,
    attributionSourceLabel,
  } = await resolveProvenanceAcquisitionContext(client, entryRow, trace);

  const purchaseIds = effectivePurchaseId ? [effectivePurchaseId] : [];
  const [purchasers, settlements, observations, attributions] =
    await Promise.all([
      loadPurchasersForPurchaseIds(context.db, purchaseIds),
      loadSettlementsForPurchases(context.db, purchaseIds),
      loadAuthorizedObservationsForPurchases(
        context.db,
        context.actorContext.userId,
        purchaseIds,
      ),
      effectiveExpenseIds.length > 0
        ? loadAttributionsForExpenses(context.db, effectiveExpenseIds)
        : Promise.resolve([]),
    ]);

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
  const multipleAcquisitions =
    trace?.steps.some(
      (step) =>
        step.source === "acquisition" && step.reason === "acquisition_multiple",
    ) ?? false;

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
    buildInventoryAcquisitionFact(code, entryRow, {
      purchaseShortcode: inferredPurchaseShortcode,
      multipleAcquisitions,
    }),
    ownerFact,
  ];

  const purchaserInfo = effectivePurchaseId
    ? purchasers.get(effectivePurchaseId)
    : undefined;
  const settlement = effectivePurchaseId
    ? settlements.get(effectivePurchaseId)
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
        explicitSourceRef: attributionSourceRef,
        whyField: null,
      }),
      buildBeneficiaryRole({
        shares: beneficiaryShares,
        sourceLabel: attributionSourceLabel,
        sourceRef: attributionSourceRef,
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
