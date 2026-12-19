import {
  parseShortcodeFor,
  type EmailId,
  type FinancialTransactionId,
} from "@cubby/schemas/identifiers";

import { readEmailAcceptedSourceOrders } from "~/domains/email/server/repo/email-purchase-associations";
import type { Database } from "~/server/db/database";
import { repositoryQueries } from "~/server/db/repository-access.boundary";

import { orderProofDependencies } from "./payment-match";

/** Only retained order and bank evidence establish a destination. */
export async function provenEmailSettlement(
  db: Database,
  emailId: EmailId,
  postingId: FinancialTransactionId,
  phase: "admission" | "publication" = "admission",
) {
  const orders = (await readEmailAcceptedSourceOrders(db, emailId)).flatMap(
    (row) =>
      !row.purchaseDeleted && row.purchaseId
        ? [
            {
              ...row,
              purchaseId: parseShortcodeFor("purchase", row.purchaseId),
            },
          ]
        : [],
  );
  if (new Set(orders.map((row) => row.sourceOrderId)).size !== orders.length)
    return undefined;
  const needs = await orderProofDependencies(
    repositoryQueries(db),
    orders.map(({ sourceOrderId, purchaseId }) => ({
      sourceOrderId,
      purchaseId,
      postingId,
    })),
    phase,
  );
  const proven = orders.filter(
    (row) => needs.get(row.sourceOrderId)?.length === 0,
  );
  return proven.length === 1 ? proven[0] : undefined;
}
