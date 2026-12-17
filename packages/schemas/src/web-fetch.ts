import { z } from "zod";

/**
 * Cubby's single outbound web-fetch gateway: which feature fetched a page, how
 * each escalation tier answered, and the redacted trace an operator inspects
 * on `/system/fetches` or inside a record's operator inspector.
 */

export const webFetchCaller = z.enum([
  "tracking_page",
  "link_unwrap",
  "product_enrichment",
  "recipe_import",
  "vendor_logo",
  "tracking_api",
  "shop_mcp",
  "admin_test",
  "receipt_page",
]);
export type WebFetchCaller = z.infer<typeof webFetchCaller>;

export const webFetchOutcome = z.enum([
  "ok",
  "no_match",
  "auth_wall",
  "bot_blocked",
  "not_found",
  "timeout",
  "budget_exceeded",
  "error",
]);
export type WebFetchOutcome = z.infer<typeof webFetchOutcome>;

const webFetchTier = z.enum(["direct_http", "browser_run"]);
export type WebFetchTier = z.infer<typeof webFetchTier>;

/** A requested tier: `auto` starts direct and escalates when the page fails `accept`. */
export const webFetchTierChoice = z.enum([
  "auto",
  "direct_http",
  "browser_run",
]);
export type WebFetchTierChoice = z.infer<typeof webFetchTierChoice>;

export const webFetchRedirectHop = z.object({
  host: z.string(),
  status: z.number().int(),
  setCookie: z.boolean(),
});
export type WebFetchRedirectHop = z.infer<typeof webFetchRedirectHop>;

export const webFetchTierTrace = z.object({
  tier: webFetchTier,
  status: z.number().int().nullable(),
  bytes: z.number().int().nonnegative(),
  durationMs: z.number().int().nonnegative(),
  /** Why this tier's answer was not used; null when it was. */
  rejectReason: z.string().nullable(),
});
export type WebFetchTierTrace = z.infer<typeof webFetchTierTrace>;

/**
 * What a replay may re-run. Never a raw token: a tracking link is re-read from
 * its `ShipmentTrackingLink` row, and only an un-tokenized URL is kept as-is.
 */
export const webFetchReplayTarget = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("tracking_link"), trackingLinkId: z.uuid() }),
  z.object({ kind: z.literal("public_url"), url: z.url() }),
]);
export type WebFetchReplayTarget = z.infer<typeof webFetchReplayTarget>;

/** What the gateway sends to the egress Durable Object for one fetch. */
const webFetchAttemptInput = z.object({
  caller: webFetchCaller,
  entityType: z.string().nullable(),
  entityId: z.string().nullable(),
  runId: z.string().nullable(),
  host: z.string(),
  requestedUrl: z.string(),
  finalUrl: z.string().nullable(),
  redirects: z.array(webFetchRedirectHop),
  tiers: z.array(webFetchTierTrace),
  outcome: webFetchOutcome,
  httpStatus: z.number().int().nullable(),
  contentType: z.string().nullable(),
  durationMs: z.number().int().nonnegative(),
  browserMsUsed: z.number().int().nonnegative().nullable(),
  title: z.string().nullable(),
  contentPreview: z.string().nullable(),
  errorDetail: z.string().nullable(),
  replayTarget: webFetchReplayTarget.nullable(),
});
export type WebFetchAttemptInput = z.infer<typeof webFetchAttemptInput>;

const webFetchAttemptSummary = webFetchAttemptInput
  .omit({ contentPreview: true, redirects: true })
  .extend({ id: z.string(), createdAt: z.string() });
export type WebFetchAttemptSummary = z.infer<typeof webFetchAttemptSummary>;

const webFetchAttempt = webFetchAttemptInput.extend({
  id: z.string(),
  createdAt: z.string(),
});
export type WebFetchAttempt = z.infer<typeof webFetchAttempt>;

export const webFetchAttemptFilter = z.strictObject({
  caller: webFetchCaller.optional(),
  host: z.string().min(1).max(253).optional(),
  outcome: webFetchOutcome.optional(),
  entityType: z.string().min(1).max(64).optional(),
  entityId: z.string().min(1).max(64).optional(),
  limit: z.number().int().min(1).max(200).optional(),
});
export type WebFetchAttemptFilter = z.infer<typeof webFetchAttemptFilter>;

const webFetchBudget = z.object({
  day: z.string(),
  calls: z.number().int().nonnegative(),
  browserMs: z.number().int().nonnegative(),
  callLimit: z.number().int().positive(),
  browserMsLimit: z.number().int().positive(),
});
export type WebFetchBudget = z.infer<typeof webFetchBudget>;

const webFetchBudgetDecision = webFetchBudget.extend({
  allowed: z.boolean(),
  bypassed: z.boolean(),
});
export type WebFetchBudgetDecision = z.infer<typeof webFetchBudgetDecision>;

const webFetchHostCooldown = z.object({
  host: z.string(),
  untilMs: z.number().int(),
  reason: z.string(),
});
export type WebFetchHostCooldown = z.infer<typeof webFetchHostCooldown>;

const webFetchCount = z.object({ key: z.string(), count: z.number().int() });

const webFetchDailyOutcomes = z.object({
  day: z.iso.date(),
  /** One count per retained attempt, with a final HTTP 429 counted separately. */
  byOutcome: z.array(webFetchCount),
  rateLimitedCount: z.number().int().nonnegative(),
  durationMsP50: z.number().nonnegative(),
  durationMsP95: z.number().nonnegative(),
  durationMsP99: z.number().nonnegative(),
});

export const webFetchSummary = z.object({
  /** False when the egress Durable Object is not bound (local tests). */
  available: z.boolean(),
  budget: webFetchBudget,
  cooldowns: z.array(webFetchHostCooldown),
  /** UTC days with retained attempts in the rolling 30-day window. */
  dailyOutcomes: z.array(webFetchDailyOutcomes).optional(),
  /** UTC days with recorded browser budget usage, including today's budget. */
  dailyBudget: z
    .array(webFetchBudget.pick({ day: true, calls: true, browserMs: true }))
    .optional(),
  /** Over the retained window (rolling 30 days, at most 5,000 attempts). */
  total: z.number().int(),
  byOutcome: z.array(webFetchCount),
  byCaller: z.array(webFetchCount),
  byHost: z.array(webFetchCount),
});
export type WebFetchSummary = z.infer<typeof webFetchSummary>;

export const webFetchAttemptsOut = z.object({
  available: z.boolean(),
  attempts: z.array(webFetchAttemptSummary),
});

export const webFetchAttemptInputById = z.strictObject({ id: z.string() });
export const webFetchAttemptOut = z.object({
  attempt: webFetchAttempt.nullable(),
});

export const webFetchTestInput = z.strictObject({
  url: z.url(),
  tier: webFetchTierChoice.default("auto"),
  action: z.enum(["markdown", "content"]).default("markdown"),
});

export const webFetchProbeOut = z.object({
  /** Null only when a replayed tracking link was closed or fetched nothing. */
  attempt: webFetchAttempt.nullable(),
  /** Present for a tracking-link replay: what the tracking poll recorded. */
  trackingPoll: z
    .object({
      outcome: z.string(),
      insertedObservations: z.number().int(),
      detail: z.string().nullable(),
    })
    .nullable(),
});
export type WebFetchProbeOut = z.infer<typeof webFetchProbeOut>;
