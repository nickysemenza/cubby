/** The Product provenance adapter. */
import type { EntityRef } from "@cubby/schemas/entity";
import {
  type ProvenanceFactCandidate,
  type ProvenanceFactRow,
  type ProvenanceLayerKey,
  type ProvenancePartyShare,
  type ProvenanceRoleAttribution,
} from "@cubby/schemas/field-explanation";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { purchaseLifecycleDisposition } from "@cubby/schemas/purchase-fields";
import { and, desc, eq, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { loadAttributionsForExpenses } from "~/domains/expense/server/repo/provenance";
import { loadStoredInventoryOwnershipTraces } from "~/domains/inventory/server/repo/ownership";
import { PRICING_OWN_PREDICATES } from "~/domains/product/server/repo/acquisition-lines";
import { loadProductOwnershipTimelines } from "~/domains/product/server/repo/ownership";
import {
  loadProductPricing,
  type ProductPricing,
} from "~/domains/product/server/repo/pricing";
import {
  loadAuthorizedObservationsForPurchases,
  loadPurchasersForPurchaseIds,
  loadSettlementsForPurchases,
} from "~/domains/purchase/server/repo/provenance-evidence";
import {
  formatMeasuredPriceExplanation,
  formatMeasuredPriceLabel,
} from "~/lib/unit-price-format";
import {
  actualExpense,
  expensePackCount,
} from "~/server/db/computed/expense-aggregate-sql";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  expense,
  inventoryEntry,
  ledgerParty,
  location,
  product,
  productCategory,
  purchase,
  vendor,
} from "~/server/db/schema";
import type { EntityKernelContext } from "~/server/entity-kernel/adapter";
import {
  type DecisionRow,
  type EntityProvenanceContribution,
  type PurchaserResolution,
  type SettlementSummary,
  buildBeneficiaryRole,
  buildFunderRole,
  buildPartyShares,
  buildPurchaserRole,
  buildSettlementPartyShares,
  formatDecimalDollars,
  formatMinorDollars,
  makeCandidate,
  makeFactRow,
  opaqueRef,
  summarizeShares,
} from "~/server/generic/field-explanation/repo/provenance-kit";

