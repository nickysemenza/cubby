import type { SpanAttributes } from "@earendil-works/pi-telemetry";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import * as nativeTracing from "./native-tracing";
import { piTelemetry, type PiTelemetryOptions } from "./pi";
import {
  type CfSpan,
  type CfTracing,
  enterInvocationSpan,
  enterSpan,
} from "./span";

const fakeTracing = () => {
  const attrs = new Map<string, unknown>();
  const span: CfSpan = {
    isTraced: true,
    setAttribute: (key, value) => {
      attrs.set(key, value);
    },
    end: () => {},
  };
  const tracing: CfTracing = {
    enterSpan: (_name, cb) => cb(span),
    startActiveSpan: (_name, cb) => cb(span),
  };
  return { attrs, tracing };
};

describe("enterSpan", () => {
  it("applies attributes and skips undefined ones", async () => {
    const { attrs, tracing } = fakeTracing();
    await enterSpan(tracing, "work", async () => "ok", {
      attributes: { a: 1, b: undefined },
    });
    expect([...attrs]).toEqual([["a", 1]]);
  });

  // The span carries the exception TYPE only: a message can hold user data.
  it("marks a thrown error by type, not message, and rethrows", async () => {
    const { attrs, tracing } = fakeTracing();
    await expect(
      enterSpan(tracing, "work", async () => {
        throw new RangeError("secret detail");
      }),
    ).rejects.toThrow("secret detail");
    expect(attrs.get("error")).toBe(true);
    expect(attrs.get("error.type")).toBe("RangeError");
    expect(attrs.has("error.message")).toBe(false);
  });
});

describe("enterInvocationSpan", () => {
  // Entry annotations must work before a custom span exists, resolve each
  // invocation afresh, and never end the platform-owned root span.
  it("annotates fresh invocation roots and retains child timing attributes", async () => {
    const roots = [fakeTracing(), fakeTracing()];
    const child = fakeTracing();
    let invocation = 0;
    let ended = false;
    const tracing: CfTracing = {
      ...child.tracing,
      getActiveSpan: () => ({
        isTraced: true,
        setAttribute: (key, value) => roots[invocation]?.attrs.set(key, value),
        end: () => {
          ended = true;
        },
      }),
    };
    await enterInvocationSpan(tracing, "queue", async () => "ok", {
      attributes: { workload: "queue", absent: undefined },
    });
    invocation = 1;
    const failure = new Error("synthetic failure");
    await expect(
      enterInvocationSpan(
        tracing,
        "alarm",
        async () => {
          throw failure;
        },
        { attributes: { workload: "alarm" } },
      ),
    ).rejects.toBe(failure);
    expect([...roots[0]!.attrs]).toEqual([["workload", "queue"]]);
    expect([...roots[1]!.attrs]).toEqual([["workload", "alarm"]]);
    expect(child.attrs.get("workload")).toBe("alarm");
    expect(child.attrs.get("error")).toBe(true);
    expect(ended).toBe(false);
  });

  it("runs work when the runtime has no active invocation span", async () => {
    const { tracing } = fakeTracing();
    await expect(
      enterInvocationSpan(tracing, "work", async () => "ok"),
    ).resolves.toBe("ok");
  });
});

