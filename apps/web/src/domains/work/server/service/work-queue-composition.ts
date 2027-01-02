import { emailWorkSources } from "~/domains/email/server/repo/work-sources";
import { plannedExpenseWorkSource } from "~/domains/expense/server/repo/work-sources";
import { moneyProblemWorkSources } from "~/domains/financial-transaction/server/repo/work-sources";
import { transferWorkSource } from "~/domains/financial-transaction/server/repo/work-transfer";
import { plantingStartWorkSource } from "~/domains/garden/server/repo/work-sources";
import {
  inventoryLocationWorkSource,
  inventoryVerifiedWorkSource,
} from "~/domains/inventory/server/repo/work-sources";
import { productWorkSources } from "~/domains/product/server/repo/work-sources";
import { overdueProjectWorkSource } from "~/domains/project/server/repo/work-sources";
import { reportedWorkSources } from "~/domains/purchase-import/server/repo/work-sources";
import { plannedPurchaseWorkDeferral } from "~/domains/purchase/server/repo/work-deferral";
import { purchaseMissingItemsWorkSource } from "~/domains/purchase/server/repo/work-sources";
import { recipeTotalsWorkSource } from "~/domains/recipe/server/repo/work-sources";
import { runWorkSources } from "~/domains/run/server/repo/work-sources";
import {
  shipmentCarrierTrackingWorkSource,
  shipmentCarrierWorkSource,
  shipmentOrderWorkSource,
  shippedProductPhotoSource,
} from "~/domains/shipment/server/repo/work-sources";
import { overdueTaskWorkSource } from "~/domains/task/server/repo/work-sources";
import { transactionImportWorkSources } from "~/domains/transaction-import/server/repo/work-sources";
import { vendorGapWorkSource } from "~/domains/vendor/server/repo/work-sources";
import {
  scopeCatalog,
  scopePurchaseEvidence,
} from "~/domains/work/server/repo/catalog-visibility";
import { qualityWorkSources } from "~/domains/work/server/repo/quality-work";
import { diagnosticWorkSources } from "~/domains/work/server/service/work-diagnostics";
import type { WorkQueueComposition } from "~/server/generic/work-queue/repo/work-queue";

export const workQueueComposition = (): WorkQueueComposition => {
  const diagnostics = diagnosticWorkSources();
  const sources = [
    ...productWorkSources(),
    vendorGapWorkSource,
    ...moneyProblemWorkSources(),
    ...emailWorkSources,
    ...runWorkSources,
    ...reportedWorkSources,
    ...transactionImportWorkSources,
    transferWorkSource,
    purchaseMissingItemsWorkSource,
    scopePurchaseEvidence(shipmentCarrierWorkSource),
    shipmentCarrierTrackingWorkSource,
    shipmentOrderWorkSource,
    scopePurchaseEvidence(shippedProductPhotoSource),
    recipeTotalsWorkSource,
    overdueTaskWorkSource,
    overdueProjectWorkSource,
    plantingStartWorkSource,
    inventoryLocationWorkSource,
    inventoryVerifiedWorkSource,
    plannedExpenseWorkSource,
    ...diagnostics.sources,
  ];
  return {
    sources: [...sources, ...qualityWorkSources(sources)].map(scopeCatalog),
    deferrals: [plannedPurchaseWorkDeferral()],
    incompleteDiagnosticSources: diagnostics.incompleteDiagnosticSources,
  };
};
