import {
  agentPromptSchema,
  type AgentConversation,
  type AgentConversationSettlement,
} from "@cubby/schemas/agent-conversation";
import {
  contextBreakdownSchema,
  type ContextBreakdown,
} from "@cubby/schemas/context-breakdown";
import {
  extractedMailOrderInput,
  extractionProposalIdentity,
} from "@cubby/schemas/extracted-order";
import {
  agentImportRunPurpose,
  ESCALATE_TOOL,
  EXTRACT_ORDER_TOOL,
  importRunAgentIdentity,
  importRunAgentManifest,
} from "@cubby/schemas/import-run-agent";
import { preparePurchaseImportInput } from "@cubby/schemas/purchase-import";
import {
  runProgressStamp,
  type RunProgressStamp,
} from "@cubby/schemas/run-fields";
import type { AiUsageTransport } from "@cubby/schemas/telemetry";
import {
  QUALITY_MODEL,
  STANDARD_MODEL,
  storedChatModelSchema,
  type SupportedChatModel,
} from "@cubby/schemas/values/ai/models";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import {
  BACKGROUND_CONTEXT,
  type Context,
} from "@earendil-works/chord/context";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { createModels, type MutableModels } from "@earendil-works/pi-ai/models";
import {
  createRegistry,
  AgentDoc,
  AssistantEntry,
  defineExtension,
  defineTask,
  GenerationTask,
  Harness,
  hook,
  hookTask,
  LiveDoc,
  ROOT_CONVERSATION_ID,
  ToolResultEntry,
  ToolTask,
  type EntryId,
  type EntryRecord,
  type TaskId,
} from "@earendil-works/pi-durable";
import type { HookApi, ToolExecutionApi } from "@earendil-works/pi-durable";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import * as Sentry from "@sentry/cloudflare";
import { Agent } from "agents";
import { PiHarness, type PiHarnessContext } from "agents/harness/pi";
import { piTracing, type PiTracing } from "agents/observability/pi";
import { z } from "zod";

import type { GatewayResponseInfo } from "~/server/ai/gateway-request";
import {
  chatAttemptOutcome,
  type ChatRoutingPolicy,
  piTokenUsage,
  type FundedStreamOptions,
} from "~/server/ai/pi-providers";
import { createLogger } from "~/server/observability/log";

import {
  BrowserCommandSignal,
  initialInspectionHook,
  BrowserInvestigationDoc,
  browserRepairExtension,
  MemberInterventionSignal,
  projectBrowserLiveState,
  publicProductResearchExtension,
} from "./browser-tools";
import { saveCallDetail } from "./call-detail";
import { createContextRecorder } from "./context-breakdown";
import { projectConversation } from "./conversation";
import {
  CONTEXT_SCOPE,
  cubbyAgentModel,
  cubbyAgentProviders,
} from "./cubby-ai-provider";
import {
  cubbyMcpExtension,
  loadPurchaseRepairMcpContext,
  mailAttemptOutcome,
  settleMailAttemptLimit,
  runMcpClient,
} from "./cubby-mcp";
import type {
  DispatchInput,
  PurchaseAgentEnvironment,
  PurchaseImportRunAgentRpc,
  RunServices,
} from "./environment";
import {
  coordinatorEscalation,
  coordinatorModelsFor,
  emailWorkItemKey,
  type CoordinatorEscalation,
  type EscalationRequest,
} from "./escalation";
import {
  importExtractedOrderTool,
  repairedExtraction,
} from "./import-order-tool";
import { workflowForRun } from "./import-run-workflows";
import { initialMailEvidence, withInitialMail } from "./initial-mail";
import {
  CURRENT_MAIL_SOURCE_KEY,
  isMailExtractionCall,
  type MailAttemptEvidence,
  mailAttempts,
  mailClaimTools,
  OTHER_MAIL,
  withClaimedMail,
} from "./mail-attempts";
import { readPiModelUsage } from "./model-usage";
import { readCodeExtension } from "./read-code";
import { receiptEndExtension } from "./receipt-end";
import { RunSettlement, SETTLEMENT_POLL_MS } from "./run-settlement";
import {
  identifyCubbyTool,
  readRunTracing,
  recordWorkerTrace,
} from "./run-tracing";
import { renderSignal } from "./signals";
import { createSnapshotStream } from "./snapshot-stream";
import { CLAIM_IMPORT_WORK_TOOL } from "./tool-protocol";
import {
  continueMailImportOnYield,
  mailClaimProgress,
  runAgentTools,
} from "./tools";
import {
  coordinatorWebResearch,
  WEB_RESEARCH_PROMPT,
  withHostedWebSearch,
} from "./web-research";
import {
  AttachmentImages,
  currentPhotoWorkItemMessages,
  currentWorkItemMessages,
  handoffWork,
  hydrateAttachmentImages,
  persistentInputs,
  recordPersistentInput,
  rememberPersistentInputs,
  savedPhotoGroups,
  withPersistentInputs,
} from "./work-item-context";

const log = createLogger("purchase-agent");

const PI_REPORT_KINDS = new Set([
  "storage_failed",
  "task_faulted",
  "task_interrupted",
  "migration_failed",
  "task_outdated",
  "task_error",
  "extension_error",
  "host_error",
  "listener_error",
]);

const TERMINAL_PI_REPORT_KINDS = new Set([
  "storage_failed",
  "task_faulted",
  "task_interrupted",
  "migration_failed",
  "task_outdated",
]);

const unwrapAgentReport = (
  input: unknown,
): { error: unknown; kind?: string; report?: Record<string, unknown> } => {
  if (
    input &&
    typeof input === "object" &&
    !(input instanceof Error) &&
    "error" in input &&
    "kind" in input &&
    typeof input.kind === "string" &&
    PI_REPORT_KINDS.has(input.kind)
  ) {
    const restEntries = Object.entries(input).filter(
      ([key]) => key !== "error",
    );
    return {
      error: input.error,
      kind: input.kind,
      report:
        restEntries.length > 0 ? Object.fromEntries(restEntries) : undefined,
    };
  }
  return { error: input };
};
const context = BACKGROUND_CONTEXT;

const runIdentity = z.object({
  runId: z.uuid(),
  purpose: agentImportRunPurpose,
  /** The Run's recorded coordinator model. */
  model: storedChatModelSchema.optional(),
});
type RunIdentity = z.infer<typeof runIdentity>;

/** The fields the projection reads from pi's committed assistant partial. */
const assistantPartialFields = z.looseObject({
  role: z.literal("assistant"),
  content: z.array(z.looseObject({ type: z.string() })),
  model: z.string(),
  usage: z.looseObject({ cost: z.looseObject({ total: z.number() }) }),
  timestamp: z.number(),
});
const assistantPartial = z.custom<AssistantMessage>(
  (value) => assistantPartialFields.safeParse(value).success,
);

/**
 * The Agents SDK base reads its `env` only to find Durable Object, Workflow,
 * and MCP bindings this agent never uses, so it gets none: the agent's
 * environment is the narrowed one its host passes in.
 */
// SAFETY: an empty environment; the SDK finds no binding in it, which is
// the intent, and nothing in this module reads `this.env`.
const NO_BINDINGS = Object.freeze({}) as Cloudflare.Env;

/** One escalated question: the stronger model answers, the coordinator acts. */
const ESCALATION_QUESTION_PROMPT = `You answer one question for a Mail import agent that is settling the Email below into household purchase records. Use only the Email and the facts given. Quote the exact Email text for identifiers, dates, amounts and item names you rely on. If the Email cannot answer the question, say so and name the missing evidence. Answer briefly; the agent makes every write.`;

/**
 * Model requests one Mail source may consume in a Run before it settles
 * unresolved. Escalated receipts take about 15; a re-claim loop took hundreds.
 */
const MAX_REQUESTS_PER_MAIL_SOURCE = 16;

/**
 * Each photo tool call precedes one paid model turn. A page of 20 photos needs
 * a few lookups per item; past this many without a saved group the Run repeats
 * itself, so it stops for the member. A resumed dispatch starts a new count.
 */
export const MAX_PHOTO_CALLS_WITHOUT_PROGRESS = 40;

/**
 * Live per-request text ceiling for `toolResult` messages sent to the model.
 * Unseen results and the newest seen results stay verbatim; older already-seen
 * oversized tool results are compacted in-memory for the outgoing request only
 * (`pi_entries` retains all durable evidence untouched).
 */
export const MAX_LIVE_CONTEXT_TEXT_BYTES = 512 * 1024;
const KEEP_RECENT_SEEN_TOOL_RESULTS = 4;
const COMPACTED_TOOL_RESULT_MAX_CHARS = 4_000;
const COMPACTED_HEAD_CHARS = 2_000;
const COMPACTED_TAIL_CHARS = 1_000;

function safeHeadSlice(text: string, limit: number): string {
  if (limit >= text.length) return text;
  const code = text.charCodeAt(limit - 1);
  return code >= 0xd800 && code <= 0xdbff
    ? text.slice(0, limit - 1)
    : text.slice(0, limit);
}

function safeTailSlice(text: string, limit: number): string {
  if (limit >= text.length) return text;
  const start = text.length - limit;
  const code = text.charCodeAt(start);
  return code >= 0xdc00 && code <= 0xdfff
    ? text.slice(start + 1)
    : text.slice(start);
}

/**
 * Bound in-memory `toolResult` text accumulation across long multi-turn Runs
 * (especially `purchase_repair` account reconciliations with up to 64 browser
 * reads and paginated context loads) without mutating stored `pi_entries`.
 */
