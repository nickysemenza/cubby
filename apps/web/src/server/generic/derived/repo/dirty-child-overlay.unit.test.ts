import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vite-plus/test";

import {
  narrowDirtyChildOverlaySql,
  snapshotDirtyOverlaySql,
} from "~/server/generic/derived/repo/dirty-child-overlay";

const dialect = new PgDialect();

describe("dirty-child-overlay helpers", () => {
  it("renders bounded narrow-dirty CTEs and direct+child dirty predicate", () => {
    const childSql = narrowDirtyChildOverlaySql({
      computes: ["table:Product", "product.conversionCoverage"],
      resolvedIdsSql: sql`SELECT d."entityId" AS id FROM narrow_dirty d`,
    });
    const rendered = dialect.sqlToQuery(
      snapshotDirtyOverlaySql({
        entityIdSql: sql`i.id`,
        directComputes: ["table:Ingredient", "ingredient.readSnapshot"],
        childOverlaySql: childSql,
      }),
    );

    expect(rendered.sql).toContain(
      "WHERE d.compute IN ('table:Ingredient', 'ingredient.readSnapshot')",
    );
    expect(rendered.sql).toContain(
      "FROM (VALUES ('table:Product'), ('product.conversionCoverage')) AS c(compute)",
    );
    expect(rendered.sql).toContain("LIMIT 251");
    expect(rendered.sql).toContain("HAVING count(*) <= 250");
    expect(rendered.sql).toContain(
      "WHERE (SELECT count(*) <= 250 FROM resolved_ids)",
    );
  });

  it("rejects unexpected characters in compute names", () => {
    expect(() =>
      narrowDirtyChildOverlaySql({
        computes: ['table:Product\'; DROP TABLE "Product"; --'],
        resolvedIdsSql: sql`SELECT NULL::uuid AS id`,
      }),
    ).toThrow(/Invalid derived compute name/);
  });
});
