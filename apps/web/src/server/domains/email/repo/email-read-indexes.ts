import { sql } from "drizzle-orm";

import { columnArrayParam } from "~/server/db/helpers/array-param";
import { orderMailEvent } from "~/server/db/retained-tables";
import { defineReadIndex } from "~/server/kernel/define";

/** Matches the leading column of `OrderMailEvent_source_key`. */
export const originalEvents = defineReadIndex(orderMailEvent, {
  name: "orderMailEvent.original",
  values: (row) => [row.orderMailId],
  where: (values) =>
    sql`${orderMailEvent.orderMailId} = ANY(${columnArrayParam(values)})`,
});
