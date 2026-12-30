import type { AssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import * as nativeTracing from "./native-tracing";
import { tracePiCompletion } from "./pi";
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

  it("preserves the original error when its name getter throws", async () => {
    const { attrs, tracing } = fakeTracing();
    const error = new Error("synthetic failure");
    Object.defineProperty(error, "name", {
      get: () => {
        throw new Error("name lookup failed");
      },
    });
    await expect(
      enterSpan(tracing, "work", async () => {
        throw error;
      }),
    ).rejects.toBe(error);
    expect(attrs.get("error.type")).toBe("UnknownError");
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
      getActiveSpan: () => {
        const root = roots[invocation];
        return {
          isTraced: true,
          setAttribute: (key, value) => root?.attrs.set(key, value),
          end: () => {
            ended = true;
          },
        };
      },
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

describe("tracePiCompletion outside workerd", () => {
  afterEach(() => vi.restoreAllMocks());

  const syntheticReply: AssistantMessage = {
    role: "assistant",
    content: [{ type: "text", text: "synthetic answer" }],
    api: "openai-responses",
    provider: "openai",
    model: "synthetic-model",
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: 1_700_000_000_000,
  };

  it("no-ops without loading agents/observability when no OTLP exporter is set", async () => {
    const reply = await tracePiCompletion(
      {
        exporter: undefined,
        agentName: "run-summary",
        agentId: "summarize",
        model: { id: "synthetic-model", provider: "openai" },
        context: { messages: [] },
      },
      async () => syntheticReply,
    );
    expect(reply).toBe(syntheticReply);
  });

  it("returns the completion when the flush scheduler throws", async () => {
    const run = vi.fn(async () => syntheticReply);
    const ingest = vi.fn(async () => new Response(null));
    const result = await tracePiCompletion(
      {
        exporter: { ingest },
        agentName: "run-summary",
        agentId: "summarize",
        model: { id: "synthetic-model", provider: "openai" },
        context: { messages: [] },
        scheduleFlush: () => {
          throw new Error("synthetic scheduler failure");
        },
      },
      run,
    );
    expect(result).toBe(syntheticReply);
    expect(run).toHaveBeenCalledTimes(1);
    expect(ingest).not.toHaveBeenCalled();
  });

  it("links the active Workers trace anchor span to the exported OTLP run span", async () => {
    const links: Array<{
      context: { traceId: string; spanId: string; traceFlags: number };
    }> = [];
    const anchorSpan: CfSpan = {
      isTraced: true,
      setAttribute: () => {},
      addLink: (link) => {
        links.push(link);
      },
      end: () => {},
    };
    const anchorNames: string[] = [];
    vi.spyOn(nativeTracing, "loadWorkerTracing").mockResolvedValue({
      enterSpan: (name, cb) => {
        anchorNames.push(name);
        return cb(anchorSpan);
      },
      startActiveSpan: (_name, cb) => cb(anchorSpan),
      getActiveSpan: () => anchorSpan,
    });

    const payloads: Array<{
      resourceSpans: Array<{
        scopeSpans: Array<{
          spans: Array<{ traceId: string; spanId: string; name: string }>;
        }>;
      }>;
    }> = [];
    await tracePiCompletion(
      {
        exporter: {
          ingest: async (payload) => {
            payloads.push(payload as (typeof payloads)[number]);
            return new Response(null);
          },
        },
        agentName: "run-summary",
        agentId: "summarize",
        model: { id: "synthetic-model", provider: "openai" },
        context: { messages: [] },
      },
      async () => syntheticReply,
    );

    const runSpan = payloads[0]?.resourceSpans[0]?.scopeSpans[0]?.spans[0];
    expect(anchorNames).toEqual(["invoke_agent run-summary"]);
    expect(links).toEqual([
      {
        context: {
          traceId: runSpan?.traceId,
          spanId: runSpan?.spanId,
          traceFlags: 1,
        },
      },
    ]);
  });
});