export function compactOversizedContextMessages(
  messages: readonly Message[],
  options: {
    maxTextBytes?: number;
    keepRecentToolResults?: number;
    maxCompactedTextChars?: number;
  } = {},
): {
  messages: readonly Message[];
  compactedResults: number;
  savedChars: number;
} {
  const maxTextBytes = options.maxTextBytes ?? MAX_LIVE_CONTEXT_TEXT_BYTES;
  const keepRecentToolResults =
    options.keepRecentToolResults ?? KEEP_RECENT_SEEN_TOOL_RESULTS;
  const maxCompactedTextChars =
    options.maxCompactedTextChars ?? COMPACTED_TOOL_RESULT_MAX_CHARS;

  let totalTextBytes = 0;
  for (const message of messages) {
    if (message.role !== "toolResult") continue;
    for (const part of message.content) {
      if (part.type === "text") totalTextBytes += Buffer.byteLength(part.text);
    }
  }
  if (totalTextBytes <= maxTextBytes) {
    return { messages, compactedResults: 0, savedChars: 0 };
  }

  const lastAssistantIndex = messages.findLastIndex(
    (message) => message.role === "assistant",
  );
  const seenToolResultIndices: number[] = [];
  for (let index = 0; index <= lastAssistantIndex; index += 1) {
    if (messages[index]?.role === "toolResult")
      seenToolResultIndices.push(index);
  }
  const compactableIndices = seenToolResultIndices.slice(
    0,
    Math.max(0, seenToolResultIndices.length - keepRecentToolResults),
  );
  if (compactableIndices.length === 0) {
    return { messages, compactedResults: 0, savedChars: 0 };
  }

  let remainingBytes = totalTextBytes;
  let compactedResults = 0;
  let savedChars = 0;
  let nextMessages: Message[] | undefined;

  for (const index of compactableIndices) {
    if (remainingBytes <= maxTextBytes) break;
    const message = messages[index];
    if (!message || message.role !== "toolResult") continue;
    let messageChanged = false;
    const nextContent = message.content.map((part) => {
      if (
        remainingBytes <= maxTextBytes ||
        part.type !== "text" ||
        part.text.length <= maxCompactedTextChars
      )
        return part;
      const head = safeHeadSlice(part.text, COMPACTED_HEAD_CHARS);
      const tail = safeTailSlice(part.text, COMPACTED_TAIL_CHARS);
      const omitted = Math.max(0, part.text.length - head.length - tail.length);
      if (omitted <= 0) return part;
      const compacted = `${head}\n…[compacted ${omitted} earlier chars from ${message.toolName} to stay within coordinator memory; durable evidence remains in Cubby and can be re-read if needed]…\n${tail}`;
      const beforeBytes = Buffer.byteLength(part.text);
      const afterBytes = Buffer.byteLength(compacted);
      if (afterBytes >= beforeBytes) return part;
      remainingBytes -= beforeBytes - afterBytes;
      savedChars += part.text.length - compacted.length;
      messageChanged = true;
      return { ...part, text: compacted };
    });
    if (!messageChanged) continue;
    nextMessages ??= [...messages];
    nextMessages[index] = { ...message, content: nextContent };
    compactedResults += 1;
  }

  return {
    messages: nextMessages ?? messages,
    compactedResults,
    savedChars,
  };
}

/** Mutable per-run facts kept in this object's SQLite, beside pi's tables. */
const STATE_KEYS = {
  identity: "identity",
  publicProductResearch: "public_product_research",
  includedOnly: "included_only",
  unattended: "unattended",
  savedPage: "saved_page",
  latestSubmission: "latest_submission",
  firstMailSubmission: "first_mail_submission",
  initialMail: "initial_mail",
  receivedEvents: "received_events",
  progressSequence: "progress_sequence",
  /** The submission whose last model turn found no paid funding, if any. */
  fundingUnavailable: "funding_unavailable",
  /** The latest submission's last model error or failed tool result text. */
  lastFailure: "last_failure",
  /** Inputs a work-item handoff restores (`work-item-context.ts`). */
  persistentInputs: "persistent_inputs",
  /** Photo tool calls since groups were last saved, for one dispatch. */
  photoCallsWithoutProgress: "photo_calls_without_progress",
} as const;

const photoCalls = z.object({
  generation: z.string(),
  count: z.number(),
  /** The last round counted, so a round replayed after a crash counts once. */
  round: z.string().optional(),
});

const terminatedCall = z.object({
  control: z.object({ terminate: z.literal(true) }),
});

/**
 * Ends a photo Run after its tool round. Pi ends a round on tool controls only
 * when every parallel call asks, so one call alone cannot stop the next send.
 */
const EndPhotoRun = defineTask<null, { phase: "end" }, { terminate: true }>({
  name: "cubby.photo_end",
  version: 1,
  initial: () => ({ phase: "end" }),
  phases: {
    end: (_task, runtime, context) =>
      runtime.commit(
        () => ({
          status: "terminal",
          outcome: { status: "completed", result: { terminate: true } },
        }),
        context,
      ),
  },
  abort: (_task, runtime, context) =>
    runtime.commit(
      () => ({ status: "terminal", outcome: { status: "aborted" } }),
      context,
    ),
});

const recordedFailure = z.object({ operationId: z.string(), text: z.string() });

/**
 * One import Run's coordinator: a pi-durable conversation hosted on this
 * Durable Object's SQLite by `PiHarness`. pi owns the transcript, retries,
 * and crash recovery; this class supplies Cubby's tools, the run's identity,
 * the conversation projection the run page reads, and settlement reports.
 *
 * The exported Durable Object (`domains/purchase-import/server/operations/agent-host.ts`) loads
 * this module on first use and constructs it with the narrowed environment;
 * nothing here reads the Worker's `env`.
 */
