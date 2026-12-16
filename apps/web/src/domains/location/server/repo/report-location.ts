import type { ReportBlock } from "@cubby/schemas/entity-report";
import type { LocationId } from "@cubby/schemas/identifiers";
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
import { storedDerivedSql } from "~/server/generic/derived/repo/read";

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
): Promise<ReportBlock[]> {
  const [location, breakdown] = await Promise.all([
    readLocationById(db, id),
    directValueByManufacturer(db, id),
  ]);
  const valuation = location.valuation;
  const totalItems = valuation?.totalItemCount ?? location.totalItemCount ?? 0;
  const children = location.children ?? [];
  const pricingNote = formatPricingCountsSummary(valuation?.total);

  return [
    {
      kind: "stats",
      figures: [
        {
          label: "Known contents value",
          value: valuation
            ? knownStockValue(
                valuation.totalValuation,
                valuation.totalItemCount,
                valuation.total,
              )
            : null,
          format: "money",
        },
      ],
    },
    {
      kind: "note",
      text: `${countLabel(totalItems, "item")}${children.length > 0 ? ` across ${children.length} ${locationChildGroupLabel(children.map((child) => child.type)).toLowerCase()}` : ""}`,
    },
    ...(pricingNote ? [{ kind: "note" as const, text: pricingNote }] : []),
    ...(valuation?.total.priced
      ? [
          {
            kind: "note" as const,
            text: "Values use product price and unit mappings. A manually entered valuation price can record replacement cost. The expense-derived unit price reflects acquisition costs.",
          },
        ]
      : []),
    ...(breakdown.length > 0
      ? [
          {
            kind: "table" as const,
            title: "Direct items by brandName",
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
}
