/**
 * The input contract of the run-scoped services the purchase agent calls
 * (`apps/web/src/server/domains/purchase-import/operations/agent-services.ts`). The agent reads
 * untrusted vendor pages, mail, and photos, so the host parses every input
 * with these schemas before it reaches the database. No input names a Run:
 * each service is bound to one Run when the host creates it, and none accepts
 * a party, account, SQL, script, or generic mutation target. A retained ordinary
 * proposal is validated extraction data; it grants no additional write authority.
 */
import { z } from "zod";
import { aiCallCostFields } from "./ai-cost";
import { runProgressStamp } from "./run-fields";

import { aiUsageTransport } from "./telemetry";

/**
 * Starts the message of an admission check that failed on a database fault
 * rather than refusing. Workers RPC carries only the message, so the
 * coordinator's transport recognizes this prefix and answers a retryable 502
 * instead of the final 403 a budget or executability refusal earns.
 */
export const ADMISSION_DATABASE_FAULT = "Admission database fault:";

export const purchaseAgentOperationRef = z.object({
  operationId: z.string().min(1).max(256),
});

export const mailAttemptInput = z.object({
  generation: z.string().min(1),
  source: z.object({
    mailboxId: z.string(),
    messageId: z.string(),
    checksum: z.string(),
    evidenceVersion: z.string(),
  }),
  identity: z.string().min(1).max(256),
  /**
   * The same extraction's identity before review `detail` left the hash;
   * receipts recorded under it stay the same attempt.
   */
  legacyIdentity: z.string().min(1).max(256).optional(),
  invocation: z.string().min(1).max(256),
  publicationPossible: z.boolean(),
  proposal: z.record(z.string(), z.json()).optional(),
  stage: z.enum(["primary", "escalation"]),
  /**
   * `refused`: the harness refused this invocation before any writer ran. It
   * releases only this invocation's own reservation, spending no attempt.
   */
  action: z.enum([
    "admit",
    "exempt",
    "pending",
    "complete",
    "invalid",
    "refused",
  ]),
});
export const mailAttemptResult = z.object({
  kind: z.enum(["admitted", "exhausted", "pending"]),
});

export const purchaseAgentEventRef = z.object({
  eventId: z.string().min(1).max(256),
});

export const stopForReviewInput = purchaseAgentOperationRef.extend({
  reason: z.enum([
    "navigation_ambiguity",
    "unreadable_evidence",
    "provider_failure",
    "other",
  ]),
  detail: z.string().min(1).max(1_000).optional(),
});

/**
 * How a coordinator failed, stored as `Run.failureCode`. `agent_transient`: a
 * provider, gateway, deadline, harness or database fault a later attempt can
 * outlive, so it retries automatically; `agent_failed`: deterministic, such as
 * a tool-validation loop, so it never retries; `agent_aborted`: the
 * conversation was aborted. A funding stop pauses the Run instead.
 */
export const agentFailureCode = z.enum([
  "agent_failed",
  "agent_transient",
  "agent_aborted",
]);
export type AgentFailureCode = z.infer<typeof agentFailureCode>;

export const markRunFailedInput = purchaseAgentOperationRef.extend({
  failureCode: agentFailureCode,
  detail: z.string().optional(),
  dispatchEventId: z.string().optional(),
});

export const reconcileSettledRunInput = purchaseAgentOperationRef
  .merge(runProgressStamp)
  .extend({
    detail: z.string().optional(),
    /** Every queue event id the agent has received for this run. */
    receivedEventIds: z.array(z.string().min(1)).max(10_000),
    /** The settled submission went unanswered: fail the run, not review it. */
    failure: markRunFailedInput
      .pick({ failureCode: true, detail: true })
      .optional(),
    /** That submission's own last turn found no paid funding: wait instead of failing. */
    fundingUnavailable: z.boolean().optional(),
  });

/** One model turn's token and cost accounting, recorded once per `eventId`. */
export const agentUsageEvent = purchaseAgentEventRef.extend({
  ...z.object(aiCallCostFields).partial().shape,
  provider: z.string(),
  model: z.string(),
  feature: z.literal("purchase_import_agent"),
  operation: z.string(),
  attempt: z.number(),
  inputTokens: z.number().nullable(),
  outputTokens: z.number().nullable(),
  cacheReadTokens: z.number().nullable(),
  cacheWriteTokens: z.number().nullable(),
  durationMs: z.number(),
  status: z.enum(["succeeded", "failed"]),
  /** Selected before the request left; `unknown` if none was selected. */
  transport: aiUsageTransport,
  gatewayLogId: z.string().optional(),
  gatewayCacheStatus: z.enum(["hit", "miss"]).optional(),
  /** A failed turn's provider error, scrubbed and bounded when recorded. */
  failure: z.string().min(1).optional(),
  /** OpenAI served the turn at the flex tier. */
  serviceTier: z.literal("flex").optional(),
  /** The source Email the turn worked on, when it was working on one. */
  source: z.object({ mailboxId: z.string(), messageId: z.string() }).optional(),
});
export type AgentUsageEvent = z.infer<typeof agentUsageEvent>;

