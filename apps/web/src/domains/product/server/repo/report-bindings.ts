import { productOperatorReport } from "~/domains/product/server/repo/report-product-operator";
import { listProductRuns } from "~/domains/run/server/repo/run-target";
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
        await listProductRuns(db, party.id, id),
        { fallbackTitle: "Product enrichment", summaryLines: 1 },
      ),
    };
  }),
  "product.operator": reportBuilder(productOperatorReport),
};
