import { emailWorkSources } from "~/server/domains/email/repo/work-sources";
import { moneyProblemWorkSources } from "~/server/domains/financial-transaction/repo/work-sources";
import { transferWorkSource } from "~/server/domains/financial-transaction/repo/work-transfer";
import { productWorkSources } from "~/server/domains/product/repo/work-sources";
import { reportedWorkSources } from "~/server/domains/purchase-import/repo/work-sources";
import { plannedPurchaseWorkDeferral } from "~/server/domains/purchase/repo/work-deferral";
import { runWorkSources } from "~/server/domains/run/repo/work-sources";
import { transactionImportWorkSources } from "~/server/domains/transaction-import/repo/work-sources";
import { vendorWorkSources } from "~/server/domains/vendor/repo/work-sources";
import { kernelGapWorkSource } from "~/server/domains/work/repo/record-facts";
import { pendingSuggestionsWorkSource } from "~/server/domains/work/repo/work-suggestions";
import { diagnosticWorkSources } from "~/server/domains/work/service/work-diagnostics";
import type { WorkQueueComposition } from "~/server/generic/work-queue/repo/work-queue";

const scopeWorkSource = kernelGapWorkSource(
  async (memberPartyId, cause, options) => {
    const { scopeGapRecords } = await import("~/server/kernel/api");
    return scopeGapRecords(memberPartyId, cause, options);
  },
  async (db, scope) =>
    (await import("~/server/kernel/api")).listWorkCauseKeys(
      db,
      scope.memberPartyId ?? null,
    ),
);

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
      pendingSuggestionsWorkSource,
      scopeWorkSource,
      ...diagnostics.sources,
    ],
    deferrals: [plannedPurchaseWorkDeferral()],
    incompleteDiagnosticSources: diagnostics.incompleteDiagnosticSources,
  };
};