export class PurchaseImportRunAgent
  extends Agent
  implements Pick<PurchaseImportRunAgentRpc, "dispatch">
{
  private readonly registry = createRegistry();
  private readonly recorder = createContextRecorder();
  private installed: string | undefined;
  /** The installed Run's per-Email escalation; set with its extensions. */
  private escalation: CoordinatorEscalation | undefined;
  /** The installed Run's coordinator model; set with its extensions. */
  private primaryModel: SupportedChatModel | undefined;
  /** The funded providers pi requests through; set when pi opens. */
  private piModels: MutableModels | undefined;
  /** Cloudflare Agent Tracing instance for `env.OTLP`, when configured. */
  private piTracer: PiTracing | undefined;
  private requestOutcomeUnknown = false;
  private requestGeneration: string | undefined;
  private requestStartedAt = 0;
  private activeOperation:
    | "agent.generation"
    | "agent.escalation"
    | "agent.web_research" = "agent.generation";
  /** What carried the current model request; the coordinator runs one at a time. */
  private requestTransport: AiUsageTransport = "unknown";
  /** The current request's last gateway response, for its usage row. */
  private requestGateway: GatewayResponseInfo | undefined;
  /**
   * Attachment media of the newest reads. Kept out of pi's durable results
   * (and so out of its context cache) and shown to the model per request.
   */
  private readonly attachmentImages = new AttachmentImages();
  /** Coalesces concurrent live `/stream` snapshot builds so viewers share one serialization peak. */
  private inFlightSnapshotFrame: Promise<Uint8Array> | undefined;

  readonly harness = new PiHarness({
    harness: (input) => this.openPi(input),
  });
  private readonly settlement = new RunSettlement(
    this.harness,
    () => this.services(),
    (error) => this.report(error),
    (settled) => this.recordSettlement(settled),
    {
      latest: () => this.readState(STATE_KEYS.latestSubmission),
      progressStamp: (operationId) => {
        const stampKey = `settlement-progress-stamp:${operationId}`;
        const persisted = this.readState(stampKey);
        if (persisted) return runProgressStamp.parse(JSON.parse(persisted));
        const generation = this.readState(
          `submission-generation:${operationId}`,
        );
        if (!generation)
          throw new Error("Settlement has no admitted progress generation");
        const stamp = this.allocateProgressStamp(generation);
        this.writeState(stampKey, JSON.stringify(stamp));
        return stamp;
      },
      receivedEventIds: () => this.receivedEventIds(),
      fundingUnavailable: (operationId) =>
        this.readState(STATE_KEYS.fundingUnavailable) === operationId,
      lastFailure: (operationId) => {
        const raw = this.readState(STATE_KEYS.lastFailure);
        const recorded = raw
          ? recordedFailure.safeParse(JSON.parse(raw)).data
          : undefined;
        return recorded?.operationId === operationId
          ? recorded.text
          : undefined;
      },
    },
    () => this.agentEnv.settlementPollMs ?? SETTLEMENT_POLL_MS,
  );

  constructor(
    ctx: ConstructorParameters<typeof Agent>[0],
    private readonly agentEnv: PurchaseAgentEnvironment,
  ) {
    super(ctx, NO_BINDINGS);
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS cubby_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
    );
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS cubby_context_calls (response_id TEXT PRIMARY KEY, breakdown TEXT NOT NULL)",
    );
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS cubby_settlements (operation_id TEXT PRIMARY KEY, outcome TEXT NOT NULL, reason TEXT)",
    );
    this.lifecycle.use(this.harness).use(this.settlement);
  }

  // ---- durable run facts -------------------------------------------------

  private readState(key: string): string | undefined {
    const row = this.ctx.storage.sql
      .exec<{ value: string }>(
        "SELECT value FROM cubby_state WHERE key = ?",
        key,
      )
      .toArray()[0];
    return row?.value;
  }

  private writeState(key: string, value: string): void {
    this.ctx.storage.sql.exec(
      "INSERT INTO cubby_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      key,
      value,
    );
  }

  /**
   * The Run's kickoff, resume and member inputs, updated with this request's
   * own. A work-item handoff starts a new context without them
   * (`withPersistentInputs`).
   */
  private recordAdmittedInput(content: string) {
    const raw = this.readState(STATE_KEYS.persistentInputs);
    const stored = raw ? persistentInputs.parse(JSON.parse(raw)) : [];
    const next = recordPersistentInput(stored, {
      timestamp: Date.now(),
      content,
    });
    if (next !== stored)
      this.writeState(STATE_KEYS.persistentInputs, JSON.stringify(next));
  }

  private persistentInputs(messages: readonly Message[]) {
    const raw = this.readState(STATE_KEYS.persistentInputs);
    const stored = raw ? persistentInputs.parse(JSON.parse(raw)) : [];
    const next = rememberPersistentInputs(stored, messages);
    if (next !== stored)
      this.writeState(STATE_KEYS.persistentInputs, JSON.stringify(next));
    return next;
  }

  private identity(): RunIdentity | undefined {
    const raw = this.readState(STATE_KEYS.identity);
    return raw ? runIdentity.parse(JSON.parse(raw)) : undefined;
  }

  /**
   * Whether pi has work running. pi keeps working in memory after the entry
   * point that started it returns, so the host keeps its coordinator turn
   * until this is false. Call only once the agent has started (pi is open).
   */
  async working(): Promise<boolean> {
    return (await this.harness.pi()).wake().active;
  }

  async settleIdleRun(stillIdle: () => Promise<boolean>) {
    const purpose = this.identity()?.purpose;
    if (
      (purpose === "purchase_repair" || purpose === "mail_import") &&
      (await stillIdle())
    )
      await this.settlement.settleIdle();
  }

  private wakeChanged = Promise.withResolvers<void>();

  /** Wait for the SDK to park or finish, driven by its scheduler notification. */
  async waitUntilParked(signal: AbortSignal) {
    const interrupted = Promise.withResolvers<void>();
    const stop = () => interrupted.resolve();
    signal.addEventListener("abort", stop, { once: true });
    try {
      while (!signal.aborted) {
        const changed = this.wakeChanged.promise;
        const wake = (await this.harness.pi()).wake();
        if (!wake.active) return wake;
        await Promise.race([changed, interrupted.promise]);
      }
      return null;
    } finally {
      signal.removeEventListener("abort", stop);
    }
  }

  /** External retirement waits for the terminating tool; cold disposal must not reopen pi. */
  async abortForRetirement(): Promise<void> {
    if (this.identity()) await this.harness.abort();
  }

  /** Flush pending OTLP agent spans; safe when tracing is disabled or unopened. */
  flushTracing(): Promise<void> {
    return this.piTracer ? this.piTracer.flush() : Promise.resolve();
  }

  /** Drop ephemeral in-memory caches once a coordinator finishes idle. */
  releaseIdleMemory(): void {
    this.attachmentImages.retain([]);
  }

  private services(): RunServices {
    return this.agentEnv.services;
  }

  private allocateProgressStamp(generation: string): RunProgressStamp {
    const sequence =
      Number(this.readState(STATE_KEYS.progressSequence) ?? "0") + 1;
    this.writeState(STATE_KEYS.progressSequence, String(sequence));
    return runProgressStamp.parse({ generation, sequence });
  }

  /** The dispatch generation of the request that issued a tool call. */
  private async toolGeneration(
    api: Pick<ToolExecutionApi, "taskId">,
    context: Context,
  ): Promise<string | undefined> {
    const direct = this.readState(`request-generation:${api.taskId}`);
    if (direct) return direct;
    const pi = await this.harness.pi();
    let task = await pi.getTask(api.taskId, context);
    // A nested writer belongs to its parent tool, then to the issuing
    // generation. Keep the same generation fence at every depth.
    while (task?.owner) {
      const generation = this.readState(`request-generation:${task.owner}`);
      if (generation) return generation;
      task = await pi.getTask(task.owner, context);
    }
    return undefined;
  }

  /**
   * Whether a photo Run ends after this tool round, decided once for all of its
   * parallel calls. It stops for review once calls stop saving groups; saved
   * proposals stay as they are for the member. An aborted round never gets here.
   */
  private async photoRoundEndsRun(
    assistant: EntryId,
    results: readonly EntryId[],
    api: HookApi,
    context: Context,
  ): Promise<boolean> {
    const key = STATE_KEYS.photoCallsWithoutProgress;
    const turn = await api.entry(AssistantEntry, assistant, context);
    const args = new Map(
      (turn?.model ?? [])
        .flatMap((message) =>
          message.role === "assistant" ? message.content : [],
        )
        .flatMap((part) =>
          part.type === "toolCall" ? [[part.id, part.arguments] as const] : [],
        ),
    );
    let saved = false;
    for (const id of results) {
      const [result] =
        (await api.entry(ToolResultEntry, id, context))?.model ?? [];
      saved ||=
        result?.role === "toolResult" &&
        savedPhotoGroups(result.toolName, args.get(result.toolCallId), result);
    }
    // A terminating photo tool already stopped the Run, so its round owes no
    // second review, and nothing it was sent beside needs another turn.
    const live = await api.snapshot(LiveDoc, api.conversationId, context);
    const pi = await this.harness.pi();
    for (const { taskId } of live?.tools ?? []) {
      const task = taskId && (await pi.getTask(taskId, context));
      const outcome = task ? task.state.outcome : undefined;
      if (
        outcome?.status === "completed" &&
        terminatedCall.safeParse(outcome.result).success
      )
        return true;
    }
    if (saved) {
      this.writeState(key, "");
      return false;
    }
    const generation = (await this.toolGeneration(api, context)) ?? "";
    const round = String(api.taskId);
    const stored = this.readState(key);
    const previous = stored ? photoCalls.parse(JSON.parse(stored)) : undefined;
    const before = previous?.generation === generation ? previous.count : 0;
    const count =
      previous?.round === round ? previous.count : before + results.length;
    if (context.abortSignal?.aborted) return false;
    this.writeState(key, JSON.stringify({ generation, count, round }));
    if (count < MAX_PHOTO_CALLS_WITHOUT_PROGRESS) return false;
    try {
      // One id and one payload per dispatch, so a replayed stop is a no-op.
      await this.services().stopForReview({
        operationId: `photo-progress:${generation}`,
        reason: "other",
        detail: `Photo grouping stopped after ${MAX_PHOTO_CALLS_WITHOUT_PROGRESS} steps without saving a group. Saved groups are kept; review them or resume the Run.`,
      });
    } catch (error) {
      // The settlement of the ended turn stops the Run for review instead.
      this.report(error);
    }
    return true;
  }

  private async toolProgressStamp(
    api: ToolExecutionApi,
    context: Context,
  ): Promise<RunProgressStamp> {
    const existing = await api.memo("progress-stamp", context);
    if (existing) return runProgressStamp.parse(existing);
    const generation = await this.toolGeneration(api, context);
    if (!generation)
      throw new Error("Progress tool has no originating request generation");
    const stamp = this.allocateProgressStamp(generation);
    return runProgressStamp.parse(
      await api.memo("progress-stamp", stamp, context),
    );
  }

  private tryIdentity(): RunIdentity | undefined {
    try {
      return this.identity();
    } catch {
      // SILENT: a storage failure or malformed identity must never throw while
      // reporting the failure that caused it (pi-durable drops onReport throws).
      return undefined;
    }
  }

  private report<TError>(input: TError): void {
    const { error, kind, report } = unwrapAgentReport(input);
    const identity = this.tryIdentity();
    const fields = {
      error,
      ...(identity ? { runId: identity.runId, purpose: identity.purpose } : {}),
      ...(report ? { report } : {}),
    };
    const isTerminalPiReport =
      kind !== undefined && TERMINAL_PI_REPORT_KINDS.has(kind);
    const unreported = isTerminalPiReport
      ? null
      : (this.agentEnv.unreportedReason?.(error) ?? null);
    if (unreported) {
      log.warn("purchase agent retryable or superseded failure", {
        reason: unreported,
        ...fields,
      });
      return;
    }
    log.error("purchase agent operation failed", fields);
    Sentry.captureException(error, {
      ...(report ? { extra: { piReport: report } } : {}),
      ...(identity
        ? { tags: { run_id: identity.runId, run_purpose: identity.purpose } }
        : {}),
    });
  }

  // ---- pi ---------------------------------------------------------------

  private async openPi({ storage, context: open, onWake }: PiHarnessContext) {
    const models = createModels();
    this.piModels = models;
    const identity = this.identity();
    const dynamicFunding = () =>
      this.readState(STATE_KEYS.includedOnly) === "1" ? "included" : undefined;
    const policy: ChatRoutingPolicy = this.agentEnv.fixedModel
      ? { mode: "direct" }
      : this.agentEnv.coordinatorModels !== undefined
        ? { mode: "pinned", funding: dynamicFunding }
        : { mode: "tier", funding: dynamicFunding };
    for (const provider of cubbyAgentProviders({
      policy,
      modelTurn: (request, send, signal) => {
        if (!this.requestGeneration)
          throw new Error("Model request has no durable submission generation");
        return this.agentEnv.modelTurn(
          {
            generation: this.requestGeneration,
            request,
            ...(this.requestOutcomeUnknown && { recovery: "unknown" as const }),
          },
          send,
          signal,
        );
      },
      severalCalls: () =>
        this.identity()?.purpose === "purchase_repair" &&
        this.readState(STATE_KEYS.publicProductResearch) !== "1",
      // Every Run of a purpose sends the same instructions and tools first, so
      // a shared key lets a new Run read that prefix instead of writing it.
      cacheKey: () => {
        const purpose = this.identity()?.purpose;
        return purpose ? `cubby-coordinator:${purpose}` : undefined;
      },
      onFundingRefusal: async (message) => {
        // A recovered ladder attempt is not the turn's terminal outcome and
        // must never mark the submission funding-paused or overwrite lastFailure.
        await this.recorder.settled();
        this.recorder.take(CONTEXT_SCOPE);
        await this.recordUsage(message, this.activeOperation);
        // The next rung is a new attempt: its usage row must not inherit this
        // rung's transport, start time or gateway log.
        this.requestStartedAt = Date.now();
        this.requestTransport = "unknown";
        this.requestGateway = undefined;
      },
      gateway: () => this.agentEnv.gateway(),
      recorder: this.recorder,
      testModel: this.agentEnv.testModel,
      subscription: this.agentEnv.chatGptInference,
      transportPolicy: () => ({
        beforePaidRequest: () => this.services().admitInference("paid"),
        beforeHostedSearchRequest: () =>
          this.services().admitInference("included_search"),
      }),
      onTransport: (transport) => {
        this.requestTransport = transport;
      },
      onResponse: (info) => {
        this.requestGateway = info;
      },
    }))
      models.setProvider(provider);
    // A cold start reinstalls the run's tools before pi resumes any task, so
    // a recovered tool call never finds its tool missing.
    if (identity) await this.installRunExtensions(identity);
    const harnessOptions = {
      models,
      registry: this.registry,
      settings: {
        // One call at a time, also when a repair's round holds several.
        toolExecution: "sequential" as const,
        retry: { maxRetries: 3 },
        // Cloudflare Workers declines pi-durable's background expiry timers, so
        // positive retention periods pin idle contexts and unobserved documents
        // (`BrowserInvestigationDoc`, `ScriptAdmission`, etc.) in the 128 MiB
        // isolate until eviction. `0` drops them immediately when inactive/idle
        // while active conversations and watched documents stay cached normally.
        contextRetentionMs: 0,
        documentRetentionMs: 0,
      },
      onReport: (error: unknown) => this.report(error),
      // agents ≥0.32 / pi-durable ≥1.4: pass onWake so sleeps hibernate the DO
      // instead of retaining in-memory timers.
      onWake: (wake: Parameters<PiHarnessContext["onWake"]>[0]) => {
        this.wakeChanged.resolve();
        this.wakeChanged = Promise.withResolvers<void>();
        onWake(wake);
      },
    };
    const otlpExporter = this.agentEnv.otlpExporter;
    if (!otlpExporter) return Harness.open(storage, harnessOptions, open);
    this.piTracer ??= piTracing({
      exporter: otlpExporter,
      content: true,
      agentId: "PurchaseImportRunAgent",
      agentName: () => {
        const current = this.identity();
        return current?.purpose
          ? `purchase-import:${current.purpose}`
          : "PurchaseImportRunAgent";
      },
      conversationId: () => this.identity()?.runId ?? this.name,
      identifyTool: identifyCubbyTool,
      // Keeps the name of a call that a restart interrupts.
      state: this.ctx.storage.kv,
      attributes: () => ({
        "cubby.run.id": this.identity()?.runId,
        "cubby.run.kind": this.identity()?.purpose,
      }),
      onError: (warning) => {
        log.warn("purchase agent tracing warning", { warning });
      },
    });
    const harness = await Harness.open(
      storage,
      this.piTracer.instrument(harnessOptions),
      open,
    );
    this.piTracer.observe(harness);
    return harness;
  }

  private async installRunExtensions(identity: RunIdentity): Promise<void> {
    if (this.installed === identity.runId) return;
    const { runId, purpose } = identity;
    // A memory reset can skip every finally block.
    // Sample only the newest transcript row, without copying its body into JS.
    const startedAt = Date.now();
    let previousWorkerTrace: string | undefined;
    const checkpoint = (stage: string, counts: Record<string, number> = {}) => {
      previousWorkerTrace = recordWorkerTrace(
        this.ctx.storage.sql,
        "coordinator",
        this.agentEnv.activeWorkerTrace,
        previousWorkerTrace,
      );
      const emit = this.agentEnv.memoryCheckpoint;
      if (!emit) return;
      let sample: Record<string, number>;
      try {
        const [latest] = this.ctx.storage.sql
          .exec<{ id: number; bytes: number }>(
            "SELECT id, length(CAST(record AS BLOB)) AS bytes FROM pi_entries ORDER BY id DESC LIMIT 1",
          )
          .toArray();
        sample = {
          entrySequence: latest?.id ?? 0,
          entryBytes: latest?.bytes ?? 0,
        };
      } catch {
        // SILENT: SQLite errors may contain payloads. Keep the stage if sampling fails.
        sample = { sampleFailed: 1 };
      }
      emit(stage, { elapsedMs: Date.now() - startedAt, ...sample, ...counts });
    };
    const manifest = importRunAgentManifest[purpose];
    const models = coordinatorModelsFor(
      manifest,
      this.agentEnv.coordinatorModels,
    );
    const invoke = runMcpClient(
      () => this.services(),
      () =>
        cubbyAgentModel(
          this.primaryModel ?? manifest.model,
          this.agentEnv.fixedModel,
        ).modelId,
      purpose,
    );
    const attempts =
      purpose === "mail_import"
        ? mailAttempts({
            read: (key) => this.readState(key),
            write: (key, value) => this.writeState(key, value),
          })
        : undefined;
    const mailRequestKey = ({
      mailboxId,
      messageId,
      checksum,
    }: MailAttemptEvidence) =>
      `mail-source-requests:${mailboxId}:${messageId}:${checksum}`;
    const settleMailSource = async (
      source: MailAttemptEvidence,
      generation: string,
    ) => {
      const key = mailRequestKey(source);
      // Malformed-call accounting and tool admission can flag the same source.
      // Reuse a confirmed settlement when the next request consumes that flag.
      const settlement =
        this.readState(key) === "settled"
          ? { kind: "settled" as const }
          : await settleMailAttemptLimit({ invoke, runId, source, generation });
      if (settlement.kind === "settled") {
        const current = attempts?.source();
        if (current && mailRequestKey(current) === key)
          this.writeState(CURRENT_MAIL_SOURCE_KEY, "");
        this.writeState(key, "settled");
      }
      return settlement;
    };
    const escalation = coordinatorEscalation({
      models,
      store: {
        read: (key) => this.readState(key),
        write: (key, value) => this.writeState(key, value),
      },
      // A harness override measures only its named escalation model.
      ladder: models.escalation
        ? this.agentEnv.coordinatorModels
          ? [models.escalation]
          : [models.escalation, QUALITY_MODEL]
        : [],
      ask: (model, request, generation) =>
        this.askEscalation(
          model,
          request,
          attempts?.ordinaryEvidence()?.text,
          generation,
        ),
    });
    const webResearch = coordinatorWebResearch({
      store: {
        read: (key) => this.readState(key),
        write: (key, value) => this.writeState(key, value),
      },
      ask: (request, generation) =>
        this.askWebResearch(
          WEB_RESEARCH_PROMPT,
          [
            `Purpose: ${request.purpose}`,
            `Facts:\n${request.facts ?? "(none)"}`,
            `Question: ${request.question}`,
          ].join("\n\n"),
          generation,
        ),
    });
    const reserveExtraction = async (
      made: Pick<
        import("@earendil-works/pi-ai").ToolCall,
        "id" | "name" | "arguments"
      >,
      api: Pick<ToolExecutionApi, "taskId">,
      context: Context,
      accountingOnly = false,
    ) => {
      if (!attempts) return;
      const source = attempts.source();
      const generation = await this.toolGeneration(api, context);
      if (!source?.evidenceVersion || !generation)
        return {
          block: "Claim current trusted Email evidence before extracting.",
        };
      // A route handoff is not a failed extraction. Apply this before both
      // malformed-call accounting and writer admission so exception repair keeps its budget.
      const extractionBlock = attempts.extractionBlock(made.name);
      if (extractionBlock) return { block: extractionBlock };
      const call = withClaimedMail(repairedExtraction(made), source);
      if (!call) return { block: OTHER_MAIL };
      this.writeState(`mail-attempt-source:${call.id}`, JSON.stringify(source));
      const stage = escalation.escalated() ? "escalation" : "primary";
      const identity = await extractionIdentity(call);
      const proposal =
        call.name === EXTRACT_ORDER_TOOL
          ? extractedMailOrderInput.safeParse(call.arguments)
          : undefined;
      const proposalJson = proposal?.success
        ? JSON.stringify(proposal.data)
        : undefined;
      const admitted = await this.services().mailAttempt({
        source: { ...source, evidenceVersion: source.evidenceVersion },
        generation,
        identity,
        invocation: call.id,
        publicationPossible: validExtraction(call),
        proposal:
          proposalJson === undefined
            ? undefined
            : z.record(z.string(), z.json()).parse(JSON.parse(proposalJson)),
        stage,
        action: "admit",
      });
      if (admitted.kind === "admitted") return;
      if (admitted.kind === "pending")
        return {
          block:
            "An earlier write outcome is pending. Claim the Email to recover its retained proposal, then replay its exact tool and arguments before changing extraction.",
        };
      // A Luna coordinator settled exhausted Emails without ever asking its
      // escalation question (2026-11-11). Offer that question once per Email
      // before settling; a later exhaustion settles whether or not it asked.
      if (escalation.active && !escalation.escalated()) {
        const offered = `mail-attempt-escalation-offered:${source.mailboxId}:${source.messageId}:${source.checksum}`;
        if (!this.readState(offered)) {
          if (accountingOnly) return;
          this.writeState(offered, "1");
          return {
            block:
              "This Email's primary extraction attempts are spent. If one specific fact blocks a safe import, ask it with escalate_import_work; its answer allows one more submission. Otherwise resolve this Email unresolved with the exact gap.",
          };
        }
      }
      if (accountingOnly) {
        this.writeState("mail-attempt-limit-pending", JSON.stringify(source));
        return;
      }

      const settlement = await settleMailSource(source, generation);
      if (settlement.kind === "refused")
        return {
          block: `Attempt exhaustion settlement was refused: ${settlement.diagnostic}. Re-claim the current evidence and resolve the supported gap through mail_resolve; do not retry extraction for this unchanged source.`,
        };
      return {
        block:
          "This Email reached its durable extraction attempt limit. Claim the next Email; do not prepare this source again.",
      };
    };
    this.escalation = escalation;
    this.primaryModel = models.primary;
    const agentTools = new Set<string>(manifest.agentTools);
    this.registry.install(
      defineExtension({
        name: "cubby.run",
        ...(purpose === "photo_inventory" ? { tasks: [EndPhotoRun] } : {}),
        tools: [
          ...runAgentTools(
            () => this.services(),
            (api, context) => this.toolProgressStamp(api, context),
            purpose,
            (error) => this.report(error),
            async (request, api, context) =>
              escalation.escalate(
                request,
                String(api.taskId),
                await this.toolGeneration(api, context),
              ),
            async (request, api, context) =>
              webResearch.research(
                request,
                String(api.taskId),
                await this.toolGeneration(api, context),
              ),
            attempts ? () => attempts.source() : undefined,
          ),
          ...(attempts
            ? [importExtractedOrderTool(runId, attempts.ordinaryEvidence)]
            : []),
        ].filter(
          (tool) =>
            agentTools.has(tool.name) &&
            (tool.name !== ESCALATE_TOOL || escalation.active),
        ),
        hooks: [
          ...(attempts || escalation.active
            ? [
                hook(ToolTask, {
                  beforeTool: async (call, api, context) => {
                    checkpoint("tool.start");
                    if (!attempts || call.parent) return;
                    const claimed = attempts.claimedCall(call);
                    if (claimed?.block || !isMailExtractionCall(call))
                      return claimed;
                    return (
                      (await reserveExtraction(call, api, context)) ?? claimed
                    );
                  },
                  afterTool: async (call, result, api, context) => {
                    if (attempts)
                      checkpoint("tool.result", {
                        textBytes:
                          result.output?.reduce(
                            (total, part) =>
                              total +
                              (part.type === "text"
                                ? Buffer.byteLength(part.text)
                                : 0),
                            0,
                          ) ?? 0,
                      });
                    if (result.isError) {
                      const detail =
                        result.output
                          ?.flatMap((part) =>
                            part.type === "text" ? [part.text] : [],
                          )
                          .join("\n") || "tool error";
                      this.recordFailure(`${call.name}: ${detail}`);
                    }
                    if (
                      attempts &&
                      !call.parent &&
                      isMailExtractionCall(call)
                    ) {
                      const savedSource = this.readState(
                        `mail-attempt-source:${call.id}`,
                      );
                      const source = savedSource
                        ? z
                            .object({
                              provider: z.string().optional(),
                              mailboxId: z.string(),
                              messageId: z.string(),
                              checksum: z.string(),
                              evidenceVersion: z.string(),
                            })
                            .parse(JSON.parse(savedSource))
                        : undefined;
                      const generation = await this.toolGeneration(
                        api,
                        context,
                      );
                      if (source?.evidenceVersion && generation) {
                        const action = mailAttemptOutcome(call.name, result);
                        const claimedCall =
                          withClaimedMail(repairedExtraction(call), source) ??
                          call;
                        await this.services().mailAttempt({
                          source: {
                            ...source,
                            evidenceVersion: source.evidenceVersion,
                          },
                          generation,
                          identity: await extractionIdentity(claimedCall),
                          invocation: call.id,
                          publicationPossible: validExtraction(claimedCall),
                          stage: escalation.escalated()
                            ? "escalation"
                            : "primary",
                          action,
                        });
                      }
                    }
                    if (attempts && call.name === CLAIM_IMPORT_WORK_TOOL) {
                      const text = result.output?.find(
                        (part) => part.type === "text",
                      );
                      // A handing-off claim keeps its evidence in the handoff.
                      let value: unknown = result.control?.handoff
                        ? handoffWork(result.control.handoff)
                        : undefined;
                      try {
                        value ??=
                          text?.type === "text"
                            ? JSON.parse(text.text)
                            : undefined;
                      } catch {
                        // SILENT: an unreadable claim grants no source budget.
                      }
                      this.writeState(STATE_KEYS.initialMail, "");
                      attempts.observeClaim(value);
                      if (
                        !result.isError &&
                        z
                          .object({
                            kind: z.enum(["email", "none", "stopped"]),
                          })
                          .safeParse(value).success
                      ) {
                        // Discovery belongs to one Email. Pi records the unload
                        // delta; the context projection folds it at this claim.
                        const conversation = await (
                          await this.harness.pi()
                        ).conversation(api.conversationId, context);
                        if (!conversation)
                          throw new Error("Claim conversation is missing");
                        const loaded = new Set(
                          (await conversation.agent(context)).tools
                            .filter((tool) => tool.deferred)
                            .map((tool) => tool.name),
                        );
                        const ordinary =
                          attempts.ordinaryEvidence() !== undefined;
                        await conversation.commit(async (tx) => {
                          const state = await tx.doc(
                            AgentDoc,
                            api.conversationId,
                          );
                          // Pi validates arguments before the writer guard. Only
                          // advertise the ordinary writer for a complete claim.
                          state.modelTools = mailClaimTools(
                            state.modelTools,
                            loaded,
                            ordinary,
                          );
                        }, context);
                      }
                    }
                    webResearch.afterTool(call, result);
                    return escalation.afterTool(call, result);
                  },
                }),
              ]
            : []),
          ...(purpose === "photo_inventory"
            ? [
                hook(GenerationTask, {
                  afterTools: async (assistant, results, api, context) =>
                    (await this.photoRoundEndsRun(
                      assistant,
                      results,
                      api,
                      context,
                    ))
                      ? { tasks: [hookTask(EndPhotoRun, null)] }
                      : undefined,
                }),
              ]
            : []),
          hook(GenerationTask, {
            beforeRequest: async (request, api, requestContext) => {
              checkpoint("model.prepare", {
                messages: request.messages.length,
              });
              const live = await api.snapshot(
                LiveDoc,
                api.conversationId,
                requestContext,
              );
              const inputId = live?.run?.inputs.at(-1);
              const submission = inputId
                ? await (
                    await this.harness.pi()
                  ).submission(inputId, requestContext)
                : undefined;
              const input = submission
                ? await submission.status(requestContext)
                : undefined;
              const generation = input?.requestId
                ? this.readState(`submission-generation:${input.requestId}`)
                : undefined;
              if (!generation)
                throw new Error(
                  "Request has no originating submission generation",
                );
              const memo = await api.memo(
                "progress-generation",
                { generation },
                requestContext,
              );
              const protocolKey = `request-ask-protocol:${api.taskId}`;
              this.requestOutcomeUnknown =
                this.readState(`request-generation:${api.taskId}`) !==
                  undefined && this.readState(protocolKey) !== "1";
              // Mark the protocol before any send: a crash here can safely create its first Ask later.
              if (!this.requestOutcomeUnknown)
                this.writeState(protocolKey, "1");
              this.requestGeneration = z
                .object({ generation: z.string() })
                .parse(memo).generation;
              this.writeState(
                `request-generation:${api.taskId}`,
                z.object({ generation: z.string() }).parse(memo).generation,
              );
              const mailTimings = {};
              const initial =
                attempts &&
                input?.requestId &&
                api.conversationId === ROOT_CONVERSATION_ID &&
                input.requestId ===
                  this.readState(STATE_KEYS.firstMailSubmission)
                  ? await initialMailEvidence({
                      timings: mailTimings,
                      messages: request.messages,
                      generation: this.requestGeneration,
                      requestId: input.requestId,
                      services: this.services(),
                      current: () =>
                        input.requestId ===
                        this.readState(STATE_KEYS.latestSubmission),
                      saved: this.readState(STATE_KEYS.initialMail),
                      save: (value) =>
                        this.writeState(STATE_KEYS.initialMail, value),
                      progress: async (operationId, work) => {
                        try {
                          await this.services().updateAgentProgress({
                            ...this.allocateProgressStamp(generation),
                            ...mailClaimProgress(operationId, work),
                          });
                        } catch (error) {
                          this.report(error);
                        }
                      },
                      observe: (work) => {
                        attempts.observeClaim(work);
                        const source = attempts.source();
                        if (!source) return false;
                        const key = emailWorkItemKey(source);
                        escalation.observeEmail(key);
                        webResearch.observeEmail(key);
                        return true;
                      },
                    })
                  : undefined;
              let settlementRefusal: string | undefined;
              let attemptLimitSettled = false;
              const exhausted = this.readState("mail-attempt-limit-pending");
              if (attempts && exhausted) {
                const source = z
                  .object({
                    mailboxId: z.string(),
                    messageId: z.string(),
                    checksum: z.string(),
                    evidenceVersion: z.string().optional(),
                  })
                  .parse(JSON.parse(exhausted));
                const settlement = await settleMailSource(source, generation);
                if (settlement.kind === "refused")
                  settlementRefusal = settlement.diagnostic;
                else attemptLimitSettled = true;
                this.writeState("mail-attempt-limit-pending", "");
              }
              let requestLimitSettled = false;
              const current = attempts?.source();
              if (current && !settlementRefusal) {
                // Attempt budgets only count writer submissions; a model that
                // keeps re-claiming or retrying blocked calls never spends one.
                const key = mailRequestKey(current);
                const recorded = this.readState(key);
                const requests =
                  recorded === "settled" ? 0 : Number(recorded ?? 0) + 1;
                if (recorded !== "settled")
                  this.writeState(key, String(requests));
                if (requests > MAX_REQUESTS_PER_MAIL_SOURCE) {
                  const settlement = await settleMailSource(
                    current,
                    generation,
                  );
                  if (settlement.kind === "refused")
                    settlementRefusal = settlement.diagnostic;
                  else requestLimitSettled = true;
                }
              }
              this.requestStartedAt = Date.now();
              this.requestTransport = "unknown";
              this.requestGateway = undefined;
              const requestMessages = withPersistentInputs(
                hydrateAttachmentImages(
                  request.messages,
                  this.attachmentImages,
                ),
                this.persistentInputs(request.messages),
              );
              const projected =
                manifest.workItemContext === "current"
                  ? currentWorkItemMessages(
                      withInitialMail(requestMessages, initial),
                    )
                  : currentPhotoWorkItemMessages(requestMessages);
              const { messages, compactedResults, savedChars } =
                compactOversizedContextMessages(projected);
              if (compactedResults > 0)
                checkpoint("model.contextCompacted", {
                  compactedResults,
                  savedChars,
                });
              this.attachmentImages.retain(messages);
              const settlementNotices: string[] = [];
              if (attemptLimitSettled)
                settlementNotices.push(
                  "This Email reached its durable extraction attempt limit and was settled unresolved for review. Claim the next Email; do not work on this source again.",
                );
              if (settlementRefusal)
                settlementNotices.push(
                  `Automatic exhaustion settlement was refused: ${settlementRefusal}. Re-claim the current evidence and resolve the supported gap through mail_resolve; do not retry extraction for this unchanged source.`,
                );
              if (requestLimitSettled)
                settlementNotices.push(
                  "This Email reached its per-Email request limit and was settled unresolved for review. Claim the next Email; do not work on this source again.",
                );
              checkpoint("model.ready", {
                messages: messages.length,
                ...mailTimings,
              });
              if (settlementNotices.length)
                return {
                  messages: [
                    ...messages,
                    {
                      role: "user" as const,
                      timestamp: Date.now(),
                      content: settlementNotices.join("\n"),
                    },
                  ],
                };
              return { messages };
            },
            afterResponse: async (message, api, context) => {
              checkpoint("model.response", { parts: message.content.length });
              await this.afterResponse(message, checkpoint);
              checkpoint("model.recorded");
              // ToolTask validates before beforeTool. Count malformed model
              // submissions here too, but not transient failed generations.
              if (attempts && message.stopReason === "toolUse") {
                for (const part of message.content) {
                  if (part.type === "toolCall") attempts.bindCall(part);
                  if (part.type === "toolCall" && isMailExtractionCall(part)) {
                    try {
                      await reserveExtraction(part, api, context, true);
                    } catch (error) {
                      // ToolTask repeats admission before any writer. Accounting
                      // failure cannot authorize a write or strand the generation.
                      this.report(error);
                    }
                  }
                }
              }
            },
            onYield: (_answer, api, context) =>
              purpose === "mail_import"
                ? continueMailImportOnYield({
                    services: this.services(),
                    api,
                    context,
                    generation: this.readState(
                      `request-generation:${api.taskId}`,
                    ),
                  })
                : undefined,
          }),
        ],
      }),
    );
    if (purpose === "purchase_repair") {
      const options = {
        services: () => this.services(),
        generationFor: (api: ToolExecutionApi, context: Context) =>
          this.toolGeneration(api, context),
      };
      if (this.readState(STATE_KEYS.publicProductResearch) === "1") {
        this.registry.install(
          publicProductResearchExtension({
            ...options,
            ask: (prompt, question, generation) =>
              this.askWebResearch(prompt, question, generation),
          }),
        );
        this.installed = runId;
        return;
      }
      this.registry.install(receiptEndExtension);
      this.registry.install(
        browserRepairExtension({
          ...options,
          unattended: this.readState(STATE_KEYS.unattended) === "1",
          savedPage: this.readState(STATE_KEYS.savedPage) === "1",
          checkpoint,
          initialInspection: initialInspectionHook({
            root: async (ctx) => (await this.harness.pi()).root(ctx),
            generation: (taskId) =>
              this.readState(`request-generation:${taskId}`),
            read: (generation, ctx) =>
              loadPurchaseRepairMcpContext(
                invoke,
                runId,
                async () => generation,
                ctx.abortSignal,
                { includeInitialPage: true },
              ),
          }),
          loadContext: (api, context, selection) =>
            loadPurchaseRepairMcpContext(
              invoke,
              runId,
              () => this.toolGeneration(api, context),
              context.abortSignal,
              selection,
              { api, context },
            ),
        }),
      );
    }
    checkpoint("tools.load");
    const mcpTools = await this.agentEnv.mcpTools(purpose);
    const readCode =
      manifest.readCode && this.agentEnv.readCodeSandbox !== undefined;
    this.registry.install(
      cubbyMcpExtension(
        mcpTools,
        invoke,
        (api, context) => this.toolGeneration(api, context),
        runId,
        readCode,
        // Mail starts from the admitted original. Keep recovery and Run
        // inspection available through tool_search without paying for every
        // Run and playbook action on the first model request.
        purpose === "mail_import"
          ? ["purchase_import", "purchase_import_read", "shipments"]
          : undefined,
        this.attachmentImages,
        attempts?.source,
      ),
    );
    this.registry.install(createToolSearchExtension());
    if (readCode && this.agentEnv.readCodeSandbox) {
      this.registry.install(
        readCodeExtension(
          await this.agentEnv.readCodeSandbox(),
          purpose,
          (ref, value) => {
            try {
              return saveCallDetail(this.ctx.storage.sql, ref, value)
                ? "saved"
                : "limit";
            } catch (error) {
              this.report(error);
              return "unavailable";
            }
          },
        ),
      );
    }
    checkpoint("tools.ready", { tools: mcpTools.length });
    this.installed = runId;
  }

  private async afterResponse(
    message: AssistantMessage,
    checkpoint?: (stage: string) => void,
  ) {
    // Durable and bound to one submission, unlike the usage row below, which may
    // not be written: a later attempt must not inherit this turn's funding stop.
    const outcome = chatAttemptOutcome(message);
    // A funding refusal that survives the ladder parks the Run; authoritative
    // wire verdicts prevent reclassifying 500/401 quota prose.
    this.writeState(
      STATE_KEYS.fundingUnavailable,
      message.stopReason === "error" && outcome?.refusal != null
        ? (this.readState(STATE_KEYS.latestSubmission) ?? "")
        : "",
    );
    // The settlement classifies a failed submission from the errors since its
    // last answered model turn.
    if (message.stopReason === "error")
      this.recordFailure(message.errorMessage || "model error without text");
    else this.writeState(STATE_KEYS.lastFailure, "");
    checkpoint?.("model.contextPending");
    await this.recorder.settled();
    const breakdown = this.recorder.take(CONTEXT_SCOPE);
    const responseKey = message.responseId ?? `t:${message.timestamp}`;
    if (breakdown)
      this.ctx.storage.sql.exec(
        "INSERT OR REPLACE INTO cubby_context_calls (response_id, breakdown) VALUES (?, ?)",
        responseKey,
        JSON.stringify(breakdown),
      );
    checkpoint?.("model.usagePending");
    await this.recordUsage(message, "agent.generation");
  }

  private async recordUsage(
    message: AssistantMessage,
    operation: "agent.generation" | "agent.escalation" | "agent.web_research",
  ) {
    if (chatAttemptOutcome(message)?.refusal?.local) return;
    const responseKey = message.responseId ?? `t:${message.timestamp}`;
    try {
      await this.services().recordAgentUsage({
        eventId: `model-turn:${responseKey}`,
        provider: message.provider,
        model: message.model,
        feature: "purchase_import_agent",
        operation,
        source: this.currentMailSource(),
        attempt: 1,
        ...piTokenUsage(message),
        durationMs: Math.max(0, Date.now() - this.requestStartedAt),
        status: message.stopReason === "error" ? "failed" : "succeeded",
        failure:
          message.stopReason === "error"
            ? message.errorMessage || undefined
            : undefined,
        transport: this.requestTransport,
        gatewayLogId: this.requestGateway?.gatewayLogId ?? undefined,
        gatewayCacheStatus:
          this.requestGateway?.gatewayCacheStatus ?? undefined,
      });
    } catch (error) {
      // Usage accounting never fails the coordinator's turn.
      this.report(error);
    }
  }

  /** The Email the latest claim returned, for attributing model usage. */
  private currentMailSource() {
    const raw = this.readState(CURRENT_MAIL_SOURCE_KEY);
    const source = z
      .object({
        source: z.object({ mailboxId: z.string(), messageId: z.string() }),
      })
      .safeParse(raw ? JSON.parse(raw) : undefined).data?.source;
    return source
      ? { mailboxId: source.mailboxId, messageId: source.messageId }
      : undefined;
  }

  /** Durable and bound to the latest submission, like the funding stop. */
  private recordFailure(text: string) {
    this.writeState(
      STATE_KEYS.lastFailure,
      JSON.stringify({
        operationId: this.readState(STATE_KEYS.latestSubmission) ?? "",
        text: text.slice(0, 4_000),
      }),
    );
  }

  private recordSettlement(settled: AgentConversationSettlement) {
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO cubby_settlements (operation_id, outcome, reason) VALUES (?, ?, ?)",
      settled.operationId,
      settled.outcome,
      settled.reason ?? null,
    );
  }

  // ---- entry points -----------------------------------------------------

  /** A queue event for this Run: admit it once, keyed by its operation id. */
  async dispatch(input: DispatchInput): Promise<{ accepted: boolean }> {
    const identity = runIdentity.parse(input.identity);
    if (this.name !== importRunAgentIdentity(identity.runId, identity.purpose))
      throw new Error("Import run agent identity does not match its Run");
    const stored = this.identity();
    if (
      stored &&
      (stored.runId !== identity.runId || stored.purpose !== identity.purpose)
    )
      throw new Error("Import run agent is bound to another Run");
    if (!stored) {
      // A new coordinator starts only for a member who still authorizes the
      // agent; the host pauses the Run for authorization otherwise.
      await this.services().authorize();
      if (identity.purpose === "purchase_repair") {
        const scope = await this.services().loadScope();
        if (scope.includedOnly) this.writeState(STATE_KEYS.includedOnly, "1");
        if (scope.unattended) this.writeState(STATE_KEYS.unattended, "1");
        if (scope.savedPage) this.writeState(STATE_KEYS.savedPage, "1");
        if (scope.publicProductResearch)
          this.writeState(STATE_KEYS.publicProductResearch, "1");
      }
      if (
        identity.purpose === "mail_import" &&
        input.signal.type === "purchase-import.start_or_resume"
      )
        this.writeState(STATE_KEYS.firstMailSubmission, input.operationId);
      this.writeState(STATE_KEYS.identity, JSON.stringify(identity));
    }
    await this.ensureRunReady(identity);
    // Record a new event, and its submission as the newest, before pi
    // persists it: a submission that persists but fails to return is then
    // still the newest when the queue redelivers it, and gets its watcher. A
    // redelivered older event leaves the newest submission alone.
    const signal = input.signal;
    const eventId = signal.attributes?.eventId;
    if (!eventId || !this.receivedEventIds().includes(eventId)) {
      if (eventId) this.recordReceived(eventId);
      this.writeState(
        `submission-generation:${input.operationId}`,
        input.generation,
      );
      if (
        identity.purpose === "mail_import" &&
        input.operationId !== this.readState(STATE_KEYS.firstMailSubmission)
      )
        this.writeState(STATE_KEYS.initialMail, "");
      this.writeState(STATE_KEYS.latestSubmission, input.operationId);
    }
    const rendered = renderSignal(signal);
    this.recordAdmittedInput(rendered);
    const receipt = await this.harness.submit(rendered, {
      operationId: input.operationId,
      whenBusy: "steer",
    });
    if (
      receipt.accepted ||
      this.readState(STATE_KEYS.latestSubmission) === receipt.operationId
    )
      await this.settlement.watch({ operationId: receipt.operationId });
    return { accepted: receipt.accepted };
  }

  private receivedEventIds(): string[] {
    const raw = this.readState(STATE_KEYS.receivedEvents);
    return raw ? z.array(z.string()).parse(JSON.parse(raw)) : [];
  }

  private recordReceived(eventId: string) {
    const received = this.receivedEventIds();
    if (received.includes(eventId)) return;
    this.writeState(
      STATE_KEYS.receivedEvents,
      JSON.stringify([...received, eventId]),
    );
  }

  private async ensureRunReady(identity: RunIdentity): Promise<void> {
    await this.installRunExtensions(identity);
    const manifest = importRunAgentManifest[identity.purpose];
    const escalation = this.escalation;
    if (!escalation) throw new Error("Run extensions were not installed");
    const root = await (await this.harness.pi()).root(context);
    await root.configure(
      {
        model: cubbyAgentModel(
          this.primaryModel ?? manifest.model,
          this.agentEnv.fixedModel,
        ),
        thinkingLevel: manifest.effort,
        instructions: workflowForRun(identity.purpose, identity.runId, {
          escalation: escalation.active,
          publicProductResearch:
            this.readState(STATE_KEYS.publicProductResearch) === "1",
          readCode: Boolean(this.agentEnv.readCodeSandbox),
          unattended: this.readState(STATE_KEYS.unattended) === "1",
          savedPage: this.readState(STATE_KEYS.savedPage) === "1",
        }).instructions,
      },
      context,
    );
  }

  /**
   * One escalated question to a stronger model, outside the conversation: the
   * coordinator keeps its model, cache and writes (`escalation.ts`).
   */
  private askEscalation(
    model: SupportedChatModel,
    request: EscalationRequest,
    evidence: string | undefined,
    generation: string | undefined,
  ) {
    return this.askOutsideConversation({
      operation: "agent.escalation",
      label: "Escalation",
      model,
      systemPrompt: ESCALATION_QUESTION_PROMPT,
      question: [
        `Email:\n${evidence ?? "(The compact Email text is incomplete or has attachments; rely on the facts.)"}`,
        `Facts the agent established:\n${request.facts ?? "(none)"}`,
        `Question (${request.category}): ${request.question}`,
      ].join("\n\n"),
      options: { reasoning: "medium" },
      generation,
    });
  }

  /**
   * One web research question to the standard tier with the provider's
   * hosted web search, outside the conversation. Each purpose builds its own
   * outbound prompt and question.
   */
  private askWebResearch(
    systemPrompt: string,
    question: string,
    generation: string | undefined,
  ) {
    return this.askOutsideConversation({
      operation: "agent.web_research",
      label: "Web research",
      model: STANDARD_MODEL,
      systemPrompt,
      question,
      options: {
        reasoning: "low",
        requiresHostedSearch: true,
        onPayload: (payload, model) => withHostedWebSearch(payload, model.api),
      },
      generation,
    });
  }

  /** One question to one model that never joins the coordinator's transcript. */
  private async askOutsideConversation(input: {
    operation: "agent.escalation" | "agent.web_research";
    label: string;
    model: SupportedChatModel;
    systemPrompt: string;
    question: string;
    options: FundedStreamOptions & { reasoning: "low" | "medium" };
    /** The dispatch generation of the request that issued the tool call. */
    generation: string | undefined;
  }): Promise<
    { text: string } | { refused: string; fundingRefused?: boolean }
  > {
    const { operation, label, generation } = input;
    const target = cubbyAgentModel(input.model, this.agentEnv.fixedModel);
    const resolved = this.piModels?.getModel(target.provider, target.modelId);
    if (!resolved)
      return { refused: `${label} model ${input.model} is unavailable` };
    // A resumed tool can start before the next GenerationTask restores this.
    if (generation && this.requestGeneration !== generation) {
      this.requestGeneration = generation;
      this.requestOutcomeUnknown = false;
    }
    this.requestStartedAt = Date.now();
    this.requestTransport = "unknown";
    this.requestGateway = undefined;
    const previousOperation = this.activeOperation;
    this.activeOperation = operation;
    let message: AssistantMessage;
    try {
      message = await this.piModels!.completeSimple(
        resolved,
        {
          systemPrompt: input.systemPrompt,
          messages: [
            { role: "user", timestamp: Date.now(), content: input.question },
          ],
        },
        input.options,
      );
    } finally {
      this.activeOperation = previousOperation;
    }
    // The question's context breakdown is not a coordinator turn's.
    await this.recorder.settled();
    this.recorder.take(CONTEXT_SCOPE);
    await this.recordUsage(message, operation);
    if (message.stopReason === "error")
      return {
        refused: message.errorMessage || "model error without text",
        fundingRefused: chatAttemptOutcome(message)?.refusal != null,
      };
    const text = message.content
      .flatMap((part) => (part.type === "text" ? [part.text] : []))
      .join("\n")
      .trim();
    return text ? { text } : { refused: `${label} model returned no text` };
  }

  async onRequest(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const suffix = url.pathname.replace(/^\/+|\/+$/gu, "");
    if (request.method === "GET" && suffix === "")
      return Response.json(await this.conversation());
    if (request.method === "GET" && suffix === "stream")
      return this.stream(request);
    if (request.method === "POST" && suffix === "") return this.prompt(request);
    if (request.method === "POST" && suffix === "signal")
      return this.deliverSignal(request);
    if (request.method === "POST" && suffix === "abort") {
      await this.harness.abort();
      return Response.json({ aborted: true });
    }
    return new Response("Not found", { status: 404 });
  }

  /** Deliver a typed external signal to a parked pi-durable tool call. */
  private async deliverSignal(request: Request): Promise<Response> {
    const identity = this.identity();
    if (!identity)
      return Response.json(
        { error: "The agent has not started for this run" },
        { status: 409 },
      );
    const parsed = z
      .object({
        signalKind: z.enum(["browser_command", "member_intervention"]),
        taskId: z.string().min(1),
        key: z.string().min(1),
        value: z.record(z.string(), z.json()),
      })
      .safeParse(await request.json().catch(() => null));
    if (!parsed.success)
      return Response.json({ error: parsed.error.message }, { status: 400 });
    await this.ensureRunReady(identity);
    const { signalKind, taskId, key, value } = parsed.data;
    const numericTaskId = Number(taskId);
    if (!Number.isSafeInteger(numericTaskId) || numericTaskId <= 0)
      return Response.json({ error: "Invalid taskId" }, { status: 400 });
    const piTaskId = numericTaskId as TaskId;
    if (signalKind === "member_intervention") {
      const pi = await this.harness.pi();
      const doc = await pi.snapshot(
        BrowserInvestigationDoc,
        ROOT_CONVERSATION_ID,
        context,
      );
      if (
        !doc?.pendingIntervention ||
        doc.pendingIntervention.interventionId !== key ||
        doc.pendingIntervention.taskId !== taskId ||
        (value.url !== undefined &&
          (doc.pendingIntervention.kind !== "missing_url" ||
            value.action !== "continue"))
      ) {
        return Response.json({ result: "invalid" as const });
      }
    }
    const result =
      signalKind === "browser_command"
        ? await this.harness.signal(piTaskId, BrowserCommandSignal, key, value)
        : await this.harness.signal(
            piTaskId,
            MemberInterventionSignal,
            key,
            value,
          );
    return Response.json({ result });
  }

  /** A member's instruction joins the running work after its current round. */
  private async prompt(request: Request): Promise<Response> {
    const identity = this.identity();
    if (!identity)
      return Response.json(
        { error: "The agent has not started for this run" },
        { status: 409 },
      );
    const parsed = agentPromptSchema.safeParse(
      await request.json().catch(() => null),
    );
    if (!parsed.success)
      return Response.json({ error: parsed.error.message }, { status: 400 });
    await this.ensureRunReady(identity);
    const operationId =
      request.headers.get("x-cubby-operation") ??
      `prompt:${crypto.randomUUID()}`;
    const currentSubmission = this.readState(STATE_KEYS.latestSubmission);
    const currentGeneration = currentSubmission
      ? this.readState(`submission-generation:${currentSubmission}`)
      : undefined;
    if (currentGeneration)
      this.writeState(
        `submission-generation:${operationId}`,
        currentGeneration,
      );
    this.writeState(STATE_KEYS.latestSubmission, operationId);
    this.recordAdmittedInput(parsed.data.body);
    const receipt = await this.harness.submit(parsed.data.body, {
      operationId,
      whenBusy: "steer",
    });
    await this.settlement.watch({ operationId: receipt.operationId });
    return Response.json({ operationId: receipt.operationId }, { status: 202 });
  }

  async conversation(): Promise<AgentConversation> {
    if (!this.identity())
      return { status: "absent", messages: [], settlements: [] };
    const pi = await this.harness.pi();
    const root = await pi.conversation(ROOT_CONVERSATION_ID, context);
    if (!root) return { status: "absent", messages: [], settlements: [] };
    const entries: EntryRecord[] = [];
    let cursor;
    do {
      const page = await root.entries({}, 500, cursor, context);
      entries.push(...page.items);
      cursor = page.next;
    } while (cursor !== undefined);
    entries.reverse();
    const live = await pi.snapshot(LiveDoc, ROOT_CONVERSATION_ID, context);
    const contextCalls = new Map<string, ContextBreakdown>();
    for (const row of this.ctx.storage.sql
      .exec<{ response_id: string; breakdown: string }>(
        "SELECT response_id, breakdown FROM cubby_context_calls",
      )
      .toArray()) {
      const parsed = contextBreakdownSchema.safeParse(
        JSON.parse(row.breakdown),
      );
      if (parsed.success) contextCalls.set(row.response_id, parsed.data);
    }
    const settlements = this.ctx.storage.sql
      .exec<{ operation_id: string; outcome: string; reason: string | null }>(
        "SELECT operation_id, outcome, reason FROM cubby_settlements ORDER BY rowid",
      )
      .toArray()
      .map((row) => {
        const settled: AgentConversationSettlement = {
          operationId: row.operation_id,
          outcome: row.outcome === "done" ? "done" : "unanswered",
        };
        if (row.reason) settled.reason = row.reason;
        return settled;
      });
    // pi commits the in-flight partial as the JSON form of an AssistantMessage.
    const partial = assistantPartial.safeParse(live?.generation?.message).data;
    const currentIdentity = this.identity();
    const browserDoc =
      currentIdentity?.purpose === "purchase_repair"
        ? await pi.snapshot(
            BrowserInvestigationDoc,
            ROOT_CONVERSATION_ID,
            context,
          )
        : undefined;
    const browserState = projectBrowserLiveState(browserDoc);
    return {
      ...projectConversation({
        entries,
        running: live?.run !== undefined,
        retry: live?.generation?.retry,
        settlements,
        contextCalls,
        partial,
      }),
      tracing: readRunTracing(this.ctx.storage.sql),
      modelUsage: readPiModelUsage(this.ctx.storage.sql),
      ...(browserState ? { browserState } : {}),
    };
  }

  private buildSnapshotFrame(encoder: TextEncoder): Promise<Uint8Array> {
    if (!this.inFlightSnapshotFrame) {
      const pending = this.conversation()
        .then((snapshot) =>
          encoder.encode(`data: ${JSON.stringify(snapshot)}\n\n`),
        )
        .finally(() => {
          if (this.inFlightSnapshotFrame === pending) {
            this.inFlightSnapshotFrame = undefined;
          }
        });
      this.inFlightSnapshotFrame = pending;
    }
    return this.inFlightSnapshotFrame;
  }

  /**
   * Server-sent snapshots: one at connect, then one after each burst of
   * commits. Every frame is a whole snapshot, so a client that reconnects
   * simply takes the next one.
   */
  private async stream(request: Request): Promise<Response> {
    const encoder = new TextEncoder();
    const frame = () => this.buildSnapshotFrame(encoder);
    // Enqueue never waits for a reader: a writer awaited before the Response
    // is returned deadlocks, because nothing can read until it is returned.
    if (!this.identity()) {
      const only = await frame();
      return eventStream(
        new ReadableStream({
          start(controller) {
            controller.enqueue(only);
            controller.close();
          },
        }),
      );
    }
    const root = await (await this.harness.pi()).root(context);
    // The watch only signals change; each frame re-reads the whole snapshot,
    // so the smallest window keeps the watch's own copy small. Taking it
    // before the first read means a commit between the two still sends a frame.
    const watch = await root.watch(context, { min: 1 });
    return eventStream(
      createSnapshotStream({
        watch,
        frame,
        signal: request.signal,
        activeModelTurns: this.agentEnv.activeModelTurns,
        onError: (error) => {
          this.report(error);
        },
      }),
    );
  }
}

