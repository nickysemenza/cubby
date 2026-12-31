import { sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { getDb } from "~/server/db/helpers/core";
import { textArrayParam } from "~/server/db/helpers/query";

import { textArrayMatchSql } from "./name-alias-match";

describe("textArrayMatchSql LIKE wildcard escaping", () => {
  const ctx = withTestDb();

  const matches = async (
    values: readonly string[],
    query: string,
    match: "exact" | "prefix" | "exact-or-prefix" = "prefix",
  ) => {
    const { rows } = await getDb(ctx.db).execute<{ matched: boolean }>(
      sql`SELECT ${textArrayMatchSql({
        values: textArrayParam(values),
        query,
        match,
      })} AS matched`,
    );
    return rows[0]?.matched ?? false;
  };

  it("treats %, _, and \\ as literal characters in prefix queries", async () => {
    expect(await matches(["50% cotton"], "50%")).toBe(true);
    expect(await matches(["500ml bottle", "50 grams"], "50%")).toBe(false);

    expect(await matches(["a_b cable"], "a_b")).toBe(true);
    expect(await matches(["axb cable", "a1b cable"], "a_b")).toBe(false);

    expect(await matches(["foo\\bar"], "foo\\")).toBe(true);
    expect(await matches(["foo\\"], "foo\\")).toBe(true);
    expect(await matches(["foobar"], "foo\\")).toBe(false);

    expect(await matches(["anything"], "   ")).toBe(false);
    expect(await matches(["anything"], "", "exact-or-prefix")).toBe(false);
  });
});
