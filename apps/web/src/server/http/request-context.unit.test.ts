import { parseEntityId, runEntityId } from "@cubby/schemas/identifiers";
import { testUserId } from "@cubby/schemas/testing";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vite-plus/test";

import { STRONG_READ_HEADER } from "~/lib/read-consistency";
import { runWithExecutionCtx } from "~/server/cf-env";
import {
  createDatabase,
  type DatabaseClient,
} from "~/server/db/database-runtime";
import {
  createRequestContext,
  isDeviceLastSeenStale,
  resolveRequestDevice,
  type RequestActor,
} from "~/server/http/request-context";

const userId = testUserId("attribution-user");
const runId = runEntityId.parse("00000000-0000-4000-8000-000000000001");
const deviceId = parseEntityId(
  "device",
  "00000000-0000-4000-8000-000000000011",
);
const deviceInstallId = parseEntityId(
  "deviceInstall",
  "00000000-0000-4000-8000-000000000022",
);
const dialect = new PgDialect();

function makeExecuteDb(
  handler: (sqlText: string) => Promise<{ rows: Record<string, unknown>[] }>,
) {
  const queries: string[] = [];
  const execute = vi.fn(async (query: SQL) => {
    const sqlText = dialect.sqlToQuery(query).sql;
    queries.push(sqlText);
    return handler(sqlText);
  });
  const client = { execute };
  const database = createDatabase(() => ({
    client: client as unknown as DatabaseClient,
    withConnection: (fn) => fn(client as unknown as DatabaseClient),
  }));
  return { database, execute, queries };
}

// Every audit row and run copies these fields from the request actor. A
// verified-credential field silently dropped here (as the MCP client id once
// was) makes Claude, ChatGPT and the purchase agent's writes indistinguishable.
describe("createRequestContext caller attribution", () => {
  it.each<[string, RequestActor, object]>([
    [
      "an MCP client scoped to a run",
      {
        userId,
        sessionId: null,
        channel: "mcp",
        oauthClientId: "client-a",
        runId,
      },
      { channel: "mcp", oauthClientId: "client-a", runId },
    ],
    [
      "an MCP client that reports its app",
      {
        userId,
        sessionId: null,
        channel: "mcp",
        oauthClientId: "client-a",
        clientName: "synthetic-client/1.0",
      },
      { oauthClientId: "client-a", clientName: "synthetic-client/1.0" },
    ],
    [
      "an API key",
      { userId, sessionId: null, channel: "api" },
      { channel: "api", oauthClientId: null, runId: null, deviceId: null },
    ],
  ])("keeps the attribution of %s", async (_, actor, expected) => {
    const context = await createRequestContext({
      headers: new Headers(),
      actor,
    });
    expect(context.actorContext).toMatchObject({ userId, ...expected });
  });
});

