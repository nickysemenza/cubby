import { aiCallCostFields } from "./ai-cost";
import { z } from "zod";
import { dateTime } from "./codec";
import { entitySchema } from "./entity-core";
import { queueMessageEnvelope } from "./queue-messages";

const telemetryEnvelope = {
  ...queueMessageEnvelope,
  queueType: z.literal("telemetry"),
  eventId: z.uuid(),
  occurredAt: z.iso.datetime(),
  release: z.string().min(1),
};

export const mcpToolCallOutcomeSchema = z.enum(["success", "error"]);
export type McpToolCallOutcome = z.infer<typeof mcpToolCallOutcomeSchema>;

export const mcpToolCallSurfaceSchema = z.enum([
  "external_mcp",
  "member_api",
  "in_app_agent",
]);
export type McpToolCallSurface = z.infer<typeof mcpToolCallSurfaceSchema>;

/**
 * Why a tool call failed: `input` the caller's call was malformed, `refusal` a
 * designed guard said no, `failure` the server could not do valid work.
 */
export const mcpToolErrorKind = z.enum(["input", "refusal", "failure"]);
export type McpToolErrorKind = z.infer<typeof mcpToolErrorKind>;

/** A public AppError reason code (`IMAGE_PRECONDITION_FAILED`), never a message. */
const mcpToolErrorReason = z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/u);

/**
 * Payload-free MCP / CLI agent tool-call event written synchronously to
 * Workers Analytics Engine (`cubby_telemetry`). Strict so privacy fields
 * (arguments, output, error text, session ids) are rejected at the seam.
 */
export const mcpToolCallEventSchema = z.strictObject({
  eventId: z.uuid(),
  release: z.string().min(1),
  toolName: z.string().min(1),
  outcome: mcpToolCallOutcomeSchema,
  registeredAtCall: z.boolean(),
  surface: mcpToolCallSurfaceSchema,
  userId: z.string().min(1),
  clientId: z.string().min(1).nullable(),
  /** Downstream MCP client name from Cloudflare MCP Portal `X-Forwarded-User-Agent` (diagnostics only). */
  forwardedClient: z.string().min(1).max(96).optional(),
  entity: entitySchema.optional(),
  /**
   * A further entity of a mixed-entity call: counted in the entity breakdown,
   * never as another call. The call's own row carries its metrics.
   */
  attributionOnly: z.literal(true).optional(),
  runId: z.uuid().optional(),
  action: z.string().min(1).optional(),
  errorKind: mcpToolErrorKind.optional(),
  /** The refusal's public reason code (`IMAGE_PRECONDITION_FAILED`), never its message. */
  errorReason: mcpToolErrorReason.optional(),
  durationMs: z.number().nonnegative().optional(),
  resultBytes: z.number().int().nonnegative().optional(),
  sqlStatements: z.number().int().nonnegative().optional(),
});
export type McpToolCallEvent = z.infer<typeof mcpToolCallEventSchema>;

/**
 * What carried one AI call. `gateway` is Cloudflare AI Gateway (API-billed),
 * `chatgpt` the household's connected ChatGPT plan (selected before the call,
 * so a failure keeps the attribution), `direct` a provider reached without
 * either, and `cache` an answer replayed with no model call. `unknown` means
 * no evidence: historical rows without a gateway log id or application-cache
 * hit, and queued telemetry minted before the field existed.
 */
export const aiUsageTransportValues = [
  "gateway",
  "chatgpt",
  "direct",
  "cache",
  "unknown",
] as const;
export const aiUsageTransport = z.enum(aiUsageTransportValues);
export type AiUsageTransport = z.infer<typeof aiUsageTransport>;

/** Display labels shared by the run report and the AI usage page. */
export const AI_USAGE_TRANSPORT_LABELS = {
  gateway: "AI Gateway",
  chatgpt: "ChatGPT plan",
  direct: "Direct",
  cache: "Cache",
  unknown: "Unknown transport",
} as const satisfies Record<AiUsageTransport, string>;

