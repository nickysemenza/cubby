import type { CoordinatorModels } from "@cubby/schemas/coordinator-models";
/**
 * Everything the import agent can reach. The agent reads untrusted mail and
 * photos, so it holds no database, binding, secret, or raw
 * Worker `env`: the host (`domains/purchase-import/server/operations/agent-host.ts`) builds this
 * narrowed environment, and every Cubby effect is a method of one Run's
 * services (`domains/purchase-import/server/operations/agent-services.ts`), which parses its
 * input (`@cubby/schemas/purchase-agent-services`) and resolves authority
 * from that Run. `tools/oxlint/cubby` keeps this directory from importing
 * anything else (apps/web/src/domains/purchase-import/server/service/README.md#trust-boundary).
 */
import type { AgentImportRunPurpose } from "@cubby/schemas/import-run-agent";
import type {
  AgentProgressEvent,
  AgentUsageEvent,
  enqueueBrowserCommandInput,
  enqueueBrowserCommandResult,
  markRunFailedInput,
  investigationReceiptWorkInput,
  purchaseAgentOperationRef,
  readBrowserCommandInput,
  readBrowserCommandResult,
  reconcileSettledRunInput,
  saveBrowserRepairProposalInput,
  saveBrowserRepairProposalResult,
  stopForReviewInput,
} from "@cubby/schemas/purchase-agent-services";
import type { WorkClass } from "@cubby/schemas/run-fields";
import type { SupportedChatModel } from "@cubby/schemas/values/ai/models";
import type { JSONType, z } from "zod";

import type { AiGatewayEnvironment } from "~/server/ai/gateway-metadata";
import type {
  ChatGptInference,
  GatewayFetchRequest,
  GatewayControls,
} from "~/server/ai/gateway-request";

import type { ProductResearchService } from "./product-research";
import type { AgentSignal } from "./signals";

/** One mounted Cubby MCP tool as the model sees it. */
export type McpToolDefinition = {
  name: string;
  description: string;
  inputSchema: { [key: string]: JSONType };
};

/** One durable event for a Run's coordinator. */
export type DispatchInput = {
  identity: {
    runId: string;
    purpose: AgentImportRunPurpose;
    /** The Run's recorded coordinator model. */
    model?: SupportedChatModel;
  };
  operationId: string;
  generation: string;
  signal: AgentSignal;
};

/** The dispatch lease and the class under which the host admitted it. */
export type PurchaseCoordinatorClaim = {
  token: string;
  sendBefore: number;
  workClass: WorkClass;
  drainAdmitted?: true;
  /** Present when RunDurableObject drives this coordinator turn instead of a run.execute Pass. */
  mode?: "pass" | "run_actor";
  /** Active Run.dispatchEventId generation for RunDO-hosted coordinator fencing. */
  generation?: string;
  /** Owning Run id for RunDO-hosted coordinator fencing. */
  runId?: string;
};

export type CoordinatorPage =
  | { state: "idle" }
  | { state: "daylight" | "checkpoint" }
  | { state: "waiting"; at: number }
  /** Another `work` page is already running on this object; this call did nothing. */
  | { state: "busy" };

export type RunServiceCall =
  import("~/domains/purchase-import/server/operations/run-service-rpc").RunServiceCall;

/** The coordinator Durable Object's RPC surface. */
export interface PurchaseImportRunAgentRpc {
  /** Whether this coordinator still holds the turn that sent a service call. */
  holdsClaim(token: string, generation: string): Promise<boolean>;
  /** Forward a repair start under the Durable Object's lifetime. */
  startNow(): Promise<void>;
  dispatch(
    input: DispatchInput,
    claim: PurchaseCoordinatorClaim,
    callService?: RunServiceCall,
  ): Promise<{ accepted: boolean }>;
  /**
   * Resume durable lifecycle work under the Run's live Pass; true until idle.
   * `workClass` is how the Run is scheduled, which the coordinator keeps for
   * the alarms it handles without a database.
   */
  work(
    claim: PurchaseCoordinatorClaim,
    callService?: RunServiceCall,
  ): Promise<CoordinatorPage>;
  /** Destroy a settled Run's transcript; never enters a model turn. */
  retire(): Promise<{ disposed: boolean }>;
}

