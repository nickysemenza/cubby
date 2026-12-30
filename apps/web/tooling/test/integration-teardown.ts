import { drizzle } from "drizzle-orm/node-postgres";
import { Client, type Pool, type QueryResult, type Submittable } from "pg";
import { afterAll, afterEach, vi } from "vite-plus/test";
import type { DatabaseRuntime } from "../../src/server/db/database-runtime";
import {
  createPostgresPool,
  isExpectedResetPoolError,
} from "../db/postgres-pool";
import { closeTestDb } from "./test-setup";

/**
 * pg 8 queues a query sent to a client that already has one waiting and warns
 * once per process; pg 9 rejects it. Production clients serialize their own
 * queries (`db-pg-tracing.ts`), so this fails any test whose connection skips
 * that wrapper, with the caller's stack rather than a one-time warning.
 */
/** pg's private queue state, read only to mirror its own deprecation check. */
interface PgQueueState {
  _queryQueue: readonly unknown[];
  pipeline?: boolean;
}
type PgQuery = (
  this: Client,
  ...args: never[]
) => Promise<QueryResult> | Submittable | void;

// Vitest can rerun setup in a shared process. Keep the guard and its queue
// together on globalThis so later runs reuse the existing prototype patch.
const pgTestGlobals: typeof globalThis & {
  cubbyPgConcurrentQueries?: Error[];
  cubbyPgUnexpectedPoolErrors?: Error[];
} = globalThis;

const unexpectedPoolErrors = (pgTestGlobals.cubbyPgUnexpectedPoolErrors ??= []);

if (!pgTestGlobals.cubbyPgConcurrentQueries) {
  const concurrentQueries: Error[] = [];
  pgTestGlobals.cubbyPgConcurrentQueries = concurrentQueries;
  const query: PgQuery = Client.prototype.query;
  function guardedQuery(this: Client & PgQueueState, ...args: never[]) {
    if (this._queryQueue.length > 0 && !this.pipeline) {
      // Drizzle and tracing frames fill the default 10 before the caller's.
      const limit = Error.stackTraceLimit;
      Error.stackTraceLimit = 40;
      concurrentQueries.push(
        new Error("Concurrent query on one pg client (pg@9 rejects this)"),
      );
      Error.stackTraceLimit = limit;
    }
    return query.apply(this, args);
  }
  // SAFETY: guardedQuery forwards every overload's arguments unchanged to pg's
  // own query, so it returns whatever that overload returns.
  Client.prototype.query = guardedQuery as typeof Client.prototype.query;
}

afterEach(() => {
  const [first] = pgTestGlobals.cubbyPgConcurrentQueries?.splice(0) ?? [];
  if (first) throw first;
  const [poolError] = unexpectedPoolErrors.splice(0);
  if (poolError) throw poolError;
});

/**
 * `~/server/db`'s module runtime, on a pool the per-test reset owns. The
 * workerd harness points E2E_DATABASE_URL at this file's database, so
 * in-process code that loads `db.ts` afterwards connects there (Better Auth
 * seeds its OAuth resource on import); a plain module pool would leave an idle
 * session the reset refuses to evict (#2529). Connects lazily, where `db.ts`
 * would.
 *
 * `isolate: false` reruns this file per test file but evaluates `db.ts` once
 * per fork, and `db.ts` keeps the first runtime it reads. So the runtime is one
 * object per fork, and each file's `afterAll` ends and clears its pool: the
 * next file reconnects to its own database rather than using an ended pool or
 * keeping one open past its lease.
 */
interface ModuleDatabase {
  runtime: DatabaseRuntime;
  pool?: Pool;
  client?: DatabaseRuntime["client"];
}
const MODULE_DATABASE = Symbol.for("cubby.integration.module-database");
const forkGlobals: typeof globalThis & {
  [MODULE_DATABASE]?: ModuleDatabase;
} = globalThis;
const connectModulePool = (state: ModuleDatabase) => {
  if (state.pool) return state.pool;
  state.pool = createPostgresPool({
    connectionString: process.env.E2E_DATABASE_URL || process.env.DATABASE_URL,
    max: 25,
  });
  // The reset's termination surfaces on the idle client; surface any unrelated error.
  state.pool.on("error", (error: Error) => {
    if (isExpectedResetPoolError(error)) return;
    unexpectedPoolErrors.push(error);
  });
  return state.pool;
};
const createModuleDatabase = (): ModuleDatabase => {
  const state: ModuleDatabase = {
    runtime: {
      get client() {
        return (state.client ??= drizzle({
          client: connectModulePool(state),
          paramsInErrors: true,
        }));
      },
      withConnection: async (fn) => {
        const connection = await connectModulePool(state).connect();
        try {
          return await fn(
            drizzle({
              client: connection,
              paramsInErrors: true,
            }),
          );
        } finally {
          connection.release();
        }
      },
    },
  };
  return state;
};
const moduleDatabase = (forkGlobals[MODULE_DATABASE] ??=
  createModuleDatabase());
Object.assign(globalThis, {
  [Symbol.for("cubby.database.runtime")]: moduleDatabase.runtime,
});

// Keep the kernel's civil clock at Pacific midday while Postgres leases use real elapsed time.
const installDaytime = () =>
  Object.assign(globalThis, {
    [Symbol.for("cubby.test.admission-clock-offset")]:
      Date.parse("2026-01-15T20:00:00Z") - Date.now(),
  });
installDaytime();

/**
 * File-level teardown for the integration project (a vitest `setupFiles`
 * entry, so this `afterAll` is scoped to the whole test file).
 *
 * `withTestDb()` caches one PostgreSQL database per file; this drops it
 * when the file finishes. Registering it here rather than inside `withTestDb()`
 * is what makes it file-scoped — see `closeTestDb`.
 */
afterAll(async () => {
  const pool = moduleDatabase.pool;
  moduleDatabase.pool = undefined;
  moduleDatabase.client = undefined;
  try {
    await pool?.end();
  } finally {
    await closeTestDb();
  }
  const [poolError] = unexpectedPoolErrors.splice(0);
  if (poolError) throw poolError;
});

afterEach(() => {
  installDaytime();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});
