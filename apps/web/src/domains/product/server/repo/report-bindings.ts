import { and, count, eq } from "drizzle-orm";

import { foodEditUndoOperatorBlocks } from "~/domains/nutrition/server/repo/food-edit-undo-engine";
import { kitValueReport } from "~/domains/product/server/repo/kit-value";
import {
  buildProductOwnershipReport,
  loadProductOwnershipReportData,
} from "~/domains/product/server/repo/ownership-evidence";
import { productPricesReport } from "~/domains/product/server/repo/product-prices-report";
import { productOperatorReport } from "~/domains/product/server/repo/report-product-operator";
import { loadProductStockFacts } from "~/domains/product/server/repo/stock-facts";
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
  productSellersEntityReport,
  productStockSummaryEntityReport,
} from "~/server/generic/entity-report/repo/summary";

export const reportBindings = {
  "product.sellers": reportDependency(async (execution) =>
    productSellersEntityReport(
      execution.request.db,
      await execution.read(productId),
    ),
  ),
  "product.stock-summary": reportDependency(async (execution) =>
    productStockSummaryEntityReport(
      execution.request.db,
      execution.request.id,
      await execution.read(productId),
    ),
  ),
  "product.ownership": reportDependency(async (execution) => {
    const id = await execution.read(productId);
    const { db } = execution.request;
    const [factsMap, data] = await Promise.all([
      loadProductStockFacts(db, [id]),
      loadProductOwnershipReportData(db, id),
    ]);
    const facts = factsMap.get(id);
    if (!facts) return { blocks: [] };
    return buildProductOwnershipReport({
      code: execution.request.id,
      evidence: facts.ownershipEvidence,
      ownPhotos: data.ownPhotos,
      inventoryEntryCount: facts.stockEvidence.inventoryAmounts.length,
      onHandUnits: facts.onHandUnits,
      purchases: data.purchases,
      totalPurchases: data.totalPurchases,
    });
  }),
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
