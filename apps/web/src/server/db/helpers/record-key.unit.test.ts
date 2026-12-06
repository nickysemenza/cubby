import { bindingBasis } from "@cubby/schemas/kernel/machinery";
import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";

import {
  activeRecordKeySql,
  historicalBaselineRecordKeySql,
  isActiveRecordKey,
  retiredRecordKeySql,
} from "./record-key";

const dialect = new PgDialect();

describe("record-key owner predicates", () => {
  it("distinguishes active from merged or rejected keys in memory", () => {
    const stamp = new Date("2026-06-01T00:00:00Z");
    expect(isActiveRecordKey({ mergedAt: null, rejectedAt: null })).toBe(true);
    expect(isActiveRecordKey({ mergedAt: stamp, rejectedAt: null })).toBe(
      false,
    );
    expect(isActiveRecordKey({ mergedAt: null, rejectedAt: stamp })).toBe(
      false,
    );
    expect(isActiveRecordKey({ mergedAt: stamp, rejectedAt: stamp })).toBe(
      false,
    );
  });

  it("renders active and retired SQL predicates for both table columns and aliases", () => {
    const defaultActive = dialect.sqlToQuery(activeRecordKeySql()).sql;
    expect(defaultActive).toContain('"RecordKey"."mergedAt" is null');
    expect(defaultActive).toContain('"RecordKey"."rejectedAt" is null');

    const aliasedActive = dialect.sqlToQuery(activeRecordKeySql("rk")).sql;
    expect(aliasedActive).toContain('"rk"."mergedAt" IS NULL');
    expect(aliasedActive).toContain('"rk"."rejectedAt" IS NULL');

    const aliasedRetired = dialect.sqlToQuery(retiredRecordKeySql("rk")).sql;
    expect(aliasedRetired).toContain('"rk"."mergedAt" IS NOT NULL');
    expect(aliasedRetired).toContain('"rk"."rejectedAt" IS NOT NULL');
  });

  it("renders historical baseline traversal requiring absence of an active owner", () => {
    const rendered = dialect.sqlToQuery(
      historicalBaselineRecordKeySql(
        "owner",
        sql`binding.basis = ${bindingBasis.enum.baseline}`,
      ),
    ).sql;
    expect(rendered).toContain('"owner"."mergedAt" IS NULL');
    expect(rendered).toContain("NOT EXISTS");
    expect(rendered).toContain('active_owner."mergedAt" IS NULL');
  });
});
