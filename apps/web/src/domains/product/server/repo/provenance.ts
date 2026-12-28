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
import { and, desc, eq, sql } from "drizzle-orm";

import { loadAttributionsForExpenses } from "~/domains/expense/server/repo/provenance";
import { loadStoredInventoryOwnershipTraces } from "~/domains/inventory/server/repo/ownership";
import { loadProductOwnershipTimelines } from "~/domains/product/server/repo/ownership";
import {
  loadAuthorizedObservationsForPurchases,
  loadPurchasersForPurchaseIds,
  loadSettlementsForPurchases,
} from "~/domains/purchase/server/repo/provenance-evidence";
import { expensePackCount } from "~/server/db/computed/expense-aggregate-sql";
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

  const [productRow] = await client
    .select({
      id: product.id,
      shortcode: product.shortcode,
      name: product.name,
      model: product.model,
      sizeSystem: product.sizeSystem,
      size: product.size,
      color: product.color,
      fit: product.fit,
      materialComposition: product.materialComposition,
      careInstructions: product.careInstructions,
      season: product.season,
      price: product.price,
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
        locationShortcode: location.shortcode,
        locationName: location.name,
        amountValue: inventoryEntry.amountValue,
        amountUnit: inventoryEntry.amountUnit,
        ownershipMode: inventoryEntry.ownershipMode,
        ownerLedgerPartyId: inventoryEntry.ownerLedgerPartyId,
        ownerShortcode: ledgerParty.shortcode,
        ownerName: ledgerParty.name,
        sourceExpenseId: inventoryEntry.sourceExpenseId,
        sourcePurchaseId: inventoryEntry.sourcePurchaseId,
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
      )
      .limit(25),
    client
      .select({
        id: expense.id,
        shortcode: expense.shortcode,
        name: expense.name,
        cost: expense.cost,
        productQuantity: expensePackCount(),
        quantityKnown: sql<boolean>`${expense.productQuantity} IS NOT NULL`,
        date: expense.date,
        purchaseId: expense.purchaseId,
        purchaseShortcode: purchase.shortcode,
      })
      .from(expense)
      .leftJoin(
        purchase,
        and(eq(purchase.id, expense.purchaseId), notDeleted(purchase)),
      )
      .where(and(eq(expense.productId, productUuid), notDeleted(expense)))
      .orderBy(desc(expense.date), desc(expense.createdAt))
      .limit(25),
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
      buildProductApparelFact(
        canonicalShortcode,
        subject,
        productRow,
        latestOrderRef,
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
        subject,
        productRow.price,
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

  const purchaserEntries = [...purchasers.values()].filter(
    (entry) => entry.purchaserShortcode && entry.purchaserName,
  );
  const uniquePurchasers = new Map(
    purchaserEntries.map((entry) => [entry.purchaserShortcode!, entry]),
  );
  const purchaserList = [...uniquePurchasers.values()];
  const purchaserRole: ProvenanceRoleAttribution =
    purchaserList.length === 1
      ? buildPurchaserRole(
          purchaserList[0],
          purchaseIds.length === 1 ? "purchaserId" : null,
        )
      : {
          role: "purchaser",
          label: "Purchaser",
          summary:
            purchaserList.length === 0
              ? "Unrecorded"
              : purchaserList.map((entry) => entry.purchaserName!).join(" · "),
          state: purchaserList.length === 0 ? "unset" : "mixed",
          tier: "primary_evidence",
          layerKey: "order",
          sourceLabel: purchaserList[0]?.sourceLabel ?? null,
          sourceRef: purchaserList[0]?.sourceRef ?? null,
          whyField: null,
          shares: purchaserList.map((entry) => ({
            partyRef: {
              entityKind: "ledgerParty",
              entityId: entry.purchaserShortcode!,
            },
            partyName: entry.purchaserName!,
            sharePercent: Math.round((100 / purchaserList.length) * 10) / 10,
            amountMinor: null,
          })),
        };

  const funderShares = buildPartyShares(
    attributions.filter((row) => row.role === "funder"),
  );
  const settlementCards = [...settlements.values()].flatMap((summary) =>
    summary.transactions.filter(
      (tx) => tx.cardholderShortcode && tx.cardholderName,
    ),
  );
  const cardShares = buildSettlementPartyShares(settlementCards);
  const funderRole = buildFunderRole({
    funderShares,
    cardShares,
    fallbackAccount: settlementCards[0] ?? null,
    explicitSourceRef: expenseRows[0]
      ? { entityKind: "expense", entityId: expenseRows[0].shortcode }
      : null,
    whyField: null,
  });

  const beneficiaryShares = buildPartyShares(
    attributions.filter((row) => row.role === "beneficiary"),
  );
  const beneficiaryRole = buildBeneficiaryRole({
    shares: beneficiaryShares,
    sourceLabel: "ExpenseAttribution (beneficiary)",
    sourceRef: expenseRows[0]
      ? { entityKind: "expense", entityId: expenseRows[0].shortcode }
      : null,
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
          entityRef: expenseRows[0]
            ? { entityKind: "expense", entityId: expenseRows[0].shortcode }
            : null,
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

function buildProductApparelFact(
  code: string,
  subject: EntityRef,
  productRow: {
    sizeSystem: string | null;
    size: string | null;
    color: string | null;
    fit: string | null;
  },
  latestOrderRef: EntityRef | null,
  latestDecisionByField: ReadonlyMap<string, DecisionRow>,
): ProvenanceFactRow {
  const parts = [
    productRow.sizeSystem && productRow.size
      ? `${productRow.sizeSystem} ${productRow.size}`
      : productRow.size,
    productRow.color,
    productRow.fit,
  ].filter((part): part is string => Boolean(part?.trim()));
  if (parts.length === 0) {
    return makeFactRow({
      id: "apparel-variant",
      label: "Size & color",
      effectiveValue: null,
      whyField: "size",
      candidates: [
        makeCandidate({
          idSeed: `${code}:apparel:unset`,
          layerKey: "photo",
          sourceLabel: "Apparel specs",
          value: "No structured size, color, or fit recorded",
          status: "unset",
        }),
      ],
    });
  }
  const sizeDecision =
    latestDecisionByField.get("size") ?? latestDecisionByField.get("color");
  const layerKey: ProvenanceLayerKey =
    sizeDecision?.actorKind === "member"
      ? "manual"
      : latestOrderRef
        ? "order"
        : "photo";
  return makeFactRow({
    id: "apparel-variant",
    label: "Size & color",
    effectiveValue: parts.join(" · "),
    whyField: "size",
    candidates: [
      makeCandidate({
        idSeed: `${code}:apparel:primary`,
        layerKey,
        sourceLabel:
          layerKey === "manual"
            ? "Member apparel spec"
            : latestOrderRef
              ? `Order ${latestOrderRef.entityId}`
              : "Photo / tag record",
        value: parts.join(" · "),
        status: "won",
        entityRef: latestOrderRef ?? subject,
        evidenceRef: sizeDecision ? opaqueRef("dec", sizeDecision.id) : null,
      }),
    ],
  });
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
  subject: EntityRef,
  catalogPrice: number | null,
  expenseRows: ReadonlyArray<{
    shortcode: string;
    cost: bigint | null;
    productQuantity: number | null;
    quantityKnown: boolean;
    date: string | null;
    purchaseShortcode: string | null;
  }>,
  settlements: ReadonlyMap<string, SettlementSummary>,
): ProvenanceFactRow {
  const netSpendMinor = expenseRows.reduce(
    (sum, row) => sum + (row.cost ?? 0n),
    0n,
  );
  const candidates: ProvenanceFactCandidate[] = [];
  if (expenseRows.length > 0) {
    const latestExpense = expenseRows[0]!;
    const qty =
      latestExpense.productQuantity && latestExpense.productQuantity > 0
        ? latestExpense.productQuantity
        : latestExpense.productQuantity === null && latestExpense.quantityKnown
          ? null
          : 1;
    const unitMinor =
      latestExpense.cost !== null && qty !== null
        ? BigInt(Math.round(Number(latestExpense.cost) / qty))
        : null;
    candidates.push(
      makeCandidate({
        idSeed: `${code}:price:expense:${latestExpense.shortcode}`,
        layerKey: "order",
        sourceLabel: latestExpense.purchaseShortcode
          ? `Purchase ${latestExpense.purchaseShortcode}`
          : `Expense ${latestExpense.shortcode}`,
        value:
          unitMinor !== null
            ? `${formatMinorDollars(unitMinor)}/ea (${formatMinorDollars(netSpendMinor)} net)`
            : formatMinorDollars(netSpendMinor),
        status: "won",
        entityRef: { entityKind: "expense", entityId: latestExpense.shortcode },
        observedAt: latestExpense.date ?? null,
      }),
    );
  }
  if (catalogPrice !== null) {
    candidates.push(
      makeCandidate({
        idSeed: `${code}:price:manual`,
        layerKey: "manual",
        sourceLabel: "Catalog reference price",
        value: formatDecimalDollars(catalogPrice),
        status: candidates.length === 0 ? "won" : "overridden",
        reason:
          candidates.length > 0
            ? "Overridden by settled purchase expense"
            : "Manual catalog price",
        entityRef: subject,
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
          status: candidates.length === 0 ? "won" : "overridden",
          reason: "Bank statement settlement",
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

function buildProductOwnerRoleAndFact(
  code: string,
  inventoryRows: ReadonlyArray<{
    id: string;
    shortcode: string;
    amountValue: number;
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
  let hasHousehold = false;

  for (const entry of inventoryRows) {
    const trace = ownershipTraces.get(entry.id);
    const explicit = entry.ownershipMode === "explicit";
    const effectiveOwner =
      trace?.ownership.effectiveOwner ??
      (explicit && entry.ownerShortcode && entry.ownerName
        ? { id: entry.ownerShortcode, name: entry.ownerName }
        : null);
    if (explicit) hasExplicit = true;
    if (explicit && !entry.ownerLedgerPartyId) hasHousehold = true;
    const ownerLabel = effectiveOwner
      ? effectiveOwner.name
      : explicit
        ? "Household"
        : "Unknown";
    const ownerKey = effectiveOwner?.id ?? (explicit ? "household" : "unknown");
    const existing = sharesMap.get(ownerKey) ?? {
      ref: effectiveOwner
        ? { entityKind: "ledgerParty" as const, entityId: effectiveOwner.id }
        : null,
      name: ownerLabel,
      count: 0,
    };
    existing.count += Math.max(1, entry.amountValue);
    sharesMap.set(ownerKey, existing);
    candidates.push(
      makeCandidate({
        idSeed: `${code}:owner:${entry.shortcode}`,
        layerKey: explicit ? "manual" : "photo",
        sourceLabel: `Inventory ${entry.shortcode}`,
        value: ownerLabel,
        status: candidates.length === 0 ? "won" : "fallback",
        reason: explicit
          ? "Explicit inventory ownership"
          : `Inherited (${trace?.ownership.source ?? "unknown"})`,
        entityRef: { entityKind: "inventory", entityId: entry.shortcode },
      }),
    );
  }

  const total = [...sharesMap.values()].reduce((sum, i) => sum + i.count, 0);
  const shares: ProvenancePartyShare[] =
    total > 0
      ? [...sharesMap.values()].map((item) => ({
          partyRef: item.ref,
          partyName: item.name,
          sharePercent: Math.round((item.count / total) * 1000) / 10,
          amountMinor: null,
        }))
      : [];

  return {
    role: {
      role: "physical_owner",
      label: "Physical Owner",
      summary: summarizeShares(shares),
      state:
        shares.length === 0
          ? "unset"
          : hasHousehold && shares.length === 1
            ? "household"
            : shares.length === 1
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
      effectiveValue: shares.length > 0 ? summarizeShares(shares) : null,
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
