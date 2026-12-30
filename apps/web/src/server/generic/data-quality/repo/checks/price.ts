import { sql } from "drizzle-orm";

import { hasTextSql } from "~/server/db/computed/text-whitespace";
import { price } from "~/server/db/schema";
import { qualityRecords } from "~/server/generic/data-quality/repo/builders";
import { defineStoredEntityChecks } from "~/server/generic/data-quality/repo/stored-registry";

const loadPriceQualityRecords = qualityRecords("price", price, {
  hasSource: sql<boolean>`(${price.sourceUrl} IS NOT NULL OR ${hasTextSql(sql`${price.note}`)})`,
});

/** Bump when the rules or their declared scoring metadata change. */
const PRICE_QUALITY_RULES_VERSION = 1;

export const priceChecks = defineStoredEntityChecks({
  entity: "price",
  table: price,
  rulesVersion: PRICE_QUALITY_RULES_VERSION,
  load: loadPriceQualityRecords,
  facts: { hasSource: "has a link or note" },
  checks: { price_source: { pass: { hasSource: true } } },
});