const aiUsageTelemetrySchema = z.strictObject({
  ...telemetryEnvelope,
  type: z.literal("ai_usage"),
  feature: z.string().min(1),
  provider: z.string().min(1),
  model: z.string().min(1),
  operation: z.string().min(1),
  // The Run the call belongs to. Optional only so messages queued by the
  // preceding deployment still validate; the consumer files those, and any
  // whose run no longer exists, under the legacy run.
  runId: z.uuid().optional(),
  // A durable import/audit job can issue several model calls. Keep the
  // correlation optional so queue messages from the preceding deployment
  // continue to validate and land as ungrouped historical telemetry.
  jobKind: z.string().min(1).nullable().optional(),
  jobId: z.string().min(1).nullable().optional(),
  inputTokens: z.number().int().nonnegative().nullable(),
  outputTokens: z.number().int().nonnegative().nullable(),
  // Prompt-cache token counts, when the provider reports them. Optional keeps
  // telemetry queued by the preceding deployment forward-compatible.
  cacheReadTokens: z.number().int().nonnegative().nullable().optional(),
  cacheWriteTokens: z.number().int().nonnegative().nullable().optional(),
  attempt: z.number().int().nonnegative().optional(),
  status: z.enum(["succeeded", "failed"]).optional(),
  gatewayLogId: z.string().min(1).nullable().optional(),
  // Optional so messages queued by the preceding deployment still validate.
  failure: z.string().min(1).nullable().optional(),
  durationMs: z.number().int().nonnegative(),
  cacheStatus: z.enum(["hit", "miss", "none"]).nullable(),
  applicationCacheStatus: z.enum(["hit", "miss", "none"]).nullable().optional(),
  // What carried the call. Optional only so messages queued by the preceding
  // deployment still validate; the consumer files those as `unknown`.
  transport: aiUsageTransport.optional(),
  entityKind: z.string().min(1).nullable(),
  entityId: z.uuid().nullable(),
  // Current prices and evidence are captured before enqueueing.
  ...aiCallCostFields,
});
export type AiUsageTelemetry = z.infer<typeof aiUsageTelemetrySchema>;

export const telemetryMessageV1Schema = aiUsageTelemetrySchema;
export type TelemetryMessageV1 = z.infer<typeof telemetryMessageV1Schema>;

export const mcpTelemetryIdentitySchema = z.strictObject({
  userId: z.string().min(1),
  clientId: z.string().min(1).nullable(),
  forwardedClient: z.string().min(1).max(96).optional(),
  surface: mcpToolCallSurfaceSchema,
  runId: z.uuid().optional(),
});
export type McpTelemetryIdentity = z.infer<typeof mcpTelemetryIdentitySchema>;

/** Days of MCP usage to read. Analytics Engine retains 90 days, so `180` and `"lifetime"` are served as the 90-day retention window. */
const mcpUsageWindowSchema = z.union([
  z.literal(7),
  z.literal(30),
  z.literal(90),
  z.literal(180),
  z.literal("lifetime"),
]);
export type McpUsageWindow = z.infer<typeof mcpUsageWindowSchema>;

const mcpToolUsageStatusSchema = z.enum([
  "active",
  "inactive",
  "never",
  "retired",
]);
export type McpToolUsageStatus = z.infer<typeof mcpToolUsageStatusSchema>;

const usageUserSchema = z.strictObject({
  id: z.string(),
  name: z.string().nullable(),
  email: z.string(),
});

const usageClientSchema = z.strictObject({
  id: z.string().nullable(),
  name: z.string().nullable(),
  forwardedClient: z.string().nullable(),
});

export const mcpUsageDashboardInput = z.strictObject({
  window: mcpUsageWindowSchema.default(90),
  surface: mcpToolCallSurfaceSchema
    .optional()
    .describe(
      "Count only calls from this surface (in_app_agent, external_mcp, member_api); omit for every surface.",
    ),
});

const dailyUsageSchema = z.strictObject({
  day: z.string(),
  success: z.number().int().nonnegative(),
  error: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
});

const toolAnnotationsSchema = z.strictObject({
  readOnlyHint: z.boolean().optional(),
  destructiveHint: z.boolean().optional(),
  idempotentHint: z.boolean().optional(),
  openWorldHint: z.boolean().optional(),
});

const jsonObjectSchema = z.record(z.string(), z.unknown());
const jsonValueObjectSchema = z.record(z.string(), z.json());

const mcpCatalogToolSchema = z.strictObject({
  name: z.string(),
  title: z.string().optional(),
  description: z.string().optional(),
  inputSchema: jsonValueObjectSchema,
  outputSchema: jsonValueObjectSchema.optional(),
  annotations: toolAnnotationsSchema.optional(),
  _meta: jsonValueObjectSchema.optional(),
});

export const mcpToolCatalogOut = z.strictObject({
  tools: z.array(mcpCatalogToolSchema),
  instructions: z.string(),
});

const mcpToolUsageRowSchema = z.strictObject({
  toolName: z.string(),
  title: z.string().nullable(),
  description: z.string().nullable(),
  inputSchema: jsonObjectSchema.nullable(),
  outputSchema: jsonObjectSchema.nullable(),
  annotations: toolAnnotationsSchema.nullable(),
  status: mcpToolUsageStatusSchema,
  registered: z.boolean(),
  lifetimeCalls: z.number().int().nonnegative(),
  periodCalls: z.number().int().nonnegative(),
  periodSuccesses: z.number().int().nonnegative(),
  periodErrors: z.number().int().nonnegative(),
  periodErrorKinds: z.strictObject({
    input: z.number().int().nonnegative(),
    refusal: z.number().int().nonnegative(),
    failure: z.number().int().nonnegative(),
  }),
  firstUsedAt: dateTime.nullable(),
  lastUsedAt: dateTime.nullable(),
  lastRelease: z.string().nullable(),
  daily: z.array(dailyUsageSchema),
  users: z.array(usageUserSchema),
  clients: z.array(usageClientSchema),
});

