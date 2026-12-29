import type { AgentConversation } from "@cubby/schemas/agent-conversation";
/**
 * The purchase agent's host: the exported Durable Object and the narrowed
 * environment that is the agent's only view of this Worker.
 *
 * The agent (`domains/purchase-agent/server/`) reads untrusted vendor pages, mail, and
 * photos. It receives no `env`, database, binding, or secret — only
 * `purchaseAgentEnvironment` below, whose services are bound to one Run — and
 * the purchase-agent boundary override in `tools/vite/lint.ts` keeps its directory
 * from importing anything that could reach them.
 *
 * Its runtime (Agents SDK, pi, MCP client, ~1.5 MB) stays off every page
 * request: this module is on the Worker entry's static graph, so it holds only
 * a shell that loads the agent on its first event.
 */
import * as Sentry from "@sentry/cloudflare";

import type {
  DispatchInput,
  PurchaseAgentEnvironment,
  CoordinatorPage,
  PurchaseCoordinatorClaim,
  PurchaseImportRunAgentRpc,
  RunServices,
} from "~/domains/purchase-agent/server/service/environment";
import { recordWorkerTrace } from "~/domains/purchase-agent/server/service/run-tracing";
import { quietHoursEnd } from "~/lib/household-date";
import { aiGatewayId } from "~/server/ai/gateway-metadata";
import { SqlDurableObject } from "~/server/durable-sql-object";
import type {
  DurableSqlOperation,
  DurableSqlResult,
} from "~/server/durable-sql-rpc";
import {
  assertNotInMaintenance,
  isMaintenanceMode,
  maintenanceResponse,
} from "~/server/http/maintenance";
import { testDurationOverrideMs } from "~/server/lib/test-duration-override";
import {
  COORDINATOR_SLOT_POOL,
  getCronGateStubFromNamespace,
  releaseCronGateSlot,
} from "~/server/machinery/cron-gate/client";
import {
  isolateActivity,
  memoryCheckpoint,
  withWorkerInvocation,
} from "~/server/observability/isolate-activity";
import { createLogger } from "~/server/observability/log";
import { activeWorkerTrace } from "~/server/observability/tracing";
import { workerSentryOptions } from "~/server/observability/worker-sentry";
import { forwardMemberRunStep } from "~/server/workflows/runs/member-run-step";

import {
  CoordinatorTurnBoundary,
  TurnBoundaryReached,
} from "./coordinator-turn-boundary";
import { repairSignalKey } from "./repair-signal";
import { runServiceStub, withRemoteRunServices } from "./run-service-client";
import type { RunServiceCall } from "./run-service-rpc";

type AgentServicesModule = typeof import("./agent-services");
type HostRuntimeDeps = {
  agentServices: AgentServicesModule;
  importRunAgentManifest: typeof import("@cubby/schemas/import-run-agent").importRunAgentManifest;
  coordinatorModelsSchema: typeof import("@cubby/schemas/coordinator-models").coordinatorModelsSchema;
  connectedChatGptInference: typeof import("~/server/ai/chatgpt/client").connectedChatGptInference;
  resolveChatGptPlan: typeof import("~/server/ai/chatgpt/client").resolveChatGptPlan;
  coordinatedGatewayRequest: typeof import("~/server/ai/gateway-egress-client").coordinatedGatewayRequest;
  failedGatewaySend: typeof import("~/server/ai/gateway-egress-client").failedGatewaySend;
  receivedGatewayResponse: typeof import("~/server/ai/gateway-egress-client").receivedGatewayResponse;
  gatewayEnvironment: typeof import("~/server/ai/gateway-env").gatewayEnvironment;
  externalOAuthMember: typeof import("~/server/lib/external-oauth-member").externalOAuthMember;
  refusedBeforeSending: typeof import("~/server/ai/produce-ledger").refusedBeforeSending;
  HostedAnswerPublicationWait: typeof import("~/server/errors/work-errors").HostedAnswerPublicationWait;
  WorkDeferredError: typeof import("~/server/errors/work-errors").WorkDeferredError;
  unreportedReason: typeof import("~/server/errors/unreported-error").unreportedReason;
};
type HostContext = { waitUntil(promise: Promise<unknown>): void };
const retirementLog = createLogger("purchase-agent.retirement");
const serviceLog = createLogger("run-service");

/**
 * Cloudflare allows 32 Worker invocations per request. The other 9 cover the
 * request that woke the Run, the page itself, its trace export and a script
 * sandbox for each of six turns.
 */
const MAX_SENT_CALLS_PER_PAGE = 23;
/**
 * Request a clean page checkpoint before the next model turn once remote
 * `PurchaseRunServices` calls reach this threshold, so multi-turn pages start a
 * fresh Worker request instead of spilling past `MAX_SENT_CALLS_PER_PAGE` and
 * permanently loading ~26 MiB of Cubby executor modules into the coordinator DO.
 */
const PAGE_CALL_CHECKPOINT_THRESHOLD = 16;

const AGENT_IDENTITY_PREFIXES = new Set([
  "import-run",
  "photo-inventory",
  "purchase-repair",
]);
const RUN_UUID_PATTERN =
  /^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/u;

/** Match `importRunIdFromAgentIdentity` without pulling run/activity schemas into entry. */
function parseImportRunAgentIdentity(
  instanceId: string | undefined,
): string | undefined {
  if (!instanceId) return undefined;
  const colon = instanceId.indexOf(":");
  if (colon < 0) return undefined;
  if (!AGENT_IDENTITY_PREFIXES.has(instanceId.slice(0, colon)))
    return undefined;
  const candidate = instanceId.slice(colon + 1);
  return RUN_UUID_PATTERN.test(candidate) ? candidate : undefined;
}

const ABSENT_CONVERSATION: AgentConversation = {
  status: "absent",
  messages: [],
  settlements: [],
};

/**
 * One coordinator's whole environment, built from this Worker's bindings. Its
 * services are bound to `runId`, which the host reads from the object's name.
 */