/** A service result: the host's JSON answer, or null when there is none. */
type RunServiceResult = object | null;

type OperationRef = z.input<typeof purchaseAgentOperationRef>;

/** One Run's services. No method takes a Run: the host bound it. */
export interface RunServices {
  /** True once the Run's coordinator was destroyed; it never executes again. */
  coordinatorRetired(): Promise<boolean>;
  /**
   * Refuse to destroy the coordinator of a Run that has not settled; `current`
   * is false for a retired purpose the current agent cannot open.
   */
  authorizeRetirement(): Promise<{ current: boolean }>;
  /**
   * Require the member's live Purchase Agent grant before a new coordinator
   * starts; without one the host pauses the Run for authorization and throws.
   */
  authorize(): Promise<void>;
  /** Check the live Run, grant and funding before a paid request or included search. */
  admitInference(route: "paid" | "included_search"): Promise<void>;
  /** The Run's public identity: its purpose and agent instance name. */
  loadScope(): Promise<{
    purpose: AgentImportRunPurpose;
    /** The Run's recorded coordinator model, when it is still supported. */
    coordinatorModel?: SupportedChatModel;
    agentId: string;
    generation: string | null;
    publicProductResearch?: boolean;
    includedOnly?: boolean;
    /** Nobody asked for this repair, so nobody can answer it. */
    unattended?: boolean;
    /** This repair works from one saved page and opens none. */
    savedPage?: boolean;
    investigation?: "investigate" | "repair";
  }>;
  canDispatchCoordinator(eventId: string): Promise<boolean>;
  acknowledgeCoordinator(eventId: string): Promise<boolean>;
  mailAttempt(
    input: z.input<
      typeof import("@cubby/schemas/purchase-agent-services").mailAttemptInput
    >,
  ): Promise<
    z.infer<
      typeof import("@cubby/schemas/purchase-agent-services").mailAttemptResult
    >
  >;
  claimNextWork(input: OperationRef): Promise<RunServiceResult>;
  readRepair(
    args: unknown,
    model: string,
    signal: AbortSignal,
  ): Promise<unknown>;
  /** The private repair Run's writes, listed in `PURCHASE_REPAIR_WRITES`. */
  writeRepair(
    args: unknown,
    model: string,
    signal: AbortSignal,
  ): Promise<unknown>;
  receiptWork(
    input: z.input<typeof investigationReceiptWorkInput>,
    model: string,
    signal: AbortSignal,
  ): Promise<unknown>;
  /**
   * One request to Cubby's MCP server, inside this Worker. The host mints a fresh
   * run-bound delegation bearer for it; the agent never holds the token.
   */
  mcpFetch(request: Request, model: string): Promise<Response>;
  stopForReview(
    input: z.input<typeof stopForReviewInput>,
  ): Promise<RunServiceResult>;
  recordAgentUsage(input: AgentUsageEvent): Promise<void>;
  updateAgentProgress(
    input: Omit<AgentProgressEvent, "runId">,
  ): Promise<{ recorded: boolean }>;
  markRunFailed(
    input: z.input<typeof markRunFailedInput>,
  ): Promise<RunServiceResult>;
  reconcileSettledRun(
    input: z.input<typeof reconcileSettledRunInput>,
  ): Promise<{ reconciled: boolean; status: string }>;
  /** Repair callbacks already settled in Postgres. */
  settledRepairSignals(): Promise<
    Array<{
      signalKind: "browser_command";
      taskId: string;
      key: string;
      value: Record<string, unknown>;
    }>
  >;
  /** Public, preview-only evidence for an authorized Product repair target. */
  readonly productResearch?: ProductResearchService;
  enqueueBrowserCommand(
    input: z.input<typeof enqueueBrowserCommandInput>,
  ): Promise<z.infer<typeof enqueueBrowserCommandResult>>;
  readBrowserCommand(
    input: z.input<typeof readBrowserCommandInput>,
  ): Promise<z.infer<typeof readBrowserCommandResult>>;
  saveBrowserRepairProposal(
    input: z.input<typeof saveBrowserRepairProposalInput>,
  ): Promise<z.infer<typeof saveBrowserRepairProposalResult>>;
}

