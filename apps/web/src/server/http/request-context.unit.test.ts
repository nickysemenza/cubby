import { parseEntityId, runEntityId } from "@cubby/schemas/identifiers";
import { testUserId } from "@cubby/schemas/testing";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vite-plus/test";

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
const suppressedInstallId = parseEntityId(
  "deviceInstall",
  "00000000-0000-4000-8000-000000000023",
);
const retryInstallId = parseEntityId(
  "deviceInstall",
  "00000000-0000-4000-8000-000000000024",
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

  it("resolves live device ids via a plain SELECT without scheduling an UPDATE when lastSeenAt is fresh", async () => {
    const database = makeExecuteDb(async () => ({
      rows: [
        {
          deviceId,
          deviceInstallId,
          lastSeenAt: "2026-05-01 11:58:00.000",
        },
      ],
    }));
    const waitUntil: Promise<unknown>[] = [];

    const resolved = await runWithExecutionCtx(
      { waitUntil: (task) => waitUntil.push(task) },
      () =>
        resolveRequestDevice(
          database.database,
          new Headers({ "x-cubby-device": "INSTALL-ABC" }),
          {
            bumpLastSeen: true,
            now,
          },
        ),
    );

    expect(resolved).toEqual({ deviceId, deviceInstallId });
    expect(database.queries).toHaveLength(1);
    expect(database.queries[0]).toContain("SELECT");
    expect(database.queries[0]).not.toMatch(/\bUPDATE\b|\bWITH\b/iu);
    expect(waitUntil).toHaveLength(0);
  });

  it("returns device ids synchronously and schedules a throttled afterResponse UPDATE when stale", async () => {
    let releaseUpdate!: () => void;
    let updateSettled = false;
    const updateStarted = new Promise<void>((resolve) => {
      releaseUpdate = resolve;
    });
    const database = makeExecuteDb(async (sqlText) => {
      if (sqlText.includes("UPDATE")) {
        await updateStarted;
        updateSettled = true;
        return { rows: [] };
      }
      return {
        rows: [
          {
            deviceId,
            deviceInstallId,
            lastSeenAt: "2026-05-01 11:50:00.000",
          },
        ],
      };
    });
    const waitUntil: Promise<unknown>[] = [];

    const resolved = await runWithExecutionCtx(
      { waitUntil: (task) => waitUntil.push(task) },
      () =>
        resolveRequestDevice(
          database.database,
          new Headers({ "x-cubby-device": "install-stale" }),
          {
            bumpLastSeen: true,
            now,
          },
        ),
    );

    // Resolved immediately before the deferred write settles.
    expect(resolved).toEqual({ deviceId, deviceInstallId });
    expect(updateSettled).toBe(false);
    expect(database.queries[0]).toContain("SELECT");
    expect(database.queries[0]).not.toMatch(/\bUPDATE\b|\bWITH\b/iu);
    expect(waitUntil).toHaveLength(1);

    releaseUpdate();
    await Promise.all(waitUntil);
    expect(updateSettled).toBe(true);

    expect(database.queries).toHaveLength(2);
    expect(database.queries[1]).toContain('UPDATE "DeviceInstall"');
    expect(database.queries[1]).toContain('di."lastSeenAt" <=');
    const updateCall = database.execute.mock.calls[1];
    if (!updateCall) throw new Error("Expected a device touch");
    expect(dialect.sqlToQuery(updateCall[0]).params).toEqual([
      deviceInstallId,
      300_000,
    ]);
  });

  it("suppresses duplicate in-isolate lastSeenAt writes within the 5-minute window while keeping authoritative SELECT lookups", async () => {
    const database = makeExecuteDb(async (sqlText) => {
      if (sqlText.includes("UPDATE")) return { rows: [] };
      return {
        rows: [
          {
            deviceId,
            deviceInstallId: suppressedInstallId,
            lastSeenAt: "2026-05-01 11:50:00.000",
          },
        ],
      };
    });
    const waitUntil: Promise<unknown>[] = [];

    // Two rapid requests within 5 minutes both run the authoritative SELECT,
    // but only the first schedules an afterResponse UPDATE.
    await runWithExecutionCtx(
      { waitUntil: (task) => waitUntil.push(task) },
      async () => {
        await resolveRequestDevice(
          database.database,
          new Headers({ "x-cubby-device": "install-burst" }),
          { bumpLastSeen: true, now },
        );
        await resolveRequestDevice(
          database.database,
          new Headers({ "x-cubby-device": "install-burst" }),
          {
            bumpLastSeen: true,
            now: new Date(now.getTime() + 60_000),
          },
        );
      },
    );
    await Promise.all(waitUntil);

    expect(
      database.queries.filter((query) => query.includes("SELECT")),
    ).toHaveLength(2);
    expect(
      database.queries.filter((query) => query.includes("UPDATE")),
    ).toHaveLength(1);

    // Once the 5-minute throttle window passes, the next request schedules again.
    waitUntil.length = 0;
    await runWithExecutionCtx(
      { waitUntil: (task) => waitUntil.push(task) },
      () =>
        resolveRequestDevice(
          database.database,
          new Headers({ "x-cubby-device": "install-burst" }),
          {
            bumpLastSeen: true,
            now: new Date(now.getTime() + 5 * 60_000),
          },
        ),
    );
    await Promise.all(waitUntil);
    expect(
      database.queries.filter((query) => query.includes("UPDATE")),
    ).toHaveLength(2);
  });

  it("allows retry when a deferred lastSeenAt UPDATE fails", async () => {
    let failUpdate = true;
    const database = makeExecuteDb(async (sqlText) => {
      if (sqlText.includes("UPDATE")) {
        if (failUpdate) {
          failUpdate = false;
          throw new Error("transient write failure");
        }
        return { rows: [] };
      }
      return {
        rows: [
          {
            deviceId,
            deviceInstallId: retryInstallId,
            lastSeenAt: null,
          },
        ],
      };
    });
    const waitUntil: Promise<unknown>[] = [];

    await runWithExecutionCtx(
      { waitUntil: (task) => waitUntil.push(task) },
      () =>
        resolveRequestDevice(
          database.database,
          new Headers({ "x-cubby-device": "install-retry" }),
          { bumpLastSeen: true, now },
        ),
    );
    await Promise.all(waitUntil);

    waitUntil.length = 0;
    await runWithExecutionCtx(
      { waitUntil: (task) => waitUntil.push(task) },
      () =>
        resolveRequestDevice(
          database.database,
          new Headers({ "x-cubby-device": "install-retry" }),
          { bumpLastSeen: true, now: new Date(now.getTime() + 10_000) },
        ),
    );
    await Promise.all(waitUntil);
    expect(
      database.queries.filter((query) => query.includes("UPDATE")),
    ).toHaveLength(2);
  });

  it("skips bumping when bumpLastSeen is false", async () => {
    const database = makeExecuteDb(async () => ({
      rows: [{ deviceId, deviceInstallId, lastSeenAt: null }],
    }));
    const waitUntil: Promise<unknown>[] = [];

    const resolved = await runWithExecutionCtx(
      { waitUntil: (task) => waitUntil.push(task) },
      () =>
        resolveRequestDevice(
          database.database,
          new Headers({ "x-cubby-device": "install-fresh-reg" }),
          {
            bumpLastSeen: false,
            now,
          },
        ),
    );

    expect(resolved).toEqual({ deviceId, deviceInstallId });
    expect(database.queries).toHaveLength(1);
    expect(database.queries[0]).toContain("SELECT");
    expect(database.queries[0]).not.toMatch(/\bUPDATE\b|\bWITH\b/iu);
    expect(waitUntil).toHaveLength(0);
  });
});
