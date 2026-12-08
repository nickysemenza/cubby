import { type SQL, sql } from "drizzle-orm";

import { effectiveFieldInSql } from "~/server/db/computed/effective-field";

/** True when a category's effective commodity decision (`resolution.inherit`)
 * is true: its own decision, else the nearest live ancestor's. False for no
 * category or no decision. The taxonomy resolves once per query (the set
 * form), not per row. */
export const commodityCategorySql = (categoryIdExpr: SQL): SQL<boolean> => {
  const matches = effectiveFieldInSql(
    "productCategory",
    "commodity",
    categoryIdExpr,
    sql.raw("true"),
  );
  if (matches === null)
    throw new Error(
      "productCategory.commodity no longer inherits by hierarchy",
    );
  return matches;
};