export async function loadProductProvenance(
  context: EntityKernelContext,
  internalId: string,
  subject: EntityRef,
  latestDecisionByField: ReadonlyMap<string, DecisionRow>,
): Promise<EntityProvenanceContribution> {
  const client = unwrapDb(context.db);
  const productUuid = parseEntityId("product", internalId);
  const canonicalShortcode = subject.entityId;
  const facts: ProvenanceFactRow[] = [];
  const actualLine = alias(expense, "kpe"); // Product pricing's acquisition alias.
  const packCount = expensePackCount("kpe");
  const expenseDate = sql<
    string | null
  >`coalesce(${purchase.date}, ${actualLine.date})`;

  const [productRow] = await client
    .select({
      model: product.model,
      sizeSystem: product.sizeSystem,
      size: product.size,
      color: product.color,
      fit: product.fit,
      materialComposition: product.materialComposition,
      careInstructions: product.careInstructions,
      season: product.season,
      brandShortcode: vendor.shortcode,
      brandName: vendor.name,
      categoryShortcode: productCategory.shortcode,
      categoryName: productCategory.name,
    })
    .from(product)
    .leftJoin(vendor, and(eq(vendor.id, product.brandId), notDeleted(vendor)))
    .leftJoin(
      productCategory,
      and(
        eq(productCategory.id, product.categoryId),
        notDeleted(productCategory),
      ),
    )
    .where(and(eq(product.id, productUuid), notDeleted(product)))
    .limit(1);

  const [inventoryRows, expenseRows, timelines] = await Promise.all([
    client
      .select({
        id: inventoryEntry.id,
        shortcode: inventoryEntry.shortcode,
        productId: inventoryEntry.productId,
        locationName: location.name,
        amountValue: inventoryEntry.amountValue,
        amountUnit: inventoryEntry.amountUnit,
        ownershipMode: inventoryEntry.ownershipMode,
        ownerLedgerPartyId: inventoryEntry.ownerLedgerPartyId,
        ownerShortcode: ledgerParty.shortcode,
        ownerName: ledgerParty.name,
        sourceExpenseId: inventoryEntry.sourceExpenseId,
      })
      .from(inventoryEntry)
      .innerJoin(
        location,
        and(eq(location.id, inventoryEntry.locationId), notDeleted(location)),
      )
      .leftJoin(
        ledgerParty,
        and(
          eq(ledgerParty.id, inventoryEntry.ownerLedgerPartyId),
          notDeleted(ledgerParty),
        ),
      )
      .where(
        and(
          eq(inventoryEntry.productId, productUuid),
          notDeleted(inventoryEntry),
        ),
      ),
    client
      .select({
        id: actualLine.id,
        shortcode: actualLine.shortcode,
        cost: actualLine.cost,
        unitPriceMinor: sql<
          string | null
        >`CASE WHEN ${sql.raw(PRICING_OWN_PREDICATES)}
          THEN round(${actualLine.cost}::numeric / nullif(abs(${packCount})::numeric, 0))::text END`,
        date: expenseDate,
        purchaseId: purchase.id,
        purchaseShortcode: purchase.shortcode,
      })
      .from(actualLine)
      .leftJoin(
        purchase,
        and(eq(purchase.id, actualLine.purchaseId), notDeleted(purchase)),
      )
      .where(
        and(
          eq(actualLine.productId, productUuid),
          notDeleted(actualLine),
          actualExpense(actualLine.future),
          sql`${purchase.lifecycleDisposition} IS DISTINCT FROM ${purchaseLifecycleDisposition.enum.cancelled}`,
        ),
      )
      .orderBy(
        sql`${expenseDate} DESC NULLS LAST`,
        desc(actualLine.createdAt),
        desc(actualLine.id),
      ),
    loadProductOwnershipTimelines(client, [productUuid]),
  ]);

  const purchaseIds = [
    ...new Set(
      expenseRows
        .map((row) => row.purchaseId)
        .filter((id): id is NonNullable<typeof id> => id !== null),
    ),
  ];
  const expenseIds = expenseRows.map((row) => row.id);

  const [ownershipTraces, purchasers, settlements, observations, attributions] =
    await Promise.all([
      inventoryRows.length > 0
        ? loadStoredInventoryOwnershipTraces(context.db, inventoryRows)
        : Promise.resolve(new Map()),
      loadPurchasersForPurchaseIds(context.db, purchaseIds),
      loadSettlementsForPurchases(context.db, purchaseIds),
      loadAuthorizedObservationsForPurchases(
        context.db,
        context.actorContext.userId,
        purchaseIds,
      ),
      loadAttributionsForExpenses(context.db, expenseIds),
    ]);

  const latestOrderRef: EntityRef | null = expenseRows[0]?.purchaseShortcode
    ? { entityKind: "purchase", entityId: expenseRows[0].purchaseShortcode }
    : expenseRows[0]
      ? { entityKind: "expense", entityId: expenseRows[0].shortcode }
      : null;

  if (productRow) {
    facts.push(
      buildProductBrandFact(
        canonicalShortcode,
        subject,
        productRow,
        latestDecisionByField,
      ),
      ...buildProductApparelFacts(
        canonicalShortcode,
        subject,
        productRow,
        latestDecisionByField,
      ),
      buildProductCareFact(
        canonicalShortcode,
        subject,
        productRow,
        latestDecisionByField,
      ),
      buildProductCategoryFact(
        canonicalShortcode,
        productRow,
        latestDecisionByField,
      ),
      buildProductPriceFact(
        canonicalShortcode,
        (await loadProductPricing(context.db, [{ id: productUuid }])).get(
          productUuid,
        ),
        expenseRows,
        settlements,
      ),
      buildProductStockFact(
        canonicalShortcode,
        inventoryRows,
        expenseRows,
        timelines.get(productUuid)?.acquiredAt ?? null,
        latestOrderRef,
      ),
    );
  }

  const purchaserRole = buildProductPurchaserRole(purchaseIds, purchasers);
  const expenseCodes = new Map(
    expenseRows.map((row) => [row.id, row.shortcode]),
  );
  const funders = attributions.filter((row) => row.role === "funder");
  const funderShares = buildPartyShares(funders);
  const settlementCards = [...settlements.values()].flatMap((summary) =>
    summary.transactions.filter(
      (tx) => tx.cardholderShortcode && tx.cardholderName,
    ),
  );
  const cardShares = buildSettlementPartyShares(settlementCards);
  const funderRole = buildFunderRole({
    funderShares,
    cardShares,
    fallbackAccount:
      new Set(settlementCards.map((tx) => tx.accountShortcode)).size === 1
        ? settlementCards[0]!
        : null,
    explicitSourceRef: productAttributionSource(funders, expenseCodes),
    whyField: null,
  });

  const beneficiaries = attributions.filter(
    (row) => row.role === "beneficiary",
  );
  const beneficiaryShares = buildPartyShares(beneficiaries);
  const beneficiaryRole = buildBeneficiaryRole({
    shares: beneficiaryShares,
    sourceLabel: "ExpenseAttribution (beneficiary)",
    sourceRef: productAttributionSource(beneficiaries, expenseCodes),
    whyField: null,
  });

  const ownerResult = buildProductOwnerRoleAndFact(
    canonicalShortcode,
    inventoryRows,
    ownershipTraces,
  );
  facts.push(ownerResult.fact);

  if (funderRole.shares.length > 0 || beneficiaryShares.length > 0) {
    const splitCandidates: ProvenanceFactCandidate[] = [];
    if (funderRole.shares.length > 0) {
      splitCandidates.push(
        makeCandidate({
          idSeed: `${canonicalShortcode}:funder:primary`,
          layerKey: funderRole.layerKey,
          sourceLabel: funderRole.sourceLabel ?? "Funder allocation",
          value: funderRole.summary,
          status: "won",
          entityRef: funderRole.sourceRef,
        }),
      );
    }
    if (beneficiaryShares.length > 0) {
      splitCandidates.push(
        makeCandidate({
          idSeed: `${canonicalShortcode}:beneficiary:fallback`,
          layerKey: "order",
          sourceLabel: "Beneficiary split",
          value: summarizeShares(beneficiaryShares),
          status: splitCandidates.length === 0 ? "won" : "overridden",
          entityRef: beneficiaryRole.sourceRef,
        }),
      );
    }
    facts.push(
      makeFactRow({
        id: "funder-split",
        label: "Funder & split",
        effectiveValue: splitCandidates[0]?.value ?? null,
        whyField: null,
        candidates: splitCandidates,
      }),
    );
  }

  return {
    facts,
    roles: [purchaserRole, funderRole, beneficiaryRole, ownerResult.role],
    redactedSources: observations.redactedCount,
  };
}

