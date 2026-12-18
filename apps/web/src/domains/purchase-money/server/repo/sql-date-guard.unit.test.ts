import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vite-plus/test";

import { safeSqlUtcDate } from "./sql-date-guard";

describe("safeSqlUtcDate", () => {
  const dialect = new PgDialect();

  it("guards all casts behind CASE WHEN barriers and rejects year 0000", () => {
    const query = dialect.sqlToQuery(safeSqlUtcDate(sql.raw("raw_date_text")));
    // Every ::int, ::date, and ::timestamptz cast must live inside a CASE WHEN barrier.
    expect(query.sql).toContain("CASE");
    expect(query.sql).not.toMatch(/\bOR\s*\([^)]*::int/u);
    // Regex params must reject 0000 while accepting 0001..9999.
    const regexParams = query.params.filter(
      (p): p is string => typeof p === "string" && p.startsWith("^"),
    );
    expect(regexParams.length).toBeGreaterThanOrEqual(4);
    for (const pattern of regexParams) {
      const re = new RegExp(pattern);
      expect(re.test("0000-01-01")).toBe(false);
      expect(re.test("0000-02-29")).toBe(false);
      expect(re.test("not-a-date")).toBe(false);
    }
    const [nonLeap, leap, offsetTs, plainDate] = regexParams.map(
      (p) => new RegExp(p),
    );
    expect(nonLeap!.test("2026-02-30")).toBe(false);
    expect(leap!.test("2026-02-30")).toBe(false);
    expect(nonLeap!.test("2026-09-01")).toBe(true);
    expect(nonLeap!.test("0001-01-01")).toBe(true);
    expect(leap!.test("2024-02-29")).toBe(true);
    expect(offsetTs!.test("2026-09-01T23:30:00-04:00")).toBe(true);
    expect(plainDate!.test("2026-09-01")).toBe(true);
  });
});
