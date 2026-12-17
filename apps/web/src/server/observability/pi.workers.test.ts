import type { AssistantMessage } from "@earendil-works/pi-ai";
import { memoryExporter } from "agents/observability";
import { describe, expect, it } from "vite-plus/test";

import { tracePiCompletion } from "./pi";

const assistantMessage = (
  overrides: Partial<AssistantMessage> = {},
): AssistantMessage => ({
  role: "assistant",
  content: [{ type: "text", text: "synthetic answer" }],
  api: "openai-responses",
  provider: "openai",
  model: "synthetic-model",
  responseId: "resp_synthetic",
  usage: {
    input: 10,
    output: 8,
    cacheRead: 4,
    cacheWrite: 2,
    totalTokens: 24,
    cost: {
      input: 0.001,
      output: 0.002,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0.003,
    },
  },
  stopReason: "stop",
  timestamp: 1_700_000_000_000,
  ...overrides,
});

describe("Pi OTLP completion tracing", () => {
  it("exports invoke_agent and chat spans with full content, tools, usage, and cost", async () => {
    const exporter = memoryExporter();
    const result = await tracePiCompletion(
      {
        exporter,
        agentName: "uncertain-mail",
        agentId: "classify",
        model: { id: "synthetic-model", provider: "Google.Vertex.chat" },
        attributes: { "cubby.ai.feature": "uncertain-mail" },
        context: {
          systemPrompt: "Classify the synthetic message.",
          messages: [
            {
              role: "user",
              content: "Synthetic receipt text",
              timestamp: 1_700_000_000_000,
            },
          ],
          tools: [
            {
              name: "respond",
              description: "Return classification",
              parameters: {
                type: "object",
                properties: { relevant: { type: "boolean" } },
              } as never,
            },
          ],
        },
      },
      async () =>
        assistantMessage({
          stopReason: "toolUse",
          content: [
            { type: "thinking", thinking: "checking receipt" },
            {
              type: "toolCall",
              id: "call_1",
              name: "respond",
              arguments: { relevant: true },
            },
          ],
        }),
    );

    expect(result.stopReason).toBe("toolUse");
    const spans = exporter.spans();
    expect(spans).toHaveLength(2);
    const chatSpan = spans.find(
      (span) => span.attributes["gen_ai.operation.name"] === "chat",
    );
    const invokeSpan = spans.find(
      (span) => span.attributes["gen_ai.operation.name"] === "invoke_agent",
    );
    expect(invokeSpan).toBeDefined();
    expect(chatSpan).toBeDefined();
    expect(chatSpan?.traceId).toBe(invokeSpan?.traceId);
    expect(chatSpan?.parentSpanId).toBe(invokeSpan?.spanId);
    expect(invokeSpan?.name).toBe("invoke_agent uncertain-mail");
    expect(chatSpan?.name).toBe("chat synthetic-model");
    expect(chatSpan?.attributes).toMatchObject({
      "gen_ai.operation.name": "chat",
      "gen_ai.agent.name": "uncertain-mail",
      "gen_ai.agent.id": "classify",
      "gen_ai.provider.name": "gcp.vertex_ai",
      "gen_ai.request.model": "synthetic-model",
      "gen_ai.response.model": "synthetic-model",
      "gen_ai.response.id": "resp_synthetic",
      "gen_ai.response.finish_reasons": ["tool_call"],
      "gen_ai.usage.input_tokens": 16,
      "gen_ai.usage.output_tokens": 8,
      "gen_ai.usage.cache_read.input_tokens": 4,
      "gen_ai.usage.cache_creation.input_tokens": 2,
      "cloudflare.agents.usage.cost": 0.003,
      "cubby.ai.feature": "uncertain-mail",
    });
    expect(
      JSON.parse(String(chatSpan?.attributes["gen_ai.system_instructions"])),
    ).toEqual([{ type: "text", content: "Classify the synthetic message." }]);
    expect(
      JSON.parse(String(chatSpan?.attributes["gen_ai.input.messages"])),
    ).toEqual([
      {
        role: "user",
        parts: [{ type: "text", content: "Synthetic receipt text" }],
      },
    ]);
    expect(
      JSON.parse(String(chatSpan?.attributes["gen_ai.output.messages"])),
    ).toEqual([
      {
        role: "assistant",
        finish_reason: "tool_call",
        parts: [
          { type: "reasoning", content: "checking receipt" },
          {
            type: "tool_call",
            id: "call_1",
            name: "respond",
            arguments: { relevant: true },
          },
        ],
      },
    ]);
    expect(
      JSON.parse(String(chatSpan?.attributes["gen_ai.tool.definitions"])),
    ).toHaveLength(1);
  });

  it("records thrown and error-stop failures with error messages and preserves throws", async () => {
    const exporter = memoryExporter();
    const thrown = new Error("synthetic upstream failure");
    await expect(
      tracePiCompletion(
        {
          exporter,
          agentName: "run-summary",
          agentId: "summarize",
          model: { id: "synthetic-model", provider: "openai" },
          context: { messages: [] },
        },
        async () => {
          throw thrown;
        },
      ),
    ).rejects.toBe(thrown);

    const thrownSpans = exporter.spans();
    expect(thrownSpans).toHaveLength(2);
    for (const span of thrownSpans) {
      expect(span.status?.code).toBe(2);
      expect(span.status?.message).toContain("synthetic upstream failure");
    }

    const errorExporter = memoryExporter();
    const errorReply = await tracePiCompletion(
      {
        exporter: errorExporter,
        agentName: "run-summary",
        agentId: "summarize",
        model: { id: "synthetic-model", provider: "openai" },
        context: { messages: [] },
      },
      async () =>
        assistantMessage({
          stopReason: "error",
          errorMessage: "provider rate limit",
        }),
    );
    expect(errorReply.stopReason).toBe("error");
    expect(
      errorExporter
        .spans()
        .every(
          (span) =>
            span.status?.code === 2 &&
            span.status?.message?.includes("provider rate limit"),
        ),
    ).toBe(true);
  });

  it("no-ops cleanly when no OTLP exporter is configured", async () => {
    const expected = assistantMessage();
    const reply = await tracePiCompletion(
      {
        exporter: undefined,
        agentName: "run-summary",
        agentId: "summarize",
        model: { id: "synthetic-model", provider: "openai" },
        context: { messages: [] },
      },
      async () => expected,
    );
    expect(reply).toBe(expected);
  });
});
