import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it, vi } from "vite-plus/test";

import type { Database } from "~/server/db";

import { getMcpUsageAggregateData, listMcpUsageActivity } from "./mcp-usage";

const dummyDb = fromPartial<Database>({});

const directoryLoader =
  (
    users: Array<{ id: string; name: string | null; email: string }>,
    clients: Array<{ clientId: string; name: string | null }>,
  ) =>
  async () => ({ users, clients });

describe("MCP usage Analytics Engine reads", () => {
  it("returns empty results gracefully when no Cloudflare API token is configured", async () => {
    const fetchSpy = vi.fn<typeof fetch>();

    const aggregate = await getMcpUsageAggregateData(
      dummyDb,
      { window: 30 },
      {
        token: null,
        fetch: fetchSpy,
        loadDirectory: directoryLoader([], []),
      },
    );
    expect(aggregate).toEqual({
      observationStartedAt: null,
      lifetimeTools: [],
      periodTools: [],
      daily: [],
      toolUsers: [],
      toolClients: [],
      userBreakdown: [],
      clientBreakdown: [],
      surfaceBreakdown: [],
      entityBreakdown: [],
      errorGroups: [],
    });

    const activity = await listMcpUsageActivity(
      dummyDb,
      { window: 30, limit: 20 },
      {
        token: null,
        fetch: fetchSpy,
        loadDirectory: directoryLoader([], []),
      },
    );
    expect(activity).toEqual({ entries: [], nextCursor: null });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("aggregates Analytics Engine rows and maps user and OAuth client labels in TypeScript", async () => {
    const loadDirectory = directoryLoader(
      [{ id: "user_1", name: "Alex", email: "alex@example.com" }],
      [{ clientId: "claude-oauth", name: "Claude Desktop" }],
    );

    const queries: string[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      const sql = String(init?.body ?? "");
      queries.push(sql);
      if (sql.includes("GROUP BY toolName, release")) {
        return Response.json({
          data: [
            {
              toolName: "entity_read",
              release: "old111",
              calls: "2",
              firstUsedAt: "2026-12-01 10:00:00",
              lastUsedAt: "2026-12-02 10:00:00",
            },
            {
              toolName: "entity_read",
              release: "new222",
              calls: 3,
              firstUsedAt: "2026-12-03 10:00:00",
              lastUsedAt: "2026-12-04 10:00:00",
            },
          ],
        });
      }
      if (sql.includes("AS failure")) {
        return Response.json({
          data: [
            {
              toolName: "entity_read",
              calls: "5",
              successes: "4",
              errors: "1",
              input: "1",
              refusal: "0",
              failure: "0",
            },
          ],
        });
      }
      if (sql.includes("toStartOfInterval")) {
        // 2026-12-04 07:00 UTC is 2026-12-03 23:00 PST; 09:00 UTC is 2026-12-04 01:00 PST.
        return Response.json({
          data: [
            {
              toolName: "entity_read",
              hourBucket: "2026-12-04 07:00:00",
              success: 2,
              error: 0,
              total: 2,
            },
            {
              toolName: "entity_read",
              hourBucket: "2026-12-04 09:00:00",
              success: 2,
              error: 1,
              total: 3,
            },
          ],
        });
      }
      if (sql.includes("GROUP BY toolName, userId")) {
        return Response.json({
          data: [{ toolName: "entity_read", userId: "user_1", calls: 5 }],
        });
      }
      if (sql.includes("GROUP BY toolName, action, surface")) {
        return Response.json({
          data: [
            {
              toolName: "purchase_import",
              action: "mail_search",
              surface: "in_app_agent",
              errorKind: "refusal",
              errorReason: "MAIL_SEARCH_SCOPE",
              calls: "2",
            },
            {
              toolName: "entity_read",
              action: "",
              surface: "external_mcp",
              errorKind: "input",
              errorReason: "",
              calls: 3,
            },
            {
              toolName: "entity_read",
              action: "",
              surface: "retired_surface",
              errorKind: "failure",
              errorReason: "",
              calls: 9,
            },
          ],
        });
      }
      if (sql.includes("GROUP BY toolName, clientId")) {
        return Response.json({
          data: [
            {
              toolName: "entity_read",
              clientId: "claude-oauth",
              forwardedClient: "claude-code",
              calls: 3,
            },
            {
              toolName: "entity_read",
              clientId: "cubby-agent",
              forwardedClient: "",
              calls: 2,
            },
          ],
        });
      }
      return Response.json({
        data: [
          {
            surface: "external_mcp",
            entity: "product",
            attributionOnly: 0,
            calls: 3,
          },
          { surface: "in_app_agent", entity: "", attributionOnly: 0, calls: 2 },
          {
            surface: "external_mcp",
            entity: "recipe",
            attributionOnly: 1,
            calls: 1,
          },
        ],
      });
    });

    const result = await getMcpUsageAggregateData(
      dummyDb,
      { window: 30 },
      {
        token: "synthetic-token",
        fetch: fetchMock,
        loadDirectory,
      },
    );

    expect(queries).toHaveLength(7);
    expect(result.errorGroups).toEqual([
      {
        toolName: "entity_read",
        action: null,
        surface: "external_mcp",
        errorKind: "input",
        errorReason: null,
        count: 3,
      },
      {
        toolName: "purchase_import",
        action: "mail_search",
        surface: "in_app_agent",
        errorKind: "refusal",
        errorReason: "MAIL_SEARCH_SCOPE",
        count: 2,
      },
    ]);
    expect(result.observationStartedAt?.toISOString()).toBe(
      "2026-12-01T10:00:00.000Z",
    );
    expect(result.lifetimeTools).toEqual([
      {
        toolName: "entity_read",
        calls: 5,
        firstUsedAt: new Date("2026-12-01T10:00:00.000Z"),
        lastUsedAt: new Date("2026-12-04T10:00:00.000Z"),
        lastRelease: "new222",
      },
    ]);
    expect(result.daily).toEqual([
      {
        toolName: "entity_read",
        day: "2026-12-03",
        success: 2,
        error: 0,
        total: 2,
      },
      {
        toolName: "entity_read",
        day: "2026-12-04",
        success: 2,
        error: 1,
        total: 3,
      },
    ]);
    expect(result.userBreakdown).toEqual([
      { key: "user_1", label: "Alex", count: 5 },
    ]);
    expect(result.clientBreakdown).toEqual([
      {
        key: "claude-oauth::claude-code",
        label: "Claude Desktop · claude-code",
        count: 3,
      },
      { key: "cubby-agent", label: "Cubby in-app agent", count: 2 },
    ]);
    expect(result.surfaceBreakdown).toEqual([
      { key: "external_mcp", label: "External MCP", count: 3 },
      { key: "in_app_agent", label: "In-app agent", count: 2 },
    ]);
    expect(result.entityBreakdown).toEqual([
      { key: "product", label: "product", count: 3 },
      { key: "unknown", label: "Unattributed", count: 2 },
      { key: "recipe", label: "recipe", count: 1 },
    ]);
  });

  it("filters every aggregate read to one surface", async () => {
    const queries: string[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      queries.push(String(init?.body ?? ""));
      return Response.json({ data: [] });
    });

    await getMcpUsageAggregateData(
      dummyDb,
      { window: 30, surface: "in_app_agent" },
      {
        token: "synthetic-token",
        fetch: fetchMock,
        loadDirectory: directoryLoader([], []),
      },
    );

    expect(queries).toHaveLength(7);
    for (const sql of queries) {
      expect(sql).toContain("blob5 = 'in_app_agent'");
    }
  });

  it("lists filtered MCP activity with keyset cursor pagination", async () => {
    const loadDirectory = directoryLoader(
      [{ id: "user_1", name: "Alex", email: "alex@example.com" }],
      [{ clientId: "claude-oauth", name: "Claude Desktop" }],
    );

    const capturedSql: string[] = [];
    const [newest, older] = [
      {
        timestamp: "2026-12-04 16:00:00",
        id: "22222222-2222-4222-8222-222222222222",
        toolName: "entity_read",
        outcome: "success",
        action: "",
        errorKind: "",
        errorReason: "",
        surface: "external_mcp",
        userId: "user_1",
        clientId: "claude-oauth",
        forwardedClient: "claude-code",
        entity: "product",
        release: "abc1234",
        registeredAtCall: 1,
      },
      {
        timestamp: "2026-12-04 15:59:00",
        id: "11111111-1111-4111-8111-111111111111",
        toolName: "entity_read",
        outcome: "error",
        action: "mail_resolve",
        errorKind: "refusal",
        errorReason: "MAIL_EVIDENCE_STALE",
        surface: "external_mcp",
        userId: "user_1",
        clientId: "",
        entity: "",
        release: "abc1234",
        registeredAtCall: 0,
      },
    ] as const;
    const incompatible = {
      ...newest,
      id: "older-schema-row",
      timestamp: "2026-12-04 15:59:30",
    };
    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      capturedSql.push(String(init?.body ?? ""));
      return Response.json({
        data:
          capturedSql.length === 1
            ? [newest, incompatible]
            : capturedSql.length === 2
              ? [incompatible, older]
              : [older],
      });
    });

    const page1 = await listMcpUsageActivity(
      dummyDb,
      {
        window: 30,
        toolName: "entity_read",
        entity: "product",
        limit: 1,
      },
      { token: "synthetic-token", fetch: fetchMock, loadDirectory },
    );

    expect(page1.entries).toHaveLength(1);
    expect(page1.entries[0]).toEqual({
      id: "22222222-2222-4222-8222-222222222222",
      toolName: "entity_read",
      outcome: "success",
      action: null,
      errorKind: null,
      errorReason: null,
      registeredAtCall: true,
      surface: "external_mcp",
      entity: "product",
      release: "abc1234",
      occurredAt: new Date("2026-12-04T16:00:00.000Z"),
      ingestedAt: new Date("2026-12-04T16:00:00.000Z"),
      user: { id: "user_1", name: "Alex", email: "alex@example.com" },
      client: {
        id: "claude-oauth",
        name: "Claude Desktop",
        forwardedClient: "claude-code",
      },
    });
    expect(page1.nextCursor).toBeTruthy();

    const page2 = await listMcpUsageActivity(
      dummyDb,
      {
        window: 30,
        cursor: page1.nextCursor ?? undefined,
        toolName: "entity_read",
        entity: "product",
        limit: 1,
      },
      { token: "synthetic-token", fetch: fetchMock, loadDirectory },
    );
    expect(page2.entries).toEqual([]);
    expect(page2.nextCursor).toBeTruthy();
    expect(capturedSql[1]).toContain(
      "timestamp < toDateTime(1796400000) OR (timestamp = toDateTime(1796400000) AND blob1 < '22222222-2222-4222-8222-222222222222')",
    );
    const page3 = await listMcpUsageActivity(
      dummyDb,
      {
        window: 30,
        cursor: page2.nextCursor ?? undefined,
        action: "mail_resolve",
        errorKind: "refusal",
        errorReason: "MAIL_EVIDENCE_STALE",
        forwardedClient: "claude-code",
        limit: 1,
      },
      { token: "synthetic-token", fetch: fetchMock, loadDirectory },
    );
    expect(capturedSql[2]).toContain("blob1 < 'older-schema-row'");
    expect(capturedSql[2]).toContain("blob9 = 'mail_resolve'");
    expect(capturedSql[2]).toContain("blob4 = 'refusal'");
    expect(capturedSql[2]).toContain("blob12 = 'MAIL_EVIDENCE_STALE'");
    expect(capturedSql[2]).toContain("blob13 = 'claude-code'");
    expect(page3.entries[0]).toMatchObject({
      action: "mail_resolve",
      errorKind: "refusal",
      errorReason: "MAIL_EVIDENCE_STALE",
    });
    expect(page3.nextCursor).toBeNull();
  });

  it("tie-breaks lastRelease deterministically when two releases share the same lastUsedAt second", async () => {
    const loadDirectory = directoryLoader([], []);
    const runWithOrder = async (releases: [string, string]) => {
      const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
        const sql = String(init?.body ?? "");
        if (sql.includes("GROUP BY toolName, release")) {
          return Response.json({
            data: releases.map((release) => ({
              toolName: "entity_read",
              release,
              calls: 1,
              firstUsedAt: "2026-12-04 10:00:00",
              lastUsedAt: "2026-12-04 10:00:00",
            })),
          });
        }
        return Response.json({ data: [] });
      });
      return getMcpUsageAggregateData(
        dummyDb,
        { window: 30 },
        { token: "synthetic-token", fetch: fetchMock, loadDirectory },
      );
    };

    const forward = await runWithOrder(["aaa111", "zzz999"]);
    const reverse = await runWithOrder(["zzz999", "aaa111"]);
    expect(forward.lifetimeTools[0]?.lastRelease).toBe("zzz999");
    expect(reverse.lifetimeTools[0]?.lastRelease).toBe("zzz999");
  });
});
