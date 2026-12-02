import { AsyncLocalStorage } from "node:async_hooks";

import type { Database } from "../src/server/db/database";
import {
  createDatabase,
  resolveDatabaseRuntime,
  type DatabaseRuntime,
} from "../src/server/db/database-runtime";

const urls = new WeakMap<Database, string>();
const request = new AsyncLocalStorage<{ handle: Database; strong: Database }>();

/** Use the production root for request routing, including its bounded-stale peer. */
export function mcpFixtureRoot(handle: Database | null | undefined) {
  const active = request.getStore();
  return active && active.handle === handle ? active.strong : handle;
}

/** The synthetic fixture uses its ordinary pool outside an MCP request. */
export function fixtureDatabase(
  runtime: DatabaseRuntime,
  url: string,
): Database {
  const handle: Database = createDatabase(() => {
    const active = request.getStore();
    return active?.handle === handle
      ? resolveDatabaseRuntime(active.strong)
      : runtime;
  });
  urls.set(handle, url);
  return handle;
}

export async function withMcpRequestDatabase<T>(
  handle: Database | null | undefined,
  call: () => Promise<T>,
): Promise<T> {
  const url = handle && urls.get(handle);
  if (!url || !handle) return call();
  const { db, withRequestDb } = await import("../src/server/db");
  let result!: T;
  await withRequestDb(
    { strong: url, boundedStale: url, singleConnectionPerRole: true },
    async () => {
      result = await request.run({ handle, strong: db }, call);
      return new Response(null);
    },
  );
  return result;
}
