import { drizzle } from "drizzle-orm/node-postgres";
import { describe, expect, it } from "vite-plus/test";

import type { DatabaseRuntime } from "./database-runtime";
import type { RequestDbRole } from "./db-pg-tracing";
import { DatabaseRuntimeResolver, type DbSession } from "./db-runtime-resolver";

const databaseRuntime = (): DatabaseRuntime => {
  const client = drizzle.mock({
    paramsInErrors: true,
  });
  return { client, withConnection: (fn) => fn(client) };
};

describe("DatabaseRuntimeResolver", () => {
  const resolverFor = (scope: DbSession) => {
    const calls: Array<{
      connectionString: string;
      maxConnections: number;
      role: RequestDbRole;
      connectionTimeoutMs: number | undefined;
    }> = [];
    const resolver = new DatabaseRuntimeResolver({
      requestScope: () => scope,
      moduleRuntime: () => undefined,
      createRuntime: (
        connectionString,
        maxConnections,
        role,
        _ordinal,
        _idle,
        connectionTimeoutMs,
      ) => {
        calls.push({
          connectionString,
          maxConnections,
          role,
          connectionTimeoutMs,
        });
        return databaseRuntime();
      },
    });
    return { calls, resolver };
  };
  const connections = {
    connectionString: "postgresql://interactive.example/cubby",
  };

  it.each([
    [false, undefined],
    [true, 5_000],
  ] as const)(
    "lazily opens one four-socket interactive pool for HTTP requests with MCP=%s",
    (mcp, expectedTimeout) => {
      const { calls, resolver } = resolverFor({
        kind: "http",
        connections: { ...connections, mcp },
      });
      expect(calls).toEqual([]);
      const runtime = resolver.resolve();
      expect(resolver.resolve()).toBe(runtime);
      expect(calls).toEqual([
        {
          connectionString: connections.connectionString,
          maxConnections: 4,
          role: "strong",
          connectionTimeoutMs: expectedTimeout,
        },
      ]);
    },
  );

  it("opens one two-socket bulkhead pool with a 10s connect timeout for background invocations", () => {
    const { calls, resolver } = resolverFor({
      kind: "background",
      connections: {
        connectionString: "postgresql://background.example/cubby",
      },
    });
    const runtime = resolver.resolve();
    expect(resolver.resolve()).toBe(runtime);
    expect(calls).toEqual([
      {
        connectionString: "postgresql://background.example/cubby",
        maxConnections: 2,
        role: "background",
        connectionTimeoutMs: 10_000,
      },
    ]);
  });

  it.each(["http", "background"] as const)(
    "applies a verified strong-login timeout only to HTTP pools in a %s scope",
    (kind) => {
      const timeouts: Array<number | undefined> = [];
      const scope: DbSession = {
        kind,
        connections: { ...connections, statementTimeoutMs: 30_000 },
      };
      const resolver = new DatabaseRuntimeResolver({
        requestScope: () => scope,
        moduleRuntime: () => undefined,
        createRuntime: (
          _connection,
          _max,
          _role,
          _ordinal,
          _idle,
          _checkout,
          originTimeout,
        ) => {
          timeouts.push(originTimeout);
          return databaseRuntime();
        },
      });
      resolver.resolve();
      expect(timeouts).toEqual([kind === "http" ? 30_000 : undefined]);
    },
  );

  it("uses the shared module runtime outside a Worker request", () => {
    const moduleRuntime = databaseRuntime();
    const resolver = new DatabaseRuntimeResolver({
      requestScope: () => undefined,
      moduleRuntime: () => moduleRuntime,
      createRuntime: () => {
        throw new Error("module resolution must not create a request pool");
      },
    });

    expect(resolver.resolve()).toBe(moduleRuntime);
  });

  it("refuses unscoped Worker access", () => {
    const resolver = new DatabaseRuntimeResolver({
      requestScope: () => undefined,
      moduleRuntime: () => undefined,
      createRuntime: () => databaseRuntime(),
    });

    expect(() => resolver.resolve()).toThrow(
      "wrap the handler with withRequestDb()",
    );
  });
});
