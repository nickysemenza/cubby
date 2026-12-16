import { overdueProjectWorkSource } from "~/domains/project/server/repo/work-sources";
import { shipmentCarrierWorkSource } from "~/domains/shipment/server/repo/work-sources";
import { overdueTaskWorkSource } from "~/domains/task/server/repo/work-sources";
import { emailWorkSources } from "~/server/domains/email/repo/work-sources";
import { plannedExpenseWorkSource } from "~/server/domains/expense/repo/work-sources";
import { moneyProblemWorkSources } from "~/server/domains/financial-transaction/repo/work-sources";
import { transferWorkSource } from "~/server/domains/financial-transaction/repo/work-transfer";
import { plantingStartWorkSource } from "~/server/domains/garden/repo/work-sources";
import { inventoryLocationWorkSource } from "~/server/domains/inventory/repo/work-sources";
import { productWorkSources } from "~/server/domains/product/repo/work-sources";
import { reportedWorkSources } from "~/server/domains/purchase-import/repo/work-sources";
import { plannedPurchaseWorkDeferral } from "~/server/domains/purchase/repo/work-deferral";
import { purchaseMissingItemsWorkSource } from "~/server/domains/purchase/repo/work-sources";
import { recipeTotalsWorkSource } from "~/server/domains/recipe/repo/work-sources";
import { runWorkSources } from "~/server/domains/run/repo/work-sources";
import { transactionImportWorkSources } from "~/server/domains/transaction-import/repo/work-sources";
import { vendorWorkSources } from "~/server/domains/vendor/repo/work-sources";
import { diagnosticWorkSources } from "~/server/domains/work/service/work-diagnostics";
import type { WorkQueueComposition } from "~/server/generic/work-queue/repo/work-queue";

export const workQueueComposition = async (): Promise<WorkQueueComposition> => {
  const diagnostics = diagnosticWorkSources();
  return {
    sources: [
      ...productWorkSources(),
      ...vendorWorkSources(),
      ...moneyProblemWorkSources(),
      ...emailWorkSources,
      ...runWorkSources,
      ...reportedWorkSources,
      ...transactionImportWorkSources,
      transferWorkSource,
      purchaseMissingItemsWorkSource,
      shipmentCarrierWorkSource,
      recipeTotalsWorkSource,
      overdueTaskWorkSource,
      overdueProjectWorkSource,
      plantingStartWorkSource,
      inventoryLocationWorkSource,
      plannedExpenseWorkSource,
      ...diagnostics.sources,
    ],
    deferrals: [plannedPurchaseWorkDeferral()],
    incompleteDiagnosticSources: diagnostics.incompleteDiagnosticSources,
  };
};
