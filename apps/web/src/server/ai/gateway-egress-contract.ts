import type { FundingRefusalSource } from "@cubby/schemas/mail-import-settings";
import type { ProviderGateState } from "@cubby/schemas/provider-gate";
import {
  TYPESAFE_DECISION_MODEL,
  gatewayProviderSchema,
} from "@cubby/schemas/values/ai/models";
import { z } from "zod";

import { aiGatewayMetadataSchema } from "~/server/ai/gateway-metadata";

// Checked 2026-10-20: Workers AI defaults are 300 RPM text generation /
// 2,000 classification, with no published fixed concurrency ceiling. 64
// Workers AI permits and 180 req/min guard shared household fan-out.
// https://developers.cloudflare.com/workers-ai/platform/limits/
// Anthropic/OpenAI/Gemini BYOK enforce organization/model RPM and token limits:
// honor their 429 Retry-After without inventing a flat cap.
// ChatGPT plan transport bypasses AI Gateway; its plan-dependent usage limits
// publish no fixed concurrency allowance and it has no local fan-out cap.
// https://help.openai.com/en/articles/11369540-using-codex-with-your-chatgpt-plan
/** What the egress Durable Object admits; the Run page's limits catalog reads the same values. */
export const GATEWAY_EGRESS_LIMITS = {
  windowMs: 60_000,
  requestsPerWindow: 180,
  unifiedMaxInFlight: 64,
  /**
   * Dedicated interactive headroom reserved inside the 200 RPM gateway margin
   * so interactive ⌘K search embeddings are admitted immediately even when
   * background sync/mail waves saturate the 180 RPM / 64 in-flight ceiling.
   */
  interactiveRequestsPerWindowReserve: 16,
  interactiveMaxInFlightReserve: 8,
  requestDeadlineMs: 10 * 60_000,
} as const;

const gatewayPrioritySchema = z.enum(["interactive", "background"]);
export type GatewayPriority = z.infer<typeof gatewayPrioritySchema>;

// TypeSafe's organization-specific request/token rates are enforced upstream.
// Share its 429 cooldown, not speculative concurrency or JSON-byte token caps.
// https://docs.typesafe.ai/models#rate-limits
export const isByokJevEndpoint = (provider: string, endpoint: string) =>
  provider === "workers-ai" && endpoint === `run/${TYPESAFE_DECISION_MODEL}`;

export const gatewayEgressInput = z.object({
  provider: gatewayProviderSchema,
  endpoint: z.string().min(1),
  headers: z.record(z.string(), z.string()).default({}),
  query: z.record(z.string(), z.json()),
  controls: z.object({
    metadata: aiGatewayMetadataSchema,
    priority: gatewayPrioritySchema.optional(),
    skipCache: z.boolean().optional(),
    cacheTtl: z.number().optional(),
    requestTimeoutMs: z.number().positive().optional(),
    collectPayload: z.boolean().optional(),
    privatePayload: z.boolean().optional(),
  }),
});
export type GatewayAdmission =
  | {
      kind: "admitted";
      token: string;
      // Credit admissions: the refusal epoch their response is observed under.
      epoch?: number;
    }
  | {
      kind: "wait";
      until: number;
      providerRateLimit?: true;
    }
  // A recorded provider funding refusal: refused now, with no upstream call.
  | {
      kind: "refused";
      until: number;
      reason: string;
    };
/** `reason` is the provider's raw refusal body; `until` is epoch ms. */
export type CreditRefusal = Omit<
  Extract<GatewayAdmission, { kind: "refused" }>,
  "kind"
>;
export type FundingRefusals = Partial<
  Record<FundingRefusalSource, CreditRefusal | null>
>;

export interface AiGatewayEgressRpc {
  fetch(request: Request): Promise<Response>;
  admit(
    bucket: string,
    now?: number,
    refusalBucket?: string,
    priority?: GatewayPriority,
  ): Promise<GatewayAdmission>;
  fundingRefusals(now?: number): Promise<FundingRefusals>;
  resetFundingRefusal(source?: FundingRefusalSource): Promise<void>;
  finish(
    token: string,
    status: number,
    retryAfter: string | null,
    now?: number,
  ): Promise<void>;
  /**
   * Adds one Workers AI call's neurons to `day`'s (UTC `YYYY-MM-DD`) shared
   * daily total across all Cloudflare Workers AI models and returns the total
   * neurons claimed before it. Idempotent on `eventId`.
   */
  claimWorkersAiNeurons(
    day: string,
    eventId: string,
    neurons: number,
  ): Promise<{ priorNeurons: number }>;
  /** Read `day`'s (UTC `YYYY-MM-DD`) claimed Workers AI neurons without mutating the ledger. */
  workersAiDailyNeurons(day: string): Promise<{ day: string; neurons: number }>;
  providerGateState(now?: number): Promise<ProviderGateState>;
  clearCooldowns(now?: number): Promise<ProviderGateState>;
}
