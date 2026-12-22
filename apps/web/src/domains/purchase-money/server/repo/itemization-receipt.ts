import { decisionChannel } from "@cubby/schemas/field-provenance";
import { sql, type SQL } from "drizzle-orm";

import { decision } from "~/server/db/tables/field-provenance";

/** Where the decision log keeps the receipts of one Purchase's itemizations. */
export const FIELD = "itemization";
export const subjectOf = (purchaseId: string) =>
  `purchaseItemization:${purchaseId}`;

/** Items that still stand came from the page this command read, and it showed
 * the member's own login at this store account. */
export const provedLogin = (
  purchaseId: SQL,
  commandId: SQL,
  vendorAccountId: SQL,
) => {
  const itemization = (alias: SQL, kind: "set" | "none") =>
    sql`${alias}.channel = ${decisionChannel.enum.assignment}
      AND ${alias}.subject = ${subjectOf("")} || ${purchaseId}
      AND ${alias}.slot = ${FIELD} AND ${alias}.kind = ${kind}`;
  return sql`EXISTS (SELECT 1 FROM ${decision} booked
    WHERE ${itemization(sql`booked`, "set")}
      AND booked.value->>'commandId' = ${commandId}::text
      AND booked.value->>'provenAccountId' = ${vendorAccountId}::text
      AND NOT EXISTS (SELECT 1 FROM ${decision} undone
        WHERE ${itemization(sql`undone`, "none")}
          AND undone.value->>'receiptRef' = booked.value->>'receiptRef'))`;
};