export function buildProductPurchaserRole(
  purchaseIds: readonly string[],
  purchasers: ReadonlyMap<string, PurchaserResolution>,
): ProvenanceRoleAttribution {
  if (purchaseIds.length === 1) {
    return buildPurchaserRole(purchasers.get(purchaseIds[0]!), "purchaserId");
  }
  const names = new Map<string, string>();
  for (const entry of purchasers.values()) {
    if (entry.purchaserShortcode && entry.purchaserName) {
      names.set(entry.purchaserShortcode, entry.purchaserName);
    }
  }
  return {
    role: "purchaser",
    label: "Purchaser",
    summary: [...names.values()].join(" · ") || "Unrecorded",
    state: names.size === 0 ? "unset" : names.size === 1 ? "resolved" : "mixed",
    tier: "primary_evidence",
    layerKey: "order",
    sourceLabel: null,
    sourceRef: null,
    whyField: null,
    shares: [],
  };
}

export function productAttributionSource(
  rows: readonly { expenseId: string; weight: number }[],
  expenseCodes: ReadonlyMap<string, string>,
): EntityRef | null {
  const expenses = new Set(
    rows.filter((row) => row.weight > 0).map((row) => row.expenseId),
  );
  if (expenses.size !== 1) return null;
  const code = expenseCodes.get(expenses.values().next().value!);
  return code ? { entityKind: "expense", entityId: code } : null;
}

