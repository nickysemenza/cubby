import type {
  EntityReportOut,
  ReportBlock,
} from "@cubby/schemas/entity-report";
import type { LocationId } from "@cubby/schemas/identifiers";
import { locationValuationBasisEvidence } from "@cubby/schemas/location";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { and, desc, eq, sql } from "drizzle-orm";

import { readLocationById } from "~/domains/location/server/repo/crud";
import { locationChildGroupLabel } from "~/lib/location-child-label";
import { formatCurrency } from "~/lib/number-format";
import {
  formatPricingCountsSummary,
  knownStockValue,
} from "~/lib/pricing-counts";
import type { Database } from "~/server/db";
import { placementCondition } from "~/server/db/computed/inventory-placement";
import { productBrandNameSql } from "~/server/db/computed/product-brand-sql";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { inventoryEntry, product } from "~/server/db/schema";
import {
  loadStoredDerived,
  storedDerivedSql,
} from "~/server/generic/derived/repo/read";

const TOP_MANUFACTURERS = 6;

/**
 * Stock held directly at the location, valued per entry (the figure the
 * inventory reads show) and summed per brandName in SQL: only this
 * location's entries are valued and only the top rows come back. Unpriced
 * entries (null valuation) add nothing.
 */
async function directValueByManufacturer(db: Database, locationId: LocationId) {
  const stock = and(
    notDeleted(inventoryEntry),
    placementCondition("stock"),
    eq(inventoryEntry.locationId, locationId),
  );
  const valuation = storedDerivedSql(
    "inventory",
    "valuation",
    inventoryEntry.id,
  );
  const brandName = sql<string>`coalesce(nullif(${productBrandNameSql(product.brandId)}, ''), 'Unknown')`;
  const total = sql<number>`sum(${valuation})`;
  return getDb(db)
    .select({ brandName, total })
    .from(inventoryEntry)
    .innerJoin(
      product,
      and(eq(product.id, inventoryEntry.productId), notDeleted(product)),
    )
    .where(and(stock, sql`${valuation} is not null`))
    .groupBy(brandName)
    .orderBy(desc(total), brandName)
    .limit(TOP_MANUFACTURERS);
}

/**
 * The rolled-up total (direct stock plus descendants, from the persisted
 * `location.valuation`) and the by-brandName breakdown of the stock held
 * directly here.
 */
export async function locationContentsValuationReport(
  db: Database,
  id: LocationId,
): Promise<EntityReportOut> {
  const [location, breakdown, published] = await Promise.all([
    readLocationById(db, id),
    directValueByManufacturer(db, id),
    loadStoredDerived(db, "location", [id], ["valuationRollup"], {
      includeEvidence: true,
    }),
  ]);
  const valuation = location.valuation;
  const basis = locationValuationBasisEvidence.safeParse(
    published.get(id)?.get("valuationRollup")?.evidence,
  );
  const totalItems = valuation?.totalItemCount ?? location.totalItemCount ?? 0;
  if (totalItems === 0) {
    return { blocks: [] };
  }
  const children = location.children ?? [];
  const pricingNote = formatPricingCountsSummary(valuation?.total);
  const replacement = basis.data?.total.replacement;
  const knownValue = valuation
    ? knownStockValue(
        valuation.totalValuation,
        valuation.totalItemCount,
        valuation.total,
      )
    : null;
  const figure = knownValue !== null ? formatCurrency(knownValue) : "—";
  const itemLine = `${countLabel(totalItems, "item")}${children.length > 0 ? ` across ${children.length} ${locationChildGroupLabel(children.map((child) => child.type)).toLowerCase()}` : ""}`;

  const blocks: ReportBlock[] = [
    {
      kind: "note",
      text: itemLine,
    },
    ...(replacement
      ? [
          {
            kind: "note" as const,
            text: `Replacement estimate: ${formatCurrency(replacement.value, 2, { fixedCents: true })} for ${replacement.count} of ${totalItems} items, from the latest price seen or paid.`,
          },
        ]
      : []),
    ...(pricingNote ? [{ kind: "note" as const, text: pricingNote }] : []),
    ...(basis.success &&
    (basis.data.total.receipt > 0 ||
      basis.data.total.averagePaid > 0 ||
      basis.data.total.kitShare > 0)
      ? [
          {
            kind: "note" as const,
            text:
              [
                basis.data.total.receipt > 0
                  ? `${countLabel(basis.data.total.receipt, "item")} valued from acquisition receipts`
                  : null,
                basis.data.total.averagePaid > 0
                  ? `${countLabel(basis.data.total.averagePaid, "item")} estimated from the average paid for the same product`
                  : null,
                basis.data.total.kitShare > 0
                  ? `${countLabel(basis.data.total.kitShare, "item")} estimated from a share of the purchased kit’s cost`
                  : null,
              ]
                .filter(Boolean)
                .join(". ") + ".",
          },
        ]
      : []),
    ...(breakdown.length > 0
      ? [
          {
            kind: "table" as const,
            title: "Direct items by manufacturer",
            columns: ["Manufacturer", "Value"],
            rows: breakdown.map((row) => ({
              id: row.brandName,
              cells: [
                row.brandName,
                formatCurrency(row.total, 2, { fixedCents: true }),
              ],
            })),
          },
        ]
      : []),
  ];

  return {
    blocks,
    figure,
    context: knownValue !== null ? "Known contents value" : undefined,
    digest: `${figure} · ${itemLine}`,
  };
}
