import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import type { Database } from "~/server/db";

import {
  parseAnalyticsTimestamp,
  queryAnalyticsEngineSql,
  recordDbOperationMetric,
  recordMcpToolCall,
  sqlDateTimeLiteral,
  sqlStringLiteral,
  TELEMETRY_EVENT_INDEX,
} from "./analytics-engine";
import { processTelemetryQueueBatch } from "./telemetry-queue";

describe("Analytics Engine telemetry", () => {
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
        registeredAtCall: true,
        surface: "in_app_agent",
        userId: "user_1",
        clientId: "cubby-agent",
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
      ],
      doubles: [1, 48, 1024, 4],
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

describe("processTelemetryQueueBatch cutover safety", () => {
  it("acks retired mcp_tool_call messages without failing sibling ai_usage rows", async () => {
    const legacyAck = vi.fn();
    const legacyRetry = vi.fn();
    const aiAck = vi.fn();
    const aiRetry = vi.fn();
    const persist = vi.fn(async () => undefined);

    await processTelemetryQueueBatch(
      fromPartial<Database>({}),
      {
        queue: "cubby-telemetry",
        messages: [
          {
            body: {
              version: 1,
              queueType: "telemetry",
              type: "mcp_tool_call",
              eventId: "9d4f70aa-5c8f-4f24-b7f8-d67d28111d86",
              toolName: "entity_read",
            },
            attempts: 1,
            ack: legacyAck,
            retry: legacyRetry,
          },
          {
            body: {
              version: 1,
              queueType: "telemetry",
              type: "ai_usage",
              eventId: "11111111-1111-4111-8111-111111111111",
              occurredAt: "2026-12-04T15:30:00.000Z",
              release: "abc1234",
              feature: "suggest",
              provider: "openai",
              model: "gpt-5-mini",
              operation: "suggestCategory",
              inputTokens: 100,
              outputTokens: 20,
              durationMs: 250,
              cacheStatus: "none",
              transport: "gateway",
              entityKind: null,
              entityId: null,
              standardCost: 0.001,
              chargedCost: 0.001,
              costEvidence: null,
            },
            attempts: 1,
            ack: aiAck,
            retry: aiRetry,
          },
        ],
      },
      { persistTelemetryMessages: persist },
    );

    expect(legacyAck).toHaveBeenCalledOnce();
    expect(legacyRetry).not.toHaveBeenCalled();
    expect(persist).toHaveBeenCalledOnce();
    expect(aiAck).toHaveBeenCalledOnce();
    expect(aiRetry).not.toHaveBeenCalled();
  });
});
