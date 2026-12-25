import { withMessageIntakeProvenance } from "~/domains/message-intake/server/repo/operator-provenance";
import { purchaseFinance } from "~/domains/purchase/server/repo/report-dependencies";
import { purchaseFinancialSettlementReport } from "~/domains/purchase/server/repo/report-purchase-financial-settlement";
import { purchaseOperatorReport } from "~/domains/purchase/server/repo/report-purchase-operator";
import { purchaseProjectAllocationReport } from "~/domains/purchase/server/repo/report-purchase-project-allocation";
import { purchaseReconciliationReport } from "~/domains/purchase/server/repo/report-purchase-reconciliation";
import { listRuns } from "~/domains/run/server/repo/run-target";
import {
  reportBuilder,
  reportDependency,
} from "~/server/generic/entity-report/repo/dependency";
import {
  purchaseId,
  reportMember,
} from "~/server/generic/entity-report/repo/record-dependencies";
import { recordRunsReport } from "~/server/generic/entity-report/repo/records";

export const reportBindings = {
  "purchase.operator": reportBuilder(async (db, code) =>
    withMessageIntakeProvenance(
      db,
      { entity: "purchase", id: code },
      await purchaseOperatorReport(db, code),
    ),
  ),
  "purchase.runs": reportDependency(async (execution) => {
    const party = await execution.read(reportMember);
    const { db } = execution.request;
    const id = await execution.read(purchaseId);
    return {
      blocks: await recordRunsReport(
        db,
        { entity: "purchase", id },
        await listRuns(db, party.id, id),
      ),
    };
  }),
  "purchase.reconciliation": reportDependency(async (execution) => ({
    blocks: purchaseReconciliationReport(
      (await execution.read(purchaseFinance)).reconciliation!,
    ),
  })),
  "purchase.project-allocation": reportDependency(async (execution) => ({
    blocks: await purchaseProjectAllocationReport(
      execution.request.db,
      (await execution.read(purchaseFinance)).allocation!,
    ),
  })),
  "purchase.financial-settlement": reportDependency(async (execution) => ({
    blocks: await purchaseFinancialSettlementReport(
      execution.request.db,
      (await execution.read(purchaseFinance)).settlement!,
      await execution.read(purchaseId),
      (await execution.request.viewer())?.id,
    ),
  })),
};
