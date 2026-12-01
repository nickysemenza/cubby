import type {
  EmailId,
  FinancialTransactionId,
} from "@cubby/schemas/identifiers";

import type { Database } from "~/server/db/database";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { readEmailAcceptedSourceOrders } from "~/server/domains/email/repo/email-purchase-associations";

import { orderEvidence } from "./order-evidence";
import { orderProofDependencies } from "./payment-match";

/** Only retained order and bank evidence establish a destination. */
export async function provenEmailSettlement(
  db: Database,
  emailId: EmailId,
  postingId: FinancialTransactionId,
) {
  const orders = (await readEmailAcceptedSourceOrders(db, emailId)).filter(
    (row) => !row.purchaseDeleted,
  );
  const needs = await orderProofDependencies(
    repositoryQueries(db),
    orders.map((row) => ({
      fact: { kind: orderEvidence.kind, id: row.sourceOrderId },
      to: postingId,
    })),
  );
  const proven = orders.filter(
    (row) => needs.get(row.sourceOrderId)?.length === 0,
  );
  return proven.length === 1 ? proven[0] : undefined;
}
