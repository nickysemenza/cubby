import { withMessageIntakeProvenance } from "~/domains/message-intake/server/repo/operator-provenance";
import { purchaseFinance } from "~/domains/purchase/server/repo/report-dependencies";
import { purchaseFinancialSettlementReport } from "~/domains/purchase/server/repo/report-purchase-financial-settlement";
import { purchaseOperatorReport } from "~/domains/purchase/server/repo/report-purchase-operator";
import { purchaseProjectAllocationReport } from "~/domains/purchase/server/repo/report-purchase-project-allocation";
import {
  bankAgreesWithPaperwork,
  purchaseReconciliationReport,
} from "~/domains/purchase/server/repo/report-purchase-reconciliation";
import { heldPageNote } from "~/domains/retailer-capture/server/repo/held-page-note";
import { listRuns } from "~/domains/run/server/repo/run-target";
import {
  reportBuilder,
  reportDependency,
} from "~/server/generic/entity-report/repo/dependency";
import {
  purchaseId,
  reportMember,
  RUNS_NEED_A_PERSON,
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
    if (!party) return RUNS_NEED_A_PERSON;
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
  "purchase.reconciliation": reportDependency(async (execution) => {
    const { db, viewer } = execution.request;
    const id = await execution.read(purchaseId);
    const { reconciliation, settlement } =
      await execution.read(purchaseFinance);
    const isPaid = settlement!.financialReconciliation.expectedRemainder === 0;
    const text = await heldPageNote(db, (await viewer())?.id, id, isPaid);
    const blocks = purchaseReconciliationReport(
      reconciliation!,
      settlement!.financialReconciliation.delta,
    );
    if (text) blocks.unshift({ kind: "note", text });
    return { blocks };
  }),
  "purchase.project-allocation": reportDependency(async (execution) => ({
    blocks: await purchaseProjectAllocationReport(
      execution.request.db,
      (await execution.read(purchaseFinance)).allocation!,
    ),
  })),
  "purchase.financial-settlement": reportDependency(async (execution) => {
    const { reconciliation, settlement } =
      await execution.read(purchaseFinance);
    return {
      blocks: await purchaseFinancialSettlementReport(
        execution.request.db,
        await execution.read(purchaseId),
        settlement!,
        // Only a reconciliation in this same request can have said the gap already.
        reconciliation !== undefined &&
          bankAgreesWithPaperwork(
            reconciliation,
            settlement!.financialReconciliation.delta,
          ),
      ),
    };
  }),
};
