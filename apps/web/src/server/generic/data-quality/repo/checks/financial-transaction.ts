import { sql } from "drizzle-orm";

import { outer, quotedTable, related } from "~/server/db/helpers/related";
import {
  financialTransaction,
  financialTransactionAllocation,
} from "~/server/db/schema";
import { loadFinancialTransactionQualityCheckHooks } from "~/server/entity-kernel/plugins";
import {
  hasOpenNeedsYouQuestionSql,
  qualityRecords,
} from "~/server/generic/data-quality/repo/builders";
import { filled, not, present } from "~/server/generic/data-quality/repo/rules";
import { defineStoredEntityChecks } from "~/server/generic/data-quality/repo/stored-registry";

const loadFinancialTransactionQualityRecords = qualityRecords(
  "financialTransaction",
  financialTransaction,
  async () => {
    const {
      allocationIntegrityDefectSql,
      financialTransactionBookingSql,
      financialTransactionCoverageAxisSql,
      financialTransactionItemizationExpectationSql,
      financialTransactionRequiresBookingSql,
    } = await loadFinancialTransactionQualityCheckHooks();
    return {
      status: financialTransaction.status,
      kind: financialTransaction.kind,
      merchant: financialTransaction.merchant,
      postedDate: financialTransaction.postedDate,
      transactionDate: financialTransaction.transactionDate,
      hasOpenNeedsYou: hasOpenNeedsYouQuestionSql(
        "financialTransaction",
        outer(financialTransaction.id),
      ),
      allocationDefect: sql<boolean>`${allocationIntegrityDefectSql(quotedTable(financialTransaction))}`,
      hasAllocation: related(
        financialTransactionAllocation,
        (a) => sql`${a.transactionId} = ${outer(financialTransaction.id)}`,
      ).exists(),
      requiresBooking: sql<boolean>`${financialTransactionRequiresBookingSql("FinancialTransaction")}`,
      expectation: sql<string>`${financialTransactionItemizationExpectationSql("FinancialTransaction")}`,
      booking: sql<string>`${financialTransactionBookingSql("FinancialTransaction")}`,
      itemization: sql<string>`${financialTransactionCoverageAxisSql("FinancialTransaction", "itemization")}`,
      products: sql<string>`${financialTransactionCoverageAxisSql("FinancialTransaction", "products")}`,
    };
  },
);

/** Bump when the rules or their declared scoring metadata change. */
const FINANCIAL_TRANSACTION_QUALITY_RULES_VERSION = 4;
export const financialTransactionChecks = defineStoredEntityChecks({
  entity: "financialTransaction",
  table: financialTransaction,
  rulesVersion: FINANCIAL_TRANSACTION_QUALITY_RULES_VERSION,
  load: loadFinancialTransactionQualityRecords,
  facts: {
    allocationDefect: "has allocation defect",
    hasOpenNeedsYou: "has open question",
    requiresBooking: "has to be booked",
    expectation: "itemization expectation",
    products: "product status",
  },
  checks: {
    financial_transaction_allocation_integrity: {
      pass: { allocationDefect: false },
    },
    financial_transaction_date: {
      when: { status: not("void") },
      pass: { any: [{ postedDate: present }, { transactionDate: present }] },
    },
    financial_transaction_needs_you: { pass: { hasOpenNeedsYou: false } },
    financial_transaction_classification: {
      when: { status: not("void") },
      pass: { kind: not("other") },
    },
    financial_transaction_allocation: {
      when: { requiresBooking: true },
      pass: { hasAllocation: true },
    },
    financial_transaction_merchant: {
      when: { requiresBooking: true },
      pass: { merchant: filled },
    },
    financial_transaction_itemization_expectation: {
      when: { requiresBooking: true },
      pass: { expectation: not("unknown") },
    },
    financial_transaction_booking: {
      when: { requiresBooking: true },
      pass: { booking: not("missing", "partial") },
    },
    financial_transaction_itemization: {
      when: { requiresBooking: true, expectation: "required" },
      pass: { itemization: not("missing", "partial") },
    },
    financial_transaction_products: {
      when: {
        requiresBooking: true,
        products: ["missing", "partial", "present"],
      },
      pass: { products: not("missing", "partial") },
    },
  },
});
