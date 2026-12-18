import { z } from "zod";

import { browserLiveStateSchema } from "./browser-repair";
import { contextBreakdownSchema } from "./context-breakdown";

/**
 * The import-run agent conversation as the web app reads it. The purchase
 * agent projects its durable pi transcript (entries plus the live generation
 * and tool round) into this shape (writer:
 * apps/web/src/domains/purchase-agent/server/service/conversation.ts); the run page reads it
 * (apps/web/src/domains/run/ui/agent-observation.ts) and renders it
 * (apps/web/src/domains/run/ui/agent-transcript.tsx). Cubby owns this contract so the
 * web app never depends on the harness's own types.
 *
 * Wire: `GET …/agent` returns one snapshot; `GET …/agent/stream` is SSE whose
 * every `data:` line is a whole snapshot (latest wins, no deltas to apply).
 */
const jsonValue = z.json();

export const mcpSpan = z.object({
  mcpStartMs: z.number(),
  mcpEndMs: z.number(),
});

const usageSchema = z.object({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative(),
  cacheWriteTokens: z.number().int().nonnegative(),
});

const agentConversationEntityRefSchema = z.object({
  entity: z.string(),
  id: z.string(),
  label: z.string().optional(),
});

const agentConversationPartSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({
    type: z.literal("reasoning"),
    text: z.string(),
    startedAt: z.string().optional(),
    durationMs: z.number().nonnegative().optional(),
  }),
  /** Image content; the bytes stay in the agent's transcript. */
  z.object({
    type: z.literal("file"),
    mediaType: z.string(),
    filename: z.string().optional(),
  }),
  z.object({
    type: z.literal("tool"),
    toolCallId: z.string(),
    /** As the model called it; MCP tools keep their `mcp__cubby__` prefix. */
    toolName: z.string(),
    state: z.enum(["input-available", "output-available", "output-error"]),
    input: jsonValue,
    output: jsonValue.optional(),
    errorText: z.string().optional(),
    startedAt: z.string().optional(),
    durationMs: z.number().nonnegative().optional(),
    refs: z.array(agentConversationEntityRefSchema).optional(),
  }),
]);

const agentConversationMessageSchema = z.object({
  id: z.string(),
  role: z.enum(["user", "assistant", "signal"]),
  /** A short label for the transcript row (`member`, `coordinator`, …). */
  purpose: z.string(),
  /** Human-readable timestamp of the entry. */
  display: z.string(),
  createdAt: z.string(),
  /** Present on `signal` rows: the queue event or nudge that woke the agent. */
  signal: z
    .object({
      type: z.string(),
      attributes: z.record(z.string(), z.string()).optional(),
    })
    .optional(),
  /** Present on assistant rows. */
  metadata: z
    .object({
      model: z.string().optional(),
      usage: usageSchema.optional(),
      costMicros: z.number().nonnegative().optional(),
      contextWindow: z.number().int().positive().optional(),
      contextBreakdown: contextBreakdownSchema.optional(),
    })
    .optional(),
  parts: z.array(agentConversationPartSchema),
});

export const agentConversationSettlementSchema = z.object({
  operationId: z.string(),
  outcome: z.enum(["done", "unanswered"]),
  reason: z.string().optional(),
  toolCallId: z.string().optional(),
});

export const agentConversationSchema = z.object({
  tracing: z
    .object({
      agents: z.array(
        z.object({
          traceId: z.string().regex(/^[0-9a-f]{32}$/u),
          spanId: z.string().regex(/^[0-9a-f]{16}$/u),
          conversationId: z.string().optional(),
          piConversationId: z.string().optional(),
        }),
      ),
      workers: z.array(
        z.object({
          traceId: z.string().regex(/^[0-9a-f]{32}$/u),
          stage: z.enum(["coordinator", "dispatch"]),
          sampled: z.boolean(),
        }),
      ),
    })
    .optional(),
  /**
   * `absent`: no retained conversation, including a retired coordinator; it
   * does not prove the Run never executed. `idle`: nothing
   * is unfinished. `running`: durable model/tool work remains unfinished;
   * a storage-only read does not prove that its execution is currently awake.
   */
  status: z.enum(["absent", "idle", "running"]),
  /** True while an in-flight model generation partial is actively streaming. */
  generating: z.boolean().optional(),
  /** Durable model retry window in epoch milliseconds, independent of UI mount time. */
  retry: z.object({ from: z.number(), at: z.number() }).optional(),
  messages: z.array(agentConversationMessageSchema),
  settlements: z.array(agentConversationSettlementSchema),
  /**
   * pi's own token totals per `provider/model` over every conversation,
   * including calls Cubby's usage hook never sees (compaction summaries,
   * failed attempts). Compared against `AiUsage`; never a cost record.
   */
  modelUsage: z
    .array(
      z.object({
        model: z.string(),
        inputTokens: z.number().int().nonnegative(),
        outputTokens: z.number().int().nonnegative(),
        cacheReadTokens: z.number().int().nonnegative(),
        cacheWriteTokens: z.number().int().nonnegative(),
      }),
    )
    .optional(),
  /** Present on `purchase_repair` Runs: live Pi browser session & proposal state. */
  browserState: browserLiveStateSchema.optional(),
});

export type AgentConversationEntityRef = z.infer<
  typeof agentConversationEntityRefSchema
>;
export type AgentConversationPart = z.infer<typeof agentConversationPartSchema>;
export type AgentConversationMessage = z.infer<
  typeof agentConversationMessageSchema
>;
export type AgentConversationSettlement = z.infer<
  typeof agentConversationSettlementSchema
>;
export type AgentConversation = z.infer<typeof agentConversationSchema>;
export type AgentModelUsage = NonNullable<
  AgentConversation["modelUsage"]
>[number];

/** A member's prompt to a live run (`POST …/agent`). */
export const agentPromptSchema = z.object({
  kind: z.literal("user"),
  body: z.string().trim().min(1).max(4_000),
});
