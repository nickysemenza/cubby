import { shipmentPurpose } from "@cubby/schemas/shipment-fields";
import { sql } from "drizzle-orm";

import { expensePackCount } from "~/server/db/computed/expense-aggregate-sql";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import {
  repositoryQueries,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";

/** Product-only memberships carry no Expense claim. Compare only live parcels
 * in the same direction, so a return never consumes the inbound allowance.
 * Membership proves at least one unit. Exit expenses use negative quantities.
 * An expense with unknown pack count supplies no quantity cap. */
export async function parcelItemProblems(
  db: RepositoryQueryInput,
  ids: readonly string[],
) {
  const problems = new Map<string, string>();
  if (!ids.length) return problems;
  const rows = await repositoryQueries(db).execute<{
    id: string;
    invalid: boolean;
  }>(sql`
    WITH targets AS (
      SELECT s.id, s.purpose, s."purchaseId", i."productId", i."expenseId"
      FROM "Shipment" s JOIN "ShipmentItem" i ON i."shipmentId" = s.id
      WHERE s.id = ANY(${uuidArrayParam(ids)}) AND ${notDeleted("s")}
        AND i."expenseId" IS NOT NULL
    ), totals AS (
      SELECT i."expenseId", i."productId", s."purchaseId", s.purpose, sum(coalesce(i.quantity, 1)) AS units
      FROM "ShipmentItem" i JOIN "Shipment" s ON s.id = i."shipmentId" AND ${notDeleted("s")}
      WHERE i."expenseId" IN (SELECT "expenseId" FROM targets)
      GROUP BY i."expenseId", i."productId", s."purchaseId", s.purpose
    )
    SELECT t.id, bool_or(e.id IS NULL) AS invalid FROM targets t
    LEFT JOIN "Expense" e ON e.id = t."expenseId" AND e."purchaseId" = t."purchaseId"
      AND e."productId" = t."productId" AND ${notDeleted("e")}
    LEFT JOIN totals n ON n."expenseId" = e.id AND n."purchaseId" = e."purchaseId"
      AND n."productId" = e."productId" AND n.purpose = t.purpose
    WHERE e.id IS NULL OR n.units > CASE WHEN t.purpose IN (${shipmentPurpose.enum.return}, ${shipmentPurpose.enum.outgoing})
      THEN abs(${expensePackCount("e")}) ELSE ${expensePackCount("e")} END
    GROUP BY t.id`);
  for (const row of rows.rows)
    problems.set(
      row.id,
      row.invalid
        ? "Parcel item does not match a live expense on this purchase"
        : "Parcel quantities exceed the linked purchase line",
    );
  return problems;
}
