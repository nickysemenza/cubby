import { testEntityId } from "@cubby/schemas/testing";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vite-plus/test";

import type { Database } from "~/server/db";

import { loadExpenseAllocationsLive } from "./allocation";
import {
  checkDirtyExpenseContributions,
  loadStoredOrLiveExpenseAllocations,
  refreshExpenseContributions,
} from "./expense-contribution-store";

const dialect = new PgDialect();

function captureSqlDb(rowsByCall: unknown[][] = [[]]) {
  const captured: Array<{ sql: string; params: unknown[] }> = [];
  let callIndex = 0;
  const db = {
    rollback() {
      throw new Error("rollback");
    },
    execute: async (query: SQL) => {
      captured.push(dialect.sqlToQuery(query));
      const rows = rowsByCall[callIndex] ?? [];
      callIndex += 1;
      return { rows };
    },
  };
  // SAFETY: these repository readers only invoke `unwrapDb(db).execute(sql)`.
  return { db: db as unknown as Database, captured };
}

describe("expense-contribution-store characterization", () => {
  it("tracks the exact derived-capture columns for dirty contribution checks", async () => {
    const { db, captured } = captureSqlDb([
      [{ isBroad: false, dirtyIds: null }],
    ]);

    const result = await checkDirtyExpenseContributions(db, {
      includeFuture: true,
    });
    expect(result).toEqual({ isBroad: false, dirtyIds: [] });
    expect(captured).toHaveLength(1);

    const { sql: querySql, params } = captured[0]!;
    const arrayParams = params
      .filter(
        (p): p is string =>
          typeof p === "string" && p.startsWith("{") && p.endsWith("}"),
      )
      .map((literal) =>
        literal
          .slice(1, -1)
          .split(",")
          .filter(Boolean)
          .map((item) => item.replace(/^"|"$/g, "")),
      );
    const hasColumnSet = (expected: readonly string[]) =>
      arrayParams.some(
        (arr) =>
          arr.length === expected.length &&
          expected.every((col) => arr.includes(col)),
      );

    expect(
      hasColumnSet([
        "ledgerPartyId",
        "fundingPeriods",
        "authorizedUsers",
        "cardNumbers",
        "providerVendorId",
        "primaryCardholderId",
        "primaryCardholderMode",
        "identity",
        "deletedAt",
      ]),
    ).toBe(true);
    expect(
      hasColumnSet([
        "canonicalClaimId",
        "ledgerPartyId",
        "kind",
        "externalKey",
      ]),
    ).toBe(true);
    expect(hasColumnSet(["purchaseId", "emailId", "ledgerPartyId"])).toBe(true);
    expect(
      hasColumnSet(["kind", "name", "shortcode", "activeFrom", "deletedAt"]),
    ).toBe(true);
    expect(hasColumnSet(["ledgerPartyId", "deletedAt"])).toBe(true);
    expect(hasColumnSet(["deletedAt"])).toBe(true);
    expect(hasColumnSet(["parentId", "feature", "deletedAt"])).toBe(true);
    expect(hasColumnSet(["categoryId", "deletedAt"])).toBe(true);
    expect(
      hasColumnSet([
        "costMinor",
        "date",
        "future",
        "purchaseId",
        "projectId",
        "productId",
        "productQuantity",
        "productQuantityUnit",
        "lineKind",
        "economicRole",
        "bookingTransactionCode",
        "offsetsExpenseId",
        "deletedAt",
      ]),
    ).toBe(true);

    // Expense dirty column checks must include productQuantityUnit and omit name.
    const expenseColumnParam = arrayParams.find((arr) =>
      arr.includes("bookingTransactionCode"),
    );
    expect(expenseColumnParam).toContain("productQuantityUnit");
    expect(expenseColumnParam).not.toContain("name");

    expect(querySql).toContain("table:FinancialAccount");
    expect(querySql).toContain("table:ImportSourceClaim");
    expect(querySql).toContain("table:SourceOrderObservation");
    expect(querySql).toContain("table:Expense");
  });

  it("uses identical largest-remainder rounding CTEs across refresh, project-scoped read, and live read", async () => {
    const expenseId = testEntityId("expense", "rounding-exp");
    const projectId = testEntityId("project", "rounding-proj");

    const refresh = captureSqlDb([[]]);
    await refreshExpenseContributions(refresh.db, [expenseId]);

    const projectStored = captureSqlDb([
      [{ isBroad: false, dirtyIds: null }],
      [],
    ]);
    await loadStoredOrLiveExpenseAllocations(
      projectStored.db,
      { projectIds: [projectId] },
      async () => [],
    );

    const live = captureSqlDb([[]]);
    await loadExpenseAllocationsLive(live.db, { expenseIds: [expenseId] });

    for (const sqlText of [
      refresh.captured[0]!.sql,
      projectStored.captured[1]!.sql,
      live.captured[0]!.sql,
    ]) {
      expect(sqlText).toContain("weighted AS (");
      expect(sqlText).toContain("based AS (");
      expect(sqlText).toContain("ranked AS (");
      expect(sqlText).toContain(
        "floor(abs(cost_cents)::numeric * weight / total_weight)::bigint AS base_cents",
      );
      expect(sqlText).toContain("AS fractional_remainder");
      expect(sqlText).toMatch(
        /ORDER BY fractional_remainder DESC,\s+"allocationKey" ASC/,
      );
      expect(sqlText).toContain("AS remainder_rank");
    }
  });
});
