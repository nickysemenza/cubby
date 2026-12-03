import {
  type expenseShortcode,
  parseEntityId,
} from "@cubby/schemas/identifiers";
import { expenseChargeContextPurchaseOut } from "@cubby/schemas/project";
import type { z } from "zod";

import type { Database } from "~/server/db";
import { readExpenseById } from "~/server/domains/expense/repo/crud";
import {
  getPurchaseExpenses,
  purchaseScaffold,
} from "~/server/domains/purchase/repo/purchase";
import { publicFieldEnvelopeRows } from "~/server/generic/derived/repo/public-read";
import {
  resolveLiveShortcode,
  resolveOrThrow,
} from "~/server/generic/shortcode/repo/shortcode-resolver";

type ChargeContextInput = z.output<typeof expenseShortcode>;

export async function expenseChargeContextWorkflow(
  db: Database,
  input: ChargeContextInput,
) {
  const expenseId = await resolveOrThrow(db, "expense", input);
  const expense = await readExpenseById(db, expenseId);
  if (!expense.purchaseId) return null;
  const rawPurchaseId = await resolveLiveShortcode(
    db,
    expense.purchaseId,
    "purchase",
  );
  if (rawPurchaseId === null) return null;
  const purchaseId = parseEntityId("purchase", rawPurchaseId);
  const [purchase, lines] = await Promise.all([
    (async () => {
      const read = await purchaseScaffold.getByIds(
        db,
        [purchaseId],
        ["orderId", "displayLabel", "date", "vendorId", "vendorName"],
      );
      const row = read.data[0];
      if (!row) return null;
      const [result] = await publicFieldEnvelopeRows({
        db,
        entity: "purchase",
        schema: expenseChargeContextPurchaseOut,
        rows: [row],
        contexts: read.fieldReads,
      });
      if (!result)
        throw new Error("Charge context Purchase read produced no row");
      return result;
    })(),
    getPurchaseExpenses(db, purchaseId),
  ]);
  return purchase
    ? {
        purchase,
        siblings: lines.filter((row) => row.id !== input),
      }
    : null;
}
