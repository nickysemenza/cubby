import type {
  ExpenseId,
  InventoryId,
  ProductId,
  PurchaseId,
} from "@cubby/schemas/identifiers";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { inventoryAcquisitionValuationFacts } from "@cubby/schemas/inventory";
import { inventoryValuationFacts } from "@cubby/schemas/inventory-fields";
import { round2 } from "@cubby/schemas/values/money";
import { and, inArray, sql } from "drizzle-orm";
import { groupBy, uniq } from "es-toolkit";
import type { z } from "zod";

import { loadPrimaryGtins } from "~/domains/product/server/repo/gtin";
import { foodLookupParamFromProduct } from "~/domains/product/server/repo/helpers";
import {
  loadInventoryPaidLines,
  loadMeasuredPrices,
  loadSavedPrices,
  loadExactPaidPrices,
} from "~/domains/product/server/repo/pricing";
import { getProductUnitMappingsByProductIds } from "~/domains/product/server/repo/unit-mappings";
import {
  batchEnrichWithFood,
  type UsdaFoodBatchPort,
} from "~/domains/usda-food/server/repo/usda-helpers";
import {
  computeInventoryValuations,
  isMoneyMapping,
} from "~/lib/price-mapping-utils";
import { convertAmountsToPrice } from "~/lib/recipe-costing";
import {
  getAllUnitMappingsFromProduct,
  quoteProducts,
} from "~/lib/unit-mapping-utils";
import type { Database, DrizzleTransaction } from "~/server/db";
import { isTransaction, unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { inventoryEntry, product } from "~/server/db/schema";
import {
  loadStoredDerived,
  storedDerivedSql,
} from "~/server/generic/derived/repo/read";

const storedValuationColumn = sql<
  number | null
>`${storedDerivedSql("inventory", "valuation", inventoryEntry.id)}`;

export interface InventoryValuationRow {
  id: InventoryId;
  productId: ProductId;
  amountValue: number;
  amountUnit: string;
  sourceExpenseId?: ExpenseId | null;
  sourcePurchaseId?: PurchaseId | null;
}

export type InventoryValuations = ReadonlyMap<InventoryId, number | null>;
type ValuationFacts = z.output<typeof inventoryAcquisitionValuationFacts>;
type PaidLine = Awaited<ReturnType<typeof loadInventoryPaidLines>>[number];

export function inventoryValuationGap(
  evidence: unknown,
): "conversion" | "price" | "unknown" {
  const facts =
    inventoryAcquisitionValuationFacts.shape.evidence.safeParse(evidence);
  return (facts.success ? facts.data.gap : null) ?? "unknown";
}

export function inventoryValuationBasis(evidence: unknown) {
  const facts =
    inventoryAcquisitionValuationFacts.shape.evidence.safeParse(evidence);
  return {
    valuationBasis: facts.success ? facts.data.basis : null,
    replacementValue: facts.success ? facts.data.replacementValue : null,
  };
}

export async function loadPublishedInventoryValuations(
  db: Database | DrizzleTransaction,
  ids: readonly InventoryId[],
) {
  const rows = await loadStoredDerived(db, "inventory", ids, ["valuation"], {
    includeEvidence: true,
  });
  return new Map(
    ids.map((id) => {
      const result = rows.get(id)?.get("valuation");
      const value = inventoryValuationFacts.shape.value.safeParse(
        result?.value,
      );
      return [
        id,
        {
          value: value.success ? value.data : null,
          evidence: result?.evidence,
        },
      ] as const;
    }),
  );
}

const pricedLine = (
  line: PaidLine | undefined,
): line is PaidLine & {
  cost: number;
  quantity: number;
} => line != null && line.cost != null && line.quantity != null;

const positivePaidLine = (
  line: PaidLine | undefined,
): line is PaidLine & {
  cost: number;
  quantity: number;
} => pricedLine(line) && line.cost > 0 && line.quantity > 0;

export type SavedReplacementPrice = {
  price: number;
  estimated: boolean;
  seenOn: string;
};

export type ReplacementPaidLine = {
  id: string;
  cost: number | null;
  quantity: number | null;
  date: string | null;
};

/**
 * What one unit would cost now: the newer of the best real saved Price and the
 * latest purchase (the Price wins a tie), else an estimated Price, else the
 * kit share.
 */
export function replacementUnitPrice({
  savedPrice,
  paidLines,
  kitShare,
}: {
  savedPrice: SavedReplacementPrice | null;
  paidLines: readonly ReplacementPaidLine[];
  kitShare: number | null;
}): number | null {
  let latest: { date: string; id: string; unitCost: number } | null = null;
  for (const { id, date, cost, quantity } of paidLines) {
    // Expense_date_cost_check gives every line with a cost a date.
    if (!date || !cost || cost < 0 || !quantity || quantity < 0) continue;
    if (
      !latest ||
      date > latest.date ||
      (date === latest.date && id > latest.id)
    )
      latest = { date, id, unitCost: cost / quantity };
  }
  if (
    latest &&
    (!savedPrice || savedPrice.estimated || savedPrice.seenOn < latest.date)
  )
    return latest.unitCost;
  return savedPrice?.price ?? kitShare;
}

export const priceInventoryGroup = (
  rows: readonly InventoryValuationRow[],
  good: Omit<Parameters<typeof getAllUnitMappingsFromProduct>[0], "price">,
  paidLines: readonly PaidLine[],
  replacementPrice: number | null,
  kitShare: number | null = null,
): ValuationFacts[] => {
  const physical = {
    ...good,
    unitMappings: good.unitMappings.filter(
      (mapping) => !isMoneyMapping(mapping),
    ),
    measuredPrices: [],
  };
  const amounts = rows.map((row) => ({
    value: row.amountValue,
    unit: row.amountUnit,
  }));
  // A $1-per-each edge asks the engine for the unrounded number of purchased units.
  const conversions = convertAmountsToPrice(
    amounts,
    getAllUnitMappingsFromProduct({ ...physical, price: 1 }),
  );
  // Per-each replacement stays on the physical graph; without a per-each price,
  // quoteProducts resolves measured prices (else stored money mappings).
  const replacementValues =
    replacementPrice !== null
      ? computeInventoryValuations(
          amounts,
          getAllUnitMappingsFromProduct({
            ...physical,
            price: replacementPrice,
          }),
        )
      : (
          quoteProducts([
            {
              product: { ...good, price: null, name: null, packageForm: null },
              amounts,
            },
          ])[0] ?? []
        ).map((quote) =>
          quote != null && Number.isFinite(quote.price.value)
            ? round2(quote.price.value)
            : null,
        );
  const average = paidLines.filter(pricedLine).reduce(
    (sum, line) => ({
      cost: sum.cost + line.cost,
      quantity: sum.quantity + line.quantity,
    }),
    { cost: 0, quantity: 0 },
  );
  const averagePrice =
    average.quantity > 0 ? average.cost / average.quantity : null;
  const linesById = new Map(paidLines.map((line) => [line.id, line]));
  const linesByPurchase = new Map<PurchaseId, PaidLine[]>();
  for (const line of paidLines) {
    if (!line.purchaseId) continue;
    const lines = linesByPurchase.get(line.purchaseId) ?? [];
    lines.push(line);
    linesByPurchase.set(line.purchaseId, lines);
  }
  const claimed = new Map<ExpenseId, number>();
  const allocations = rows.map((row, index) => {
    const converted = conversions.isOk() ? conversions.value[index] : undefined;
    const each =
      converted?.ok && Number.isFinite(converted.value)
        ? converted.value
        : null;
    const purchaseLines = row.sourcePurchaseId
      ? linesByPurchase.get(row.sourcePurchaseId)
      : undefined;
    const source = row.sourceExpenseId
      ? linesById.get(row.sourceExpenseId)
      : purchaseLines?.length === 1
        ? purchaseLines[0]
        : undefined;
    if (source && each != null)
      claimed.set(source.id, (claimed.get(source.id) ?? 0) + each);
    return { each, source };
  });
  return allocations.map(({ each, source }, index) => {
    const amount = amounts[index]!;
    // Never award the receipt to whichever shelf the database returned first.
    const exact =
      pricedLine(source) &&
      each !== null &&
      (claimed.get(source.id) ?? 0) <= source.quantity * (1 + 1e-9)
        ? source
        : null;
    const price = exact
      ? exact.cost / exact.quantity
      : (averagePrice ?? kitShare);
    return inventoryAcquisitionValuationFacts.parse({
      value: price === null || each === null ? null : round2(each * price),
      evidence: {
        amount,
        unitMappings: getAllUnitMappingsFromProduct({ ...physical, price }),
        basis:
          price === null || each === null
            ? null
            : exact
              ? "receipt"
              : averagePrice !== null
                ? "average_paid"
                : "kit_share",
        sourceExpense: exact?.shortcode ?? null,
        gap: price === null ? "price" : each === null ? "conversion" : null,
        replacementValue: replacementValues[index] ?? null,
      },
    });
  });
};

/** Prepare outside a write transaction to allow USDA lookup through the batch port. */
export const loadInventoryValuationFacts = async (
  db: Database | DrizzleTransaction,
  rows: readonly InventoryValuationRow[],
  usdaClient?: UsdaFoodBatchPort,
): Promise<ReadonlyMap<InventoryId, ValuationFacts>> => {
  if (rows.length === 0) return new Map();
  const ids = uniq(rows.map((row) => row.productId));
  const products = await unwrapDb(db)
    .select({
      id: product.id,
      shortcode: product.shortcode,
      fdc_id: product.fdc_id,
      labelNutrition: product.labelNutrition,
    })
    .from(product)
    .where(and(inArray(product.id, ids), notDeleted(product)));
  const paidLines = await loadInventoryPaidLines(db, ids);
  // Without a positive-cost line for the product itself, the existing expense
  // projection can supply a kit share (for paid value and replacement fallback).
  const directlyPriced = new Set(
    paidLines.filter(positivePaidLine).map((line) => line.productId),
  );
  const [kitShares, savedPrices] = await Promise.all([
    loadExactPaidPrices(
      db,
      ids.filter((id) => !directlyPriced.has(id)),
    ),
    loadSavedPrices(db, ids),
  ]);
  const measuredPrices = await loadMeasuredPrices(db, ids);
  const mappings = await getProductUnitMappingsByProductIds(db, ids);
  const gtins =
    usdaClient && !isTransaction(db) ? await loadPrimaryGtins(db, ids) : null;
  const goods =
    gtins && usdaClient
      ? await batchEnrichWithFood(
          products.map((row) => ({
            ...row,
            primaryGtin: gtins.get(row.id) ?? null,
          })),
          foodLookupParamFromProduct,
          usdaClient,
        )
      : products.map((row) => ({ ...row, food: null }));
  const entriesByProduct = groupBy(rows, (row) => row.productId);
  const paidByProduct = groupBy(paidLines, (line) => line.productId);
  const facts = new Map<InventoryId, ValuationFacts>();
  for (const good of goods) {
    const group = entriesByProduct[good.id] ?? [];
    const productPaidLines = paidByProduct[good.id] ?? [];
    const kitShare = kitShares.get(good.id) ?? null;
    const saved = savedPrices.get(good.id);
    const results = priceInventoryGroup(
      group,
      {
        id: parseShortcodeFor("product", good.shortcode),
        unitMappings: mappings[good.id] ?? [],
        food: good.food,
        labelNutrition: good.labelNutrition,
        measuredPrices: measuredPrices.get(good.id) ?? [],
      },
      productPaidLines,
      replacementUnitPrice({
        savedPrice: saved ? { ...saved, price: saved.exactPrice } : null,
        paidLines: productPaidLines,
        kitShare,
      }),
      kitShare,
    );
    group.forEach((row, index) => {
      facts.set(row.id, results[index]!);
    });
  }
  for (const row of rows) {
    if (facts.has(row.id)) continue;
    facts.set(row.id, {
      value: null,
      evidence: {
        amount: { value: row.amountValue, unit: row.amountUnit },
        unitMappings: [],
        basis: null,
        sourceExpense: null,
        gap: "price",
        replacementValue: null,
      },
    });
  }
  return facts;
};

/** Attach each row's computed valuation, for mappers that read `entry.valuation`. */
export const attachInventoryValuations = <T extends { id: InventoryId }>(
  entries: readonly T[],
  valuations: InventoryValuations,
): Array<T & { valuation: number | null }> =>
  entries.map((entry) => ({
    ...entry,
    valuation: valuations.get(entry.id) ?? null,
  }));

/**
 * Published valuations (ADR 0021) for live inventory rows, or for `ids`. A row
 * whose value is not yet computed reads `null` until the drain publishes it.
 */
export const loadStoredInventoryValuations = async (
  db: Database | DrizzleTransaction,
  ids?: readonly InventoryId[],
): Promise<InventoryValuations> => {
  if (ids?.length === 0) return new Map();
  const rows = await unwrapDb(db)
    .select({ id: inventoryEntry.id, valuation: storedValuationColumn })
    .from(inventoryEntry)
    .where(
      ids
        ? and(inArray(inventoryEntry.id, [...ids]), notDeleted(inventoryEntry))
        : notDeleted(inventoryEntry),
    );
  return new Map(rows.map((row) => [row.id, row.valuation]));
};
