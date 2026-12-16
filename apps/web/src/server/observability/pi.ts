import type {
  SpanAttributes,
  SpanOptions,
  TelemetryContext,
  TelemetrySpan,
} from "@earendil-works/pi-telemetry";

import { loadWorkerTracing } from "./native-tracing";
import {
  enterSpan,
  NOOP_TRACE_SPAN,
  type SpanAttr,
  type TraceSpan,
} from "./span";

// Pi telemetry is content-free, but an adapter must not export a new payload
// attribute or provider error message merely because an SDK starts supplying it.
const metadataKeys = new Set([
  "provider",
  "api",
  "model",
  "reasoning",
  "stop",
  "usage.input",
  "usage.output",
  "usage.cache_read",
  "usage.cache_write",
  "cost.total",
  "response.id",
  "type",
  "index",
  "chars",
  "tool",
  "tool.name",
  "tool.call_id",
  "task.id",
  "task.name",
  "phase",
  "kind",
  "attempt",
  "resumed",
  "outcome",
  "submission.type",
  "submission.id",
  "conversation.id",
  "result",
  "entry.id",
  "entry.kind",
  "status",
  "answer.entry_id",
  "reason",
  "extension",
]);

interface PiAgentIdentity {
  agentName?: string;
  agentId?: string;
  conversationId?: string;
}

export interface PiTelemetryOptions {
  attributes?: () => Record<string, SpanAttr>;
  identity?: () => PiAgentIdentity | undefined;
}

type Operation = "chat" | "invoke_agent" | "execute_tool";

const spanRules: ReadonlyArray<{
  name: string;
  match?: SpanAttributes;
  operation: Operation;
}> = [
  { name: "pi.ai.request", operation: "chat" },
  { name: "pi.ai.poll", operation: "chat" },
  { name: "pi.ai.call", operation: "invoke_agent" },
  {
    name: "pi.durable.phase",
    match: { "task.name": "pi.generation", phase: "request" },
    operation: "invoke_agent",
  },
  {
    name: "pi.durable.phase",
    match: { "task.name": "pi.generation", phase: "poll" },
    operation: "invoke_agent",
  },
  {
    name: "pi.durable.phase",
    match: { "task.name": "pi.tool" },
    operation: "execute_tool",
  },
];

function classifySpan({ name, attributes }: SpanOptions) {
  return spanRules.find(
    (rule) =>
      rule.name === name &&
      Object.entries(rule.match ?? {}).every(
        ([key, value]) => attributes?.[key] === value,
      ),
  )?.operation;
}

const readString = (value: unknown) =>
  typeof value === "string" ? value : undefined;
const encoder = new TextEncoder();

function formatGenAiSpanName(operation: Operation, target?: string) {
  if (!target) return operation;
  const name = `${operation} ${target}`;
  return encoder.encode(name).byteLength <= 64 ? name : operation;
}

// Match agents/observability/ai, with specific aliases before broader prefixes.
const providerNames = [
  ["google.vertex", "gcp.vertex_ai"],
  ["google-vertex", "gcp.vertex_ai"],
  ["google.generative-ai", "gcp.gemini"],
  ["google", "gcp.gemini"],
  ["amazon-bedrock", "aws.bedrock"],
  ["bedrock", "aws.bedrock"],
  ["azure-openai", "azure.ai.openai"],
  ["azure", "azure.ai.inference"],
  ["openai", "openai"],
  ["anthropic", "anthropic"],
  ["mistral", "mistral_ai"],
  ["cohere", "cohere"],
  ["groq", "groq"],
  ["deepseek", "deepseek"],
  ["perplexity", "perplexity"],
  ["xai", "x_ai"],
] as const;

function normalizeProvider(provider: string) {
  const lower = provider.toLowerCase();
  return (
    providerNames.find(
      ([prefix]) =>
        lower === prefix ||
        lower.startsWith(`${prefix}.`) ||
        lower.startsWith(`${prefix}-`),
    )?.[1] ?? provider
  );
}

function finishReason(stop: string) {
  switch (stop) {
    case "pending":
    case "deferred":
      return undefined;
    case "toolUse":
      return "tool_call";
    case "length":
      return "length";
    case "error":
    case "aborted":
      return "error";
    default:
      return "stop";
  }
}

const usageKeys = [
  "usage.input",
  "usage.output",
  "usage.cache_read",
  "usage.cache_write",
] as const;
type Usage = Partial<Record<(typeof usageKeys)[number], number>>;