/** Coordinated gateway transport for the Purchase agent. */
export interface AgentGateway {
  send: (
    provider: import("@cubby/schemas/values/ai/models").GatewayProvider,
    request: GatewayFetchRequest,
    controls: GatewayControls,
  ) => Promise<Response>;
  readonly id: string;
  /** The runtime's `environment` label for every call's metadata. */
  readonly environment: AiGatewayEnvironment;
}

/**
 * The narrowed environment of one coordinator Durable Object. Its services
 * are bound to the Run its object name identifies, so the agent cannot
 * address another Run.
 */
export interface PurchaseAgentEnvironment {
  /** Bounded read-only sandbox selected by the host's Mail manifest policy. */
  readCodeSandbox?: () => Promise<
    import("@earendil-works/pi-codemode/portable").CodemodeSandboxBase
  >;
  /** Cubby's gateway through the egress Durable Object. */
  gateway(): AgentGateway;
  /** Returns null only when the household has no ChatGPT plan connection. */
  chatGptInference?: ChatGptInference;
  /** Retain a model response before Pi can apply its tool calls. */
  modelTurn(
    input: { generation: string; request: JSONType; recovery?: "unknown" },
    send: (signal?: AbortSignal) => Promise<Response>,
    signal: AbortSignal,
  ): Promise<Response>;
  /** The services of this object's Run. */
  readonly services: RunServices;
  /**
   * The purpose's Cubby MCP tools as the server describes them to the agent,
   * derived from the same compiled catalog the MCP server lists and narrowed
   * to the tools a Run of `purpose` can reach (`agent-tool-catalog.ts`).
   */
  mcpTools(
    purpose?: AgentImportRunPurpose,
    investigation?: "investigate" | "repair",
  ): Promise<McpToolDefinition[]>;
  /** Workerd harness only: the scripted model peer replacing the Gateway. */
  testModel?: { fetch(request: Request): Promise<Response> };
  /** Harness only: select Responses before serialization; never switch funding models. */
  fixedModel?: "openai-responses";
  /**
   * Harness only: replace the manifest's primary and escalation models, so
   * an offline eval runs a candidate coordinator as production would.
   */
  coordinatorModels?: CoordinatorModels;
  /**
   * Classify an error using the host's canonical unreported-error predicate so
   * retryable/superseded failures log at `warn` instead of paging Sentry.
   */
  unreportedReason?: (error: unknown) => string | null;
  /**
   * Workerd harness only: a shorter settlement poll, so a scripted Run settles
   * without waiting out production's interval.
   */
  settlementPollMs?: number;
  activeWorkerTrace?: () => { traceId: string } | undefined;
  activeModelTurns?: () => number;
  memoryCheckpoint?: (
    stage: string,
    counts: Record<string, number>,
    runId?: string,
  ) => void;
  /** Cloudflare Agent Tracing OTLP sink (`env.OTLP`), absent in local dev/tests. */
  otlpExporter?: import("agents/observability/pi").OTLPSink;
}

/** The narrowed environment of the dispatch handler, which serves every Run. */
export interface PurchaseDispatchEnvironment {
  /** The live dispatch Pass claim authorizing this delivery. */
  claim: PurchaseCoordinatorClaim;
  /** The services of the Run an event names. */
  run(runId: string): RunServices;
  /** The coordinator Durable Object for an agent identity. */
  coordinator(agentId: string): PurchaseImportRunAgentRpc;
}
