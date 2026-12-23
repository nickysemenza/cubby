import type {
  AgentConversation,
  AgentConversationEntityRef,
  AgentConversationMessage,
  AgentConversationPart,
  AgentConversationSettlement,
} from "@cubby/schemas/agent-conversation";
import type { ContextBreakdown } from "@cubby/schemas/context-breakdown";
import {
  PUBLIC_SHORTCODE_PREFIXES,
  SHORTCODE_BODY_PATTERN,
  parseShortcode,
} from "@cubby/schemas/values/shortcode";
import type {
  AssistantMessage,
  ImageContent,
  TextContent,
  ToolResultMessage,
  UserMessage,
} from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  CompactionEntry,
  ResetEntry,
  ToolResultEntry,
  UserEntry,
  type EntryRecord,
} from "@earendil-works/pi-durable";
import { z } from "zod";

import { parseSignal } from "./signals";
import { handoffWork } from "./work-item-context";

type Projection = {
  entries: readonly EntryRecord[];
  /** False before the first dispatch reached this agent. */
  present?: boolean;
  running: boolean;
  retry?: AgentConversation["retry"];
  settlements: readonly AgentConversationSettlement[];
  contextCalls: ReadonlyMap<string, ContextBreakdown>;
  /** The in-flight assistant partial, committed at most every 100 ms. */
  partial?: AssistantMessage;
};

const jsonText = z
  .string()
  .transform((text, ctx) => {
    try {
      return z.json().parse(JSON.parse(text));
    } catch {
      ctx.addIssue({ code: "custom", message: "not JSON" });
      return z.NEVER;
    }
  })
  .pipe(z.json());

const timeOf = (timestamp: number) => new Date(timestamp).toISOString();

const MAX_TOOL_REFS = 12;
const MAX_REF_DEPTH = 6;
const SHORTCODE_TOKEN = new RegExp(
  `\\b(?:${PUBLIC_SHORTCODE_PREFIXES.join("|")})${SHORTCODE_BODY_PATTERN}\\b`,
  "gu",
);

function recordLabel(obj: Record<string, unknown>): string | undefined {
  for (const key of ["title", "name", "displayName", "label"]) {
    const value = obj[key];
    if (typeof value === "string" && value.trim()) {
      const trimmed = value.trim();
      return trimmed.length > 64 ? `${trimmed.slice(0, 63)}…` : trimmed;
    }
  }
  return undefined;
}