function recordChat(span: TraceSpan, attrs: SpanAttributes, usage: Usage) {
  const provider = readString(attrs.provider);
  const stop = readString(attrs.stop);
  span.setAttributes({
    "gen_ai.provider.name":
      provider === undefined ? undefined : normalizeProvider(provider),
    "gen_ai.request.model": readString(attrs.model),
    "gen_ai.response.id": readString(attrs["response.id"]),
    "cloudflare.agents.response.finish_reason":
      stop === undefined ? undefined : finishReason(stop),
  });

  // Pi can report these counts separately. Each value replaces the prior count.
  for (const key of usageKeys) {
    const value = attrs[key];
    if (typeof value === "number") usage[key] = value;
  }
  const {
    "usage.input": input,
    "usage.output": output,
    "usage.cache_read": cacheRead,
    "usage.cache_write": cacheWrite,
  } = usage;
  const totalInput =
    input === undefined && cacheRead === undefined && cacheWrite === undefined
      ? undefined
      : (input ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0);
  span.setAttributes({
    "gen_ai.usage.input_tokens": totalInput,
    "gen_ai.usage.output_tokens": output,
    "gen_ai.usage.cache_read.input_tokens": cacheRead,
    "gen_ai.usage.cache_creation.input_tokens": cacheWrite,
    "cloudflare.agents.usage.total_tokens":
      totalInput === undefined && output === undefined
        ? undefined
        : (totalInput ?? 0) + (output ?? 0),
  });
}

function recordMetadata(
  span: TraceSpan,
  attributes: SpanAttributes | undefined,
  prefix = "",
) {
  for (const [key, value] of Object.entries(attributes ?? {}))
    if (
      metadataKeys.has(key) &&
      (value === undefined ||
        typeof value === "string" ||
        typeof value === "number" ||
        typeof value === "boolean")
    )
      span.setAttribute(`${prefix}${key}`, value);
}

/** Native invocation context owns parenting; no trace carrier survives a wake. */
export async function piTelemetry(
  options?: PiTelemetryOptions,
): Promise<TelemetryContext> {
  const tracing = await loadWorkerTracing();
  const context: TelemetryContext = {
    startSpan(start, callback) {
      const operation = classifySpan(start);
      const identity = operation ? options?.identity?.() : undefined;
      const targets = {
        chat: readString(start.attributes?.model),
        invoke_agent: identity?.agentName,
        execute_tool: readString(start.attributes?.["tool.name"]),
      };
      const name = operation
        ? formatGenAiSpanName(operation, targets[operation])
        : start.name;
      let errorType: string | undefined;
      const run = async (native: TraceSpan) => {
        if (operation)
          native.setAttributes({
            "gen_ai.operation.name": operation,
            "gen_ai.agent.name": identity?.agentName,
            "gen_ai.agent.id": identity?.agentId,
            "gen_ai.conversation.id": identity?.conversationId,
            "pi.span.name": start.name,
            "gen_ai.tool.type":
              operation === "execute_tool" ? "function" : undefined,
          });
        const usage: Usage = {};
        const setAttributes = (attrs: SpanAttributes) => {
          recordMetadata(native, attrs);
          if (operation === "chat") recordChat(native, attrs, usage);
          if (operation === "execute_tool")
            native.setAttributes({
              "gen_ai.tool.name": readString(attrs["tool.name"]),
              "gen_ai.tool.call.id": readString(attrs["tool.call_id"]),
            });
        };
        if (start.attributes) setAttributes(start.attributes);
        const events = new Map<string, number>();
        const span: TelemetrySpan = {
          ...context,
          // Native Workers traces have no link/event API. Event metadata is
          // bounded to the last event of each SDK name, with a total count.
          addLink() {},
          addEvent(name, eventAttributes) {
            const count = (events.get(name) ?? 0) + 1;
            events.set(name, count);
            native.setAttribute(`event.${name}.count`, count);
            recordMetadata(native, eventAttributes, `event.${name}.`);
          },
          setAttributes,
          setStatus(status) {
            native.setAttribute("status", status.status);
            if (status.status === "error") {
              native.setError();
              errorType = status.error?.name.slice(0, 64);
              if (errorType) native.setAttribute("error.type", errorType);
            }
          },
        };
        return callback(span);
      };
      // Pi installs its observer inside this callback and can report a setup
      // failure immediately after startSpan returns. Never await before run.
      return tracing
        ? enterSpan(tracing, name, run, {
            attributes: options?.attributes?.(),
            // Preserve the SDK classification if the callback also throws.
            onError: (span) => span.setAttribute("error.type", errorType),
          })
        : run(NOOP_TRACE_SPAN);
    },
  };
  return context;
}