function buildProductBrandFact(
  code: string,
  subject: EntityRef,
  productRow: {
    brandShortcode: string | null;
    brandName: string | null;
    model: string | null;
  },
  latestDecisionByField: ReadonlyMap<string, DecisionRow>,
): ProvenanceFactRow {
  const brandDecision = latestDecisionByField.get("brandId");
  const candidates: ProvenanceFactCandidate[] = [];
  if (productRow.brandName) {
    const layerKey: ProvenanceLayerKey =
      brandDecision?.actorKind === "member" ? "manual" : "order";
    candidates.push(
      makeCandidate({
        idSeed: `${code}:brand`,
        layerKey,
        sourceLabel:
          layerKey === "manual"
            ? "Member brand assignment"
            : `Brand ${productRow.brandName}`,
        value: productRow.brandName,
        status: "won",
        entityRef: productRow.brandShortcode
          ? { entityKind: "vendor", entityId: productRow.brandShortcode }
          : subject,
        evidenceRef: brandDecision ? opaqueRef("dec", brandDecision.id) : null,
      }),
    );
  }
  if (productRow.model) {
    const modelDecision = latestDecisionByField.get("model");
    candidates.push(
      makeCandidate({
        idSeed: `${code}:model`,
        layerKey: modelDecision?.actorKind === "member" ? "manual" : "order",
        sourceLabel: "Model identifier",
        value: productRow.model,
        status: candidates.length === 0 ? "won" : "fallback",
        entityRef: subject,
        evidenceRef: modelDecision ? opaqueRef("dec", modelDecision.id) : null,
      }),
    );
  }
  return makeFactRow({
    id: "brand-model",
    label: "Brand & model",
    effectiveValue:
      [productRow.brandName, productRow.model].filter(Boolean).join(" · ") ||
      null,
    whyField: "brandId",
    candidates:
      candidates.length > 0
        ? candidates
        : [
            makeCandidate({
              idSeed: `${code}:brand:unset`,
              layerKey: "order",
              sourceLabel: "Catalog identity",
              value: "No brand or model recorded",
              status: "unset",
            }),
          ],
  });
}

export function buildProductApparelFacts(
  code: string,
  subject: EntityRef,
  productRow: {
    sizeSystem: string | null;
    size: string | null;
    color: string | null;
    fit: string | null;
  },
  latestDecisionByField: ReadonlyMap<string, DecisionRow>,
): ProvenanceFactRow[] {
  const fields = [
    { key: "size", label: "Size" },
    { key: "sizeSystem", label: "Size system" },
    { key: "color", label: "Color" },
    { key: "fit", label: "Fit" },
  ] as const;
  const facts: ProvenanceFactRow[] = [];
  for (const { key, label } of fields) {
    const value = productRow[key]?.trim();
    if (!value) continue;
    const decision = latestDecisionByField.get(key);
    const manual = decision?.actorKind === "member";
    facts.push(
      makeFactRow({
        id: facts.length === 0 ? "apparel-variant" : `apparel-variant:${key}`,
        label,
        effectiveValue: value,
        whyField: key,
        candidates: [
          makeCandidate({
            idSeed: `${code}:apparel:${key}`,
            layerKey: manual ? "manual" : "policy",
            sourceLabel: manual ? "Member value" : "Stored product field",
            value,
            status: "won",
            entityRef: subject,
            evidenceRef: decision ? opaqueRef("dec", decision.id) : null,
          }),
        ],
      }),
    );
  }
  if (facts.length > 0) return facts;
  return [
    makeFactRow({
      id: "apparel-variant",
      label: "Size & color",
      effectiveValue: null,
      whyField: "size",
      candidates: [
        makeCandidate({
          idSeed: `${code}:apparel:unset`,
          layerKey: "policy",
          sourceLabel: "Apparel specs",
          value: "No structured size, color, or fit recorded",
          status: "unset",
        }),
      ],
    }),
  ];
}