function collectEntityRefs(
  value: unknown,
  seen: Set<string>,
  out: AgentConversationEntityRef[],
  depth = 0,
  siblingLabel?: string,
): void {
  if (out.length >= MAX_TOOL_REFS || depth > MAX_REF_DEPTH || value == null)
    return;
  if (typeof value === "string") {
    const exact = parseShortcode(value);
    if (exact) {
      if (!seen.has(exact.shortcode)) {
        seen.add(exact.shortcode);
        out.push({
          entity: exact.type,
          id: exact.shortcode,
          ...(siblingLabel && siblingLabel !== exact.shortcode
            ? { label: siblingLabel }
            : {}),
        });
      }
      return;
    }
    if (value.length <= 2_000) {
      for (const match of value.matchAll(SHORTCODE_TOKEN)) {
        if (out.length >= MAX_TOOL_REFS) break;
        const parsed = parseShortcode(match[0]);
        if (parsed && !seen.has(parsed.shortcode)) {
          seen.add(parsed.shortcode);
          out.push({ entity: parsed.type, id: parsed.shortcode });
        }
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (out.length >= MAX_TOOL_REFS) break;
      collectEntityRefs(item, seen, out, depth + 1);
    }
    return;
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const label = recordLabel(obj);
    for (const [key, entry] of Object.entries(obj)) {
      if (out.length >= MAX_TOOL_REFS) break;
      const useLabel =
        key === "id" ||
        key === "shortcode" ||
        key === "reference" ||
        key.endsWith("Id") ||
        key.endsWith("Shortcode")
          ? label
          : undefined;
      collectEntityRefs(entry, seen, out, depth + 1, useLabel);
    }
  }
}

function extractToolRefs(
  input: unknown,
  output: unknown,
): AgentConversationEntityRef[] | undefined {
  const seen = new Set<string>();
  const out: AgentConversationEntityRef[] = [];
  collectEntityRefs(output, seen, out);
  collectEntityRefs(input, seen, out);
  return out.length > 0 ? out : undefined;
}

function modelContextWindow(model: string | undefined): number | undefined {
  if (!model) return undefined;
  const normalized = model.toLowerCase();
  if (normalized.includes("gemini")) return 1_000_000;
  if (normalized.includes("claude")) return 200_000;
  if (
    normalized.includes("gpt-5") ||
    normalized.includes("gpt-6") ||
    normalized.includes("o3") ||
    normalized.includes("o4")
  )
    return 200_000;
  if (normalized.includes("gpt-4")) return 128_000;
  return undefined;
}

function contentParts(
  content: UserMessage["content"] | (TextContent | ImageContent)[],
): AgentConversationPart[] {
  if (!Array.isArray(content)) return [{ type: "text", text: content }];
  return content.map((block) =>
    block.type === "text"
      ? { type: "text", text: block.text }
      : { type: "file", mediaType: block.mimeType },
  );
}

/** A tool result as the transcript shows it: JSON when the text is JSON. */
function toolOutput(result: ToolResultMessage) {
  const text = result.content
    .filter((block): block is TextContent => block.type === "text")
    .map((block) => block.text)
    .join("\n");
  const parsed = jsonText.safeParse(text);
  return parsed.success ? parsed.data : text;
}

// Only project the reason. A failed tool can carry other private fields.
function toolError(result: ToolResultMessage) {
  const value = toolOutput(result);
  if (!value || typeof value !== "object") return String(value);
  if ("refused" in value && typeof value.refused === "string")
    return value.refused;
  return "Tool failed.";
}

function userMessage(
  entry: EntryRecord,
  message: UserMessage,
): AgentConversationMessage {
  const base = {
    id: String(entry.id),
    createdAt: timeOf(message.timestamp),
    display: timeOf(message.timestamp),
  };
  const text = Array.isArray(message.content) ? "" : message.content;
  const signal = parseSignal(text);
  if (signal) {
    const { body, ...fields } = signal;
    return {
      ...base,
      role: "signal",
      purpose: "signal",
      signal: fields,
      parts: [{ type: "text", text: body }],
    };
  }
  return {
    ...base,
    role: "user",
    purpose: "member",
    parts: contentParts(message.content),
  };
}

function elapsed(ms: number | undefined) {
  return ms !== undefined && Number.isFinite(ms) && ms >= 0 ? ms : undefined;
}

function assistantMessage(
  id: string,
  message: AssistantMessage,
  results: ReadonlyMap<string, ToolResultMessage>,
  contextCalls: ReadonlyMap<string, ContextBreakdown>,
  turnStartedAt: number | undefined,
  isPartial: boolean,
): AgentConversationMessage {
  const reasoningStart =
    turnStartedAt !== undefined && turnStartedAt <= message.timestamp
      ? turnStartedAt
      : message.timestamp;
  const reasoningDurationMs =
    !isPartial &&
    turnStartedAt !== undefined &&
    message.timestamp > turnStartedAt &&
    message.timestamp - turnStartedAt <= 600_000
      ? message.timestamp - turnStartedAt
      : undefined;
  let assignedReasoningDuration = false;

  // Pi timestamps the assistant at request start, before it generates tool arguments.
  const responseEnd =
    message.timestamp + (isPartial ? 0 : (elapsed(message.durationMs) ?? 0));
  const parts = message.content.map((block): AgentConversationPart => {
    if (block.type === "text") return { type: "text", text: block.text };
    if (block.type === "thinking") {
      const durationMs = !assignedReasoningDuration
        ? reasoningDurationMs
        : undefined;
      assignedReasoningDuration = true;
      return {
        type: "reasoning",
        text: block.redacted ? "" : block.thinking,
        startedAt: timeOf(reasoningStart),
        ...(durationMs !== undefined ? { durationMs } : {}),
      };
    }
    const result = results.get(block.id);
    const parsedInput = z.json().parse(block.arguments);
    // Per-call measurements also exclude waits for sibling tools in the turn.
    // Legacy entries can only approximate the start from the model response.
    const measured = elapsed(result?.durationMs);
    const startedAt =
      result && measured !== undefined
        ? result.timestamp - measured
        : responseEnd;
    const part = {
      type: "tool" as const,
      toolCallId: block.id,
      toolName: block.name,
      input: parsedInput,
      startedAt: timeOf(startedAt),
    };
    if (!result) {
      const refs = extractToolRefs(parsedInput, undefined);
      return {
        ...part,
        state: "input-available",
        ...(refs ? { refs } : {}),
      };
    }
    const durationMs = measured ?? Math.max(0, result.timestamp - startedAt);
    const parsedDetails = z.json().safeParse(result.details);
    const details =
      result.details === undefined
        ? undefined
        : parsedDetails.success
          ? parsedDetails.data
          : { error: parsedDetails.error.message };
    if (result.isError) {
      const output = details === undefined ? undefined : { details };
      const refs = extractToolRefs(parsedInput, output);
      return {
        ...part,
        state: "output-error",
        errorText: toolError(result),
        ...(output === undefined ? {} : { output }),
        durationMs,
        ...(refs ? { refs } : {}),
      };
    }
    const output =
      details === undefined
        ? toolOutput(result)
        : { output: toolOutput(result), details };
    const refs = extractToolRefs(parsedInput, output);
    return {
      ...part,
      state: "output-available",
      // Execution details belong to the inspector, not the model's tool text.
      output,
      durationMs,
      ...(refs ? { refs } : {}),
    };
  });
  if (message.errorMessage)
    parts.push({ type: "text", text: message.errorMessage });
  const breakdown = message.responseId
    ? contextCalls.get(message.responseId)
    : undefined;
  const costTotal = message.usage.cost?.total;
  const costMicros =
    typeof costTotal === "number" && Number.isFinite(costTotal) && costTotal > 0
      ? Math.round(costTotal * 1_000_000)
      : undefined;
  const contextWindow = modelContextWindow(message.model);
  const metadata: NonNullable<AgentConversationMessage["metadata"]> = {
    model: message.model,
    usage: {
      inputTokens: message.usage.input,
      outputTokens: message.usage.output,
      cacheReadTokens: message.usage.cacheRead,
      cacheWriteTokens: message.usage.cacheWrite,
    },
    ...(costMicros !== undefined ? { costMicros } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
  };
  if (breakdown) metadata.contextBreakdown = breakdown;
  return {
    id,
    role: "assistant",
    purpose: "coordinator",
    createdAt: timeOf(message.timestamp),
    display: timeOf(message.timestamp),
    metadata,
    parts,
  };
}

function attachSettlementToolCalls(
  messages: readonly AgentConversationMessage[],
  settlements: readonly AgentConversationSettlement[],
): AgentConversationSettlement[] {
  if (settlements.length === 0) return [];
  const needsLookup = settlements.some((s) => !s.toolCallId);
  if (!needsLookup) return [...settlements];
  const tools = messages.flatMap((message) =>
    message.parts.flatMap((part) =>
      part.type === "tool"
        ? [
            {
              id: part.toolCallId,
              text: `${JSON.stringify(part.input)}${JSON.stringify(part.output ?? null)}`,
            },
          ]
        : [],
    ),
  );
  return settlements.map((settlement) => {
    if (settlement.toolCallId) return settlement;
    const matched = tools
      .filter(({ text }) => text.includes(settlement.operationId))
      .at(-1);
    return matched ? { ...settlement, toolCallId: matched.id } : settlement;
  });
}

/**
 * The durable transcript as the run page reads it. Tool results join their
 * calls instead of standing as rows of their own; system entries and bare
 * resets are bookkeeping and stay out. A work-item handoff's reset carries the
 * next Email's claim, so it shows as a `handoff` signal with that claim.
 */
export function projectConversation({
  entries,
  present = true,
  running,
  retry,
  settlements,
  contextCalls,
  partial,
}: Projection): AgentConversation {
  const results = new Map<string, ToolResultMessage>();
  for (const entry of entries) {
    const [message] = entry.model ?? [];
    if (ToolResultEntry.is(entry) && message?.role === "toolResult")
      results.set(message.toolCallId, message);
  }
  const messages: AgentConversationMessage[] = [];
  let lastTriggerAt: number | undefined;
  for (const entry of entries) {
    const [message] = entry.model ?? [];
    if (!message) continue;
    if (ToolResultEntry.is(entry) && message.role === "toolResult") {
      lastTriggerAt =
        lastTriggerAt === undefined
          ? message.timestamp
          : Math.max(lastTriggerAt, message.timestamp);
      continue;
    }
    if (UserEntry.is(entry) && message.role === "user") {
      lastTriggerAt = message.timestamp;
      messages.push(userMessage(entry, message));
    } else if (CompactionEntry.is(entry) && message.role === "user") {
      lastTriggerAt = message.timestamp;
      messages.push({
        id: String(entry.id),
        role: "signal",
        purpose: "signal",
        createdAt: timeOf(message.timestamp),
        display: timeOf(message.timestamp),
        signal: { type: "compaction" },
        parts: [],
      });
    } else if (
      ResetEntry.is(entry) &&
      message.role === "user" &&
      typeof message.content === "string" &&
      handoffWork(message.content) !== undefined
    ) {
      lastTriggerAt = message.timestamp;
      const work = handoffWork(message.content);
      const record =
        work && typeof work === "object" && !Array.isArray(work)
          ? (work as Record<string, unknown>)
          : null;
      const emailObj =
        record?.["email"] &&
        typeof record["email"] === "object" &&
        !Array.isArray(record["email"])
          ? (record["email"] as Record<string, unknown>)
          : null;
      const attributes: Record<string, string> = {};
      if (typeof record?.["kind"] === "string")
        attributes["kind"] = record["kind"];
      if (typeof emailObj?.["id"] === "string")
        attributes["email"] = emailObj["id"];
      messages.push({
        id: String(entry.id),
        role: "signal",
        purpose: "signal",
        createdAt: timeOf(message.timestamp),
        display: timeOf(message.timestamp),
        signal: {
          type: "handoff",
          ...(Object.keys(attributes).length > 0 ? { attributes } : {}),
        },
        parts: [
          {
            type: "text",
            text: JSON.stringify(work, null, 2),
          },
        ],
      });
    } else if (AssistantEntry.is(entry) && message.role === "assistant") {
      messages.push(
        assistantMessage(
          String(entry.id),
          message,
          results,
          contextCalls,
          lastTriggerAt,
          false,
        ),
      );
      lastTriggerAt = message.timestamp;
    }
  }
  if (partial)
    messages.push(
      assistantMessage(
        "live",
        partial,
        results,
        contextCalls,
        lastTriggerAt,
        true,
      ),
    );
  const waiting = present && running && retry && retry.at > retry.from;
  return {
    ...(waiting ? { retry: { from: retry.from, at: retry.at } } : {}),
    status: !present ? "absent" : running ? "running" : "idle",
    generating: Boolean(partial) && !waiting,
    messages,
    settlements: attachSettlementToolCalls(messages, settlements),
  };
}
