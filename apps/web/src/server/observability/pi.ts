import type {
  Api,
  AssistantMessage,
  Context,
  Message,
  Model,
  Tool,
} from "@earendil-works/pi-ai";

import { createLogger } from "./log";
import { loadWorkerTracing } from "./native-tracing";

const log = createLogger("pi-observability");
const encoder = new TextEncoder();
const MAX_CONTENT_BYTES = 48_000;
const SPAN_KIND_INTERNAL = 1;
const SPAN_KIND_CLIENT = 3;
const STATUS_CODE_ERROR = 2;

interface OtlpSpanExporter {
  ingest(payload: unknown): Promise<Response>;
}

type AttributeValue = string | number | boolean | readonly string[] | undefined;

type OtlpAnyValue =
  | { stringValue: string }
  | { intValue: string }
  | { doubleValue: number }
  | { boolValue: boolean }
  | { arrayValue: { values: Array<{ stringValue: string }> } };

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

function normalizeProvider(provider: string): string {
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

function finishReason(stop: AssistantMessage["stopReason"]): string {
  switch (stop) {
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

type GenAiPart =
  | { type: "text"; content: string }
  | { type: "reasoning"; content: string }
  | { type: "tool_call"; id: string; name: string; arguments: unknown }
  | { type: "tool_call_response"; id: string; response: string }
  | { type: "blob"; modality: "image"; mime_type: string };

type GenAiMessage = {
  role: "user" | "assistant" | "tool";
  parts: GenAiPart[];
  finish_reason?: string;
};

function textOf(content: Message["content"]): string {
  if (typeof content === "string") return content;
  return content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("");
}

function formatParts(
  content: Message["content"] | AssistantMessage["content"],
): GenAiPart[] {
  if (typeof content === "string")
    return content ? [{ type: "text", content }] : [];
  const out: GenAiPart[] = [];
  for (const part of content) {
    switch (part.type) {
      case "text":
        if (part.text) out.push({ type: "text", content: part.text });
        break;
      case "thinking":
        if (part.thinking)
          out.push({ type: "reasoning", content: part.thinking });
        break;
      case "toolCall":
        out.push({
          type: "tool_call",
          id: part.id,
          name: part.name,
          arguments: part.arguments,
        });
        break;
      case "image":
        out.push({
          type: "blob",
          modality: "image",
          mime_type: part.mimeType,
        });
        break;
      default:
        break;
    }
  }
  return out;
}

function formatInputMessages(messages: readonly Message[]): GenAiMessage[] {
  const out: GenAiMessage[] = [];
  for (const message of messages) {
    switch (message.role) {
      case "user":
        out.push({ role: "user", parts: formatParts(message.content) });
        break;
      case "assistant":
        out.push({
          role: "assistant",
          parts: formatParts(message.content),
          finish_reason: finishReason(message.stopReason),
        });
        break;
      case "toolResult":
        out.push({
          role: "tool",
          parts: [
            {
              type: "tool_call_response",
              id: message.toolCallId,
              response: textOf(message.content),
            },
          ],
        });
        break;
      default:
        break;
    }
  }
  return out;
}

function boundJson(value: unknown, maxBytes = MAX_CONTENT_BYTES): string {
  const json = JSON.stringify(value);
  const bytes = encoder.encode(json).byteLength;
  if (bytes <= maxBytes) return json;
  return `[omitted: ${bytes} bytes exceeded span limit]`;
}

function formatToolDefinitions(tools: readonly Tool[]) {
  const full = JSON.stringify(
    tools.map(({ name, description, parameters }) => ({
      type: "function",
      name,
      description,
      parameters,
    })),
  );
  if (encoder.encode(full).byteLength <= MAX_CONTENT_BYTES)
    return { definitions: full, namesOnly: false };
  const names = JSON.stringify(
    tools.map(({ name }) => ({ type: "function", name })),
  );
  return {
    definitions:
      encoder.encode(names).byteLength <= MAX_CONTENT_BYTES
        ? names
        : `[omitted: ${encoder.encode(full).byteLength} bytes exceeded span limit]`,
    namesOnly: true,
  };
}

function randomHex(bytes: number): string {
  const out = new Uint8Array(bytes);
  crypto.getRandomValues(out);
  return Array.from(out, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function toOtlpValue(value: Exclude<AttributeValue, undefined>): OtlpAnyValue {
  if (typeof value === "string") return { stringValue: value };
  if (typeof value === "boolean") return { boolValue: value };
  if (typeof value === "number")
    return Number.isInteger(value)
      ? { intValue: String(value) }
      : { doubleValue: value };
  return {
    arrayValue: {
      values: value.map((stringValue) => ({ stringValue })),
    },
  };
}

function encodeAttributes(
  values: Readonly<Record<string, AttributeValue>>,
): Array<{ key: string; value: OtlpAnyValue }> {
  const out: Array<{ key: string; value: OtlpAnyValue }> = [];
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) out.push({ key, value: toOtlpValue(value) });
  }
  return out;
}

function errorDetails(cause: unknown): { type: string; message: string } {
  if (cause instanceof Error)
    return {
      type: cause.name || "Error",
      message: cause.message.slice(0, 500),
    };
  return { type: typeof cause, message: String(cause).slice(0, 500) };
}

export interface PiCompletionTraceOptions {
  exporter?: OtlpSpanExporter;
  agentName: string;
  agentId: string;
  model: Pick<Model<Api>, "id" | "provider">;
  context: Context;
  attributes?: Readonly<Record<string, string | number | boolean | undefined>>;
  scheduleFlush?: (flush: () => Promise<void>) => void;
}

/**
 * Trace a single-shot `@earendil-works/pi-ai` completion to Cloudflare Agent
 * Tracing (`env.OTLP`) as an `invoke_agent` + `chat` OTLP span pair with full
 * OpenTelemetry GenAI content. No-ops when no OTLP exporter is configured.
 */
export async function tracePiCompletion(
  options: PiCompletionTraceOptions,
  run: () => Promise<AssistantMessage>,
): Promise<AssistantMessage> {
  const { exporter } = options;
  if (!exporter) return run();

  const traceId = randomHex(16);
  const runSpanId = randomHex(8);
  const chatSpanId = randomHex(8);
  const startedAt = Date.now();
  const provider = normalizeProvider(options.model.provider);
  const systemInstructions = options.context.systemPrompt
    ? boundJson([{ type: "text", content: options.context.systemPrompt }])
    : undefined;
  const formattedTools = options.context.tools?.length
    ? formatToolDefinitions(options.context.tools)
    : undefined;
  const inputMessages = options.context.messages.length
    ? boundJson(formatInputMessages(options.context.messages))
    : undefined;

  let response: AssistantMessage | undefined;
  let failure: unknown;
  let failed = false;

  const native = await loadWorkerTracing();
  const activeSpan = native?.getActiveSpan?.();
  const canLink =
    Boolean(activeSpan?.isTraced) && typeof activeSpan?.addLink === "function";

  try {
    response =
      native && canLink
        ? await native.startActiveSpan(
            `invoke_agent ${options.agentName}`,
            (anchor) => {
              anchor.addLink?.({
                context: { traceId, spanId: runSpanId, traceFlags: 1 },
              });
              return run();
            },
          )
        : await run();
    return response;
  } catch (error) {
    failed = true;
    failure = error;
    throw error;
  } finally {
    const endedAt = Math.max(startedAt, Date.now());
    const startTimeUnixNano = `${startedAt}000000`;
    const endTimeUnixNano = `${endedAt}000000`;
    const identityAttrs: Record<string, AttributeValue> = {
      "gen_ai.agent.name": options.agentName,
      "gen_ai.agent.id": options.agentId,
      ...options.attributes,
    };

    const finish = response ? finishReason(response.stopReason) : undefined;
    const outputMessages = response
      ? boundJson([
          {
            role: "assistant",
            parts: formatParts(response.content),
            finish_reason: finish,
          },
        ])
      : undefined;
    const totalInput = response
      ? response.usage.input +
        response.usage.cacheRead +
        response.usage.cacheWrite
      : undefined;

    let status: { code: number; message?: string } | undefined;
    const statusAttrs: Record<string, AttributeValue> = {};
    if (failed) {
      const details = errorDetails(failure);
      if (details.type === "AbortError") {
        statusAttrs["cloudflare.agents.canceled"] = true;
      } else {
        statusAttrs["error.type"] = details.type;
        status = { code: STATUS_CODE_ERROR, message: details.message };
      }
    } else if (response?.stopReason === "aborted") {
      statusAttrs["cloudflare.agents.canceled"] = true;
    } else if (response?.stopReason === "error") {
      statusAttrs["error.type"] = "provider_error";
      status = {
        code: STATUS_CODE_ERROR,
        message: (response.errorMessage || "Model request failed").slice(
          0,
          500,
        ),
      };
    }

    const payload = {
      resourceSpans: [
        {
          resource: {
            attributes: encodeAttributes({ "service.name": "cubby" }),
          },
          scopeSpans: [
            {
              scope: { name: "cubby/observability/pi", version: "1" },
              spans: [
                {
                  traceId,
                  spanId: runSpanId,
                  name: `invoke_agent ${options.agentName}`,
                  kind: SPAN_KIND_INTERNAL,
                  startTimeUnixNano,
                  endTimeUnixNano,
                  attributes: encodeAttributes({
                    "gen_ai.operation.name": "invoke_agent",
                    ...identityAttrs,
                    "gen_ai.provider.name": provider,
                    "gen_ai.request.model": options.model.id,
                    "gen_ai.response.model": response?.model,
                    "gen_ai.response.finish_reasons": finish
                      ? [finish]
                      : undefined,
                    "gen_ai.system_instructions": systemInstructions,
                    "gen_ai.input.messages": inputMessages,
                    "gen_ai.output.messages": outputMessages,
                    ...statusAttrs,
                  }),
                  ...(status && { status }),
                },
                {
                  traceId,
                  spanId: chatSpanId,
                  parentSpanId: runSpanId,
                  name: `chat ${options.model.id}`,
                  kind: SPAN_KIND_CLIENT,
                  startTimeUnixNano,
                  endTimeUnixNano,
                  attributes: encodeAttributes({
                    "gen_ai.operation.name": "chat",
                    ...identityAttrs,
                    "gen_ai.provider.name": provider,
                    "gen_ai.request.model": options.model.id,
                    "gen_ai.response.model": response?.model,
                    "gen_ai.response.id": response?.responseId,
                    "gen_ai.response.finish_reasons": finish
                      ? [finish]
                      : undefined,
                    "gen_ai.usage.input_tokens": totalInput,
                    "gen_ai.usage.output_tokens": response?.usage.output,
                    "gen_ai.usage.cache_read.input_tokens":
                      response?.usage.cacheRead || undefined,
                    "gen_ai.usage.cache_creation.input_tokens":
                      response?.usage.cacheWrite || undefined,
                    "cloudflare.agents.usage.cost":
                      response?.usage.cost.total || undefined,
                    "gen_ai.system_instructions": systemInstructions,
                    "gen_ai.tool.definitions": formattedTools?.definitions,
                    "cloudflare.agents.tool.definitions.names_only":
                      formattedTools?.namesOnly || undefined,
                    "gen_ai.input.messages": inputMessages,
                    "gen_ai.output.messages": outputMessages,
                    ...statusAttrs,
                  }),
                  ...(status && { status }),
                },
              ],
            },
          ],
        },
      ],
    };

    const flush = async () => {
      try {
        const res = await exporter.ingest(payload);
        await res.body?.cancel().catch(() => {
          // SILENT: best-effort body drain after OTLP ingest response.
        });
        if (!res.ok)
          log.warn("pi completion OTLP ingest failed", {
            status: res.status,
            agentName: options.agentName,
            traceId,
          });
      } catch (error) {
        log.warn("pi completion OTLP ingest threw", {
          error,
          agentName: options.agentName,
          traceId,
        });
      }
    };

    if (options.scheduleFlush) options.scheduleFlush(flush);
    else await flush();
  }
}