describe("Pi telemetry", () => {
  async function capture(options?: PiTelemetryOptions) {
    const { attrs, tracing } = fakeTracing();
    const enter = vi.spyOn(tracing, "enterSpan");
    vi.spyOn(nativeTracing, "loadWorkerTracing").mockResolvedValue(tracing);
    return { attrs, enter, telemetry: await piTelemetry(options) };
  }

  afterEach(() => vi.restoreAllMocks());

  it("keeps content and provider diagnostics out of native spans and preserves failures", async () => {
    const { attrs, telemetry } = await capture({
      attributes: () => ({ "cubby.run.kind": "mail_import" }),
    });
    const error = new Error("synthetic private diagnostic");
    let callbackStarted = false;
    const result = telemetry.startSpan(
      {
        name: "pi.ai.request",
        attributes: { model: "synthetic/model", prompt: "synthetic prompt" },
      },
      (span) => {
        callbackStarted = true;
        span.setAttributes({
          completion: "synthetic answer",
          "gen_ai.input.messages": "synthetic messages",
        });
        span.addEvent("pi.ai.block", {
          tool: "synthetic_tool",
          arguments: "synthetic input",
          "tool.result": "synthetic result",
        });
        span.setStatus({
          status: "error",
          error: { name: "provider_error", message: error.message },
        });
        throw error;
      },
    );
    expect(callbackStarted).toBe(true);
    await expect(result).rejects.toBe(error);
    expect(Object.fromEntries(attrs)).toEqual({
      "cubby.run.kind": "mail_import",
      model: "synthetic/model",
      "pi.span.name": "pi.ai.request",
      "gen_ai.operation.name": "chat",
      "gen_ai.request.model": "synthetic/model",
      "event.pi.ai.block.count": 1,
      "event.pi.ai.block.tool": "synthetic_tool",
      status: "error",
      error: true,
      "error.type": "provider_error",
    });
  });

  it("exports identity, model, provider and cumulative cached token usage from a chat", async () => {
    const { attrs, enter, telemetry } = await capture({
      identity: () => ({
        agentName: "import",
        agentId: "agent",
        conversationId: "run",
      }),
    });
    await telemetry.startSpan(
      {
        name: "pi.ai.request",
        attributes: {
          model: "synthetic",
          provider: "Google.Vertex.chat",
          "usage.input": 10,
          "usage.cache_read": 3,
        },
      },
      (span) => {
        span.setAttributes({
          "response.id": "response",
          stop: "toolUse",
          "usage.output": 8,
        });
        span.setAttributes({ "usage.cache_write": 2, "usage.cache_read": 4 });
      },
    );
    expect(enter.mock.calls[0]?.[0]).toBe("chat synthetic");
    expect(Object.fromEntries(attrs)).toMatchObject({
      "pi.span.name": "pi.ai.request",
      "gen_ai.operation.name": "chat",
      "gen_ai.agent.name": "import",
      "gen_ai.agent.id": "agent",
      "gen_ai.conversation.id": "run",
      "gen_ai.provider.name": "gcp.vertex_ai",
      "gen_ai.request.model": "synthetic",
      "gen_ai.response.id": "response",
      "cloudflare.agents.response.finish_reason": "tool_call",
      "gen_ai.usage.input_tokens": 16,
      "gen_ai.usage.output_tokens": 8,
      "gen_ai.usage.cache_read.input_tokens": 4,
      "gen_ai.usage.cache_creation.input_tokens": 2,
      "cloudflare.agents.usage.total_tokens": 24,
      "usage.input": 10,
      "usage.cache_read": 4,
    });
  });

  it.each([
    ["é".repeat(29) + "x", "chat " + "é".repeat(29) + "x"],
    ["é".repeat(30), "chat"],
  ])(
    "bounds the native name by UTF-8 bytes for %s",
    async (model, expected) => {
      const { attrs, enter, telemetry } = await capture();
      await telemetry.startSpan(
        { name: "pi.ai.poll", attributes: { model } },
        (span) => {
          span.setAttributes({
            provider: "custom-model",
            stop: "pending",
            "usage.cache_write": 0,
          });
        },
      );
      expect(enter.mock.calls[0]?.[0]).toBe(expected);
      expect(attrs.get("gen_ai.request.model")).toBe(model);
      expect(attrs.get("gen_ai.provider.name")).toBe("custom-model");
      expect(attrs.has("cloudflare.agents.response.finish_reason")).toBe(false);
      expect(attrs.get("gen_ai.usage.input_tokens")).toBe(0);
      expect(attrs.get("cloudflare.agents.usage.total_tokens")).toBe(0);
      expect(attrs.has("gen_ai.usage.output_tokens")).toBe(false);
    },
  );

  it.each([
    ["pi.ai.call", {}, "invoke_agent import", "invoke_agent"],
    [
      "pi.durable.phase",
      { "task.name": "pi.generation", phase: "request" },
      "invoke_agent import",
      "invoke_agent",
    ],
    [
      "pi.durable.phase",
      { "task.name": "pi.generation", phase: "poll" },
      "invoke_agent import",
      "invoke_agent",
    ],
    [
      "pi.durable.phase",
      { "task.name": "pi.generation", phase: "prepare" },
      "pi.durable.phase",
      undefined,
    ],
    ["pi.durable.submit", {}, "pi.durable.submit", undefined],
  ] satisfies Array<[string, SpanAttributes, string, string | undefined]>)(
    "classifies %s %j",
    async (name, attributes, nativeName, operation) => {
      const { attrs, enter, telemetry } = await capture({
        identity: () => ({ agentName: "import" }),
      });
      await telemetry.startSpan({ name, attributes }, () => {});
      expect(enter.mock.calls[0]?.[0]).toBe(nativeName);
      expect(attrs.get("gen_ai.operation.name")).toBe(operation);
      expect(attrs.get("pi.span.name")).toBe(operation ? name : undefined);
    },
  );

  it("exports only tool metadata on a durable tool phase", async () => {
    const { attrs, enter, telemetry } = await capture();
    await telemetry.startSpan(
      {
        name: "pi.durable.phase",
        attributes: {
          "task.name": "pi.tool",
          "tool.name": "lookup",
          arguments: "private input",
        },
      },
      (span) =>
        span.setAttributes({
          "tool.call_id": "call",
          "tool.result": "private output",
        }),
    );
    expect(enter.mock.calls[0]?.[0]).toBe("execute_tool lookup");
    expect(Object.fromEntries(attrs)).toEqual({
      "task.name": "pi.tool",
      "tool.name": "lookup",
      "tool.call_id": "call",
      "pi.span.name": "pi.durable.phase",
      "gen_ai.operation.name": "execute_tool",
      "gen_ai.tool.type": "function",
      "gen_ai.tool.name": "lookup",
      "gen_ai.tool.call.id": "call",
    });
  });
});