function purchaseAgentEnvironment(
  env: Env,
  ctx: HostContext,
  runId: string,
  deps: HostRuntimeDeps,
  fence: (db: import("~/server/db").Database) => Promise<void>,
  claimToken: () => string | undefined,
  remoteServices: (local: RunServices) => RunServices,
  beforeTurn: (signal: AbortSignal, until?: Date) => Promise<void>,
  shouldYield: () => boolean,
): PurchaseAgentEnvironment {
  const {
    agentServices,
    importRunAgentManifest,
    coordinatorModelsSchema,
    connectedChatGptInference,
    resolveChatGptPlan,
    coordinatedGatewayRequest,
    failedGatewaySend,
    receivedGatewayResponse,
    gatewayEnvironment,
    externalOAuthMember,
    refusedBeforeSending,
    HostedAnswerPublicationWait,
    WorkDeferredError,
    unreportedReason,
  } = deps;
  // SAFETY: the workerd harness adds this service binding to the Worker; it
  // is deliberately absent from cloudflare.config.ts, so production never has it.
  const {
    CUBBY_PURCHASE_AGENT_TEST_MODEL: testModel,
    CUBBY_PURCHASE_AGENT_FIXED_MODEL: fixedModel,
    CUBBY_PURCHASE_AGENT_COORDINATOR_MODELS: coordinatorModels,
    CUBBY_PURCHASE_AGENT_READ_CODE: readCode,
  } = env as Env & {
    CUBBY_PURCHASE_AGENT_TEST_MODEL?: PurchaseAgentEnvironment["testModel"];
    CUBBY_PURCHASE_AGENT_FIXED_MODEL?: string;
    CUBBY_PURCHASE_AGENT_COORDINATOR_MODELS?: string;
    CUBBY_PURCHASE_AGENT_READ_CODE?: string;
  };
  let captureWarmed = false;
  return {
    modelTurn: async (request, send, signal) => {
      for (;;) {
        await beforeTurn(signal);
        signal.throwIfAborted();
        try {
          return await agentServices.agentModelTurn(
            env,
            ctx,
            runId,
            request,
            async (warm) => {
              if (shouldYield())
                throw refusedBeforeSending(new TurnBoundaryReached());
              // A missing URL can become available after a member reply.
              captureWarmed ||= warm();
              return send();
            },
            fence,
          );
        } catch (error) {
          if (error instanceof TurnBoundaryReached) continue;
          if (error instanceof HostedAnswerPublicationWait) {
            await beforeTurn(signal, error.until);
            continue;
          }
          if (
            error instanceof WorkDeferredError &&
            error.reason === "provider_capacity"
          ) {
            await beforeTurn(signal, error.until);
          } else {
            throw error;
          }
        }
      }
    },
    // Every transport the coordinator sends through declares its provider
    // stop or capacity wait in the model turn's produce ledger.
    chatGptInference: async (body, options) => {
      const response = await connectedChatGptInference(
        await resolveChatGptPlan(env.CHATGPT_PLAN, await externalOAuthMember()),
        body,
        options,
      );
      return response && receivedGatewayResponse(response);
    },
    gateway: () => {
      const environment = gatewayEnvironment();
      const id = aiGatewayId(environment);
      return {
        id,
        environment,
        send: (provider, request, controls) =>
          coordinatedGatewayRequest(
            env.AI_GATEWAY_EGRESS.getByName(id),
            provider,
            request,
            controls,
          ).then(receivedGatewayResponse, failedGatewaySend),
      };
    },
    // pi's database work runs only under a live coordinator turn.
    services: remoteServices(
      agentServices.runServicesFor(env, ctx, runId, { fence, claimToken }),
    ),
    mcpTools: agentServices.purchaseAgentMcpTools,
    ...(env.LOADER &&
      (testModel
        ? readCode === "1"
        : Object.values(importRunAgentManifest).some(
            (entry) => entry.readCode,
          )) && {
        readCodeSandbox: async () => {
          const { createDynamicWorkerCodemodeSandbox } =
            await import("~/server/mcp/dynamic-worker-sandbox");
          return createDynamicWorkerCodemodeSandbox({
            loader: env.LOADER,
            timeoutMs: 30_000,
            cpuMs: 2_000,
            subRequests: 128,
            fence: () => {
              if (!claimToken())
                throw new Error("Coordinator has no Pass claim");
            },
          });
        },
      }),
    ...(testModel && {
      testModel: {
        fetch: (request: Request) =>
          testModel
            .fetch(request)
            .then(receivedGatewayResponse, failedGatewaySend),
      },
    }),
    ...(testModel &&
      fixedModel === "openai-responses" && {
        fixedModel,
      }),
    // Like the fixed model, only a harness with a model peer can override
    // the manifest's coordinator models.
    ...(testModel &&
      coordinatorModels && {
        coordinatorModels: coordinatorModelsSchema.parse(
          JSON.parse(coordinatorModels),
        ),
      }),
    unreportedReason,
    settlementPollMs: testDurationOverrideMs(env.CUBBY_TEST_SETTLEMENT_POLL_MS),
    activeWorkerTrace,
    activeModelTurns: () => isolateActivity().activeModelTurns,
    memoryCheckpoint,
    ...(env.OTLP && { otlpExporter: env.OTLP }),
  };
}

const RETIREMENT_FENCE = "cubby_retirement_fence";
/** Prompts wait in the coordinator's durable storage until its Pass holds a slot. */
const PROMPT_PREFIX = "cubby_pending_prompt:";
/** Typed Pi task signals wait durably until the coordinator holds a live Pass claim. */
const SIGNAL_PREFIX = "cubby_pending_signal:";
const DELIVERED_SIGNAL_PREFIX = "cubby_delivered_signal:";
const ABORT_PENDING = "cubby_abort_pending";

type RunAgent =
  import("~/domains/purchase-agent/server/service/run-agent").PurchaseImportRunAgent;

/** How long one live fence read answers this instance's fetches and alarms. */
const NOT_RETIRED_TTL_MS = 5 * 60_000;

/** Time for a started Run's first step to leave before its modules load. */
const FORWARD_HEAD_START_MS = 100;

/**
 * One import Run's coordinator Durable Object. Execution entry points refuse a
 * retired Run before loading the agent; its Lifecycle jobs wake it through
 * `alarm`. The SDK initializes the agent inside its own `fetch` and `alarm`
 * (the alarm's memory-limit circuit breaker covers boot hydration), so only
 * the `dispatch` RPC initializes it here. Retirement of a settled Run
 * destroys the transcript, and with it any Email text the agent read.
 *
 * `Run.retiredAt` is stamped only after `retire` acknowledges empty storage,
 * so the database fence alone leaves a gap. Once `retire` is authorized it
 * writes a durable fence table (which survives a restart and is the only
 * storage an empty inventory keeps), admits no execution, drains the ones
 * already admitted, and inventories and deletes storage with no event
 * interleaved.
 */
