import {
  drizzle as drizzleNodePostgres,
  nodePgRawTextTypes,
} from "drizzle-orm/node-postgres";
// oxlint-disable-next-line no-restricted-imports -- the request-scoped database runtime owns the Worker's pg Pool.
import { Pool } from "pg";

import { Database } from "./db/database";
import {
  createDatabase,
  resolveDatabaseRuntime,
  type DatabaseClient,
  type DatabaseRuntime,
} from "./db/database-runtime";
import { createDatabaseClientConstructor } from "./db/db-pg-client";
import {
  acquireTracedConnection,
  attachPoolErrorListener,
  type RequestDbRole,
  shouldEvictClient,
  tracePool,
} from "./db/db-pg-tracing";
import { DatabaseRuntimeResolver } from "./db/db-runtime-resolver";
import {
  getRequestDbScope,
  withInvocationDb,
  withRequestDb,
} from "./db/request-scope";

export { Database, withInvocationDb, withRequestDb };

const runtimeForClient = (client: DatabaseClient): DatabaseRuntime => ({
  client,
  withConnection: (fn) => fn(client),
});

const runtimeForPool = (
  pool: Pool,
  role: RequestDbRole,
  originStatementTimeoutMs?: number,
): DatabaseRuntime => {
  const openSockets = new Set<Promise<void>>();
  pool.on("connect", (client) => {
    const closed = new Promise<void>((resolve) => client.once("end", resolve));
    openSockets.add(closed);
    void closed.then(() => {
      openSockets.delete(closed);
    });
  });
  const tracedPool = tracePool(pool, role, originStatementTimeoutMs);
  const client = drizzleNodePostgres({
    client: tracedPool,
    paramsInErrors: true,
  });
  return {
    client,
    close: async () => {
      // pg-pool resolves end() as soon as idle clients are removed from its
      // array, before their asynchronous Client.end() sockets actually close.
      await pool.end();
      await Promise.all(openSockets);
    },
    withConnection: async (fn) => {
      const connection = await acquireTracedConnection(tracedPool, false);
      let failed: unknown;
      try {
        return await fn(
          drizzleNodePostgres({
            client: connection,
            paramsInErrors: true,
          }),
        );
      } catch (error) {
        failed = error;
        throw error;
      } finally {
        if (failed !== undefined && shouldEvictClient(failed)) {
          connection.release(true);
        } else {
          connection.release();
        }
      }
    },
  };
};

const createPoolRuntime = (
  connectionString: string,
  max: number,
  role: RequestDbRole,
  nextClientOrdinal?: () => number,
  idleTimeoutMillis?: number,
  connectionTimeoutMillis?: number,
  originStatementTimeoutMs?: number,
): DatabaseRuntime => {
  const pool = new Pool({
    connectionString,
    max,
    // Raw `execute` rows keep date, timestamp and interval values as Postgres
    // text, the same decoding Drizzle applies per query to its mapped reads.
    types: nodePgRawTextTypes,
    ...(connectionTimeoutMillis !== undefined && { connectionTimeoutMillis }),
    ...(idleTimeoutMillis !== undefined && { idleTimeoutMillis }),
    Client: createDatabaseClientConstructor(role, nextClientOrdinal),
  });
  attachPoolErrorListener(pool, role);
  return runtimeForPool(pool, role, originStatementTimeoutMs);
};

declare const __CF_WORKERS__: boolean | undefined;
const isCloudflareWorkerBuild = (
  // oxlint-disable-next-line unicorn/no-typeof-undefined -- compile-time Vite define absent under Node/Vitest.
  flag: boolean | undefined = typeof __CF_WORKERS__ === "undefined"
    ? undefined
    : __CF_WORKERS__,
): flag is true => flag === true;
const isCFWorkers = isCloudflareWorkerBuild();

const MODULE_DATABASE_RUNTIME = Symbol.for("cubby.database.runtime");
interface GlobalDatabaseRuntime {
  [MODULE_DATABASE_RUNTIME]?: DatabaseRuntime;
}
const globalForDatabase: typeof globalThis & GlobalDatabaseRuntime = globalThis;

let moduleRuntime: DatabaseRuntime | undefined;
if (!isCFWorkers) {
  const databaseUrl = process.env.E2E_DATABASE_URL || process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required outside Cloudflare Workers");
  }
  moduleRuntime =
    globalForDatabase[MODULE_DATABASE_RUNTIME] ??
    createPoolRuntime(databaseUrl, 25, "strong");
  if (process.env.NODE_ENV !== "production") {
    globalForDatabase[MODULE_DATABASE_RUNTIME] = moduleRuntime;
  }
}

const runtimeResolver = new DatabaseRuntimeResolver({
  requestScope: getRequestDbScope,
  moduleRuntime: () => moduleRuntime,
  createRuntime: createPoolRuntime,
});

const strongDatabase = createDatabase(() => runtimeResolver.resolve("strong"));
export const db = strongDatabase;

/** Explicitly approved briefly stale reads use the request's stale binding. */
export const boundedStaleDb = createDatabase(() =>
  runtimeResolver.resolve("bounded-stale"),
);

/**
 * Better Auth needs Drizzle's query-builder methods at configuration time.
 * These concrete getters bind each operation to the current strong request
 * client when Better Auth actually invokes it; no dynamic property proxy is
 * involved, and the supplied auth schema means it never reads Drizzle `_`.
 */
export const drizzle = {
  get select() {
    const client = resolveDatabaseRuntime(strongDatabase).client;
    return client.select.bind(client);
  },
  get insert() {
    const client = resolveDatabaseRuntime(strongDatabase).client;
    return client.insert.bind(client);
  },
  get update() {
    const client = resolveDatabaseRuntime(strongDatabase).client;
    return client.update.bind(client);
  },
  get delete() {
    const client = resolveDatabaseRuntime(strongDatabase).client;
    return client.delete.bind(client);
  },
  get transaction() {
    const client = resolveDatabaseRuntime(strongDatabase).client;
    return client.transaction.bind(client);
  },
};

/**
 * Run `fn` with a Database bound to one checked-out connection. No transaction
 * is opened; independent reads merely share the same physical connection.
 */
export const withConnection = async <T>(
  database: Database,
  fn: (scoped: Database) => Promise<T>,
): Promise<T> =>
  resolveDatabaseRuntime(database).withConnection(async (client) => {
    const runtime = runtimeForClient(client);
    return await fn(createDatabase(() => runtime));
  });

export type DrizzleClient = DatabaseClient;
export type DrizzleTransaction = Parameters<
  Parameters<DrizzleClient["transaction"]>[0]
>[0];
