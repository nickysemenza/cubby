import { fromPartial } from "@total-typescript/shoehorn";
import { drizzle } from "drizzle-orm/node-postgres";
import type pg from "pg";
import { describe, expect, it, vi } from "vite-plus/test";

import { createDatabase } from "~/server/db/database-runtime";
import { tracePool, type RequestDbRole } from "~/server/db/db-pg-tracing";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import {
  withOperationReadBudget,
  withoutInteractiveReadBudget,
} from "~/server/db/interactive-read-budget";

import {
  compiledConnectedRoutes,
  getConnectedRecords,
} from "./connected-records";

function statementText(input: unknown): string {
  if (typeof input === "string") return input;
  if (input && typeof input === "object" && "text" in input) {
    return String(input.text);
  }
  return "";
}

function statementValues(input: unknown, fallback?: unknown): unknown[] {
  if (
    input &&
    typeof input === "object" &&
    "values" in input &&
    Array.isArray(input.values)
  ) {
    return input.values;
  }
  return Array.isArray(fallback) ? fallback : [];
}

function makeTracedDb(options: {
  role?: RequestDbRole;
  originStatementTimeoutMs?: number;
  onQuery: (
    text: string,
    values: unknown[],
    state: { inTx: boolean },
  ) => Promise<pg.QueryResult>;
}) {
  const executed: Array<{ text: string; values: unknown[] }> = [];
  const state = { inTx: false };
  const release = vi.fn();

  const query = vi.fn(async (input: unknown, params?: unknown) => {
    const text = statementText(input);
    const values = statementValues(input, params);
    executed.push({ text, values });
    if (/^\s*(?:begin|start transaction)\b/iu.test(text)) state.inTx = true;
    else if (/^\s*(?:commit|rollback)(?!\s+to\b)/iu.test(text))
      state.inTx = false;
    return options.onQuery(text, values, state);
  });

  const pgClient = fromPartial<pg.PoolClient>({
    query,
    release,
    getTransactionStatus: () => (state.inTx ? "T" : "I"),
  });

  const pool = tracePool(
    fromPartial<pg.Pool>({
      query,
      connect: vi.fn(async () => pgClient),
    }),
    options.role ?? "bounded-stale",
    options.originStatementTimeoutMs ?? 30_000,
  );
  const client = drizzle({ client: pool });
  const db = createDatabase(() => ({
    client,
    withConnection: (fn) => fn(client),
  }));

  return { db, executed, release };
}

const emptyPageResult = (): pg.QueryResult => ({
  command: "SELECT",
  rowCount: 1,
  oid: 0,
  fields: [],
  rows: [{ totalCount: 0, items: [] }],
});

const emptyResult = (): pg.QueryResult => ({
  command: "SELECT",
  rowCount: 0,
  oid: 0,
  fields: [],
  rows: [],
});

