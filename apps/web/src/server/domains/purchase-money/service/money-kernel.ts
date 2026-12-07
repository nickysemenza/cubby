import { createBankEvent } from "~/server/domains/financial-transaction/repo/bank-event";
import { manualTransactionEvidence } from "~/server/domains/financial-transaction/repo/manual-evidence";
import { statementAsks } from "~/server/domains/financial-transaction/service/statement-asks";
import { bankPaymentNotices } from "~/server/domains/purchase-money/repo/payment-notice";
import { createPurchaseEvent } from "~/server/domains/purchase-money/repo/purchase-event";
import { defineModule } from "~/server/kernel/declare";

import { purchaseAsks } from "./purchase-asks";

/**
 * The money lane: the bank ledger's `bankEvent` composed with Purchase money's
 * mail payment notices, and Purchase money's `purchaseEvent` (the `order:`,
 * `payment:` and charge reconcilers). The module keeps its registry name.
 */
export const moneyKernelModule = defineModule({
  name: "financialTransaction",
  entities: ["financialTransaction", "purchase", "expense"],
  evidence: [manualTransactionEvidence],
  reconcilers: [
    createBankEvent(statementAsks, bankPaymentNotices),
    createPurchaseEvent(purchaseAsks),
  ],
  machinery: [
    {
      entity: "financialTransaction",
      owning: "bankEvent",
      scopes: ["purchaseEvent"],
      fields: false,
      quality: false,
    },
    {
      entity: "purchase",
      owning: "purchaseEvent",
      fields: false,
      quality: false,
    },
    {
      entity: "expense",
      owning: "purchaseEvent",
      fields: false,
      quality: false,
    },
  ],
});
