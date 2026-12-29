import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import { withCfEnv } from "~/server/cf-env";

import {
  analyticsCountSchema,
  parseAnalyticsTimestamp,
  queryAnalyticsEngineSql,
  recordDbOperationMetric,
  recordMcpToolCall,
  recordPassPageMetric,
  recordAskCallMetric,
  recordWakeMetric,
  recordGateContentionMetric,
  sqlDateTimeLiteral,
  sqlStringLiteral,
  TELEMETRY_EVENT_INDEX,
} from "./analytics-engine";
import { readDbMetrics } from "./db-metrics";
import { readExecutionMetrics } from "./execution-metrics";

describe("Analytics Engine telemetry", () => {
  it("reads hourly DB quantiles independently of the route table", async () => {
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (_url, init) => {
        const query = String(init?.body);
        if (!query.includes("GROUP BY bucketStart"))
          return Response.json({ data: [] });
        expect(query).toContain(
          "quantileExactWeighted(0.99)(double3, _sample_interval)",
        );
        expect(query).toContain("IF(double10 = 429, _sample_interval, 0)");
        expect(query).toContain("LIMIT 25");
        return Response.json({
          data: [
            {
              bucketStart: "2026-03-04 11:00:00",
              invocations: "18",
              durationMsP50: "30",
              durationMsP95: "80",
              durationMsP99: "125",
              queryActiveWallMsP50: "20",
              queryActiveWallMsP95: "40",
              queryActiveWallMsP99: "65",
              errorCount: "2",
              rateLimitedCount: "1",
            },
          ],
        });
      });
    try {
      const now = new Date("2026-03-04T12:00:00Z");
      const env = fromPartial<Env>({ AI_GATEWAY_API_KEY: "synthetic-token" });
      expect(await withCfEnv(env, () => readDbMetrics(now))).toMatchObject({
        windowStart: "2026-03-03T12:00:00.000Z",
        windowEnd: "2026-03-04T12:00:00.000Z",
        rows: [],
        buckets: [
          {
            bucketStart: "2026-03-04T11:00:00.000Z",
            invocations: 18,
            durationMsP99: 125,
            queryActiveWallMsP99: 65,
            errorCount: 2,
            rateLimitedCount: 1,
          },
        ],
      });
      expect(
        await withCfEnv(fromPartial<Env>({}), () => readDbMetrics(now)),
      ).toMatchObject({
        rows: null,
        buckets: null,
      });
    } finally {
      fetch.mockRestore();
    }
  });

  it("writes one payload-free point per execution and isolates writer failures", () => {
    const writer = { writeDataPoint: vi.fn() };
    recordPassPageMetric(
      {
        name: "fixture.pass",
        outcome: "error",
        durationMs: 442,
        waitCause: "rate_limited",
        quietHours: true,
        noProgress: true,
      },
      writer,
    );
    recordAskCallMetric(
      {
        feature: "fixture.ask",
        tier: "fast",
        rung: "subscription",
        rateLimited: true,
      },
      writer,
    );
    recordWakeMetric({ source: "cron", cronFallback: true }, writer);
    recordGateContentionMetric("mail", writer);
    expect(writer.writeDataPoint.mock.calls.map(([point]) => point)).toEqual([
      {
        indexes: ["pass_page"],
        blobs: ["fixture.pass", "error", "rate_limited", "quiet"],
        doubles: [442, 1],
      },
      {
        indexes: ["ask_call"],
        blobs: ["fixture.ask", "fast", "subscription"],
        doubles: [1],
      },
      { indexes: ["wake"], blobs: ["cron"], doubles: [1] },
      { indexes: ["gate_contention"], blobs: ["mail"], doubles: [] },
    ]);
    writer.writeDataPoint.mockImplementation(() => {
      throw new Error("Synthetic writer failure");
    });
    expect(() =>
      recordWakeMetric({ source: "queue", cronFallback: false }, writer),
    ).not.toThrow();
  });
  it("leaves missing Analytics Engine data empty and buckets repeated Pacific hours independently", async () => {
    const requests = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (_url, init) => {
        const sql = String(init?.body);
        if (sql.includes("AS routineFlag"))
          return Response.json({
            data: [
              {
                route: "queue:cubby-background",
                workload: "queue",
                operations: "derived_snapshot",
                routineFlag: "routine",
                invocations: "2",
                queries: "40",
                acquires: "2",
                maxAcquireMs: "310",
              },
            ],
          });
        if (sql.includes("index1='db_job'"))
          return Response.json({
            data: [
              {
                job: "scheduled_job:fixture",
                runs: "2",
                queries: 9,
                totalQueryMs: 80.4,
              },
            ],
          });
        if (sql.includes("index1='expensive_query'"))
          return Response.json({
            data: [
              {
                queryId: "-1",
                role: "fixture_role",
                query: "select $1",
                calls: 3,
                pagesPerCall: 9000,
                totalPages: 27000,
                share: 0.125,
                meanMs: 22.5,
                lastFlaggedAt: "2026-11-01 18:00:00",
              },
            ],
          });
        if (sql.includes("AS totalQueryMs"))
          return Response.json({
            data: [
              {
                workload: "scheduled",
                route: "cron:0 * * * *",
                invocations: "1",
                queries: "12",
                acquires: "1",
                totalQueryMs: "95",
              },
            ],
          });
        return Response.json({
          data: sql.includes("AS wakeCount")
            ? [
                {
                  hour: "2026-11-01 08:00:00",
                  wakeCount: "3",
                  maxAcquireMs: "420",
                  routine: "2",
                },
                {
                  hour: "2026-11-01 09:00:00",
                  wakeCount: "1",
                  maxAcquireMs: "40",
                  routine: "1",
                },
              ]
            : sql.includes("AS quietNoProgressClaims") &&
                sql.includes("GROUP BY hour")
              ? [
                  {
                    hour: "2026-11-01 08:00:00",
                    quietNoProgressClaims: "4",
                  },
                ]
              : [],
        });
      });
    try {
      expect(
        (await withCfEnv(fromPartial<Env>({}), () => readExecutionMetrics()))
          .neonTimeline,
      ).toEqual([]);
      expect(requests).not.toHaveBeenCalled();
      const rows = await withCfEnv(
        fromPartial<Env>({
          TELEMETRY: { writeDataPoint: vi.fn() },
          AI_GATEWAY_API_KEY: "synthetic-token",
        }),
        () => readExecutionMetrics(new Date("2026-11-01T20:00:00Z")),
      );
      expect(requests).toHaveBeenCalledTimes(11);
      expect(rows.quietWakes).toEqual([
        {
          route: "queue:cubby-background",
          workload: "queue",
          operations: "derived_snapshot",
          routine: true,
          invocations: 2,
          queries: 40,
          acquires: 2,
          maxAcquireMs: 310,
        },
      ]);
      expect(rows.queueWorkloads).toMatchObject([
        { workload: "scheduled", queries: 12, totalQueryMs: 95 },
      ]);
      expect(rows.jobWorkloads).toEqual([
        {
          job: "scheduled_job:fixture",
          runs: 2,
          queries: 9,
          totalQueryMs: 80,
        },
      ]);
      expect(rows.expensiveQueries).toMatchObject([
        { share: 0.125, lastFlaggedAt: "2026-11-01T18:00:00.000Z" },
      ]);
      const quietSql = requests.mock.calls
        .map(([, init]) => String(init?.body))
        .find((sql) => sql.includes("AS routineFlag"));
      // 2026-11-01 is the DST fall-back day: 23:00–07:00 PT spans 06:00–15:00 UTC.
      expect(quietSql).toContain(
        `timestamp>=${sqlDateTimeLiteral(new Date("2026-11-01T06:00:00Z"))}`,
      );
      expect(quietSql).toContain(
        `timestamp<${sqlDateTimeLiteral(new Date("2026-11-01T15:00:00Z"))}`,
      );
      expect(rows.neonTimeline).toHaveLength(24);
      expect(
        rows.neonTimeline.filter((row) => row.pacificHour === 1),
      ).toMatchObject([
        {
          wakeCount: 3,
          quietRoutineWakes: 2,
          quietNoProgressClaims: 4,
          maxAcquireMs: 420,
        },
        {
          wakeCount: 1,
          quietRoutineWakes: 1,
          quietNoProgressClaims: 0,
          maxAcquireMs: 40,
        },
      ]);
    } finally {
      requests.mockRestore();
    }
  });

  it("writes mcp_tool_call data points synchronously with documented blobs and doubles", () => {
    const writeDataPoint = vi.fn();
    const eventId = "9d4f70aa-5c8f-4f24-b7f8-d67d28111d86";

    recordMcpToolCall(
      {
        eventId,
        release: "abc1234",
        toolName: "entity",
        outcome: "error",
        errorKind: "refusal",
        errorReason: "IMAGE_PRECONDITION_FAILED",
        registeredAtCall: true,
        surface: "in_app_agent",
        userId: "user_1",
        clientId: "cubby-agent",
        forwardedClient: "claude-code/2.1",
        entity: "product",
        action: "commands",
        runId: "11111111-1111-4111-8111-111111111111",
        durationMs: 48,
        resultBytes: 1024,
        sqlStatements: 4,
      },
      { writeDataPoint },
    );

    expect(writeDataPoint).toHaveBeenCalledOnce();
    expect(writeDataPoint).toHaveBeenCalledWith({
      indexes: [TELEMETRY_EVENT_INDEX.mcpToolCall],
      blobs: [
        eventId,
        "entity",
        "error",
        "refusal",
        "in_app_agent",
        "user_1",
        "cubby-agent",
        "product",
        "commands",
        "abc1234",
        "11111111-1111-4111-8111-111111111111",
        "IMAGE_PRECONDITION_FAILED",
        "claude-code/2.1",
      ],
      doubles: [1, 48, 1024, 4, 0],
    });
  });

  it("no-ops cleanly when TELEMETRY dataset binding is absent", () => {
    expect(() =>
      recordMcpToolCall(
        {
          eventId: "9d4f70aa-5c8f-4f24-b7f8-d67d28111d86",
          release: "unknown",
          toolName: "entity_read",
          outcome: "success",
          registeredAtCall: true,
          surface: "external_mcp",
          userId: "user_1",
          clientId: null,
        },
        undefined,
      ),
    ).not.toThrow();

    expect(() =>
      recordDbOperationMetric(
        {
          route: "GET /api/mcp",
          workload: "mcp",
          status: "200",
          statusCode: 200,
          release: "unknown",
          durationMs: 25,
          metrics: {
            queryCount: 2,
            queryActiveWallMs: 12,
            queryMaxDurationMs: 8,
            acquireCount: 1,
            acquireActiveWallMs: 4,
            acquireMaxDurationMs: 4,
            clientQueueActiveWallMs: 0,
            queryMaxConcurrency: 1,
          },
        },
        undefined,
      ),
    ).not.toThrow();
  });

  it("writes db_op operational/Hyperdrive metrics synchronously", () => {
    const writeDataPoint = vi.fn();

    recordDbOperationMetric(
      {
        route: "POST /_serverFn/products",
        workload: "web",
        status: "200",
        statusCode: 200,
        operations: "product.list",
        release: "abc1234",
        durationMs: 73.6,
        metrics: {
          queryCount: 5,
          queryActiveWallMs: 31.2,
          queryMaxDurationMs: 14.8,
          acquireCount: 2,
          acquireActiveWallMs: 6.4,
          acquireMaxDurationMs: 4.1,
          clientQueueActiveWallMs: 1.9,
          queryMaxConcurrency: 3,
        },
      },
      { writeDataPoint },
    );

    expect(writeDataPoint).toHaveBeenCalledWith({
      indexes: [TELEMETRY_EVENT_INDEX.dbOp],
      blobs: [
        "POST /_serverFn/products",
        "web",
        "200",
        "product.list",
        "abc1234",
      ],
      doubles: [74, 5, 31, 15, 2, 6, 4, 2, 3, 200],
    });
  });

  it("writes slowestQueryId and phase on db_op while keeping blob6 routine slot aligned", () => {
    const writeDataPoint = vi.fn();

    recordDbOperationMetric(
      {
        route: "queue:cubby-background",
        workload: "queue.placed",
        status: "ok",
        routine: true,
        release: "abc1234",
        durationMs: 420,
        metrics: {
          queryCount: 4,
          queryActiveWallMs: 380,
          queryMaxDurationMs: 310,
          acquireCount: 1,
          acquireActiveWallMs: 4,
          acquireMaxDurationMs: 4,
          clientQueueActiveWallMs: 1,
          queryMaxConcurrency: 2,
          slowestQueryId: "SELECT#a1b2c3d4",
          slowestQueryPhase: "pending_emails",
        },
      },
      { writeDataPoint },
    );

    expect(writeDataPoint).toHaveBeenCalledWith({
      indexes: [TELEMETRY_EVENT_INDEX.dbOp],
      blobs: [
        "queue:cubby-background",
        "queue.placed",
        "ok",
        "",
        "abc1234",
        "routine",
        "SELECT#a1b2c3d4",
        "pending_emails",
      ],
      doubles: [420, 4, 380, 310, 1, 4, 4, 1, 2, 0],
    });
  });

  it("returns null from queryAnalyticsEngineSql when no token is configured and [] when dataset does not exist yet", async () => {
    const fetchSpy = vi.fn<typeof fetch>();
    expect(
      await queryAnalyticsEngineSql("SELECT 1", z.object({}), {
        token: null,
        fetch: fetchSpy,
      }),
    ).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();

    fetchSpy.mockResolvedValueOnce(
      new Response("Code: 60. DB::Exception: Unknown table cubby_telemetry", {
        status: 400,
      }),
    );
    expect(
      await queryAnalyticsEngineSql(
        "SELECT 1 FROM cubby_telemetry",
        z.object({}),
        {
          token: "synthetic-token",
          fetch: fetchSpy,
        },
      ),
    ).toEqual([]);

    fetchSpy.mockResolvedValueOnce(
      new Response(
        'Input was invalid: unable to find type of column: "blob1"',
        { status: 422 },
      ),
    );
    expect(
      await queryAnalyticsEngineSql(
        "SELECT blob1 FROM cubby_telemetry",
        z.object({}),
        { token: "synthetic-token", fetch: fetchSpy },
      ),
    ).toEqual([]);

    fetchSpy.mockResolvedValueOnce(
      new Response("Input was invalid: syntax error", { status: 422 }),
    );
    await expect(
      queryAnalyticsEngineSql("SELECT", z.object({}), {
        token: "synthetic-token",
        fetch: fetchSpy,
      }),
    ).rejects.toThrow("Analytics Engine SQL query failed (422)");
  });

  it("drops rows that do not match the reader schema instead of failing the read", async () => {
    const fetchSpy = vi.fn<typeof fetch>().mockResolvedValueOnce(
      Response.json({
        data: [
          { lane: "money", count: "3" },
          { lane: "retired_lane", count: "1" },
        ],
      }),
    );
    expect(
      await queryAnalyticsEngineSql(
        "SELECT blob1 AS lane, SUM(_sample_interval) AS count FROM cubby_telemetry",
        z.object({ lane: z.enum(["money"]), count: analyticsCountSchema }),
        { token: "synthetic-token", fetch: fetchSpy },
      ),
    ).toEqual([{ lane: "money", count: 3 }]);
  });

  it("escapes SQL literals and parses Analytics Engine timestamps", () => {
    expect(sqlStringLiteral("o'clock\\test")).toBe("'o\\'clock\\\\test'");
    expect(sqlDateTimeLiteral(new Date("2026-12-04T15:30:00.000Z"))).toBe(
      "toDateTime(1796398200)",
    );
    expect(parseAnalyticsTimestamp("2026-12-04 15:30:00").toISOString()).toBe(
      "2026-12-04T15:30:00.000Z",
    );
  });
});