const mcpToolUsageBrowserRowSchema = mcpToolUsageRowSchema.extend({
  inputSchema: jsonValueObjectSchema.nullable(),
  outputSchema: jsonValueObjectSchema.nullable(),
});

/**
 * One error group over the window: calls of one tool action from one surface
 * that failed the same way. `errorReason` is the public AppError reason code
 * (null for input errors and failures without one, and rows minted before the
 * code was recorded); never an error message.
 */
const mcpUsageErrorGroupSchema = z.strictObject({
  toolName: z.string(),
  action: z.string().nullable(),
  surface: mcpToolCallSurfaceSchema,
  errorKind: mcpToolErrorKind.nullable(),
  errorReason: z.string().nullable(),
  count: z.number().int().nonnegative(),
});

const usageBreakdownSchema = z.strictObject({
  key: z.string(),
  label: z.string(),
  count: z.number().int().nonnegative(),
});

const mcpUsageDashboardOut = z.strictObject({
  window: mcpUsageWindowSchema,
  /** The surface filter the counts honor; null counts every surface. */
  surface: mcpToolCallSurfaceSchema.nullable(),
  observationStartedAt: dateTime.nullable(),
  observationComplete: z.boolean(),
  totals: z.strictObject({
    registered: z.number().int().nonnegative(),
    active: z.number().int().nonnegative(),
    inactive: z.number().int().nonnegative(),
    never: z.number().int().nonnegative(),
    retired: z.number().int().nonnegative(),
    calls: z.number().int().nonnegative(),
    errors: z.number().int().nonnegative(),
  }),
  daily: z.array(dailyUsageSchema),
  tools: z.array(mcpToolUsageRowSchema),
  users: z.array(usageBreakdownSchema),
  clients: z.array(usageBreakdownSchema),
  surfaces: z.array(usageBreakdownSchema),
  // Which entity each call targeted, where derivable — see `entity` on
  // `mcpToolCallEventSchema`. A `delete_entity`/`merge_entity`/
  // `attach_entity`/`detach_entity` row without this would otherwise be
  // indistinguishable from every other row under the same collapsed
  // `toolName`; the "unknown" bucket covers tool families this can't be
  // derived for (find_*, patch_*, verify_*, statement/usda/problems, and
  // any row minted before this field existed).
  entities: z.array(usageBreakdownSchema),
  /** The largest error groups, most calls first. */
  errorGroups: z.array(mcpUsageErrorGroupSchema),
});

export const mcpUsageDashboardBrowserOut = mcpUsageDashboardOut.extend({
  tools: z.array(mcpToolUsageBrowserRowSchema),
});

export const mcpUsageActivityInput = z.strictObject({
  window: mcpUsageWindowSchema.default(90),
  toolName: z.string().min(1).optional(),
  userId: z.string().min(1).optional(),
  clientId: z.string().min(1).nullable().optional(),
  forwardedClient: z.string().min(1).max(96).optional(),
  surface: mcpToolCallSurfaceSchema.optional(),
  outcome: mcpToolCallOutcomeSchema.optional(),
  action: z.string().min(1).optional(),
  errorKind: mcpToolErrorKind.optional(),
  errorReason: mcpToolErrorReason
    .optional()
    .describe(
      "A public AppError reason code from usage_dashboard errorGroups.",
    ),
  entity: entitySchema.optional(),
  cursor: z.string().optional(),
  direction: z.enum(["forward", "backward"]).optional(),
  limit: z.number().int().min(1).max(100).default(50),
});

export const mcpUsageActivityOut = z.strictObject({
  entries: z.array(
    z.strictObject({
      id: z.uuid(),
      toolName: z.string(),
      outcome: mcpToolCallOutcomeSchema,
      action: z.string().nullable(),
      errorKind: mcpToolErrorKind.nullable(),
      errorReason: z.string().nullable(),
      registeredAtCall: z.boolean(),
      surface: mcpToolCallSurfaceSchema,
      entity: entitySchema.nullable(),
      release: z.string(),
      occurredAt: dateTime,
      ingestedAt: dateTime,
      user: usageUserSchema,
      client: usageClientSchema,
    }),
  ),
  nextCursor: z.string().nullable(),
});

export type McpUsageDashboardOut = z.infer<typeof mcpUsageDashboardOut>;
export type McpUsageActivityOut = z.infer<typeof mcpUsageActivityOut>;