class PurchaseImportRunAgentHost
  extends SqlDurableObject
  implements PurchaseImportRunAgentRpc
{
  private agent: Promise<RunAgent> | undefined;
  private agentServices: Promise<AgentServicesModule> | undefined;
  private agentModules: ReturnType<typeof this.importAgentModules> | undefined;
  private repairWarmup: Promise<void> | undefined;
  private disposalAttempted = false;
  private retiring = false;
  /** Until when the last database fence read said this Run is live. */
  private liveUntil = 0;
  private readonly admitted = new Set<Promise<unknown>>();
  private claimToken: string | undefined;
  private placedService?: {
    claim: PurchaseCoordinatorClaim;
    call: RunServiceCall;
    dispose?: () => void;
  };
  private claimGeneration: string | undefined;
  /** Executor calls started since the current page was admitted. */
  private pageCalls = 0;
  private readonly turns = new CoordinatorTurnBoundary();
  /**
   * The one `work` page running on this instance. A duplicate `work` RPC
   * (redelivered or doubled `run_step`) answers `busy` instead of replacing
   * the page's claim, turn boundary, and admission, or running the agent's
   * alarm a second time beside it.
   */
  private activeWork: Promise<CoordinatorPage> | undefined;
  /**
   * In-flight immediate idle settlement under a live Pass claim. Prompt, signal,
   * and abort admissions wait for this to finish so a terminal settlement
   * cannot strand a 202-accepted follow-up.
   */
  private activeIdleSettlement: Promise<void> | undefined;
  /** Tail of the serialized buffered-input admission queue. */
  private inputAdmissionQueue: Promise<void> = Promise.resolve();
  /** Count of prompt/signal/abort admissions currently executing. */
  private pendingInputAdmissions = 0;

  private loadAgentServices(): Promise<AgentServicesModule> {
    this.agentServices ??= import("./agent-services").catch((error) => {
      this.agentServices = undefined;
      throw error;
    });
    return this.agentServices;
  }

  private async executionFence(): Promise<void> {
    if (!this.claimToken) throw new Error("Coordinator has no Pass claim");
    const { fenceDispatch } = await this.loadAgentServices();
    await fenceDispatch(
      this.env,
      this.ctx,
      this.runId(),
      this.claimToken,
      this.claimGeneration,
    );
  }

  private sendsOut(): boolean {
    this.pageCalls += 1;
    if (this.pageCalls === PAGE_CALL_CHECKPOINT_THRESHOLD) {
      this.turns.stopSendingAt(0);
      memoryCheckpoint(
        "service.checkpoint",
        { pageCalls: this.pageCalls },
        parseImportRunAgentIdentity(this.ctx.id.name),
      );
    }
    if (this.pageCalls === MAX_SENT_CALLS_PER_PAGE + 1)
      serviceLog.warn("run service calls stay in the coordinator", {
        runId: this.runId(),
        sent: MAX_SENT_CALLS_PER_PAGE,
      });
    return this.pageCalls <= MAX_SENT_CALLS_PER_PAGE;
  }

  private clearPlacedService(placed = this.placedService) {
    if (!placed || this.placedService !== placed) return;
    this.placedService = undefined;
    placed.dispose?.();
  }

  private setPlacedService(
    claim: PurchaseCoordinatorClaim,
    call: RunServiceCall,
    keepAfterReturn = false,
  ) {
    this.clearPlacedService();
    if (this.retiring) return;
    if (!keepAfterReturn) {
      this.placedService = { claim, call };
      return;
    }
    // Workerd disposes the parameter stub when dispatch returns.
    const kept = (
      call as RunServiceCall & {
        dup(): RunServiceCall & Disposable;
      }
    ).dup();
    return (this.placedService = {
      claim,
      call: kept,
      dispose: () => kept[Symbol.dispose](),
    });
  }

  /** `local`, with its executor calls run outside this isolate. */
  private remoteServices(local: RunServices) {
    const claim = () => {
      const { claimToken: token, claimGeneration: generation } = this;
      return token && generation ? { token, generation } : undefined;
    };
    const placedFor = (sent: NonNullable<ReturnType<typeof claim>>) => {
      const placed = this.placedService;
      if (
        placed?.claim.token === sent.token &&
        placed.claim.generation === sent.generation
      )
        return placed;
    };
    return withRemoteRunServices(
      local,
      {
        call: async (...args) => {
          const placed = placedFor(args[0]);
          if (placed) {
            const answer = await placed.call(...args);
            if (answer !== null) return answer;
            // Never started, and this route has no calls left.
            this.clearPlacedService(placed);
          }
          return runServiceStub(this.ctx).call(...args);
        },
      },
      this.runId(),
      claim,
      () => this.sendsOut(),
      // Rejected or out of time: Pi's repeat must not wait on the same route.
      (sent) => {
        const placed = placedFor(sent);
        if (placed) return () => this.clearPlacedService(placed);
      },
    );
  }

  private async settledRepairSignals() {
    return this.remoteServices(await this.services()).settledRepairSignals();
  }

  private async executionFenceOnDb(
    db: import("~/server/db").Database,
  ): Promise<void> {
    if (!this.claimToken) throw new Error("Coordinator has no Pass claim");
    const { fenceDispatchOnDb } = await this.loadAgentServices();
    await fenceDispatchOnDb(
      db,
      this.runId(),
      this.claimToken,
      this.claimGeneration,
    );
  }

  private retirementStarted(): boolean {
    this.retiring ||=
      this.ctx.storage.sql
        .exec(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
          RETIREMENT_FENCE,
        )
        .toArray().length > 0;
    return this.retiring;
  }

  override operatorSql(operation: DurableSqlOperation): DurableSqlResult {
    if (this.retirementStarted())
      return { ok: false, error: "Import Run coordinator retired." };
    return super.operatorSql(operation);
  }

  /** Run `work` unless retirement began, tracked so `retire` can drain it. */
  private admit<T>(work: () => Promise<T>, refused: T): Promise<T> {
    if (this.retirementStarted()) return Promise.resolve(refused);
    const running = work();
    const settled = () => this.admitted.delete(running);
    this.admitted.add(running);
    void running.finally(settled).catch(() => {
      // SILENT: caller awaits the returned `running` promise directly.
    });
    return running;
  }

  /** Persist the retirement fence; storage deletion removes it, so rewrite it after. */
  private fence() {
    this.ctx.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS ${RETIREMENT_FENCE} (fenced INTEGER)`,
    );
  }

  /**
   * The database fence, plus retirement begun on this instance meanwhile.
   * `Run.retiredAt` is stamped only after this object's own `retire()` has
   * set `retiring`, so a live "not retired" answer stays true for this
   * instance; it is re-read after `NOT_RETIRED_TTL_MS` only to notice a Run
   * deleted underneath it. A retired answer is never cached away.
   */
  private async fenced(): Promise<boolean> {
    if (this.retiring) return true;
    if (this.liveUntil > Date.now()) return false;
    const retired = await (await this.services()).coordinatorRetired();
    if (!retired) this.liveUntil = Date.now() + NOT_RETIRED_TTL_MS;
    return retired || this.retiring;
  }

  private runId(): string {
    const runId = parseImportRunAgentIdentity(this.ctx.id.name);
    if (!runId)
      throw new Error("Purchase agent object is not named for an import Run");
    return runId;
  }

  private async services() {
    const { runServicesFor } = await this.loadAgentServices();
    return runServicesFor(this.env, this.ctx, this.runId());
  }

  private importAgentModules() {
    return Promise.all([
      import("~/domains/purchase-agent/server/service/run-agent"),
      this.loadAgentServices(),
      import("@cubby/schemas/import-run-agent"),
      import("@cubby/schemas/coordinator-models"),
      import("~/server/ai/chatgpt/client"),
      import("~/server/ai/gateway-egress-client"),
      import("~/server/ai/gateway-env"),
      import("~/server/lib/external-oauth-member"),
      import("~/server/ai/produce-ledger"),
      import("~/server/errors/work-errors"),
      import("~/server/errors/unreported-error"),
    ]);
  }

  private loadAgentModules() {
    this.agentModules ??= this.importAgentModules().catch((error) => {
      this.agentModules = undefined;
      throw error;
    });
    return this.agentModules;
  }

  private warmRepair() {
    if (
      this.repairWarmup ||
      this.agent ||
      !this.ctx.id.name?.startsWith("purchase-repair:") ||
      this.retirementStarted()
    )
      return;
    // Only import modules before admission. Real calls open their own
    // database scopes and check the active claim.
    const runId = parseImportRunAgentIdentity(this.ctx.id.name);
    memoryCheckpoint("agent.modules.start", {}, runId);
    this.repairWarmup = this.loadAgentModules()
      .then(async () => {
        // The Worker clock only advances after yielding to the event loop.
        await new Promise((resolve) => setTimeout(resolve, 0));
        memoryCheckpoint("agent.modules.ready", {}, runId);
      })
      .catch((error: unknown) => {
        serviceLog.debug("repair warm-up failed", { error });
      });
    this.ctx.waitUntil(this.repairWarmup);
  }

  private loaded(): Promise<RunAgent> {
    this.agent ??= this.loadAgentModules()
      .then(
        ([
          { PurchaseImportRunAgent },
          agentServices,
          { importRunAgentManifest },
          { coordinatorModelsSchema },
          { connectedChatGptInference, resolveChatGptPlan },
          {
            coordinatedGatewayRequest,
            failedGatewaySend,
            receivedGatewayResponse,
          },
          { gatewayEnvironment },
          { externalOAuthMember },
          { refusedBeforeSending },
          { HostedAnswerPublicationWait, WorkDeferredError },
          { unreportedReason },
        ]) => {
          return new PurchaseImportRunAgent(
            this.ctx,
            purchaseAgentEnvironment(
              this.env,
              this.ctx,
              this.runId(),
              {
                agentServices,
                importRunAgentManifest,
                coordinatorModelsSchema,
                connectedChatGptInference,
                resolveChatGptPlan,
                coordinatedGatewayRequest,
                failedGatewaySend,
                receivedGatewayResponse,
                gatewayEnvironment,
                externalOAuthMember,
                refusedBeforeSending,
                HostedAnswerPublicationWait,
                WorkDeferredError,
                unreportedReason,
              },
              (db) => this.executionFenceOnDb(db),
              () => this.claimToken,
              (local) => this.remoteServices(local),
              (signal, until) => this.turns.beforeTurn(signal, false, until),
              () => this.turns.checkpointRequested,
            ),
          );
        },
      )
      .catch((error) => {
        this.agent = undefined;
        throw error;
      });
    return this.agent;
  }

  async fetch(request: Request): Promise<Response> {
    if (isMaintenanceMode(this.env)) return maintenanceResponse(request);
    const retired = () =>
      new Response("Import Run coordinator retired.", { status: 410 });
    const { pathname } = new URL(request.url);
    // Only an agent this isolate already constructed for Run work streams
    // live; opening a cold harness resumes its pending tasks, so every other
    // observation stays a snapshot of retained storage.
    const historical = this.ctx.id.name?.startsWith("agent-work:");
    if (historical && request.method !== "GET") return retired();
    if (
      !historical &&
      request.method === "GET" &&
      pathname === "/stream" &&
      this.agent
    ) {
      const agent = this.agent;
      return this.admit(async () => {
        if (await this.fenced()) return retired();
        return (await agent).fetch(request);
      }, retired());
    }
    if (request.method === "GET" && /^\/calls\/[a-f0-9]{64}$/u.test(pathname)) {
      return this.admit(
        async () => {
          const { storedCallDetail } =
            await import("~/domains/purchase-agent/server/service/call-detail");
          return storedCallDetail(
            this.ctx.storage.sql,
            pathname.slice("/calls/".length),
          );
        },
        new Response(null, { status: 404 }),
      );
    }
    if (request.method === "GET" && pathname === "/pending-intervention") {
      return this.admit(
        async () => {
          const start = Date.now();
          if (await this.fenced()) return retired();
          const authorized = Date.now();
          const { readStoredBrowserProgress } =
            await import("../service/agent-transcript");
          const response = Response.json(
            readStoredBrowserProgress(this.ctx.storage.sql),
          );
          const elapsedMs = Date.now() - start;
          // A progress request can share a trace with ongoing model work.
          if (elapsedMs > 500)
            memoryCheckpoint(
              "repair.progress",
              {
                elapsedMs,
                fenceMs: authorized - start,
              },
              parseImportRunAgentIdentity(this.ctx.id.name),
            );
          return response;
        },
        Response.json({ pendingIntervention: null }),
      );
    }
    if (
      request.method === "GET" &&
      (pathname === "/" || pathname === "/transcript" || pathname === "/stream")
    ) {
      return this.admit(async () => {
        const { readStoredAgentConversation } =
          await import("../service/agent-transcript");
        return Response.json(readStoredAgentConversation(this.ctx.storage.sql));
      }, Response.json(ABSENT_CONVERSATION));
    }
    return this.admit(async () => {
      if (await this.fenced()) return retired();
      if (request.method === "POST" && pathname === "/abort") {
        return this.admitBufferedInput(async () => {
          if (this.agent) return (await this.agent).fetch(request);
          const alreadyAborted =
            (await this.ctx.storage.get(ABORT_PENDING)) !== undefined;
          await this.ctx.storage.put(ABORT_PENDING, true);
          const { wakeWaitingDispatch } = await this.loadAgentServices();
          let wakeOutcome: Awaited<ReturnType<typeof wakeWaitingDispatch>>;
          try {
            wakeOutcome = await wakeWaitingDispatch(
              this.env,
              this.ctx,
              this.runId(),
              { memberRequested: true },
            );
          } catch (error) {
            if (!alreadyAborted) await this.ctx.storage.delete(ABORT_PENDING);
            throw error;
          }
          // Intentionally returns 200 for deferred/terminal aborts to preserve
          // existing behavior when the proxy cancels the Run before forwarding.
          if (wakeOutcome === "terminal")
            await this.ctx.storage.delete(ABORT_PENDING);
          return Response.json({ aborted: true });
        });
      }
      if (request.method === "POST" && pathname === "/signal") {
        const hasState =
          this.ctx.storage.sql
            .exec("SELECT 1 FROM sqlite_master WHERE name = 'cubby_state'")
            .toArray().length > 0;
        if (
          !hasState ||
          !this.ctx.storage.sql
            .exec("SELECT 1 FROM cubby_state WHERE key = 'identity'")
            .toArray().length
        )
          return Response.json(
            { error: "The agent has not started for this run" },
            { status: 409 },
          );
        const body = (await request.json().catch(() => null)) as {
          signalKind?: string;
          taskId?: string;
          key?: string;
          value?: unknown;
        } | null;
        const numericTaskId = Number(body?.taskId);
        if (
          !body ||
          (body.signalKind !== "browser_command" &&
            body.signalKind !== "member_intervention") ||
          typeof body.taskId !== "string" ||
          !Number.isSafeInteger(numericTaskId) ||
          numericTaskId <= 0 ||
          typeof body.key !== "string" ||
          !body.key ||
          !body.value ||
          typeof body.value !== "object"
        )
          return Response.json(
            { error: "Invalid signal payload" },
            { status: 400 },
          );
        if (body.signalKind === "member_intervention") {
          const { readStoredBrowserInvestigationDoc } =
            await import("../service/agent-transcript");
          const doc = readStoredBrowserInvestigationDoc(this.ctx.storage.sql);
          if (
            !doc?.pendingIntervention ||
            doc.pendingIntervention.interventionId !== body.key ||
            doc.pendingIntervention.taskId !== body.taskId
          ) {
            return Response.json(
              {
                error:
                  "No matching pending intervention is waiting on this Run.",
              },
              { status: 409 },
            );
          }
          const valueObj = body.value as Record<string, unknown>;
          if (
            valueObj.url !== undefined &&
            (doc.pendingIntervention.kind !== "missing_url" ||
              valueObj.action !== "continue")
          ) {
            return Response.json(
              {
                error:
                  "A replacement URL may only be supplied when continuing a missing_url intervention.",
              },
              { status: 400 },
            );
          }
        }
        const signalKey = `${SIGNAL_PREFIX}${repairSignalKey(body.signalKind, body.key, body.taskId)}`;
        return this.admitBufferedInput(async () => {
          const previousSignal = await this.ctx.storage.get<string>(signalKey);
          await this.ctx.storage.put(signalKey, JSON.stringify(body));
          const { wakeWaitingDispatch } = await this.loadAgentServices();
          let wakeOutcome: Awaited<ReturnType<typeof wakeWaitingDispatch>>;
          try {
            wakeOutcome = await wakeWaitingDispatch(
              this.env,
              this.ctx,
              this.runId(),
              { memberRequested: true },
            );
          } catch (error) {
            if (previousSignal === undefined)
              await this.ctx.storage.delete(signalKey);
            else await this.ctx.storage.put(signalKey, previousSignal);
            throw error;
          }
          if (wakeOutcome === "terminal") {
            await this.ctx.storage.delete(signalKey);
            return Response.json(
              { error: "Terminal import runs are view-only" },
              { status: 409 },
            );
          }
          return Response.json({ queued: true }, { status: 202 });
        });
      }
      if (request.method !== "POST" || pathname !== "/")
        return new Response("Not found", { status: 404 });
      const hasState =
        this.ctx.storage.sql
          .exec("SELECT 1 FROM sqlite_master WHERE name = 'cubby_state'")
          .toArray().length > 0;
      if (
        !hasState ||
        !this.ctx.storage.sql
          .exec("SELECT 1 FROM cubby_state WHERE key = 'identity'")
          .toArray().length
      )
        return Response.json(
          { error: "The agent has not started for this run" },
          { status: 409 },
        );
      const { agentPromptSchema } =
        await import("@cubby/schemas/agent-conversation");
      const parsed = agentPromptSchema.safeParse(
        await request.json().catch(() => null),
      );
      if (!parsed.success)
        return Response.json({ error: parsed.error.message }, { status: 400 });
      const operationId = `prompt:${crypto.randomUUID()}`;
      const promptKey = `${PROMPT_PREFIX}${operationId}`;
      return this.admitBufferedInput(async () => {
        await this.ctx.storage.put(promptKey, parsed.data.body);
        const { wakeWaitingDispatch } = await this.loadAgentServices();
        let wakeOutcome: Awaited<ReturnType<typeof wakeWaitingDispatch>>;
        try {
          wakeOutcome = await wakeWaitingDispatch(
            this.env,
            this.ctx,
            this.runId(),
            { memberRequested: true },
          );
        } catch (error) {
          await this.ctx.storage.delete(promptKey);
          throw error;
        }
        if (wakeOutcome === "terminal") {
          await this.ctx.storage.delete(promptKey);
          return Response.json(
            { error: "Terminal import runs are view-only" },
            { status: 409 },
          );
        }
        return Response.json({ operationId }, { status: 202 });
      });
    }, retired());
  }

  async retire(): Promise<{ disposed: boolean }> {
    assertNotInMaintenance(this.env);
    const { current } = await this.authorizeRetirement();
    this.retiring = true;
    this.clearPlacedService();
    this.fence();
    await Promise.allSettled(this.admitted);
    return this.ctx.blockConcurrencyWhile(() => this.dispose(current));
  }

  /**
   * A legacy name (a bare session id stored before import Run identities) is
   * resolved only here, to the one settled Run storing it, and erased without
   * loading the agent; every execution entry point still refuses it.
   */
  private async authorizeRetirement(): Promise<{ current: boolean }> {
    const { name } = this.ctx.id;
    if (!name || parseImportRunAgentIdentity(name))
      return (await this.services()).authorizeRetirement();
    const { authorizeLegacyRetirement } = await this.loadAgentServices();
    await authorizeLegacyRetirement(this.env, this.ctx, name);
    return { current: false };
  }

  private async dispose(current: boolean): Promise<{ disposed: boolean }> {
    const keys = await this.ctx.storage.list();
    const alarm = await this.ctx.storage.getAlarm();
    const tables = this.ctx.storage.sql
      .exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table'",
      )
      .toArray()
      .filter(
        // KV and protected alarm metadata use public storage APIs. Miniflare
        // recreates only ctx.id.name in its identity table before every RPC.
        ({ name }) =>
          !name.startsWith("sqlite_") &&
          name !== "__cf_kv" &&
          name !== "_cf_KV" &&
          name !== "_cf_METADATA" &&
          name !== "__miniflare_do_name",
      );
    const rows = tables.reduce((count, { name }) => {
      const identifier = `"${name.replaceAll('"', '""')}"`;
      const [table] = this.ctx.storage.sql
        .exec<{ count: number }>(`SELECT count(*) AS count FROM ${identifier}`)
        .toArray();
      if (!table) throw new Error("Retirement storage inventory unavailable.");
      return count + table.count;
    }, 0);
    retirementLog.info("storage-inventory", {
      kvKeys: keys.size,
      alarmPending: alarm !== null,
      userTables: tables.length,
      tableNames: tables.map(({ name }) => name),
      userRows: rows,
      disposalAttempted: this.disposalAttempted,
    });
    if (!keys.size && !rows && alarm === null)
      return { disposed: !this.disposalAttempted };
    if (!current) {
      // A retired purpose's stored identity cannot open the current agent, and
      // its settled Run has no turn to abort: erase storage without loading it.
      // The next call's empty inventory acknowledges the disposal.
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
      this.fence();
      return { disposed: false };
    }
    this.disposalAttempted = true;
    const agent = await this.loaded();
    await agent.abortForRetirement();
    await agent.flushTracing();
    await agent.destroy();
    // Before destroy's deferred isolate abort runs.
    this.fence();
    // Public destroy aborts this isolate. Only a later cold empty inventory acknowledges it.
    return { disposed: false };
  }

  private async hasBufferedInput() {
    return Boolean(
      this.pendingInputAdmissions > 0 ||
      (await this.ctx.storage.get(ABORT_PENDING)) ||
      (await this.ctx.storage.list({ prefix: PROMPT_PREFIX, limit: 1 })).size ||
      (await this.ctx.storage.list({ prefix: SIGNAL_PREFIX, limit: 1 })).size,
    );
  }

  private async admitBufferedInput<T>(work: () => Promise<T>): Promise<T> {
    const previous = this.inputAdmissionQueue;
    const gate = Promise.withResolvers<void>();
    this.inputAdmissionQueue = gate.promise;
    try {
      await previous;
      while (this.activeIdleSettlement) {
        await this.activeIdleSettlement.catch(() => undefined);
      }
      this.pendingInputAdmissions += 1;
      try {
        return await work();
      } finally {
        this.pendingInputAdmissions -= 1;
      }
    } finally {
      gate.resolve();
    }
  }

  private async settleIdleUnderClaim(
    agent: RunAgent,
    signal: AbortSignal,
  ): Promise<void> {
    if (this.pendingInputAdmissions > 0 || signal.aborted) return;
    if (await this.hasBufferedInput()) return;
    // Re-check synchronously after storage reads so no input admission can
    // overlap with an active idle settlement.
    if (this.pendingInputAdmissions > 0 || signal.aborted) return;
    const settling = agent.settleIdleRun(
      async () => !(await this.hasBufferedInput()) && !signal.aborted,
    );
    this.activeIdleSettlement = settling;
    try {
      await settling;
    } finally {
      if (this.activeIdleSettlement === settling) {
        this.activeIdleSettlement = undefined;
      }
    }
  }

  async alarm(): Promise<void> {
    if (this.ctx.id.name?.startsWith("agent-work:")) return;
    if (isMaintenanceMode(this.env)) {
      await this.ctx.storage.setAlarm(Date.now() + 300_000);
      return;
    }
    const deferred = quietHoursEnd();
    if (
      deferred &&
      !(await this.ctx.storage.get("cubby_admitted")) &&
      !(await this.hasBufferedInput())
    ) {
      await this.ctx.storage.setAlarm(deferred);
      return;
    }
    if (await this.fenced()) return;
    // Lifecycle alarms remain durable; loading or resuming Pi requires a Run Pass claim.
    const { wakeWaitingDispatch } = await this.loadAgentServices();
    await wakeWaitingDispatch(this.env, this.ctx, this.runId());
  }

  private runUnderClaim<T>(
    claim: PurchaseCoordinatorClaim,
    work: () => Promise<T>,
    refused: T,
    startsPage = false,
  ): Promise<T> {
    return this.admit(async () => {
      if (this.retiring) return refused;
      const { checkCoordinatorAndFenceDispatch } =
        await this.loadAgentServices();
      const { retired } = await checkCoordinatorAndFenceDispatch(
        this.env,
        this.ctx,
        this.runId(),
        claim.token,
        claim.generation,
      );
      if (!retired) this.liveUntil = Date.now() + NOT_RETIRED_TTL_MS;
      if (retired || this.retiring) return refused;
      await this.ctx.storage.put("cubby_admitted", claim.token);
      if (
        this.claimToken !== claim.token ||
        this.claimGeneration !== claim.generation
      ) {
        this.clearPlacedService();
        if (startsPage || !this.activeWork) this.pageCalls = 0;
      }
      this.claimToken = claim.token;
      this.claimGeneration = claim.generation;
      this.turns.stopSendingAt(
        this.pageCalls >= PAGE_CALL_CHECKPOINT_THRESHOLD ? 0 : claim.sendBefore,
      );
      try {
        return await work();
      } catch (error) {
        this.dropClaim(claim.token);
        throw error;
      }
    }, refused);
  }

  async work(
    claim: PurchaseCoordinatorClaim,
    callService?: RunServiceCall,
  ): Promise<CoordinatorPage> {
    if (this.ctx.id.name?.startsWith("agent-work:")) return { state: "idle" };
    assertNotInMaintenance(this.env);
    // Checked and set with no await between, so concurrent RPCs cannot both pass.
    if (this.activeWork) return { state: "busy" };
    const page = withWorkerInvocation(
      "purchase-agent.work",
      async () => {
        memoryCheckpoint("agent.page.start");
        try {
          return await this.workPage(claim, callService);
        } finally {
          memoryCheckpoint("agent.page.end");
        }
      },
      { "cubby.workload": "rpc", "cubby.run.id": this.runId() },
    );
    this.activeWork = page;
    try {
      return await page;
    } finally {
      if (this.activeWork === page) {
        this.activeWork = undefined;
        this.clearPlacedService();
      }
      // The queue Worker can die before this page settles. Both releases
      // are fenced by the same token, even after a successor starts.
      if (claim.mode === "run_actor" && claim.runId === this.runId()) {
        await releaseCronGateSlot(
          getCronGateStubFromNamespace(this.env.CRON_GATE),
          COORDINATOR_SLOT_POOL,
          claim.runId,
          claim.token,
        );
      }
    }
  }

  private workPage(
    claim: PurchaseCoordinatorClaim,
    callService?: RunServiceCall,
  ): Promise<CoordinatorPage> {
    return this.runUnderClaim<CoordinatorPage>(
      claim,
      async () => {
        // Until here a dispatch under the same claim keeps its own route.
        if (callService) this.setPlacedService(claim, callService);
        else this.clearPlacedService();
        const parked = this.turns.parked;
        if (parked?.state === "waiting" && parked.at > Date.now()) {
          await this.clearAdmission(claim.token, parked.at);
          return parked;
        }
        const page = this.turns.startPage();
        let pageTrace: string | undefined;
        try {
          this.turns.resume();
          const repair = this.ctx.id.name?.startsWith("purchase-repair:");
          const warmRepair = repair && this.agent !== undefined;
          const agent = await this.loaded();
          await agent.__unsafe_ensureInitialized();
          pageTrace = recordWorkerTrace(
            this.ctx.storage.sql,
            "coordinator",
            activeWorkerTrace,
          );
          if (await this.ctx.storage.get(ABORT_PENDING)) {
            await agent.fetch(
              new Request("https://cubby.internal/abort", { method: "POST" }),
            );
            await this.ctx.storage.delete(ABORT_PENDING);
          }
          const prompts = await this.ctx.storage.list<string>({
            prefix: PROMPT_PREFIX,
          });
          for (const [key, body] of prompts) {
            await this.executionFence();
            const response = await agent.fetch(
              new Request("https://cubby.internal/", {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  "x-cubby-operation": key.slice(PROMPT_PREFIX.length),
                },
                body: JSON.stringify({ kind: "user", body }),
              }),
            );
            if (!response.ok)
              throw new Error(
                `Coordinator refused durable prompt (${response.status}): ${await response.text()}`,
              );
            await this.ctx.storage.delete(key);
          }
          const reconcileSettledRepairSignals = async () => {
            if (!repair) return;
            const settled = await this.settledRepairSignals();
            if (!settled.length) return;
            // Recovery includes earlier pages and every task sharing a visit.
            // Read their receipts once per drain, keeping buffered callbacks intact.
            const delivered = await this.ctx.storage.list<boolean>({
              prefix: DELIVERED_SIGNAL_PREFIX,
            });
            for (const sig of settled) {
              const suffix = repairSignalKey(
                sig.signalKind,
                sig.key,
                sig.taskId,
              );
              if (delivered.get(DELIVERED_SIGNAL_PREFIX + suffix)) continue;
              const pendingKey = `${SIGNAL_PREFIX}${suffix}`;
              const alreadyQueued =
                await this.ctx.storage.get<string>(pendingKey);
              if (!alreadyQueued) {
                await this.ctx.storage.put(pendingKey, JSON.stringify(sig));
              }
            }
          };
          let recoveryDue = false;
          const drainPendingSignals = async (
            preferQueued = false,
          ): Promise<boolean> => {
            // Only a pure Chrome batch may defer recovery until Pi parks.
            // Decide and deliver from the same snapshot.
            const pending = () =>
              this.ctx.storage.list<string>({ prefix: SIGNAL_PREFIX });
            let signals = preferQueued ? await pending() : undefined;
            recoveryDue =
              !!signals?.size &&
              [...signals.keys()].every((key) =>
                key.startsWith(SIGNAL_PREFIX + "browser_command:"),
              );
            if (!recoveryDue) {
              await reconcileSettledRepairSignals();
              signals = await pending();
            }
            if (!signals?.size) return false;
            let deliveredAny = false;
            for (const [key, rawBody] of signals) {
              await this.executionFence();
              if ((await this.ctx.storage.get<string>(key)) !== rawBody)
                continue;
              const finishSignal = async (receipt: boolean) => {
                await this.ctx.storage.transaction(async (tx) => {
                  if ((await tx.get<string>(key)) !== rawBody) return;
                  if (receipt)
                    await tx.put(
                      DELIVERED_SIGNAL_PREFIX + key.slice(SIGNAL_PREFIX.length),
                      true,
                    );
                  await tx.delete(key);
                });
              };
              const response = await agent.fetch(
                new Request("https://cubby.internal/signal", {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: rawBody,
                }),
              );
              if (response.status >= 400 && response.status < 500) {
                // Permanent invalid/stale callback: discard only this version.
                await finishSignal(false);
                continue;
              }
              if (!response.ok)
                throw new Error(
                  `Coordinator transient signal failure (${response.status}): ${await response.text()}`,
                );
              const payload = (await response.json().catch(() => null)) as {
                result?: string;
              } | null;
              const outcome = payload?.result;
              if (outcome === "delivered") deliveredAny = true;
              else if (
                outcome !== "duplicate" &&
                outcome !== "invalid" &&
                outcome !== "closed" &&
                outcome !== "not_found"
              ) {
                throw new Error(
                  `Unexpected durable signal delivery response: ${JSON.stringify(payload)}`,
                );
              }
              // Terminal callbacks must not reappear on the next recovery pass.
              await finishSignal(true);
            }
            // Stale or invalid results resumed nothing, so recover before parking.
            if (recoveryDue && !deliveredAny) return drainPendingSignals();
            return deliveredAny;
          };
          await drainPendingSignals(warmRepair);
          await agent.alarm();
          // Expiry asks the next unsent model turn to park. A send already in
          // progress keeps its claim and AbortSignal until the provider settles.
          let wake = this.turns.parked
            ? null
            : await agent.waitUntilParked(page.signal);
          // Handle callback-before-park: if a signal landed while this page
          // was settling, deliver it immediately under the same live claim.
          for (let round = 0; round < 8 && !this.turns.parked; round += 1) {
            if (!(await drainPendingSignals())) break;
            await agent.alarm();
            wake = this.turns.parked
              ? null
              : await agent.waitUntilParked(page.signal);
          }
          const paused = this.turns.parked;
          if (paused) {
            // Buffer missed callbacks for the page that resumes this turn.
            if (recoveryDue) await reconcileSettledRepairSignals();
            await this.clearAdmission(
              claim.token,
              paused.state === "waiting" ? paused.at : undefined,
            );
            return paused;
          }
          if (wake && wake.at === undefined)
            await this.settleIdleUnderClaim(agent, page.signal);
          await this.clearAdmission(claim.token, wake?.at);
          if (wake?.at !== undefined) return { state: "waiting", at: wake.at };
          agent.releaseIdleMemory?.();
          return { state: "idle" };
        } finally {
          if (this.agent) {
            this.ctx.waitUntil(
              this.agent.then(
                (agent) => agent.flushTracing(),
                () => undefined,
              ),
            );
          }
          recordWorkerTrace(
            this.ctx.storage.sql,
            "coordinator",
            activeWorkerTrace,
            pageTrace,
          );
          this.turns.finishPage(page);
        }
      },
      { state: "idle" },
      true,
    );
  }

  private async clearAdmission(token: string, resumeAt?: number) {
    await this.ctx.storage.transaction(async (tx) => {
      if ((await tx.get("cubby_admitted")) !== token) return;
      await tx.delete("cubby_admitted");
      // The Pass publishes the named wake. Its outstanding claim also keeps
      // recovery due if the Worker dies before settlement.
      if (resumeAt !== undefined) await tx.deleteAlarm();
    });
    this.dropClaim(token);
  }

  private dropClaim(token: string) {
    if (this.claimToken !== token) return;
    this.clearPlacedService();
    this.claimToken = undefined;
    this.claimGeneration = undefined;
  }

  async startNow(): Promise<void> {
    const name = this.ctx.id.name;
    if (!name?.startsWith("purchase-repair:") || isMaintenanceMode(this.env))
      return;
    const runId = parseImportRunAgentIdentity(name);
    // The placed step calls back into this object, so leave it outside the RPC.
    if (!runId) return;
    memoryCheckpoint("agent.start", {}, runId);
    forwardMemberRunStep(this.env, this.ctx, runId, "purchase_repair");
    // Evaluating the modules blocks this isolate for seconds, and the forward
    // leaves only once it yields. Let the forward go first.
    this.ctx.waitUntil(
      new Promise((resolve) => setTimeout(resolve, FORWARD_HEAD_START_MS)).then(
        () => this.warmRepair(),
      ),
    );
  }

  async dispatch(
    input: DispatchInput,
    claim: PurchaseCoordinatorClaim,
    callService?: RunServiceCall,
  ): ReturnType<PurchaseImportRunAgentRpc["dispatch"]> {
    if (this.ctx.id.name?.startsWith("agent-work:")) return { accepted: false };
    assertNotInMaintenance(this.env);
    return withWorkerInvocation(
      "purchase-agent.dispatch",
      () => {
        this.warmRepair();
        return this.runUnderClaim(
          claim,
          async () => {
            const placed =
              callService && !this.activeWork
                ? this.setPlacedService(claim, callService, true)
                : undefined;
            memoryCheckpoint("agent.dispatch.start");
            const agent = await this.loaded();
            await agent.__unsafe_ensureInitialized();
            const dispatchTrace = recordWorkerTrace(
              this.ctx.storage.sql,
              "dispatch",
              activeWorkerTrace,
            );
            memoryCheckpoint("agent.dispatch.initialized");
            try {
              const result = await agent.dispatch(input);
              memoryCheckpoint("agent.dispatch.submitted");
              if (!result.accepted) {
                if (placed) this.clearPlacedService(placed);
                if (!(await agent.working()))
                  await this.clearAdmission(claim.token);
              }
              return result;
            } finally {
              recordWorkerTrace(
                this.ctx.storage.sql,
                "dispatch",
                activeWorkerTrace,
                dispatchTrace,
              );
              this.ctx.waitUntil(agent.flushTracing());
            }
          },
          { accepted: false },
        );
      },
      { "cubby.workload": "rpc", "cubby.run.id": this.runId() },
    );
  }
}

// The Worker's own Sentry configuration (`withSentry` in cf-server.ts covers
// the queue consumer); the tag separates the agent's issues.
export const PurchaseImportRunAgent = Sentry.instrumentDurableObjectWithSentry(
  (env: Env) => ({
    ...workerSentryOptions(env),
    initialScope: { tags: { service: "purchase-agent" } },
  }),
  PurchaseImportRunAgentHost,
);
