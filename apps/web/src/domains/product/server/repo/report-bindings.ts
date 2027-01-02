import { and, count, eq } from "drizzle-orm";

import { foodEditUndoOperatorBlocks } from "~/domains/nutrition/server/repo/food-edit-undo-engine";
import { kitValueReport } from "~/domains/product/server/repo/kit-value";
import { productPricesReport } from "~/domains/product/server/repo/product-prices-report";
import { productOperatorReport } from "~/domains/product/server/repo/report-product-operator";
import { listRuns } from "~/domains/run/server/repo/run-target";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { product, productFit, productUse } from "~/server/db/schema";
import {
  identityBuilder,
  reportBuilder,
  reportDependency,
} from "~/server/generic/entity-report/repo/dependency";
import {
  productId,
  reportMember,
  RUNS_NEED_A_PERSON,
} from "~/server/generic/entity-report/repo/record-dependencies";
import {
  productCookbooksReport,
  productLabelsReport,
  productRecipeAppearancesReport,
  recordRunsReport,
} from "~/server/generic/entity-report/repo/records";
import {
  productSellersReport,
  productStockSummary,
} from "~/server/generic/entity-report/repo/summary";

export const reportBindings = {
  "product.sellers": reportDependency(async (execution) => ({
    blocks: await productSellersReport(
      execution.request.db,
      await execution.read(productId),
    ),
  })),
  "product.stock-summary": reportDependency(async (execution) => ({
    blocks: await productStockSummary(
      execution.request.db,
      execution.request.id,
      await execution.read(productId),
    ),
  })),
  "product.kit-value": identityBuilder(productId, kitValueReport),
  "product.prices": identityBuilder(productId, productPricesReport),
  "product.labels": identityBuilder(productId, productLabelsReport),
  "product.cookbooks": identityBuilder(productId, productCookbooksReport),
  "product.recipe-appearances": identityBuilder(
    productId,
    productRecipeAppearancesReport,
  ),
  "product.runs": reportDependency(async (execution) => {
    const party = await execution.read(reportMember);
    if (!party) return RUNS_NEED_A_PERSON;
    const { db } = execution.request;
    const id = await execution.read(productId);
    return {
      blocks: await recordRunsReport(
        db,
        { entity: "product", id },
        await listRuns(db, party.id, { entity: "product", id }),
        { fallbackTitle: "Product enrichment", summaryLines: 1 },
      ),
    };
  }),
  "product.operator": reportBuilder(async (db, code) => {
    const dbc = getDb(db);
    const [[fits], [uses], [prodRow], report] = await Promise.all([
      dbc
        .select({ count: count() })
        .from(productFit)
        .innerJoin(product, eq(product.id, productFit.productId))
        .where(
          and(
            eq(product.shortcode, code),
            notDeleted(product),
            notDeleted(productFit),
          ),
        ),
      dbc
        .select({ count: count() })
        .from(productUse)
        .innerJoin(product, eq(product.id, productUse.productId))
        .where(
          and(
            eq(product.shortcode, code),
            notDeleted(product),
            notDeleted(productUse),
          ),
        ),
      dbc
        .select({ id: product.id })
        .from(product)
        .where(and(eq(product.shortcode, code), notDeleted(product)))
        .limit(1),
      productOperatorReport(db, code),
    ]);
    const undoBlocks = prodRow
      ? await foodEditUndoOperatorBlocks(db, "product", prodRow.id, code)
      : [];
    const wardrobeBlocks =
      fits?.count || uses?.count
        ? [
            {
              kind: "stats" as const,
              title: "Wardrobe history",
              figures: [
                {
                  label: "Current fit judgments",
                  value: fits?.count ?? 0,
                  format: "count" as const,
                },
                {
                  label: "Logged member days",
                  value: uses?.count ?? 0,
                  format: "count" as const,
                },
              ],
            },
          ]
        : [];
    return wardrobeBlocks.length > 0 || undoBlocks.length > 0
      ? {
          ...report,
          blocks: [...report.blocks, ...wardrobeBlocks, ...undoBlocks],
        }
      : report;
  }),
};