function buildProductCareFact(
  code: string,
  subject: EntityRef,
  productRow: {
    materialComposition: string | null;
    careInstructions: string | null;
    season: string | null;
  },
  latestDecisionByField: ReadonlyMap<string, DecisionRow>,
): ProvenanceFactRow {
  const parts = [
    productRow.materialComposition,
    productRow.careInstructions,
    productRow.season,
  ].filter((part): part is string => Boolean(part?.trim()));
  return makeFactRow({
    id: "apparel-care",
    label: "Material & care",
    effectiveValue: parts.length > 0 ? parts.join(" · ") : null,
    whyField: "materialComposition",
    candidates:
      parts.length > 0
        ? [
            makeCandidate({
              idSeed: `${code}:care:primary`,
              layerKey:
                latestDecisionByField.get("materialComposition")?.actorKind ===
                "member"
                  ? "manual"
                  : "photo",
              sourceLabel: "Garment care & fiber specs",
              value: parts.join(" · "),
              status: "won",
              entityRef: subject,
            }),
          ]
        : [
            makeCandidate({
              idSeed: `${code}:care:unset`,
              layerKey: "photo",
              sourceLabel: "Garment care tag",
              value: "Missing care-tag OCR or retailer specs",
              status: "unset",
            }),
          ],
  });
}

function buildProductCategoryFact(
  code: string,
  productRow: { categoryShortcode: string | null; categoryName: string | null },
  latestDecisionByField: ReadonlyMap<string, DecisionRow>,
): ProvenanceFactRow {
  const categoryDecision = latestDecisionByField.get("categoryId");
  return makeFactRow({
    id: "category",
    label: "Category",
    effectiveValue: productRow.categoryName ?? null,
    whyField: "categoryId",
    candidates: productRow.categoryName
      ? [
          makeCandidate({
            idSeed: `${code}:category`,
            layerKey:
              categoryDecision?.actorKind === "member" ? "manual" : "policy",
            sourceLabel: productRow.categoryShortcode
              ? `Category ${productRow.categoryShortcode}`
              : "Category",
            value: productRow.categoryName,
            status: "won",
            entityRef: productRow.categoryShortcode
              ? {
                  entityKind: "productCategory",
                  entityId: productRow.categoryShortcode,
                }
              : null,
            evidenceRef: categoryDecision
              ? opaqueRef("dec", categoryDecision.id)
              : null,
          }),
        ]
      : [
          makeCandidate({
            idSeed: `${code}:category:unset`,
            layerKey: "policy",
            sourceLabel: "Category taxonomy",
            value: "Uncategorized",
            status: "unset",
          }),
        ],
  });
}

