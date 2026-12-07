/**
 * Shadow mode (ADR 0029, "Shadow-mode rollout gate"): `markDirty` keeps
 * waking exactly the `ScopeDep` targets, then reports the ones row-derived
 * discovery missed. The comparison is read-only and a failure never reaches
 * the caller's write.
 */
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";

import { TELEMETRY_EVENT_INDEX } from "~/server/observability/analytics-engine";

import { markDirty } from "./dirty";
import { KERNEL_MODULES } from "./modules";
import { buildRegistry } from "./registry";
import {
  keyFamily,
  reportShadowDiscoverMisses,
  shadowDiscoverSql,
  summarizeShadowMisses,
  type ShadowMiss,
} from "./shadow-discover";

const dialect = new PgDialect();
const registry = buildRegistry(KERNEL_MODULES);
const SYNTHETIC_ID = "00000000-0000-4000-8000-000000000001";

const miss = (overrides: Partial<ShadowMiss> = {}): ShadowMiss => ({
  kind: "emailState",
  key: SYNTHETIC_ID,
  via: `row:Purchase:${SYNTHETIC_ID}`,
  stage: "needs_you",
  settled: false,
  missed: 1,
  unsettled: 1,
  ...overrides,
});

type Statement = { sql: string; params: unknown[] };
type FakeTransaction = {
  rollback(): void;
  execute(query: SQL): Promise<{ rows: unknown[] }>;
  transaction<T>(run: (inner: FakeTransaction) => Promise<T>): Promise<T>;
};

/** A transaction double: answers each statement by its text, records all. */
function fakeTransaction(answer: (statement: Statement) => unknown[]) {
  const statements: Statement[] = [];
  const tx: FakeTransaction = {
    rollback() {},
    async execute(query: SQL) {
      const statement = dialect.sqlToQuery(query);
      statements.push(statement);
      // The household gate admission: this transaction is its first lock.
      if (statement.sql.includes("pg_current_xact_id_if_assigned"))
        return { rows: [{ held: false, first: true, acquired: true }] };
      return { rows: answer(statement) };
    },
    async transaction(run) {
      return run(tx);
    },
  };
  return { tx, statements };
}

const wakeRows = (statement: Statement) =>
  statement.sql.includes('INSERT INTO "ScopeDirty"')
    ? [{ count: "2", routine: false }]
    : [];

describe("shadow discovery comparison", () => {
  it("names a key's family without its ids", () => {
    expect(keyFamily(`row:Email:${SYNTHETIC_ID}`)).toBe("row:Email");
    expect(keyFamily("decision:bank:synthetic")).toBe("decision:bank");
    expect(keyFamily("presentation:account-choices")).toBe(
      "presentation:account-choices",
    );
  });

  it("compares ScopeDep with explicit discoveries, discover and dependents", () => {
    const query = shadowDiscoverSql(registry, {
      keys: [`row:SourceOrderObservation:${SYNTHETIC_ID}`],
      discovers: [{ kind: "emailState", key: SYNTHETIC_ID }],
      reason: "synthetic",
    })!;
    const { sql } = dialect.sqlToQuery(query);
    expect(sql).toContain('FROM "ScopeDep" dep');
    expect(sql).toContain("jsonb_to_recordset");
    // The purchaseEvent and emailState rules for the observation row.
    expect(sql).toContain('"FactKey"');
    expect(sql).toContain('"SourceOrderObservation"');
    expect(sql).not.toMatch(/\b(insert|update|delete)\b/iu);
  });

  it("needs raised keys: ScopeDep matches nothing else", () => {
    expect(
      shadowDiscoverSql(registry, {
        keys: [],
        discovers: [{ kind: "emailState", key: SYNTHETIC_ID }],
        reason: "synthetic",
      }),
    ).toBeNull();
  });

  it("summarizes misses by scope kind and family", () => {
    const report = summarizeShadowMisses([
      miss({ missed: 3, unsettled: 2 }),
      miss({ key: "synthetic-2", missed: 3, unsettled: 2 }),
      miss({
        kind: "bankEvent",
        key: "synthetic-3",
        via: "presentation:account-choices",
        settled: true,
        stage: "done",
        missed: 3,
        unsettled: 2,
      }),
    ])!;
    expect(report).toMatchObject({ missed: 3, unsettled: 2, settled: 1 });
    expect(report.families).toEqual([
      {
        scopeKind: "emailState",
        family: "row:Purchase",
        unsettled: 2,
        settled: 0,
      },
      {
        scopeKind: "bankEvent",
        family: "presentation:account-choices",
        unsettled: 0,
        settled: 1,
      },
    ]);
    expect(summarizeShadowMisses([])).toBeNull();
  });
});

