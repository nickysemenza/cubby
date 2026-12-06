import { fromPartial } from "@total-typescript/shoehorn";
import type pg from "pg";
import { describe, expect, it, vi } from "vitest";

import * as tracing from "../observability/tracing";
import { withDatabaseOperationMetrics } from "./db-observability";
import {
  tracePool,
  createObservedQuery,
  observePgPoolAndClientQueries,
  setOwnedWriteGuard,
  type PgPoolConnectImplementation,
  type PgQueryImplementation,
} from "./db-pg-tracing";
import { withOperationReadBudget } from "./interactive-read-budget";

const queryResult = (): pg.QueryResult => ({
  command: "SELECT",
  rowCount: 1,
  oid: 0,
  fields: [],
  rows: [{ id: "row-1" }],
});

// Failures: queued work can look like database execution, a rejected query can
// poison the client tail, or reused leases can inherit the wrong role/owner.
describe("node-postgres tracing adapters", () => {
  it("reports a retryable checkout failure before a query reaches PostgreSQL", async () => {
    const query = vi.fn();
    const pool = tracePool(
      fromPartial<pg.Pool>({
        query,
        connect: vi
          .fn()
          .mockRejectedValue(
            new Error("timeout exceeded when trying to connect"),
          ),
      }),
      "strong",
    );
    await expect(pool.query("SELECT 1")).rejects.toMatchObject({
      code: "SERVICE_UNAVAILABLE",
      reason: "DATABASE_CONNECTION_TIMEOUT",
    });
    expect(query).not.toHaveBeenCalled();
  });

  it("attributes queued queries to isolated callers through enrichment spans", async () => {
    const attributes: Record<string, string | number | boolean | undefined>[] =
      [];
    const original = tracing.withTrace;
    const spy = vi
      .spyOn(tracing, "withTrace")
      .mockImplementation((name, fn, attrs) =>
        original(
          name,
          async (span) => {
            if (!name.startsWith("db.")) return fn(span);
            const values: Record<
              string,
              string | number | boolean | undefined
            > = {};
            attributes.push(values);
            const recording = {
              ...span,
              isRecording: true,
              setAttributes: (entries: typeof values) =>
                Object.assign(values, entries),
            };
            return fn(recording);
          },
          attrs,
        ),
      );
    try {
      const client = fromPartial<pg.PoolClient>({
        query: vi.fn(async () => queryResult()),
        release: vi.fn(),
      });
      const pool = tracePool(
        fromPartial<pg.Pool>({
          query: vi.fn(async () => queryResult()),
          connect: vi.fn(async () => client),
        }),
        "strong",
      );
      const connection = await pool.connect();
      attributes.length = 0;
      await Promise.all([
        tracing.withTrace("start.query.product.list", () =>
          tracing.withTrace("entity.list.enrichment.group", async () => {
            await Promise.all([
              connection.query("select 1"),
              connection.query("select 2"),
            ]);
          }),
        ),
        tracing.withInvocationTrace("cf.scheduled", () =>
          tracing.withTrace("job.routine", () =>
            tracing.withTrace("workflow.routine.products", async () => {
              await connection.query("select 3");
            }),
          ),
        ),
      ]);
      expect(
        attributes
          .filter((value) => value["db.query.text"])
          .map((value) => value["cubby.db.caller"]),
      ).toEqual([
        "start.query.product.list",
        "start.query.product.list",
        "workflow.routine.products",
      ]);
      await connection.query("select 5");
      expect(attributes.at(-1)?.["cubby.db.caller"]).toBeUndefined();
      expect(tracing.databaseTraceCaller()).toBeUndefined();
      connection.release();
    } finally {
      spy.mockRestore();
    }
  });

  it("measures serialized client waits separately and continues after rejection", async () => {
    let rejectFirst: (error: Error) => void = () => {};
    const firstGate = new Promise<pg.QueryResult>((_resolve, reject) => {
      rejectFirst = reject;
    });
    const rawQuery = vi
      .fn()
      .mockImplementationOnce(() => firstGate)
      .mockResolvedValue(queryResult());
    const rawClient = fromPartial<pg.PoolClient>({
      query: rawQuery,
      release: vi.fn(),
    });
    const pool = tracePool(
      fromPartial<pg.Pool>({
        query: vi.fn(async () => queryResult()),
        connect: vi.fn(async () => rawClient),
      }),
      "strong",
    );
    const client = await pool.connect();
    await withDatabaseOperationMetrics(async (metrics) => {
      const first = client.query("select first");
      const rejected = first.catch((error: Error) => error);
      const second = client.query("select second");
      await vi.waitFor(() => expect(rawQuery).toHaveBeenCalledTimes(1));
      rejectFirst(new Error("query sentinel"));
      expect(await rejected).toEqual(new Error("query sentinel"));
      await second;
      expect(metrics).toMatchObject({
        queryCount: 2,
        queryMaxConcurrency: 1,
        clientQueueCount: 2,
      });
      expect(metrics.clientQueueDurationSumMs).toBeGreaterThan(0);
    });
    client.release();
  });

  it("observes complete statement templates without reading bind values", async () => {
    const statement = `select '${"synthetic".repeat(150)}' from "GardenEntry" where id = $1`;
    const statements: string[] = [];
    const rawQuery: PgQueryImplementation = () =>
      Promise.resolve(queryResult());
    const query = createObservedQuery(rawQuery, (text) =>
      statements.push(text),
    );
    await query({ text: statement, values: ["synthetic-bind-value"] });
    expect(statements).toEqual([statement]);
  });

  it("counts pool and explicit-client queries once and restores reused clients", async () => {
    const result = queryResult();
    const release = vi.fn();
    const rawClientQuery: PgQueryImplementation = (...args) =>
      args.length === 3 ? undefined : Promise.resolve(result);
    const physicalClient = fromPartial<pg.PoolClient>({
      query: rawClientQuery,
      release,
    });
    let pool = fromPartial<pg.Pool>({});
    const rawConnect: PgPoolConnectImplementation = (...args) => {
      const callback = args[0];
      if (callback) {
        callback(undefined, physicalClient, release);
        return;
      }
      return Promise.resolve(physicalClient);
    };
    const rawPoolQuery: PgQueryImplementation = () => {
      pool.connect(() => undefined);
      physicalClient.query("select internal dispatch", [], () => undefined);
      return Promise.resolve(result);
    };
    pool = fromPartial<pg.Pool>({
      connect: rawConnect,
      query: rawPoolQuery,
    });
    const statements: string[] = [];
    observePgPoolAndClientQueries(pool, (statement) =>
      statements.push(statement),
    );

    await pool.query("select pool promise");
    pool.query("select pool callback", [], () => undefined);
    const client = await pool.connect();
    await client.query("select explicit promise");
    client.query("select explicit callback", [], () => undefined);
    client.release();
    physicalClient.query("select reused physical", [], () => undefined);

    expect(statements).toEqual([
      "select pool promise",
      "select pool callback",
      "select explicit promise",
      "select explicit callback",
    ]);
    expect(release).toHaveBeenCalledOnce();
  });

  it("skips owned-column SQL checking in production and enforces it when installed", async () => {
    const executed = vi.fn(async () => queryResult());
    const client = fromPartial<pg.PoolClient>({
      query: executed,
      release: vi.fn(),
    });
    const pool = tracePool(
      fromPartial<pg.Pool>({
        query: executed,
        connect: vi.fn(async () => client),
      }),
      "strong",
    );

    // Default production path: no owned-write guard installed.
    await pool.query('UPDATE "Email" SET classification = $1', ["related"]);
    expect(executed).toHaveBeenCalledTimes(1);

    const guard = vi.fn(async () => {
      throw new Error("owned-column guard fired");
    });
    setOwnedWriteGuard(guard);
    try {
      await expect(
        pool.query('UPDATE "Email" SET classification = $1', ["related"]),
      ).rejects.toThrow("owned-column guard fired");
      expect(guard).toHaveBeenCalledWith(
        'UPDATE "Email" SET classification = $1',
        ["related"],
      );
      expect(executed).toHaveBeenCalledTimes(1);
    } finally {
      setOwnedWriteGuard(null);
    }
  });

  it("runs bounded standalone reads in one autocommit query and evicts on timeout", async () => {
    const executed = vi.fn(async () => queryResult());
    const release = vi.fn();
    const client = fromPartial<pg.PoolClient>({
      query: executed,
      release,
      getTransactionStatus: () => "I",
    });
    const pool = tracePool(
      fromPartial<pg.Pool>({
        query: executed,
        connect: vi.fn(async () => client),
      }),
      "strong",
      30_000,
    );

    await withOperationReadBudget(true, 2_000, () => pool.query("SELECT 1"));
    expect(executed).toHaveBeenCalledTimes(1);
    expect(executed).toHaveBeenCalledWith("SELECT 1");
    expect(release).toHaveBeenCalledWith();

    const hangingRelease = vi.fn();
    const hangingClient = fromPartial<pg.PoolClient>({
      query: vi.fn(() => new Promise<pg.QueryResult>(() => undefined)),
      release: hangingRelease,
      getTransactionStatus: () => "I",
    });
    const hangingPool = tracePool(
      fromPartial<pg.Pool>({
        query: vi.fn(),
        connect: vi.fn(async () => hangingClient),
      }),
      "strong",
      30_000,
    );

    await expect(
      withOperationReadBudget(true, 1_020, () =>
        hangingPool.query("SELECT pg_sleep(1)"),
      ),
    ).rejects.toMatchObject({ code: "57014" });
    expect(hangingRelease).toHaveBeenCalledWith(true);
  });

  it("wraps bounded standalone reads with SET LOCAL statement_timeout when origin has no timeout", async () => {
    const executed = vi.fn(async () => queryResult());
    const release = vi.fn();
    const client = fromPartial<pg.PoolClient>({
      query: executed,
      release,
      getTransactionStatus: () => "I",
    });
    const pool = tracePool(
      fromPartial<pg.Pool>({
        query: executed,
        connect: vi.fn(async () => client),
      }),
      "strong",
      0,
    );

    await withOperationReadBudget(true, 2_000, () => pool.query("SELECT 1"));
    expect(executed.mock.calls.map(([statement]) => statement)).toEqual([
      expect.stringMatching(
        /^BEGIN; SELECT set_config\('statement_timeout', '\d+', true\)$/,
      ),
      "SELECT 1",
      "COMMIT",
    ]);
    expect(release).toHaveBeenCalledWith();
  });
});
