import {
  emailFinancialAssociationsForEmailSql,
  emailFinancialAssociationsForTargetSql,
} from "~/domains/email/server/repo/email-decision-sql";
import {
  purchaseAssociatedEmailsForPurchasesSql,
  purchaseAssociatedEmailsSql,
  emailPurchaseAssociationsSql,
} from "~/domains/email/server/repo/email-sql";
import { expenseProjectMembershipSql } from "~/domains/expense/server/repo/expense-derived-read";
import {
  effectiveExpenseProjectSql,
  principalExpenseInheritanceSql,
} from "~/domains/expense/server/repo/expense-inheritance";
import { purchaseRowSql } from "~/domains/financial-transaction/server/repo/settlement-conflicts";
import { latestImageExecutionReceipt } from "~/domains/image-processing/server/repo/execution-receipts";
import { inventoryAcquisitionPurchaseIdSql } from "~/domains/inventory/server/repo/ownership";
import {
  purchasePurchaserSetSql,
  purchasePurchasersSql,
} from "~/domains/purchase/server/repo/purchase-purchaser";
import {
  sourceObservationFactsForRecords,
  sourceObservationPopulationFacts,
} from "~/domains/transaction-import/server/repo/source-observation-state";

export const relationshipQuerySql = {
  emailFinancialAssociationsForEmailSql,
  emailFinancialAssociationsForTargetSql,
  purchaseAssociatedEmailsForPurchasesSql,
  purchaseAssociatedEmailsSql,
  emailPurchaseAssociationsSql,
  purchaseRowSql,
  latestImageExecutionReceipt,
  inventoryAcquisitionPurchaseIdSql,
  purchasePurchaserSetSql,
  purchasePurchasersSql,
  sourceObservationFactsForRecords,
  sourceObservationPopulationFacts,
} as const;

export const expenseTraversalSql = {
  expenseProjectMembershipSql,
  effectiveExpenseProjectSql,
  principalExpenseInheritanceSql,
} as const;
