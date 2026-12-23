import { describe, expect, it } from "vite-plus/test";
import { mcpToolCallEventSchema, telemetryMessageV1Schema } from "./telemetry";

const mcpEvent = {
  eventId: "9d4f70aa-5c8f-4f24-b7f8-d67d28111d86",
  release: "abcdef0",
  toolName: "search_products",
  outcome: "success" as const,
  registeredAtCall: true,
  surface: "external_mcp" as const,
  userId: "user_1",
  clientId: "oauth-client-1",
};

const aiUsageEvent = {
  version: 1 as const,
  queueType: "telemetry" as const,
  eventId: "9d4f70aa-5c8f-4f24-b7f8-d67d28111d86",
  occurredAt: "2026-08-02T16:00:00.000Z",
  release: "abcdef0",
  type: "ai_usage" as const,
  feature: "suggest",
  provider: "openai",
  model: "synthetic-model",
  operation: "suggestCategory",
  inputTokens: 100,
  outputTokens: 20,
  durationMs: 250,
  cacheStatus: "none" as const,
  transport: "gateway" as const,
  entityKind: null,
  entityId: null,
  standardCost: 0.001,
  chargedCost: 0.001,
  costEvidence: null,
};

describe("mcpToolCallEventSchema", () => {
  it.each(["arguments", "output", "errorText", "sessionId"])(
    "rejects privacy field %s",
    (field) => {
      expect(
        mcpToolCallEventSchema.safeParse({
          ...mcpEvent,
          [field]: "must not enter telemetry",
        }).success,
      ).toBe(false);
    },
  );

  it("accepts a valid entity and optional performance counters, and rejects unknown entities", () => {
    const valid = mcpToolCallEventSchema.safeParse({
      ...mcpEvent,
      entity: "product",
      durationMs: 42,
      resultBytes: 512,
      sqlStatements: 3,
    });
    expect(valid.success).toBe(true);
    expect(
      mcpToolCallEventSchema.safeParse({
        ...mcpEvent,
        entity: "not-a-real-entity",
      }).success,
    ).toBe(false);
  });
});

describe("telemetryMessageV1Schema", () => {
  it("parses ai_usage queue messages", () => {
    const parsed = telemetryMessageV1Schema.parse(aiUsageEvent);
    expect(parsed.type).toBe("ai_usage");
  });

  it("rejects a message missing or mismatching queueType", () => {
    const { queueType: _dropped, ...withoutQueueType } = aiUsageEvent;
    expect(telemetryMessageV1Schema.safeParse(withoutQueueType).success).toBe(
      false,
    );
    expect(
      telemetryMessageV1Schema.safeParse({
        ...aiUsageEvent,
        queueType: "background",
      }).success,
    ).toBe(false);
  });

  it("rejects unsupported versions and retired event types", () => {
    expect(
      telemetryMessageV1Schema.safeParse({ ...aiUsageEvent, version: 2 })
        .success,
    ).toBe(false);
    expect(
      telemetryMessageV1Schema.safeParse({
        ...aiUsageEvent,
        type: "mcp_tool_call",
      }).success,
    ).toBe(false);
  });
});