const isComparison = (statement: Statement) =>
  statement.sql.includes("missed AS");

/** An Analytics Engine double recording each data point. */
function fakeTelemetry() {
  const points: {
    indexes?: unknown[];
    blobs?: unknown[];
    doubles?: number[];
  }[] = [];
  return { points, writeDataPoint: (point = {}) => void points.push(point) };
}

describe("shadow mode in markDirty", () => {
  const input = {
    keys: [`row:Purchase:${SYNTHETIC_ID}`],
    reason: "synthetic-write",
  };

  it("reports an unsettled miss and leaves the ScopeDep wake unchanged", async () => {
    const { tx, statements } = fakeTransaction((statement) =>
      statement.sql.includes('FROM "ScopeDep" dep') &&
      statement.sql.includes("missed AS")
        ? [miss()]
        : wakeRows(statement),
    );
    const dirtied = await markDirty(tx as never, registry, input);
    expect(dirtied).toEqual({ count: 2, routine: false });

    const wakes = statements.filter((statement) =>
      statement.sql.includes('INSERT INTO "ScopeDirty"'),
    );
    expect(wakes).toHaveLength(1);
    // The authoritative wake still selects its targets from ScopeDep.
    expect(wakes[0]!.sql).toContain('FROM "ScopeDep" dep');
    // The comparison runs after the wake and writes nothing.
    const shadow = statements.slice(statements.indexOf(wakes[0]!) + 1);
    expect(shadow.some(isComparison)).toBe(true);
    for (const statement of shadow)
      expect(statement.sql).not.toMatch(
        /\b(insert into|update|delete from)\b/iu,
      );
  });

  it("counts each missed family in telemetry", async () => {
    const { tx } = fakeTransaction((statement) =>
      isComparison(statement) ? [miss()] : [],
    );
    const telemetry = fakeTelemetry();
    const report = await reportShadowDiscoverMisses(
      tx as never,
      registry,
      input,
      telemetry,
    );
    expect(report).toMatchObject({ missed: 1, unsettled: 1, settled: 0 });
    expect(telemetry.points).toEqual([
      {
        indexes: [TELEMETRY_EVENT_INDEX.shadowDiscoverMiss],
        blobs: ["emailState", "row:Purchase"],
        doubles: [1, 0],
      },
    ]);
  });

  it("wakes the same targets whether or not the comparison finds misses", async () => {
    const withMiss = fakeTransaction((statement) =>
      statement.sql.includes("missed AS") ? [miss()] : wakeRows(statement),
    );
    const without = fakeTransaction(wakeRows);
    await markDirty(withMiss.tx as never, registry, input);
    await markDirty(without.tx as never, registry, input);
    // Generated relation aliases are numbered per process; compare the rest.
    const wake = (statements: Statement[]) => {
      const found = statements.find((statement) =>
        statement.sql.includes('INSERT INTO "ScopeDirty"'),
      )!;
      return { ...found, sql: found.sql.replaceAll(/"r\d+"/gu, '"r"') };
    };
    expect(wake(withMiss.statements)).toEqual(wake(without.statements));
  });

  it("never fails the write when the comparison fails", async () => {
    const { tx } = fakeTransaction((statement) => {
      if (statement.sql.includes("missed AS"))
        throw new Error("canceling statement due to statement timeout");
      return wakeRows(statement);
    });
    await expect(markDirty(tx as never, registry, input)).resolves.toEqual({
      count: 2,
      routine: false,
    });
  });

  it("skips the shadow comparison when ScopeDep woke nothing outside discovery", async () => {
    const { tx, statements } = fakeTransaction((statement) =>
      statement.sql.includes('INSERT INTO "ScopeDirty"')
        ? [{ count: 2, routine: false, needsShadow: false }]
        : [],
    );
    const dirtied = await markDirty(tx as never, registry, input);
    expect(dirtied).toEqual({ count: 2, routine: false });
    expect(statements.some(isComparison)).toBe(false);
  });

  it("bounds the comparison with a local statement timeout", async () => {
    const { tx, statements } = fakeTransaction((statement) =>
      statement.sql.includes("current_setting") ? [{ previous: "20s" }] : [],
    );
    await reportShadowDiscoverMisses(tx as never, registry, input);
    const [limit, , restore] = statements;
    expect(limit!.sql).toContain("set_config('statement_timeout'");
    expect(limit!.params).toContain("500ms");
    expect(restore!.params).toContain("20s");
  });
});