describe("connected-records execution mode", () => {
  const input = {
    source: { entityKind: "run" as const, entityId: "RUN-EXAMPLE" },
    viewKey: "products",
  };

  it("runs standalone reads on bounded-stale / Hyperdrive in autocommit without BEGIN/set_config/COMMIT", async () => {
    const { db, executed, release } = makeTracedDb({
      role: "bounded-stale",
      originStatementTimeoutMs: 30_000,
      onQuery: async () => emptyPageResult(),
    });

    const page = await getConnectedRecords(db, input);

    expect(page).toEqual({
      targetEntity: "product",
      totalCount: 0,
      items: [],
    });
    expect(executed).toHaveLength(1);
    expect(executed[0]!.text).toContain("connected_source");
    expect(executed[0]!.text).not.toMatch(/\bBEGIN\b|\bCOMMIT\b|set_config/iu);
    expect(release).toHaveBeenCalledWith();
  });

  it("enforces the standalone deadline on Hyperdrive and evicts the client on timeout", async () => {
    const { db, executed, release } = makeTracedDb({
      role: "bounded-stale",
      originStatementTimeoutMs: 30_000,
      onQuery: () => new Promise<pg.QueryResult>(() => undefined),
    });

    // Respects a tighter outer interactive budget without wrapping in a transaction.
    await expect(
      withOperationReadBudget(true, 1_025, () =>
        getConnectedRecords(db, input),
      ),
    ).rejects.toThrow(
      "Loading connected records exceeded the database statement timeout (SQLSTATE 57014).",
    );
    expect(executed).toHaveLength(1);
    expect(executed[0]!.text).not.toMatch(/\bBEGIN\b|\bCOMMIT\b|set_config/iu);
    expect(release).toHaveBeenCalledWith(true);
  });

  it("still enforces the 5s standalone deadline inside an excluded (non-interactive) budget", async () => {
    vi.useFakeTimers();
    try {
      const { db, executed } = makeTracedDb({
        role: "strong",
        originStatementTimeoutMs: 0,
        onQuery: () => new Promise<pg.QueryResult>(() => undefined),
      });

      const settled = withoutInteractiveReadBudget(() =>
        getConnectedRecords(db, input),
      ).then(
        () => null,
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(settled).resolves.toMatchObject({
        message:
          "Loading connected records exceeded the database statement timeout (SQLSTATE 57014).",
      });

      expect(executed).toHaveLength(1);
      expect(executed[0]!.text).toContain("connected_source");
      expect(executed[0]!.text).not.toMatch(
        /\bBEGIN\b|\bCOMMIT\b|set_config/iu,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves savepoint set_config and restores the prior statement_timeout when nested in a caller transaction", async () => {
    const { db, executed } = makeTracedDb({
      role: "strong",
      originStatementTimeoutMs: 30_000,
      onQuery: async (text) => {
        if (text.includes("pg_settings") && text.includes("set_config")) {
          return {
            command: "SELECT",
            rowCount: 1,
            oid: 0,
            fields: [],
            rows: [{ ms: 15_000 }],
          };
        }
        if (text.includes("connected_source")) {
          return emptyPageResult();
        }
        return emptyResult();
      },
    });

    const page = await withTransactionDatabase(db, (txDb) =>
      getConnectedRecords(txDb, input),
    );

    expect(page.totalCount).toBe(0);
    const statements = executed.map((entry) => entry.text);
    const savepointIndex = statements.findIndex((text) =>
      /^savepoint\b/iu.test(text),
    );
    const applyTimeoutIndex = statements.findIndex(
      (text) => text.includes("pg_settings") && text.includes("set_config"),
    );
    const readIndex = statements.findIndex((text) =>
      text.includes("connected_source"),
    );
    const restoreTimeoutIndex = statements.findIndex(
      (text) =>
        text.includes("set_config('statement_timeout'") &&
        !text.includes("pg_settings"),
    );
    const releaseSavepointIndex = statements.findIndex((text) =>
      /^release savepoint\b/iu.test(text),
    );

    expect(savepointIndex).toBeGreaterThan(-1);
    expect(applyTimeoutIndex).toBeGreaterThan(savepointIndex);
    expect(readIndex).toBeGreaterThan(applyTimeoutIndex);
    expect(restoreTimeoutIndex).toBeGreaterThan(readIndex);
    expect(releaseSavepointIndex).toBeGreaterThan(restoreTimeoutIndex);
    expect(executed[applyTimeoutIndex]!.values).toEqual([5_000]);
    expect(executed[restoreTimeoutIndex]!.values).toEqual(["15000"]);
  });

  it("maps SQLSTATE 57014 inside a nested transaction to the connected-records timeout error", async () => {
    const { db, executed } = makeTracedDb({
      role: "strong",
      originStatementTimeoutMs: 30_000,
      onQuery: async (text) => {
        if (text.includes("pg_settings") && text.includes("set_config")) {
          return {
            command: "SELECT",
            rowCount: 1,
            oid: 0,
            fields: [],
            rows: [{ ms: 15_000 }],
          };
        }
        if (text.includes("connected_source")) {
          throw Object.assign(
            new Error("canceling statement due to statement timeout"),
            { code: "57014" },
          );
        }
        return emptyResult();
      },
    });

    await expect(
      withTransactionDatabase(db, (txDb) => getConnectedRecords(txDb, input)),
    ).rejects.toThrow(
      "Loading connected records exceeded the database statement timeout (SQLSTATE 57014).",
    );
    expect(
      executed.some((entry) => /^rollback to savepoint\b/iu.test(entry.text)),
    ).toBe(true);
  });
});

describe("compiledConnectedRoutes direct-relationship filtering", () => {
  it("filters 1-hop routes by allowedDirectRelations while keeping multi-hop indirect routes", async () => {
    // Location has both `parent` and `children` 1-hop routes to `entity:location`.
    const all = await compiledConnectedRoutes("location", "entity:location");
    const directKeys = new Set(
      all
        .filter((route) => route.hops === 1)
        .flatMap((route) =>
          route.nodes[1]?.via ? [route.nodes[1].via.relationshipKey] : [],
        ),
    );
    expect(directKeys.size).toBeGreaterThanOrEqual(2);
    const [kept] = [...directKeys];
    expect(kept).toBeDefined();

    const filtered = await compiledConnectedRoutes(
      "location",
      "entity:location",
      [kept!],
    );
    const filteredDirectKeys = new Set(
      filtered
        .filter((route) => route.hops === 1)
        .flatMap((route) =>
          route.nodes[1]?.via ? [route.nodes[1].via.relationshipKey] : [],
        ),
    );
    expect([...filteredDirectKeys]).toEqual([kept]);
  });

  it("drops all 1-hop routes when allowedDirectRelations is empty while retaining multi-hop routes", async () => {
    expect(
      await compiledConnectedRoutes("location", "entity:location", []),
    ).toEqual([]);
    const filtered = await compiledConnectedRoutes(
      "plant",
      "entity:purchase",
      [],
    );
    expect(filtered).toContainEqual(
      expect.objectContaining({
        hops: 2,
        nodes: [
          expect.objectContaining({ entity: "plant" }),
          expect.objectContaining({ entity: "product" }),
          expect.objectContaining({ entity: "purchase" }),
        ],
      }),
    );
    expect(filtered.every((route) => route.hops > 1)).toBe(true);
  });

  it("drops the routes of a curated view another section draws", async () => {
    const routes = (views?: string[]) =>
      compiledConnectedRoutes(
        "vendor",
        "entity:financialTransaction",
        [],
        views,
      );
    expect((await routes()).length).toBeGreaterThan(0);
    expect((await routes(["settlement-transactions"])).length).toBe(
      (await routes()).length,
    );
    expect(await routes([])).toEqual([]);
  });
});