const eventStream = (body: ReadableStream<Uint8Array>) =>
  new Response(body, {
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
    },
  });

// The writer owns envelope and cross-order validation. Identity only needs the
// extraction facts; Zod cannot omit fields from the refined writer schema.
const preparationFacts = z.object({
  orders: preparePurchaseImportInput.shape.orders,
});

function validExtraction(
  call: Pick<import("@earendil-works/pi-ai").ToolCall, "name" | "arguments">,
) {
  return call.name === EXTRACT_ORDER_TOOL
    ? extractedMailOrderInput.safeParse(call.arguments).success
    : preparationFacts.safeParse(call.arguments.input).success;
}

// A free-text explanation does not change what a write publishes. Hashing it
// made every reworded replay a changed extraction, which a pending attempt
// blocks forever (2026-11-11).
type ExtractionOutcome = z.output<
  typeof preparePurchaseImportInput.shape.orders.element.shape.extraction
>;
const extractionFacts = (extraction: ExtractionOutcome) =>
  Object.fromEntries(
    Object.entries(extraction).filter(([key]) => key !== "detail"),
  );

async function extractionIdentity(
  call: Pick<
    import("@earendil-works/pi-ai").ToolCall,
    "id" | "name" | "arguments"
  >,
) {
  const parsed = extractedMailOrderInput.safeParse(call.arguments);
  if (parsed.success) return extractionProposalIdentity(parsed.data);
  const prepared = preparationFacts.safeParse(call.arguments.input);
  if (prepared.success)
    return sha256Hex(
      JSON.stringify(
        prepared.data.orders.map((order) => ({
          source: order.source,
          evidenceChecksum: order.evidenceChecksum,
          vendorId: order.vendorId,
          vendor: order.vendor,
          targetPurchaseId: order.targetPurchaseId,
          distinctFromPurchases: order.distinctFromPurchases,
          extraction: extractionFacts(order.extraction),
        })),
      ),
    );
  // Repeated malformed submissions consume distinct slots.
  return call.id;
}