/** A coordinator progress breadcrumb, deduplicated by `(runId, eventId)`. */
export const agentProgressEvent = runProgressStamp.extend({
  runId: z.uuid(),
  eventId: z.string().trim().min(1).max(256),
  phase: z.string().trim().min(1).max(200),
  currentItem: z.string().trim().min(1).max(500).optional(),
  awaitingApproval: z.boolean().optional(),
  detail: z.string().trim().min(1).max(2_000).optional(),
});
export type AgentProgressEvent = z.infer<typeof agentProgressEvent>;

/** The run-scoped form the agent reports; the host supplies the Run. */
export const agentProgressReport = agentProgressEvent.omit({ runId: true });

/** The phases the model may report; the host also accepts its own. */
const agentProgressPhase = z.enum([
  "preparing",
  "investigating",
  "awaiting_browser",
  "awaiting_approval",
  "committing",
  "review",
  "complete",
]);

/**
 * The model's operation id. Each tool prefixes it with its own namespace
 * (`browser-command:`, `agent-progress-review:`, …) before calling the host,
 * so it stays under the host's 256 with room for the longest prefix.
 */
const modelId = {
  operationId: purchaseAgentOperationRef.shape.operationId.max(200),
};
const modelOperationRef = z.object(modelId);

/** Photo inventory retains its existing restricted workflow and replay keys. */
export const photoInventoryToolInputs = {
  claim_next_import_work: z.object({}),
  report_agent_progress: modelOperationRef.extend({
    phase: agentProgressPhase,
    currentItem: agentProgressReport.shape.currentItem,
    awaitingApproval: agentProgressReport.shape.awaitingApproval,
    detail: agentProgressReport.shape.detail.unwrap().max(1_000).optional(),
  }),
  stop_import_run_for_review: stopForReviewInput.extend(modelId),
  escalate_import_work: z.object({
    category: z
      .enum([
        "extraction",
        "identity",
        "contradiction",
        "unclassified",
        "missing_evidence",
        "member_decision",
        "source_held",
        "transient_failure",
      ])
      .describe(
        "Classify the blocker. Evidence, member authority, ownership and transport gaps cannot be solved by escalation.",
      ),
    reason: z
      .string()
      .trim()
      .min(1)
      .max(1_000)
      .describe("What about this Email needs the stronger model."),
    question: z
      .string()
      .trim()
      .min(1)
      .max(2_000)
      .describe(
        "The one question the stronger model answers from this Email, such as which printed amount is the order total or which candidate Product a line names.",
      ),
    facts: z
      .string()
      .trim()
      .max(8_000)
      .optional()
      .describe(
        "What you already established that the answer depends on: candidate Products with ids, your partial extraction, or the refusal text. The Email itself is attached for you.",
      ),
  }),
  research_web: z.object({
    purpose: z
      .enum(["vendor_identity", "product_identity"])
      .describe(
        "vendor_identity: who a printed seller is (official name, website, whether it is a marketplace or another Vendor). product_identity: what a printed item is (brand, model, official product page).",
      ),
    question: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .describe(
        "One public question, such as the official website of the seller printed as a given name, or the model number of a named item. Never prices or what the household paid.",
      ),
    facts: z
      .string()
      .trim()
      .max(2_000)
      .optional()
      .describe(
        "Public names and identifiers the answer depends on, such as candidate Vendors with their websites. Never Email addresses, order numbers, totals or other private Email text.",
      ),
  }),
};

/** A `research_web` answer: every answer cites at least one public page. */
export const webResearchAnswer = z.object({
  answer: z.string().trim().min(1).max(4_000),
  sources: z
    .array(
      z.object({
        url: z.url({ protocol: /^https?$/u }),
        title: z.string().trim().max(300),
        quote: z.string().trim().min(1).max(500),
      }),
    )
    .min(1)
    .max(5),
});
export type WebResearchAnswer = z.infer<typeof webResearchAnswer>;
