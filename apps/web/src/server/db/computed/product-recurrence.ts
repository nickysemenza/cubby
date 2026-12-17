import { type SQL, sql } from "drizzle-orm";

import { expenseAcquisitionSql } from "~/server/db/computed/expense-aggregate-sql";
import { notDeleted, actualExpenseSql } from "~/server/db/helpers/predicates";
export const isRecurringProduct = (
  id: SQL,
  visible?: {
    includes: (id: SQL) => SQL;
    expense: (id: SQL, code: SQL) => SQL;
  },
) => sql<boolean>`coalesce((
  SELECT count(DISTINCT dq_acq_src.source_id) > 1
  FROM (
    SELECT coalesce(dq_rec."purchaseId", dq_rec."id") AS source_id
    FROM "Expense" dq_rec
    WHERE dq_rec."productId" = ${id}
      AND ${notDeleted("dq_rec")} ${visible ? sql`AND ${visible.expense(sql`dq_rec."purchaseId"`, sql`dq_rec."bookingTransactionCode"`)}` : sql``}
      AND ${sql.raw(actualExpenseSql("dq_rec"))}
      AND ${sql.raw(expenseAcquisitionSql("dq_rec"))}
    UNION
    SELECT dq_rpp."fromEntityId" AS source_id
    FROM "EntityLink" dq_rpp
    JOIN "Purchase" dq_rp ON dq_rp."id" = dq_rpp."fromEntityId" AND ${notDeleted("dq_rp")}
    WHERE dq_rpp."toEntityId" = ${id}
      AND ${notDeleted("dq_rpp")} ${visible ? sql`AND ${visible.includes(sql`dq_rpp."fromEntityId"`)}` : sql``}
      AND dq_rpp."kind" = 'purchaseProduct'
      AND dq_rpp."acquisitionConfirmed" = true
  ) dq_acq_src
), false)`;