function buildProductPriceFact(
  code: string,
  pricing: ProductPricing | undefined,
  expenseRows: ReadonlyArray<{
    shortcode: string;
    cost: bigint | null;
    unitPriceMinor: string | null;
    date: string | null;
    purchaseShortcode: string | null;
  }>,
  settlements: ReadonlyMap<string, SettlementSummary>,
): ProvenanceFactRow {
  const knownCosts = expenseRows.flatMap((row) => row.cost ?? []);
  const netSpendMinor = knownCosts.reduce((sum, cost) => sum + cost, 0n);
  const netSpend =
    knownCosts.length === 0
      ? null
      : `${formatMinorDollars(netSpendMinor)} ${knownCosts.length < expenseRows.length ? "known net" : "net"}`;
  const candidates: ProvenanceFactCandidate[] = [];
  const pricedExpense = expenseRows.find((row) => row.unitPriceMinor !== null);
  if (pricedExpense?.unitPriceMinor != null) {
    const unitPrice = `${formatMinorDollars(BigInt(pricedExpense.unitPriceMinor))}/ea`;
    candidates.push(
      makeCandidate({
        idSeed: `${code}:price:expense:${pricedExpense.shortcode}`,
        layerKey: "order",
        sourceLabel: pricedExpense.purchaseShortcode
          ? `Purchase ${pricedExpense.purchaseShortcode}`
          : `Expense ${pricedExpense.shortcode}`,
        value: netSpend ? `${unitPrice} (${netSpend})` : unitPrice,
        status: "won",
        entityRef: { entityKind: "expense", entityId: pricedExpense.shortcode },
        observedAt: pricedExpense.date ?? null,
      }),
    );
  }
  // No Expense of its own but a paid price: its share of a purchased kit.
  if (!pricedExpense && pricing?.derivedPrice != null) {
    candidates.push(
      makeCandidate({
        idSeed: `${code}:price:kit`,
        layerKey: "order",
        sourceLabel: "Share of purchased kits",
        value: formatDecimalDollars(pricing.derivedPrice),
        status: "won",
      }),
    );
  }
  const savedPrice = pricing?.recordedPrice;
  if (savedPrice) {
    candidates.push(
      makeCandidate({
        idSeed: `${code}:price:saved:${savedPrice.id}`,
        layerKey: "policy",
        sourceLabel: savedPrice.seller
          ? `Price at ${savedPrice.seller}`
          : "Saved price",
        value: formatDecimalDollars(savedPrice.price),
        status: candidates.some((c) => c.status === "won")
          ? "overridden"
          : "won",
        ...(savedPrice.estimated && { reason: "Estimate" }),
        entityRef: { entityKind: "price", entityId: savedPrice.id },
      }),
    );
  }
  if (!candidates.some((c) => c.status === "won")) {
    const firstMeasured = pricing?.measuredPrices?.[0];
    if (firstMeasured) {
      candidates.push(
        makeCandidate({
          idSeed: `${code}:price:measured:${firstMeasured.basis}:${firstMeasured.id ?? firstMeasured.amount.unit}`,
          layerKey: firstMeasured.basis === "paid" ? "order" : "policy",
          sourceLabel:
            firstMeasured.basis === "paid"
              ? formatMeasuredPriceExplanation(firstMeasured)
              : firstMeasured.seller
                ? `Price at ${firstMeasured.seller}`
                : "Saved price",
          value: formatMeasuredPriceLabel(firstMeasured),
          status: "won",
          ...(firstMeasured.estimated && { reason: "Estimate" }),
          ...(firstMeasured.id && {
            entityRef: { entityKind: "price", entityId: firstMeasured.id },
          }),
          observedAt: firstMeasured.seenOn,
        }),
      );
    }
  }
  if (!pricedExpense && netSpend) {
    candidates.push(
      makeCandidate({
        idSeed: `${code}:price:net`,
        layerKey: "order",
        sourceLabel: "Actual expenses",
        value: netSpend,
        status: candidates.length === 0 ? "won" : "overridden",
      }),
    );
  }
  for (const settlement of settlements.values()) {
    for (const tx of settlement.transactions.slice(0, 2)) {
      candidates.push(
        makeCandidate({
          idSeed: `${code}:settlement:${tx.txShortcode}`,
          layerKey: "bank",
          sourceLabel: `Bank ${tx.txShortcode} (${tx.accountName})`,
          value: `${formatMinorDollars(tx.amountMinor)} settled`,
          status: "overridden",
          reason: "Purchase-level settlement",
          entityRef: {
            entityKind: "financialTransaction",
            entityId: tx.txShortcode,
          },
          observedAt: tx.date,
        }),
      );
    }
  }
  return makeFactRow({
    id: "unit-price",
    label: "Unit price & spend",
    effectiveValue: candidates.find((c) => c.status === "won")?.value ?? null,
    // The valuation `price` field: its check (`product_price`) is placed there.
    whyField: "price",
    candidates:
      candidates.length > 0
        ? candidates
        : [
            makeCandidate({
              idSeed: `${code}:price:unset`,
              layerKey: "order",
              sourceLabel: "Pricing",
              value: "No purchase or reference price recorded",
              status: "unset",
            }),
          ],
  });
}