describe("resolveRequestDevice read-path decoupling", () => {
  const now = new Date("2026-05-01T12:00:00.000Z");

  it("parses both Date values and Postgres UTC timestamp strings for staleness", () => {
    expect(
      isDeviceLastSeenStale("2026-05-01 11:57:00.000", now.getTime()),
    ).toBe(false);
    expect(
      isDeviceLastSeenStale("2026-05-01 11:55:00.000", now.getTime()),
    ).toBe(true);
    expect(
      isDeviceLastSeenStale(
        new Date("2026-05-01T11:55:00.000Z"),
        now.getTime(),
      ),
    ).toBe(true);
    expect(isDeviceLastSeenStale(null, now.getTime())).toBe(true);
  });

  it("resolves live device ids via a plain SELECT on readDb without touching strongDb when lastSeenAt is fresh", async () => {
    const readDb = makeExecuteDb(async () => ({
      rows: [
        {
          deviceId,
          deviceInstallId,
          lastSeenAt: "2026-05-01 11:58:00.000",
        },
      ],
    }));
    const strongDb = makeExecuteDb(async () => ({ rows: [] }));
    const waitUntil: Promise<unknown>[] = [];

    const resolved = await runWithExecutionCtx(
      { waitUntil: (task) => waitUntil.push(task) },
      () =>
        resolveRequestDevice(
          strongDb.database,
          new Headers({ "x-cubby-device": "INSTALL-ABC" }),
          {
            readDb: readDb.database,
            bumpLastSeen: true,
            now,
          },
        ),
    );

    expect(resolved).toEqual({ deviceId, deviceInstallId });
    expect(readDb.queries).toHaveLength(1);
    expect(readDb.queries[0]).toContain("SELECT");
    expect(readDb.queries[0]).not.toMatch(/\bUPDATE\b|\bWITH\b/iu);
    expect(strongDb.execute).not.toHaveBeenCalled();
    expect(waitUntil).toHaveLength(0);
  });

  it("returns device ids synchronously and schedules a throttled afterResponse UPDATE on strongDb when stale", async () => {
    const readDb = makeExecuteDb(async () => ({
      rows: [
        {
          deviceId,
          deviceInstallId,
          lastSeenAt: "2026-05-01 11:50:00.000",
        },
      ],
    }));
    let releaseUpdate!: () => void;
    const updateStarted = new Promise<void>((resolve) => {
      releaseUpdate = resolve;
    });
    const strongDb = makeExecuteDb(async () => {
      await updateStarted;
      return { rows: [] };
    });
    const waitUntil: Promise<unknown>[] = [];

    const resolved = await runWithExecutionCtx(
      { waitUntil: (task) => waitUntil.push(task) },
      () =>
        resolveRequestDevice(
          strongDb.database,
          new Headers({ "x-cubby-device": "install-stale" }),
          {
            readDb: readDb.database,
            bumpLastSeen: true,
            now,
          },
        ),
    );

    // Resolved immediately before the deferred strongDb write settles.
    expect(resolved).toEqual({ deviceId, deviceInstallId });
    expect(readDb.queries).toHaveLength(1);
    expect(readDb.queries[0]).not.toMatch(/\bUPDATE\b|\bWITH\b/iu);
    expect(waitUntil).toHaveLength(1);

    releaseUpdate();
    await Promise.all(waitUntil);

    expect(strongDb.queries).toHaveLength(1);
    expect(strongDb.queries[0]).toContain('UPDATE "DeviceInstall"');
    expect(strongDb.queries[0]).toContain('di."lastSeenAt" <=');
    const [query] = strongDb.execute.mock.calls;
    if (!query) throw new Error("Expected a device touch");
    expect(dialect.sqlToQuery(query[0]).params).toEqual([
      deviceInstallId,
      300_000,
    ]);
  });

  it("falls back to strongDb on a bounded-stale miss and skips bumping when bumpLastSeen is false", async () => {
    const readDb = makeExecuteDb(async () => ({ rows: [] }));
    const strongDb = makeExecuteDb(async () => ({
      rows: [{ deviceId, deviceInstallId, lastSeenAt: null }],
    }));
    const waitUntil: Promise<unknown>[] = [];

    const resolved = await runWithExecutionCtx(
      { waitUntil: (task) => waitUntil.push(task) },
      () =>
        resolveRequestDevice(
          strongDb.database,
          new Headers({ "x-cubby-device": "install-fresh-reg" }),
          {
            readDb: readDb.database,
            bumpLastSeen: false,
            now,
          },
        ),
    );

    expect(resolved).toEqual({ deviceId, deviceInstallId });
    expect(readDb.queries).toHaveLength(1);
    expect(strongDb.queries).toHaveLength(1);
    expect(strongDb.queries[0]).toContain("SELECT");
    expect(strongDb.queries[0]).not.toMatch(/\bUPDATE\b|\bWITH\b/iu);
    expect(waitUntil).toHaveLength(0);
  });

  it("uses plain SELECT directly on strongDb when strong read header is set", async () => {
    const strongDb = makeExecuteDb(async () => ({
      rows: [
        {
          deviceId,
          deviceInstallId,
          lastSeenAt: "2026-05-01 11:59:00.000",
        },
      ],
    }));

    const resolved = await resolveRequestDevice(
      strongDb.database,
      new Headers({
        "x-cubby-device": "install-strong",
        [STRONG_READ_HEADER]: "strong",
      }),
      { bumpLastSeen: true, now },
    );

    expect(resolved).toEqual({ deviceId, deviceInstallId });
    expect(strongDb.queries).toHaveLength(1);
    expect(strongDb.queries[0]).toContain("SELECT");
    expect(strongDb.queries[0]).not.toMatch(/\bUPDATE\b|\bWITH\b/iu);
  });
});
