import type {
  EmailId,
  FinancialTransactionId,
} from "@cubby/schemas/identifiers";
import { sql } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { readEmailAcceptedSourceOrders } from "~/server/domains/email/repo/email-purchase-associations";
import { acceptedOrdersBoundToSql } from "~/server/domains/purchase-import/repo/accepted-order-read";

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

/** A Same answer for a bank posting uses the same retained order proof as settlement. */
export async function provenPurchasePosting(
  db: Database,
  purchaseId: string,
  postingId: string,
) {
  const q = repositoryQueries(db);
  const accepted = await q.execute<{ id: string }>(
    sql`SELECT a.id FROM ${acceptedOrdersBoundToSql((id) => sql`${id}=${purchaseId}::uuid`)} a`,
  );
  const proof = await orderProofDependencies(
    q,
    accepted.rows.map(({ id }) => ({
      fact: { kind: orderEvidence.kind, id },
      to: postingId,
    })),
  );
  return [...proof.values()].some((missing) => missing.length === 0);
}