function buildProductStockFact(
  code: string,
  inventoryRows: ReadonlyArray<{
    shortcode: string;
    locationName: string;
    amountValue: number;
    amountUnit: string;
    sourceExpenseId: string | null;
  }>,
  expenseRows: ReadonlyArray<{ id: string; shortcode: string }>,
  acquiredAt: string | null,
  latestOrderRef: EntityRef | null,
): ProvenanceFactRow {
  const candidates: ProvenanceFactCandidate[] = inventoryRows.map(
    (entry, index) => {
      const linkedExpense = entry.sourceExpenseId
        ? expenseRows.find((row) => row.id === entry.sourceExpenseId)
        : null;
      return makeCandidate({
        idSeed: `${code}:stock:${entry.shortcode}`,
        layerKey: linkedExpense ? "order" : "photo",
        sourceLabel: `Inventory ${entry.shortcode}${linkedExpense ? ` · ${linkedExpense.shortcode}` : ""}`,
        value: `${entry.locationName} · Qty ${entry.amountValue} ${entry.amountUnit}`,
        status: index === 0 ? "won" : "fallback",
        reason: linkedExpense
          ? `Durably linked to acquisition ${linkedExpense.shortcode}`
          : "Physical count on hand",
        entityRef: { entityKind: "inventory", entityId: entry.shortcode },
      });
    },
  );
  if (acquiredAt && candidates.length === 0) {
    candidates.push(
      makeCandidate({
        idSeed: `${code}:timeline:acquired`,
        layerKey: "order",
        sourceLabel: "Acquisition history",
        value: `Acquired ${acquiredAt} (not stocked)`,
        status: "won",
        entityRef: latestOrderRef,
      }),
    );
  }
  return makeFactRow({
    id: "location-stock",
    label: "Location & stock",
    effectiveValue:
      inventoryRows.length > 0
        ? inventoryRows
            .slice(0, 2)
            .map(
              (entry) =>
                `${entry.locationName} (${entry.amountValue} ${entry.amountUnit})`,
            )
            .join(", ")
        : null,
    whyField: "owners",
    candidates:
      candidates.length > 0
        ? candidates
        : [
            makeCandidate({
              idSeed: `${code}:stock:unset`,
              layerKey: "photo",
              sourceLabel: "Inventory",
              value: "Not currently stocked",
              status: "unset",
            }),
          ],
  });
}

