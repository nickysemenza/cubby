import { expenseEconomicRoleSchema } from "@cubby/schemas/expense-fields";
import { expenseLineBasisSchema } from "@cubby/schemas/expense-line-kind";
import { sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { sqlEnumConstant } from "~/server/db/sql-enum";

import { acceptedOrderLinesForObservationsSql } from "./accepted-order-read";

type Booking = {
  live: number;
  itemIndices: Set<number>;
  gone: number;
  liveCostMinor: bigint;
  purchaseId: string | null;
};

/**
 * How much of what this capture booked is still live on its Purchase, and
 * what those live lines sum to. A deleted Purchase does not count: a reimport
 * may have replaced it.
 */
export async function bookedLinesByObservation(
  tx: Database,
  observationIds: readonly string[],
) {
  const result = new Map<string, Booking>();
  if (!observationIds.length) return result;
  const { rows } = await repositoryQueries(tx).execute<{
    observationId: string;
    live: number;
    itemIndices: number[] | null;
    gone: number;
    liveCostMinor: string;
    purchaseId: string | null;
  }>(sql`
    SELECT line."sourceOrderId" AS "observationId", count(expense.id)::int AS live,
      array_agg(DISTINCT line."lineIndex") FILTER (
        WHERE expense."lineBasis" = ${sqlEnumConstant(expenseLineBasisSchema, expenseLineBasisSchema.enum.item_line)}
          AND expense."economicRole" = ${sqlEnumConstant(expenseEconomicRoleSchema, expenseEconomicRoleSchema.enum.vendor)}
          AND NOT expense.future
      ) AS "itemIndices",
      count(line."expenseId") FILTER (WHERE expense.id IS NULL)::int AS gone,
      coalesce(sum(expense."costMinor"), 0)::text AS "liveCostMinor",
      min(line."purchaseId"::text) AS "purchaseId"
    FROM ${acceptedOrderLinesForObservationsSql(sql`observation.id = ANY(${uuidArrayParam(observationIds)})`)} line
    LEFT JOIN "Expense" expense ON expense.id = line."expenseId"
      AND expense."purchaseId" = line."purchaseId" AND ${notDeleted("expense")}
    WHERE line."purchaseId" IS NOT NULL GROUP BY line."sourceOrderId"`);
  for (const row of rows)
    result.set(row.observationId, {
      live: row.live,
      itemIndices: new Set(row.itemIndices ?? []),
      gone: row.gone,
      liveCostMinor: BigInt(row.liveCostMinor),
      purchaseId: row.purchaseId,
    });
  return result;
}

function emptyBooking(): Booking {
  return {
    live: 0,
    itemIndices: new Set<number>(),
    gone: 0,
    liveCostMinor: 0n,
    purchaseId: null,
  };
}

export async function bookedLines(tx: Database, observationId: string) {
  return (
    (await bookedLinesByObservation(tx, [observationId])).get(observationId) ??
    emptyBooking()
  );
}

export function hasRequiredItemBindings(
  candidate:
    | {
        sourceEvent?: string | null | undefined;
        lines?: readonly { lineKind: string }[];
      }
    | undefined,
  booking: Booking | undefined,
) {
  if ((candidate?.sourceEvent ?? "confirmation") !== "confirmation")
    return true;
  return (
    candidate?.lines?.every(
      ({ lineKind }, index) =>
        (lineKind !== "principal" && lineKind !== "unclassified") ||
        Boolean(booking && !booking.gone && booking.itemIndices.has(index)),
    ) ?? true
  );
}
