import { sql, type SQL } from "drizzle-orm";
import type { z } from "zod";

/** Schema-owned literals also work in DDL and repeated SELECT/GROUP BY expressions. */
export function sqlEnumConstant<const Values extends Record<string, string>>(
  schema: z.ZodEnum<Values>,
  value: Values[keyof Values],
): SQL {
  return sql.raw("'" + schema.parse(value).replaceAll("'", "''") + "'");
}

/** Join schema-validated SQL enum literals for DDL `IN (...)` checks. */
export function sqlEnumList<const Values extends Record<string, string>>(
  schema: z.ZodEnum<Values>,
  values: readonly Values[keyof Values][] = schema.options,
  separator = ", ",
): SQL {
  return sql.join(
    values.map((value) => sqlEnumConstant(schema, value)),
    sql.raw(separator),
  );
}
