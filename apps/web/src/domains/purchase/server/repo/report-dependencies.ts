import type { PurchaseId } from "@cubby/schemas/identifiers";
import { purchasePaperwork } from "@cubby/schemas/purchase";
import { rawPurchaseOut } from "@cubby/schemas/purchase-raw-read";
import { sql } from "drizzle-orm";
import type { z } from "zod";

import { vendorExpenseAggregate } from "~/domains/financial-transaction/server/repo/financial-reconciliation";
import { purchaseScaffold } from "~/domains/purchase/server/repo/purchase";
import type { Database } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { createAppError } from "~/server/errors/app-error";
import { reportDependency } from "~/server/generic/entity-report/repo/dependency";
import { purchaseId } from "~/server/generic/entity-report/repo/record-dependencies";

const reconciliationFields = rawPurchaseOut.pick({
  id: true,
  statedTotal: true,
  expenseTotal: true,
  reconciliation: true,
  sourceCurrency: true,
  sourceStatedTotalMinor: true,
  fxStatus: true,
  fxRate: true,
});

type VendorExpenses = {
  vendorTotal: number;
  vendorChargeUsdNativeFeeTotal: number;
  vendorSourceTotalMinor: number;
};

/** The vendor-side totals the purchase's verdict was reached from. */
const loadVendorExpenses = async (
  db: Database,
  id: PurchaseId,
): Promise<VendorExpenses> => {
  const { rows } = await unwrapDb(db).execute<VendorExpenses>(
    vendorExpenseAggregate((purchaseId) => sql`${purchaseId} = ${id}`),
  );
  return rows[0]!;
};

const withPaperwork = (
  purchase: z.output<typeof reconciliationFields>,
  vendor: VendorExpenses,
) => ({
  ...purchase,
  vendorExpenseTotal: vendor.vendorTotal,
  paperwork: purchasePaperwork({
    statedTotal: purchase.statedTotal,
    expenseTotal: vendor.vendorTotal,
    chargeUsdNativeFeeTotal: vendor.vendorChargeUsdNativeFeeTotal,
    sourceCurrency: purchase.sourceCurrency,
    sourceStatedTotalMinor: purchase.sourceStatedTotalMinor,
    sourceExpenseTotalMinor: vendor.vendorSourceTotalMinor,
  }),
});

// Compute demand from the whole request, not whichever slot runs first.
export const purchaseFinance = reportDependency(async (execution) => {
  const { slots, db } = execution.request;
  const id = await execution.read(purchaseId);
  const allocation = slots.includes("purchase.project-allocation");
  const reconciliation = slots.includes("purchase.reconciliation");
  // The reconciliation says so when the bank agrees with the paperwork, so it reads both.
  const settlement =
    reconciliation || slots.includes("purchase.financial-settlement");
  const projection = [
    ...(reconciliation
      ? [
          "statedTotal",
          "expenseTotal",
          "reconciliation",
          "sourceCurrency",
          "sourceStatedTotalMinor",
          "fxStatus",
          "fxRate",
        ]
      : []),
    ...(allocation ? ["expenseTotal"] : []),
    ...(settlement ? ["financialReconciliation"] : []),
  ];
  const [{ data }, vendor] = await Promise.all([
    purchaseScaffold.getByIds(db, [id], projection),
    reconciliation ? loadVendorExpenses(db, id) : null,
  ]);
  const row = data[0];
  if (!row)
    throw createAppError("PURCHASE_NOT_FOUND", `Purchase not found: ${id}`);
  return {
    reconciliation: vendor
      ? withPaperwork(reconciliationFields.parse(row), vendor)
      : undefined,
    allocation: allocation
      ? rawPurchaseOut.pick({ id: true, expenseTotal: true }).parse(row)
      : undefined,
    settlement: settlement
      ? rawPurchaseOut
          .pick({ id: true, financialReconciliation: true })
          .parse(row)
      : undefined,
  };
});
