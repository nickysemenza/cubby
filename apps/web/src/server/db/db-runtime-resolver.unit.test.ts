import { drizzle } from "drizzle-orm/node-postgres";
import { describe, expect, it } from "vite-plus/test";

import type { DatabaseRuntime } from "./database-runtime";
import type { RequestDbRole } from "./db-pg-tracing";
import {
  DatabaseRuntimeResolver,
  type RequestDatabaseRuntimeScope,
} from "./db-runtime-resolver";

const databaseRuntime = (): DatabaseRuntime => {
  const client = drizzle.mock({
    paramsInErrors: true,
  });
  return { client, withConnection: (fn) => fn(client) };
};

describe("DatabaseRuntimeResolver", () => {
  const resolverFor = (scope: RequestDatabaseRuntimeScope) => {
    const calls: Array<{
      connectionString: string;
      maxConnections: number;
      role: RequestDbRole;
    }> = [];
    const resolver = new DatabaseRuntimeResolver({
      requestScope: () => scope,
      moduleRuntime: () => undefined,
      createRuntime: (connectionString, maxConnections, role) => {
        calls.push({ connectionString, maxConnections, role });
        return databaseRuntime();
      },
    });
    return { calls, resolver };
  };
  const connections = {
    strong: "postgresql://strong.example/cubby",
    boundedStale: "postgresql://stale.example/cubby",
  };

  it.each([
    [false, 2],
    [true, 1],
  ] as const)(
    "routes both HTTP bindings independently with MCP=%s and a cached cap of %i",
    (mcp, max) => {
      const { calls, resolver } = resolverFor({
        kind: "http",
        connections: { ...connections, mcp },
        runtimes: {},
      });
      expect(calls).toEqual([]);
      const strong = resolver.resolve("strong");
      expect(resolver.resolve("strong")).toBe(strong);
      const stale = resolver.resolve("bounded-stale");
      expect(resolver.resolve("bounded-stale")).toBe(stale);
      expect(stale).not.toBe(strong);
      expect(calls).toEqual([
        {
          connectionString: connections.strong,
          maxConnections: 2,
          role: "strong",
        },
        {
          connectionString: connections.boundedStale,
          maxConnections: max,
          role: "bounded-stale",
        },
      ]);
    },
  );

  it("shares one two-socket pool with a 10s connect timeout between both roles in a background invocation", () => {
    const connectTimeouts: Array<number | undefined> = [];
    const calls: Array<{
      connectionString: string;
      maxConnections: number;
      role: RequestDbRole;
    }> = [];
    const scope: RequestDatabaseRuntimeScope = {
      kind: "background",
      connections,
      runtimes: {},
    };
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
        calls.push({ connectionString, maxConnections, role });
        connectTimeouts.push(connectionTimeoutMs);
        return databaseRuntime();
      },
    });
    const stale = resolver.resolve("bounded-stale");
    expect(resolver.resolve("strong")).toBe(stale);
    expect(calls).toEqual([
      {
        connectionString: connections.strong,
        maxConnections: 2,
        role: "strong",
      },
    ]);
    expect(connectTimeouts).toEqual([10_000]);
  });

  it.each(["http", "background"] as const)(
    "applies a verified strong-login timeout only to HTTP pools in a %s scope",
    (kind) => {
      const timeouts: Array<number | undefined> = [];
      const scope: RequestDatabaseRuntimeScope = {
        kind,
        connections: { ...connections, strongStatementTimeoutMs: 30_000 },
        runtimes: {},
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
      resolver.resolve("strong");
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

    expect(resolver.resolve("strong")).toBe(moduleRuntime);
    expect(resolver.resolve("bounded-stale")).toBe(moduleRuntime);
  });

  it("refuses unscoped Worker access", () => {
    const resolver = new DatabaseRuntimeResolver({
      requestScope: () => undefined,
      moduleRuntime: () => undefined,
      createRuntime: () => databaseRuntime(),
    });

    expect(() => resolver.resolve("strong")).toThrow(
      "wrap the handler with withRequestDb()",
    );
  });
});
