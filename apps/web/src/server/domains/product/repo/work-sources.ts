import { productFiltersSchema } from "@cubby/schemas/product";
import { MEMBER_RESEARCH_WAIT } from "@cubby/schemas/work-queue-policy";
import { and, getTableName, sql } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { openScopeWorkWhere } from "~/server/db/kernel-schema";
import {
  product as table,
  productConversionCoverage,
} from "~/server/db/schema";
import {
  PRODUCT_CONVERSION_EVIDENCE_WAIT,
  currentProductConversionCoverageCondition,
} from "~/server/domains/product/repo/conversion-coverage";
import { productScaffold } from "~/server/domains/product/repo/crud";
import { labelSql } from "~/server/generic/entity-graph/repo/record-label";
import {
  entityProblemSources,
  gapDeclaration,
  gapPublicationRead,
  recordScope,
  selectWorkGapCandidates,
  selectPublishedQualityWork,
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
    if (!scope.record)
      return selectPublishedQualityWork(
        db,
        "product",
        gaps,
        table,
        {
          entity: "product",
          id: sql`${table.shortcode}`,
          name: sql`"Product".name`,
          owners: sql`ARRAY[]::uuid[]`,
          shared: true,
        },
        MEMBER_RESEARCH_WAIT,
      );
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
  return {
    query: candidates()
      .from(sql`"ScopeState" state`)
      .innerJoin(
        sql`LATERAL (
        SELECT * FROM ${table} WHERE ${table.id} = CASE WHEN pg_input_is_valid(state."scopeKey", ${"uuid"})
          THEN state."scopeKey"::uuid END AND ${row ?? sql`true`} OFFSET 0
      ) "Product"`,
        sql`true`,
      ).where(sql`state."scopeKind" = 'productConversion'
        AND ${openScopeWorkWhere(sql`state.gaps`, sql`state."mergedIntoKey"`)}
        AND EXISTS (
          SELECT 1 FROM jsonb_array_elements(state.gaps) gap
          WHERE gap->>'cohort' = ${source.id} AND (gap->>'until')::timestamptz >= now()
        )`),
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

export const productWorkSources = async (): Promise<WorkSource[]> => [
  gapSource,
  ...entityProblemSources("product", {
    table,
    columns: {
      name: await labelSql("product", `"${getTableName(table)}"`),
      owners: sql`ARRAY[]::uuid[]`,
      shared: true,
    },
    published: conversionProblems,
    scaffold: productScaffold,
    parseFilters: productFiltersSchema.parse,
  }).map((source): WorkSource =>
    Object.hasOwn(conversionProblems, source.id)
      ? { ...source, executor: "external", preserveReason: true }
      : source,
  ),
];
