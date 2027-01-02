import { EventEmitter } from "node:events";

import { fromPartial } from "@total-typescript/shoehorn";
import type pg from "pg";
import { describe, expect, it, vi } from "vite-plus/test";

import { withCfEnv } from "~/server/cf-env";

import * as tracing from "../observability/tracing";
import {
  withDatabaseOperationMetrics,
  withDatabasePhase,
} from "./db-observability";
import {
  attachPoolErrorListener,
  tracePool,
  createObservedQuery,
  observePgPoolAndClientQueries,
  setOwnedWriteGuard,
  shouldEvictClient,
  type PgPoolConnectImplementation,
  type PgQueryImplementation,
} from "./db-pg-tracing";
import * as queryTelemetry from "./db-query-telemetry";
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
  it("shares a delayed drain wake across committed writes until the delivery window ends", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(10_000);
    const send = vi.fn(async () => {});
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
    try {
      await withCfEnv(
        fromPartial<Env>({ BACKGROUND_QUEUE: { send } }),
        async () => {
          const connection = await pool.connect();
          const write = () =>
            connection.query('UPDATE "Expense" SET "cost" = 1');
          await write();
          now.mockReturnValue(11_999);
          await write();
          expect(send).toHaveBeenCalledTimes(1);
          expect(send).toHaveBeenCalledWith(
            { version: 4, kind: "derived_drain" },
            { delaySeconds: 2 },
          );
          now.mockReturnValue(12_000);
          await write();
          expect(send).toHaveBeenCalledTimes(2);
          connection.release();
        },
      );
    } finally {
      now.mockRestore();
    }
  });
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
        clientQueueCount: 1,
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

  // Regression: a client-side read timeout on a checked-out client must not
  // release serializeQueries until the underlying pg query settles.
  it("keeps subsequent queries queued on a direct client after a client-side read timeout", async () => {
    const firstQuery = Promise.withResolvers<pg.QueryResult>();
    const started: string[] = [];
    const executed = vi.fn((statement: string) => {
      started.push(statement);
      if (statement === "SELECT pg_sleep(1)") return firstQuery.promise;
      return Promise.resolve(queryResult());
    });
    const release = vi.fn();
    const client = fromPartial<pg.PoolClient>({
      query: executed,
      release,
      getTransactionStatus: () => "I",
    });
    const pool = tracePool(
      fromPartial<pg.Pool>({
        query: vi.fn(),
        connect: vi.fn(async () => client),
      }),
      "strong",
      30_000,
    );

    const checkedOut = await pool.connect();
    await expect(
      withOperationReadBudget(true, 1_020, () =>
        checkedOut.query("SELECT pg_sleep(1)"),
      ),
    ).rejects.toMatchObject({ code: "57014" });

    // Issuing another query on the same checked-out client must wait until the
    // abandoned underlying pg query settles instead of overlapping on the socket.
    let secondDone = false;
    const second = checkedOut.query("SELECT 2").then((res) => {
      secondDone = true;
      return res;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(started).toEqual(["SELECT pg_sleep(1)"]);
    expect(secondDone).toBe(false);

    firstQuery.resolve(queryResult());
    await second;
    expect(started).toEqual(["SELECT pg_sleep(1)", "SELECT 2"]);
    checkedOut.release();
    expect(release).toHaveBeenCalledWith(true);
  });

  it("wraps bounded standalone reads with SET LOCAL statement_timeout when origin has no timeout", async () => {
    const executed = vi.fn(async (_statement?: unknown) => queryResult());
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
      expect.stringMatching(/^BEGIN; SELECT set_config\('statement_timeout',/),
      "SELECT 1",
      "COMMIT",
    ]);
    expect(release).toHaveBeenCalledWith();
  });

  it("classifies broken connections, timeouts, and cancels for eviction without evicting normal SQL errors", () => {
    expect(
      shouldEvictClient(
        Object.assign(new Error("Connection to the origin database was lost"), {
          code: "08006",
        }),
      ),
    ).toBe(true);
    expect(
      shouldEvictClient(
        Object.assign(
          new Error("terminating connection due to admin command"),
          {
            code: "57P01",
          },
        ),
      ),
    ).toBe(true);
    expect(
      shouldEvictClient(
        Object.assign(
          new Error("canceling statement due to statement timeout"),
          {
            code: "57014",
          },
        ),
      ),
    ).toBe(true);
    expect(
      shouldEvictClient(
        Object.assign(new Error("Connection to the origin database was lost"), {
          code: "58000",
        }),
      ),
    ).toBe(true);
    expect(
      shouldEvictClient(
        Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
      ),
    ).toBe(true);
    expect(
      shouldEvictClient(
        new Error("Failed query", {
          cause: Object.assign(new Error("connect ETIMEDOUT"), {
            code: "ETIMEDOUT",
          }),
        }),
      ),
    ).toBe(true);
    expect(
      shouldEvictClient(new Error("Connection terminated unexpectedly")),
    ).toBe(true);
    expect(shouldEvictClient(new Error("Socket is closed"))).toBe(true);

    expect(
      shouldEvictClient(
        Object.assign(new Error("duplicate key value"), { code: "23505" }),
      ),
    ).toBe(false);
    expect(
      shouldEvictClient(
        Object.assign(new Error("deadlock detected"), { code: "40P01" }),
      ),
    ).toBe(false);
    expect(
      shouldEvictClient(
        Object.assign(new Error("could not serialize access"), {
          code: "40001",
        }),
      ),
    ).toBe(false);
    expect(shouldEvictClient(new Error("Account is closed"))).toBe(false);
  });

  it("evicts dead pg clients with release(true) so retries lease a fresh client, and tags db.pool.evicted", async () => {
    const idle: pg.PoolClient[] = [];
    const created: Array<{
      id: number;
      release: ReturnType<typeof vi.fn>;
      client: pg.PoolClient;
    }> = [];
    let nextId = 0;

    const makeClient = (queryImpl: () => Promise<pg.QueryResult>) => {
      const id = ++nextId;
      const emitter = new EventEmitter();
      const release = vi.fn((destroy?: Error | boolean) => {
        if (!destroy) idle.push(client);
      });
      const client = Object.assign(
        emitter,
        fromPartial<pg.PoolClient>({
          query: vi.fn(queryImpl),
          release,
          getTransactionStatus: () => "I",
        }),
      );
      created.push({ id, release, client });
      return client;
    };

    const connect = vi.fn(async () => {
      const reused = idle.pop();
      if (reused) return reused;
      if (nextId === 0) {
        return makeClient(() =>
          Promise.reject(
            Object.assign(
              new Error("Connection to the origin database was lost"),
              { code: "08006" },
            ),
          ),
        );
      }
      return makeClient(async () => queryResult());
    });

    const spanAttrs: Record<string, string | number | boolean | undefined>[] =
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
            spanAttrs.push(values);
            const recording = {
              ...span,
              isRecording: true,
              setAttribute: (
                key: string,
                value: string | number | boolean | undefined,
              ) => {
                values[key] = value;
              },
              setAttributes: (entries: typeof values) =>
                Object.assign(values, entries),
            };
            return fn(recording);
          },
          attrs,
        ),
      );

    try {
      const pool = tracePool(
        fromPartial<pg.Pool>({
          query: vi.fn(),
          connect,
        }),
        "strong",
      );

      await expect(pool.query("SELECT 1")).rejects.toMatchObject({
        code: "08006",
      });
      expect(created).toHaveLength(1);
      expect(created[0]?.release).toHaveBeenCalledWith(true);
      expect(idle).toHaveLength(0);
      expect(spanAttrs.some((attrs) => attrs["db.pool.evicted"] === true)).toBe(
        true,
      );

      // Retry on the same pool must lease a fresh client instead of the poisoned one.
      await expect(pool.query("SELECT 1")).resolves.toMatchObject({
        command: "SELECT",
      });
      expect(created).toHaveLength(2);
      expect(created[1]?.release).toHaveBeenCalledWith();
      expect(idle).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("evicts checked-out clients on connection failure or client error even when released without arguments", async () => {
    const rawRelease = vi.fn();
    const emitter = new EventEmitter();
    const rawClient = Object.assign(
      emitter,
      fromPartial<pg.PoolClient>({
        query: vi
          .fn()
          .mockRejectedValueOnce(
            new Error("Connection terminated unexpectedly"),
          )
          .mockRejectedValueOnce(
            new Error(
              "Client has encountered a connection error and is not queryable",
            ),
          ),
        release: rawRelease,
      }),
    );
    const pool = tracePool(
      fromPartial<pg.Pool>({
        query: vi.fn(),
        connect: vi.fn(async () => rawClient),
      }),
      "strong",
    );

    const connection = await pool.connect();
    await expect(connection.query("SELECT 1")).rejects.toThrow(
      "Connection terminated unexpectedly",
    );
    // Mimics Drizzle's transaction catch block issuing ROLLBACK then calling release().
    await expect(connection.query("ROLLBACK")).rejects.toThrow("not queryable");
    connection.release();
    expect(rawRelease).toHaveBeenCalledTimes(1);
    expect(rawRelease).toHaveBeenCalledWith(true);

    // Emitting an asynchronous error event on a checked-out client also forces eviction.
    const asyncRelease = vi.fn();
    const asyncClient = Object.assign(
      new EventEmitter(),
      fromPartial<pg.PoolClient>({
        query: vi.fn(async () => queryResult()),
        release: asyncRelease,
      }),
    );
    const asyncPool = tracePool(
      fromPartial<pg.Pool>({
        query: vi.fn(),
        connect: vi.fn(async () => asyncClient),
      }),
      "strong",
    );
    const checkedOut = await asyncPool.connect();
    expect(() =>
      asyncClient.emit("error", new Error("read ECONNRESET")),
    ).not.toThrow();
    checkedOut.release();
    expect(asyncRelease).toHaveBeenCalledWith(true);
  });

  it("catches idle pool errors via pool.on('error') idempotently, silencing expected socket closes", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const emitter = new EventEmitter();
      const pool = Object.assign(
        emitter,
        fromPartial<pg.Pool>({
          query: vi.fn(),
          connect: vi.fn(),
        }),
      );
      attachPoolErrorListener(pool, "strong");
      tracePool(pool, "strong");

      expect(emitter.listenerCount("error")).toBe(1);
      expect(() =>
        emitter.emit("error", new TypeError("This socket has been closed.")),
      ).not.toThrow();
      expect(warnSpy).not.toHaveBeenCalled();

      expect(() =>
        emitter.emit("error", new Error("Connection terminated unexpectedly")),
      ).not.toThrow();
      expect(warnSpy).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("skips db.client_queue spans for uncontended queries and defers SQL/caller formatting until spans record", async () => {
    const traceNames: string[] = [];
    const originalTrace = tracing.withTrace;
    const traceSpy = vi
      .spyOn(tracing, "withTrace")
      .mockImplementation((name, fn, attrs) => {
        traceNames.push(name);
        return originalTrace(name, fn, attrs);
      });
    const statementSpy = vi.spyOn(queryTelemetry, "databaseStatementForTrace");
    const callerSpy = vi.spyOn(tracing, "databaseTraceCaller");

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
      traceNames.length = 0;
      statementSpy.mockClear();
      callerSpy.mockClear();

      await withDatabaseOperationMetrics(async (metrics) => {
        await connection.query("SELECT 1");
        await connection.query("SELECT CASE WHEN true THEN 1 ELSE 0 END");
        expect(metrics.queryCount).toBe(2);
        expect(metrics.clientQueueCount).toBe(0);
      });
      expect(traceNames).toEqual(["db.SELECT", "db.SELECT"]);
      expect(statementSpy).not.toHaveBeenCalled();
      expect(callerSpy).not.toHaveBeenCalled();
      connection.release();
    } finally {
      traceSpy.mockRestore();
      statementSpy.mockRestore();
      callerSpy.mockRestore();
    }
  });

  it("fast-paths pure SELECT/WITH reads in wakeDerivedDrainAfterCommit while still waking on writable CTEs and batches", async () => {
    const send = vi.fn(async () => {});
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
    await withCfEnv(
      fromPartial<Env>({ BACKGROUND_QUEUE: { send } }),
      async () => {
        const connection = await pool.connect();
        await connection.query(
          'SELECT CASE WHEN id IS NOT NULL THEN 1 ELSE 0 END FROM "Expense"',
        );
        await connection.query(
          'WITH rows AS (SELECT id FROM "Expense") SELECT * FROM rows',
        );
        expect(send).not.toHaveBeenCalled();

        // A data-modifying CTE still triggers the derived drain wake.
        await connection.query(
          'WITH updated AS (UPDATE "Expense" SET "cost" = 1 RETURNING id) SELECT * FROM updated',
        );
        expect(send).toHaveBeenCalledTimes(1);
        connection.release();
      },
    );
  });

  it("attributes a failed slow query to its starting phase without retaining payloads", async () => {
    const secret = "private payload";
    let clock = 0;
    const now = vi.spyOn(performance, "now").mockImplementation(() => clock);
    const client = fromPartial<pg.PoolClient>({
      query: vi
        .fn()
        .mockImplementationOnce(async () => {
          clock += 20;
          return queryResult();
        })
        .mockImplementationOnce(async () => {
          clock += 310;
          throw new Error(secret);
        }),
      release: vi.fn(),
    });
    const pool = tracePool(
      fromPartial<pg.Pool>({
        query: vi.fn(),
        connect: vi.fn(async () => client),
      }),
      "strong",
    );

    try {
      await withDatabaseOperationMetrics(async (metrics) => {
        await pool.query("SELECT $1", [secret]);
        expect(metrics.slowestQueryId).toBeUndefined();
        await expect(
          withDatabasePhase("shipments", () =>
            pool.query({
              text: `SELECT '${secret}' FROM t WHERE id = $1 FOR UPDATE`,
              values: [secret],
            }),
          ),
        ).rejects.toThrow(secret);
        expect(metrics).toMatchObject({
          queryCount: 2,
          queryMaxDurationMs: 310,
          slowestQueryId: expect.stringMatching(/^lock:row#[0-9a-f]{8}$/),
          slowestQueryPhase: "shipments",
        });
        expect(JSON.stringify(metrics)).not.toContain(secret);
      });
    } finally {
      now.mockRestore();
    }
  });
});
