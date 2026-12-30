import { productFiltersSchema } from "@cubby/schemas/product";
import { MEMBER_RESEARCH_WAIT } from "@cubby/schemas/work-queue-policy";
import { and, eq, gte, sql } from "drizzle-orm";

import {
  PRODUCT_CONVERSION_EVIDENCE_WAIT,
  currentProductConversionCoverageCondition,
} from "~/domains/product/server/repo/conversion-coverage";
import { productScaffold } from "~/domains/product/server/repo/list-scaffold";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  product as table,
  productConversionCoverage,
} from "~/server/db/schema";
import {
  entityProblemSources,
  gapDeclaration,
  gapPublicationRead,
  recordScope,
  selectWorkGapCandidates,
} from "~/server/generic/work-queue/repo/work-declarations";
import {
  selectWorkCandidates,
  type WorkScope,
  type WorkSource,
} from "~/server/generic/work-queue/repo/work-source";

const gaps = gapDeclaration("product", "external");
const gapSource: WorkSource = {
  ...gaps,
  preserveReason: true,
  candidates: async (db, scope) => {
    const readGap = gapPublicationRead({ scope, entity: "product" });
    if (!readGap) return null;
    const where = await productScaffold.prepareWhere(
      db,
      productFiltersSchema.parse(readGap.filters),
      [],
    );
    return selectWorkGapCandidates(db, gaps, {
      table,
      readGap,
      reason: MEMBER_RESEARCH_WAIT,
      where: and(where, recordScope(scope, sql`${table.shortcode}`)),
      columns: {
        entity: "product",
        id: sql`${table.shortcode}`,
        name: sql`"Product".name`,
        owners: sql`ARRAY[]::uuid[]`,
        shared: true,
      },
    });
  },
};
const conversionWork = async (
  source: WorkSource,
  db: Database,
  scope: WorkScope,
) => {
  const ingredient =
    source.id === "ingredientsWithPartialCoverage"
      ? sql`EXISTS (SELECT 1 FROM "Ingredient" i WHERE i.id = "Product"."ingredientId" AND ${notDeleted("i")})`
      : undefined;
  const row = and(
    notDeleted(table),
    ingredient,
    recordScope(scope, sql`${table.shortcode}`),
  );
  const candidates = () =>
    selectWorkCandidates(db, source, {
      entity: "product",
      id: sql`${table.shortcode}`,
      name: sql`${table.name}`,
      owners: sql`ARRAY[]::uuid[]`,
      shared: true,
      executor: "external",
      reason: PRODUCT_CONVERSION_EVIDENCE_WAIT,
      reasonKeys: [source.id],
    });
  const current = currentProductConversionCoverageCondition();
  const gap =
    source.id === "ingredientsWithPartialCoverage"
      ? eq(productConversionCoverage.coverageTier, "partial")
      : gte(productConversionCoverage.islandCount, 2);
  return {
    query: candidates()
      .from(table)
      .innerJoin(
        productConversionCoverage,
        eq(productConversionCoverage.productId, table.id),
      )
      .where(and(row, current, gap)),
    missingInputs: candidates()
      .from(table)
      .where(
        and(
          row,
          sql`NOT EXISTS (
      SELECT 1 FROM ${productConversionCoverage}
      WHERE ${productConversionCoverage.productId} = ${table.id}
        AND ${currentProductConversionCoverageCondition() ?? sql`false`}
    )`,
        ),
      ),
  };
};

const conversionProblems = {
  ingredientsWithPartialCoverage: conversionWork,
  productsWithIslandedMappings: conversionWork,
};

export const productWorkSources = (): WorkSource[] => [
  gapSource,
  ...entityProblemSources("product", conversionProblems).map(
    (source): WorkSource => ({
      ...source,
      executor: "external",
      preserveReason: true,
    }),
  ),
];
