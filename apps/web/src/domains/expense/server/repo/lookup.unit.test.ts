import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vite-plus/test";

import type { Database } from "~/server/db";

import { expenseScaffold } from "./lookup";

const dialect = new PgDialect();

async function compileWhereSql(filters: Record<string, unknown>) {
  const where = await expenseScaffold.prepareWhere({} as Database, filters);
  if (!where) throw new Error("Expected compiled WHERE SQL");
  return dialect.sqlToQuery(where).sql;
}

describe("expenseScaffold allocationShares dimension pruning", () => {
  it("omits spending and product category allocation joins when filtering only by project", async () => {
    const query = await compileWhereSql({
      projectPresenceFilter: "has",
    });

    expect(query).not.toContain("principal_categories");
    expect(query).not.toContain('LEFT JOIN "ProductCategory"');
    expect(query).not.toContain('LEFT JOIN "SpendingCategory"');
  });

  it("includes principal_categories when filtering by spendingCategory", async () => {
    const query = await compileWhereSql({
      spendingCategoryPresenceFilter: "has",
    });

    expect(query).toContain("principal_categories");
  });

  it("includes ProductCategory joins when filtering by productCategory", async () => {
    const query = await compileWhereSql({
      productCategoryPresenceFilter: "has",
    });

    expect(query).toContain(
      'LEFT JOIN "ProductCategory" live_product_category',
    );
    expect(query).toContain('LEFT JOIN "ProductCategory" pc');
  });
});
