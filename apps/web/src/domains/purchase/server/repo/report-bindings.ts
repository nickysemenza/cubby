import type { FinancialReconciliationSummary } from "@cubby/schemas/financial-reconciliation";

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
import { isAuthorizationError } from "~/server/errors/app-error";
import { reportServerError } from "~/server/errors/report-error";
import {
  reportBuilder,
  reportDependency,
  type ReportExecution,
} from "~/server/generic/entity-report/repo/dependency";
import {
  purchaseId,
  reportMember,
  RUNS_NEED_A_PERSON,
} from "~/server/generic/entity-report/repo/record-dependencies";
import { recordRunsReport } from "~/server/generic/entity-report/repo/records";

/** This member's held page of the order. It only adds to the comparison, so its failure is a note. */
const heldPageText = async (
  execution: ReportExecution,
  isPaid: boolean,
): Promise<string | null> => {
  const { db, viewer } = execution.request;
  try {
    return await heldPageNote(
      db,
      (await viewer())?.id,
      await execution.read(purchaseId),
      isPaid,
    );
  } catch (error) {
    if (isAuthorizationError(error)) throw error;
    reportServerError(error, {
      operation: "purchase.reconciliation held page",
    });
    return "Couldn't check whether a page of this order is waiting for you.";
  }
};

/** The bank's difference from the expenses. Unverified money leaves it unknown. */
const bankDelta = ({
  delta,
  unverifiedPostedTotal,
}: FinancialReconciliationSummary): number | null =>
  unverifiedPostedTotal === undefined ? delta : null;

const reconciliationReport = reportDependency(async (execution) => {
  const { reconciliation, settlement } = await execution.read(purchaseFinance);
  const { financialReconciliation } = settlement!;
  const text = await heldPageText(
    execution,
    financialReconciliation.expectedRemainder === 0,
  );
  const blocks = purchaseReconciliationReport(
    reconciliation!,
    bankDelta(financialReconciliation),
  );
  if (text) blocks.unshift({ kind: "note", text });
  return { blocks };
});

/** Whether this request's own reconciliation drew the notice that gives the bank's gap. */
const gapSaidByReconciliation = reportDependency(async (execution) => {
  const { reconciliation, settlement } = await execution.read(purchaseFinance);
  if (
    reconciliation === undefined ||
    !bankAgreesWithPaperwork(
      reconciliation,
      bankDelta(settlement!.financialReconciliation),
    )
  )
    return false;
  try {
    await execution.read(reconciliationReport);
    return true;
  } catch (error) {
    if (isAuthorizationError(error)) throw error;
    // SILENT: the reconciliation slot reports its own failure; here the gap is still unsaid.
    return false;
  }
});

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
        await listRuns(db, party.id, { entity: "purchase", id }),
      ),
    };
  }),
  "purchase.reconciliation": reconciliationReport,
  "purchase.project-allocation": reportDependency(async (execution) => ({
    blocks: await purchaseProjectAllocationReport(
      execution.request.db,
      (await execution.read(purchaseFinance)).allocation!,
    ),
  })),
  "purchase.financial-settlement": reportDependency(async (execution) => {
    const { settlement } = await execution.read(purchaseFinance);
    return {
      blocks: await purchaseFinancialSettlementReport(
        execution.request.db,
        await execution.read(purchaseId),
        settlement!,
        await execution.read(gapSaidByReconciliation),
      ),
    };
  }),
};