export function buildProductOwnerRoleAndFact(
  code: string,
  inventoryRows: ReadonlyArray<{
    id: string;
    shortcode: string;
    amountValue: number;
    amountUnit: string;
    ownershipMode: string;
    ownerLedgerPartyId: string | null;
    ownerShortcode: string | null;
    ownerName: string | null;
  }>,
  ownershipTraces: ReadonlyMap<
    string,
    {
      ownership: {
        effectiveOwner: { id: string; name: string } | null;
        source: string;
      };
    }
  >,
): { role: ProvenanceRoleAttribution; fact: ProvenanceFactRow } {
  const candidates: ProvenanceFactCandidate[] = [];
  const sharesMap = new Map<
    string,
    { ref: EntityRef | null; name: string; count: number }
  >();
  let hasExplicit = false;
  let hasKnownOwner = false;

  for (const entry of inventoryRows) {
    const trace = ownershipTraces.get(entry.id);
    const explicit = entry.ownershipMode === "explicit";
    const effectiveOwner =
      trace?.ownership.effectiveOwner ??
      (explicit && entry.ownerShortcode && entry.ownerName
        ? { id: entry.ownerShortcode, name: entry.ownerName }
        : null);
    if (explicit) hasExplicit = true;
    const household = explicit && !entry.ownerLedgerPartyId;
    const ownerLabel = effectiveOwner
      ? effectiveOwner.name
      : household
        ? "Household"
        : "Unknown";
    const ownerKey =
      effectiveOwner?.id ?? (household ? "household" : "unknown");
    const existing = sharesMap.get(ownerKey) ?? {
      ref: effectiveOwner
        ? { entityKind: "ledgerParty" as const, entityId: effectiveOwner.id }
        : null,
      name: ownerLabel,
      count: 0,
    };
    existing.count += entry.amountValue;
    sharesMap.set(ownerKey, existing);
    candidates.push(
      makeCandidate({
        idSeed: `${code}:owner:${entry.shortcode}`,
        layerKey: explicit ? "manual" : "photo",
        sourceLabel: `Inventory ${entry.shortcode}`,
        value: ownerLabel,
        status:
          ownerKey === "unknown" ? "unset" : hasKnownOwner ? "fallback" : "won",
        reason: explicit
          ? "Explicit inventory ownership"
          : `Inherited (${trace?.ownership.source ?? "unknown"})`,
        entityRef: { entityKind: "inventory", entityId: entry.shortcode },
      }),
    );
    if (ownerKey !== "unknown") hasKnownOwner = true;
  }

  const owners = [...sharesMap.values()];
  const total = owners.reduce((sum, owner) => sum + owner.count, 0);
  const comparable =
    new Set(inventoryRows.map((entry) => entry.amountUnit)).size === 1;
  const shares: ProvenancePartyShare[] =
    hasKnownOwner && comparable && total > 0
      ? owners.map((item) => ({
          partyRef: item.ref,
          partyName: item.name,
          sharePercent: Math.round((item.count / total) * 1000) / 10,
          amountMinor: null,
        }))
      : [];
  const summary =
    shares.length > 0
      ? summarizeShares(shares)
      : owners.map((item) => item.name).join(" · ") || "Unrecorded";

  return {
    role: {
      role: "physical_owner",
      label: "Physical Owner",
      summary,
      state: !hasKnownOwner
        ? "unset"
        : sharesMap.has("household") && owners.length === 1
          ? "household"
          : owners.length === 1
            ? "resolved"
            : "mixed",
      tier: hasExplicit ? "member_override" : "primary_evidence",
      layerKey: hasExplicit ? "manual" : "photo",
      sourceLabel: inventoryRows[0]
        ? `Inventory ${inventoryRows[0].shortcode}`
        : null,
      sourceRef: inventoryRows[0]
        ? { entityKind: "inventory", entityId: inventoryRows[0].shortcode }
        : null,
      whyField: "owners",
      shares,
    },
    fact: makeFactRow({
      id: "owner",
      label: "Owner / Wearer",
      effectiveValue: hasKnownOwner ? summary : null,
      whyField: "owners",
      candidates:
        candidates.length > 0
          ? candidates
          : [
              makeCandidate({
                idSeed: `${code}:owner:unset`,
                layerKey: "policy",
                sourceLabel: "Inventory ownership",
                value: "No physical owner recorded",
                status: "unset",
              }),
            ],
    }),
  };
}
