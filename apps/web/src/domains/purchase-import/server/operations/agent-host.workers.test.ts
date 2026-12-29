import { agentConversationSchema } from "@cubby/schemas/agent-conversation";
import { importRunAgentIdentity } from "@cubby/schemas/import-run-agent";
import { CHAT_PROVIDERS, QUALITY_MODEL } from "@cubby/schemas/values/ai/models";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  AssistantEntry,
  createRegistry,
  Harness,
  ROOT_CONVERSATION_ID,
  UserEntry,
  UsageDoc,
} from "@earendil-works/pi-durable";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { fromPartial } from "@total-typescript/shoehorn";
import { openPiSessionStore } from "agents/harness/pi";
import { runInDurableObject, SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import { BrowserInvestigationDoc } from "~/domains/purchase-agent/server/service/browser-tools";
import type {
  PurchaseAgentEnvironment,
  RunServices,
} from "~/domains/purchase-agent/server/service/environment";
import {
  MAX_PHOTO_CALLS_WITHOUT_PROGRESS,
  PurchaseImportRunAgent,
} from "~/domains/purchase-agent/server/service/run-agent";
import { RunSettlement } from "~/domains/purchase-agent/server/service/run-settlement";
import { recordWorkerTrace } from "~/domains/purchase-agent/server/service/run-tracing";
import { creditRefusedResponse } from "~/server/ai/gateway-request";

import {
  readStoredAgentConversation,
  readStoredBrowserProgress,
} from "../service/agent-transcript";
import { repairSignalKey } from "./repair-signal";
import { withRemoteRunServices } from "./run-service-client";
import type { RunServiceCall } from "./run-service-rpc";

/** Alarms load the host's services, whose real module opens the database. */
function stubAlarmServices(
  instance: unknown,
  onCall: (service: "database" | "wake") => void = () => {},
) {
  // SAFETY: fills the host's private services cache before an alarm can import it.
  (instance as { agentServices?: Promise<unknown> }).agentServices =
    Promise.resolve({
      runServicesFor: () => ({
        coordinatorRetired: async () => {
          onCall("database");
          return false;
        },
      }),
      wakeWaitingDispatch: async () => {
        onCall("wake");
        return "woken";
      },
    });
}

describe("purchase agent host observation", () => {
  it("settles an idle submission immediately and keeps recovery through pending work and outages", async () => {
    const jobs = new Set<string>();
    class TestSettlement extends RunSettlement {
      protected override get lifecycle(): RunSettlement["lifecycle"] {
        return fromPartial({
          jobs: {
            get: (id: string) =>
              jobs.has(id) ? fromPartial({ id }) : undefined,
            push: async ({ id }: { id: string }) => {
              jobs.add(id);
              return fromPartial({ id });
            },
            cancel: async (id: string) => jobs.delete(id),
          },
        });
      }
    }
    let pending = true;
    const reconcile = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue({ reconciled: true, status: "completed" });
    const settlement = new TestSettlement(
      fromPartial({
        pending: async () =>
          pending ? [fromPartial({ operationId: "repair" })] : [],
        wait: async () =>
          fromPartial({ operationId: "repair", status: "done" }),
      }),
      () => fromPartial({ reconcileSettledRun: reconcile }),
      vi.fn(),
      vi.fn(),
      {
        latest: () => "repair",
        progressStamp: () => ({ generation: "synthetic", sequence: 1 }),
        receivedEventIds: () => ["start"],
      },
      () => 10000,
    );
    await settlement.watch({ operationId: "repair" });
    await settlement.settleIdle();
    expect(reconcile).not.toHaveBeenCalled();
    pending = false;
    await settlement.settleIdle();
    expect(jobs.has("settle:repair")).toBe(true);
    await settlement.settleIdle();
    expect(jobs.size).toBe(0);
    await settlement.settleIdle();
    expect(reconcile).toHaveBeenCalledTimes(2);
    expect(reconcile.mock.calls[0]).toEqual(reconcile.mock.calls[1]);
  });

  it("answers a cold stream from retained storage without constructing the agent", async () => {
    const stub = env.PURCHASE_IMPORT_RUN.getByName(
      importRunAgentIdentity(crypto.randomUUID(), "photo_inventory"),
    );

    const response = await stub.fetch("https://purchase-agent.internal/stream");

    expect(response.headers.get("content-type")).toContain("application/json");
    expect(agentConversationSchema.parse(await response.json())).toMatchObject({
      status: "absent",
    });
    // Constructing the agent opens pi, which resumes pending tasks; its
    // constructor leaves cubby_state behind.
    await runInDurableObject(stub, (_instance, state) => {
      expect(
        state.storage.sql
          .exec("SELECT name FROM sqlite_master WHERE name = 'cubby_state'")
          .toArray(),
      ).toEqual([]);
    });
  });

  it("serves saved order counts without exposing the private cursor or resuming Pi", async () => {
    const stub = env.PURCHASE_IMPORT_RUN.getByName(
      importRunAgentIdentity(crypto.randomUUID(), "purchase_repair"),
    );
    await runInDurableObject(stub, async (_instance, state) => {
      const pi = await Harness.open(
        await openPiSessionStore(state.storage),
        { models: createModels(), registry: createRegistry() },
        BACKGROUND_CONTEXT,
      );
      const root = await pi.root(BACKGROUND_CONTEXT);
      await root.commit(async (tx) => {
        const doc = await tx.doc(BrowserInvestigationDoc, ROOT_CONVERSATION_ID);
        doc.accountScan = {
          loaded: 25,
          total: 77,
          afterPurchase: "PUR-SYN22",
          revision: "a".repeat(64),
          evidence: { revision: "b".repeat(64), offset: 3 },
        };
      }, BACKGROUND_CONTEXT);
      await pi.close(BACKGROUND_CONTEXT);
      expect(readStoredBrowserProgress(state.storage.sql)).toEqual({
        pendingIntervention: null,
        savedOrders: { loaded: 25, total: 77 },
      });
    });
  });

  it.each([1, 2, 3])(
    "reads schema %s transcripts without resuming retained tasks",
    async (version) => {
      const runId = crypto.randomUUID();
      const stub = env.PURCHASE_IMPORT_RUN.getByName(`agent-work:${runId}`);
      const usage = (input: number) => ({
        input,
        output: 7,
        cacheRead: 3,
        cacheWrite: 2,
        totalTokens: input + 12,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      });
      await runInDurableObject(stub, async (_instance, state) => {
        const context = BACKGROUND_CONTEXT;
        const pi = await Harness.open(
          await openPiSessionStore(state.storage),
          { models: createModels(), registry: createRegistry() },
          context,
        );
        const root = await pi.root(context);
        await root.commit(async (tx) => {
          await tx.appendEntry(UserEntry, ROOT_CONVERSATION_ID, {
            model: [
              {
                role: "user",
                content: "Synthetic request",
                timestamp: 1_767_225_600_000,
              },
            ],
          });
          await tx.appendEntry(AssistantEntry, ROOT_CONVERSATION_ID, {
            model: [
              {
                role: "assistant",
                content: [{ type: "text", text: "Synthetic answer" }],
                api: "openai-responses",
                provider: "synthetic",
                model: "turn-model",
                stopReason: "stop",
                responseId: "synthetic-response",
                usage: usage(11),
                timestamp: 1_767_225_600_001,
              },
            ],
          });
          const doc = await tx.doc(UsageDoc, ROOT_CONVERSATION_ID);
          doc.models["synthetic/turn-model"] = usage(11);
          doc.models["synthetic/summary-model"] = usage(5);
        }, context);
        await pi.close(context);
        const sql = state.storage.sql;
        sql.exec("CREATE TABLE cubby_state (key TEXT PRIMARY KEY, value TEXT)");
        sql.exec(
          "INSERT INTO cubby_state VALUES ('worker_trace:33333333333333333333333333333333','sampled:coordinator')",
        );
        const trace = () => ({ traceId: "4".repeat(32) });
        const previous = recordWorkerTrace(sql, "dispatch", trace);
        recordWorkerTrace(sql, "dispatch", trace, previous);
        recordWorkerTrace(
          sql,
          "dispatch",
          () => ({ traceId: "5".repeat(32) }),
          previous,
        );
        sql.exec(
          "INSERT INTO cubby_state VALUES ('identity', ?)",
          JSON.stringify({ runId, purpose: "agent_work" }),
        );

        // pi-durable ≥1.8 opens SQLite at schema 3. Keep schema-1 and schema-2
        // fixtures so cold reads still cover retained pre-migration stores
        // without resuming tasks.
        if (version < 3) {
          sql.exec(
            "UPDATE pi_documents SET kind = json_quote(kind), key_value = json_quote(key_value)",
          );
          sql.exec(
            "UPDATE pi_durable_schema SET version = ? WHERE singleton = 1",
            version,
          );
        }
        if (version === 1) {
          sql.exec(`CREATE TABLE pi_tasks_v1 (
          id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, kind TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'waiting', 'completing', 'terminal')),
          abort_requested INTEGER NOT NULL CHECK (abort_requested IN (0, 1)),
          background INTEGER NOT NULL CHECK (background IN (0, 1)),
          record TEXT NOT NULL CHECK (json_valid(record))
        ) STRICT`);
          sql.exec("INSERT INTO pi_tasks_v1 SELECT * FROM pi_tasks");
          sql.exec("DROP TABLE pi_tasks");
          sql.exec("ALTER TABLE pi_tasks_v1 RENAME TO pi_tasks");
        }
        sql.exec(
          "INSERT INTO pi_tasks (id, conversation_id, kind, status, abort_requested, background, record) VALUES (99, ?, ?, ?, 0, 0, ?)",
          ROOT_CONVERSATION_ID,
          version < 3
            ? JSON.stringify("synthetic.retained")
            : "synthetic.retained",
          version >= 2 ? "sleeping" : "pending",
          JSON.stringify({
            trace: {
              traceparent:
                "00-11111111111111111111111111111111-2222222222222222-01",
              "agents.tracing.start": "123",
              "agents.tracing.pi-conversation": "1",
              "agents.tracing.conversation": runId,
            },
            checkpoint: "synthetic-checkpoint",
            arguments: { preserved: true },
          }),
        );
        sql.exec(
          "CREATE TABLE cubby_context_calls (response_id TEXT PRIMARY KEY, breakdown TEXT NOT NULL)",
        );
        sql.exec(
          "INSERT INTO cubby_context_calls VALUES ('synthetic-response', ?)",
          JSON.stringify({ v: 1, calls: [] }),
        );
        sql.exec(
          "CREATE TABLE cubby_settlements (operation_id TEXT PRIMARY KEY, outcome TEXT NOT NULL, reason TEXT)",
        );
        sql.exec(
          "INSERT INTO cubby_settlements VALUES ('synthetic-operation', 'done', NULL)",
        );
      });

      const response = await stub.fetch(
        "https://purchase-agent.internal/stream",
      );

      const conversation = agentConversationSchema.parse(await response.json());
      expect(conversation.tracing).toEqual({
        agents: [
          {
            traceId: "11111111111111111111111111111111",
            spanId: "2222222222222222",
            conversationId: runId,
            piConversationId: "1",
          },
        ],
        workers: [
          {
            traceId: "33333333333333333333333333333333",
            stage: "coordinator",
          },
          { traceId: "4".repeat(32), stage: "dispatch" },
          { traceId: "5".repeat(32), stage: "dispatch" },
        ],
      });
      expect(conversation).toMatchObject({
        status: "running",
        messages: [
          {
            role: "user",
            parts: [{ type: "text", text: "Synthetic request" }],
          },
          {
            role: "assistant",
            parts: [{ type: "text", text: "Synthetic answer" }],
            metadata: { contextBreakdown: { v: 1, calls: [] } },
          },
        ],
        settlements: [{ operationId: "synthetic-operation", outcome: "done" }],
      });
      expect(conversation.modelUsage).toEqual([
        {
          model: "synthetic/summary-model",
          inputTokens: 5,
          outputTokens: 7,
          cacheReadTokens: 3,
          cacheWriteTokens: 2,
        },
        {
          model: "synthetic/turn-model",
          inputTokens: 11,
          outputTokens: 7,
          cacheReadTokens: 3,
          cacheWriteTokens: 2,
        },
      ]);
      await runInDurableObject(stub, (_instance, state) => {
        const sql = state.storage.sql;
        expect(
          sql
            .exec("SELECT status, record FROM pi_tasks WHERE id = 99")
            .toArray(),
        ).toEqual([
          {
            status: version >= 2 ? "sleeping" : "pending",
            record: JSON.stringify({
              trace: {
                traceparent:
                  "00-11111111111111111111111111111111-2222222222222222-01",
                "agents.tracing.start": "123",
                "agents.tracing.pi-conversation": "1",
                "agents.tracing.conversation": runId,
              },
              checkpoint: "synthetic-checkpoint",
              arguments: { preserved: true },
            }),
          },
        ]);
        expect(
          sql
            .exec("SELECT value FROM cubby_state WHERE key = 'identity'")
            .toArray(),
        ).toEqual([
          { value: JSON.stringify({ runId, purpose: "agent_work" }) },
        ]);
        expect(
          sql.exec("SELECT version FROM pi_durable_schema").toArray(),
        ).toEqual([{ version }]);
        if (version !== 3) return;
        sql.exec(
          "UPDATE pi_durable_schema SET version = 4 WHERE singleton = 1",
        );
        expect(() => readStoredAgentConversation(sql)).toThrow(/schema 4/);
        expect(
          sql.exec("SELECT version FROM pi_durable_schema").toArray(),
        ).toEqual([{ version: 4 }]);
      });
    },
  );
});

describe("purchase agent host alarm", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // 02:00 Pacific.
  const betweenWindows = new Date("2030-01-16T10:00:00.000Z");
  const nextWindow = Date.parse("2030-01-16T15:00:00.000Z");
  const alarmAfter = async (entries: Record<string, string | boolean>) => {
    vi.useFakeTimers({ toFake: ["Date"], now: betweenWindows });
    const stub = env.PURCHASE_IMPORT_RUN.getByName(
      importRunAgentIdentity(crypto.randomUUID(), "photo_inventory"),
    );
    return runInDurableObject(stub, async (instance, state) => {
      const calls: string[] = [];
      stubAlarmServices(instance, (service) => calls.push(service));
      await state.storage.put(entries);
      await instance.alarm();
      const alarm = await state.storage.getAlarm();
      await state.storage.deleteAlarm();
      return { calls, alarm };
    });
  };

  it("parks a cold automatic alarm before opening the database", async () => {
    expect(await alarmAfter({ cubby_work_class: "routine" })).toEqual({
      calls: [],
      alarm: nextWindow,
    });
  });

  it.each([
    [
      "a pending member prompt",
      {
        cubby_work_class: "routine",
        "cubby_pending_prompt:prompt:synthetic": "Synthetic prompt",
      },
    ],
    [
      "a pending abort",
      { cubby_work_class: "routine", cubby_abort_pending: true },
    ],
  ])("keeps the immediate wake for %s", async (_case, entries) => {
    expect(await alarmAfter(entries)).toEqual({
      calls: ["database", "wake"],
      alarm: null,
    });
  });
});

describe("purchase agent host work serialization", () => {
  it("answers a duplicate work RPC busy while a page runs, without touching it", async () => {
    const stub = env.PURCHASE_IMPORT_RUN.getByName(
      importRunAgentIdentity(crypto.randomUUID(), "mail_import"),
    );
    const claim = (token: string) => ({
      mode: "run_actor" as const,
      token,
      generation: "synthetic-generation",
      sendBefore: Date.now() + 60_000,
    });

    await runInDurableObject(stub, async (instance) => {
      const page = Promise.withResolvers<{ state: "checkpoint" }>();
      const started: string[] = [];
      // SAFETY: replaces the private page body so the test holds a page open
      // without a database claim or a model.
      (
        instance as unknown as {
          workPage: (claim: { token: string }) => Promise<unknown>;
        }
      ).workPage = (active) => {
        started.push(active.token);
        return page.promise;
      };

      const first = instance.work(claim("first"));
      expect(await instance.work(claim("twin"))).toEqual({ state: "busy" });
      page.resolve({ state: "checkpoint" });
      expect(await first).toEqual({ state: "checkpoint" });
      expect(started).toEqual(["first"]);

      // The finished page frees the next one.
      const next = instance.work(claim("next"));
      expect(started).toEqual(["first", "next"]);
      await next;
    });
  });
});

it.each([false, true])(
  "releases the page slot when the queue caller never returns (rejected: %s)",
  async (rejected) => {
    const runId = crypto.randomUUID();
    const stub = env.PURCHASE_IMPORT_RUN.getByName(
      importRunAgentIdentity(runId, "purchase_repair"),
    );
    const claim = (token: string) => ({
      mode: "run_actor" as const,
      runId,
      token,
      generation: "synthetic",
      workClass: "immediate" as const,
      sendBefore: Date.now() + 60_000,
    });
    await runInDurableObject(stub, async (instance) => {
      const gate = env.CRON_GATE.getByName("household");
      const acquire = (token: string) =>
        gate.acquireSlot("coordinator", runId, token, {
          leaseMs: 180_000,
          maxSlots: 2,
        });
      expect((await acquire("first")).acquired).toBe(true);
      const page = Promise.withResolvers<{ state: "idle" }>();
      // SAFETY: Hold a synthetic page open without a database or provider.
      (instance as unknown as { workPage: () => Promise<unknown> }).workPage =
        () => page.promise;
      const first = instance.work(claim("first"));
      expect(await instance.work(claim("first"))).toEqual({ state: "busy" });
      expect(await acquire("next")).toMatchObject({
        acquired: false,
        reason: "already_held",
      });
      const finished = Promise.allSettled([first]);
      if (rejected) page.reject(new Error("Synthetic page failure"));
      else page.resolve({ state: "idle" });
      const [settlement] = await finished;
      const pageFailure = {
        status: "rejected",
        reason: expect.objectContaining({ message: "Synthetic page failure" }),
      };
      expect(settlement).toMatchObject(
        rejected ? pageFailure : { status: "fulfilled" },
      );
      expect((await acquire("next")).acquired).toBe(true);
      // A late queue cleanup must leave the successor's lease intact.
      expect(await gate.releaseSlot("coordinator", runId, "first")).toBe(false);
      expect((await acquire("third")).acquired).toBe(false);
      await gate.releaseSlot("coordinator", runId, "next");
    });
  },
);

describe("coordinator idle settlement", () => {
  const GENERATION = "synthetic-generation";

  const claim = (token: string) => ({
    mode: "run_actor" as const,
    token,
    generation: GENERATION,
    sendBefore: Date.now() + 60_000,
  });

  type HostInternals = {
    agent?: Promise<PurchaseImportRunAgent>;
    agentServices?: Promise<unknown>;
    settledRepairSignals: () => Promise<unknown>;
    sendsOut: () => boolean;
    pageCalls: number;
    claimToken?: string;
    claimGeneration?: string;
    placedService?: { call: RunServiceCall };
    dropClaim: (token: string) => void;
    remoteServices: (local: RunServices) => RunServices;
    turns: {
      page?: AbortController;
      beforeTurn: (signal: AbortSignal, daylight: boolean) => Promise<void>;
    };
    activeIdleSettlement?: Promise<void>;
    admitBufferedInput: <T>(work: () => Promise<T>) => Promise<T>;
  };

  type WakeOutcome = "woken" | "deferred" | "terminal";

  function observeIdleSettlementGate(host: HostInternals): Promise<void> {
    const settlement = host.activeIdleSettlement;
    if (!settlement)
      throw new Error("Expected activeIdleSettlement to be in flight");
    const reached = Promise.withResolvers<void>();
    const originalCatch = settlement.catch.bind(settlement);
    settlement.catch = ((onRejected) => {
      reached.resolve();
      return originalCatch(onRejected);
    }) as typeof settlement.catch;
    return reached.promise;
  }

  function observeNextInputAdmission(host: HostInternals): {
    queued: Promise<void>;
    workStarted: () => boolean;
  } {
    const queued = Promise.withResolvers<void>();
    let started = false;
    const original = host.admitBufferedInput.bind(host);
    host.admitBufferedInput = (work) => {
      host.admitBufferedInput = original;
      const result = original(() => {
        started = true;
        return work();
      });
      queued.resolve();
      return result;
    };
    return { queued: queued.promise, workStarted: () => started };
  }

  type AgentInternals = {
    settlement: RunSettlement & {
      lifecycle: { jobs: { get: (id: string) => unknown } };
    };
  };

  async function mountTestSettlementHost(
    state: ConstructorParameters<typeof PurchaseImportRunAgent>[0],
    instance: unknown,
    options: {
      runId: string;
      operationId: string;
      reconcileSettledRun: ReturnType<typeof vi.fn>;
      pending: () => boolean;
      onWaitUntilParked?: () => Promise<void>;
      wakeWaitingDispatch?: () => Promise<WakeOutcome>;
      settledRepairSignals?: RunServices["settledRepairSignals"];
      onAgentFetch?: (request: Request) => Promise<Response>;
    },
  ) {
    const agent = new PurchaseImportRunAgent(
      state,
      fromPartial({
        services: {
          reconcileSettledRun: options.reconcileSettledRun,
          updateAgentProgress: vi.fn().mockResolvedValue(undefined),
        },
        settlementPollMs: 10_000,
      }),
    );
    await agent.__unsafe_ensureInitialized();
    // Clear PiHarness's startup wake job so only RunSettlement's job owns the DO alarm.
    state.storage.sql.exec("DELETE FROM cf_agents_jobs WHERE id = 'pi-wake'");
    await state.storage.deleteAlarm();
    const sql = state.storage.sql;
    sql.exec(
      "INSERT OR REPLACE INTO cubby_state (key, value) VALUES (?, ?)",
      "identity",
      JSON.stringify({
        runId: options.runId,
        purpose: options.settledRepairSignals
          ? "purchase_repair"
          : "mail_import",
      }),
    );
    sql.exec(
      "INSERT OR REPLACE INTO cubby_state (key, value) VALUES (?, ?)",
      "latest_submission",
      options.operationId,
    );
    sql.exec(
      "INSERT OR REPLACE INTO cubby_state (key, value) VALUES (?, ?)",
      `submission-generation:${options.operationId}`,
      GENERATION,
    );
    sql.exec(
      "INSERT OR REPLACE INTO cubby_state (key, value) VALUES (?, ?)",
      "received_events",
      JSON.stringify([GENERATION]),
    );

    agent.harness.pending = async () =>
      options.pending()
        ? [fromPartial({ operationId: options.operationId })]
        : [];
    agent.harness.wait = async () =>
      fromPartial({ operationId: options.operationId, status: "done" });
    agent.alarm = async () => {};
    agent.waitUntilParked = async () => {
      await options.onWaitUntilParked?.();
      return { active: false };
    };
    if (options.onAgentFetch) {
      agent.fetch = options.onAgentFetch;
    }

    const internals = agent as unknown as AgentInternals;
    await internals.settlement.watch({ operationId: options.operationId });

    const host = instance as HostInternals;
    host.agent = Promise.resolve(agent);
    if (options.settledRepairSignals)
      host.settledRepairSignals = options.settledRepairSignals;
    host.agentServices = Promise.resolve(
      fromPartial({
        checkCoordinatorAndFenceDispatch: async () => ({ retired: false }),
        fenceDispatch: async () => {},
        runServicesFor: () =>
          fromPartial({
            coordinatorRetired: async () => false,
          }),
        wakeWaitingDispatch:
          options.wakeWaitingDispatch ?? vi.fn().mockResolvedValue("woken"),
      }),
    );

    return {
      host,
      hasSettlementJob: () =>
        Boolean(
          internals.settlement.lifecycle.jobs.get(
            `settle:${options.operationId}`,
          ),
        ),
    };
  }

  it("warms the coordinator modules once across repair start and dispatch", async () => {
    const stub = env.PURCHASE_IMPORT_RUN.getByName(
      importRunAgentIdentity(crypto.randomUUID(), "purchase_repair"),
    );
    await runInDurableObject(stub, async (instance) => {
      const host = instance as HostInternals & {
        repairWarmup?: Promise<void>;
        agentModules?: Promise<unknown>;
      };
      const checkCoordinatorAndFenceDispatch = vi.fn(async () => ({
        retired: true,
      }));
      host.agentServices = Promise.resolve({
        checkCoordinatorAndFenceDispatch,
      });
      await instance.startNow();
      // The first step leaves before module loading can block the isolate.
      expect(host.repairWarmup).toBeUndefined();
      await vi.waitFor(() => expect(host.repairWarmup).toBeDefined());
      const { agentModules, repairWarmup } = host;
      expect(agentModules).toBeDefined();
      expect(host.agent).toBeUndefined();
      expect(checkCoordinatorAndFenceDispatch).not.toHaveBeenCalled();

      await expect(repairWarmup).resolves.toBeUndefined();
      await expect(
        instance.dispatch(fromPartial({}), claim("dispatch")),
      ).resolves.toEqual({ accepted: false });
      expect(checkCoordinatorAndFenceDispatch).toHaveBeenCalledTimes(1);
      expect(host.agentModules).toBe(agentModules);
      expect(host.repairWarmup).toBe(repairWarmup);
    });
  });

  it("settles immediately on idle before releasing the coordinator claim and cancels its settlement alarm job", async () => {
    const runId = crypto.randomUUID();
    const operationId = "mail-op-immediate";
    const stub = env.PURCHASE_IMPORT_RUN.getByName(
      importRunAgentIdentity(runId, "mail_import"),
    );

    await runInDurableObject(stub, async (instance, state) => {
      const admittedDuringSettle: Array<string | undefined> = [];
      const reconcile = vi.fn(async () => {
        admittedDuringSettle.push(
          await state.storage.get<string>("cubby_admitted"),
        );
        return { reconciled: true, status: "completed" as const };
      });
      const { hasSettlementJob } = await mountTestSettlementHost(
        state,
        instance,
        {
          runId,
          operationId,
          reconcileSettledRun: reconcile,
          pending: () => false,
        },
      );

      expect(hasSettlementJob()).toBe(true);
      expect(await state.storage.getAlarm()).not.toBeNull();

      const page = await instance.work(claim("claim-1"));

      expect(page).toEqual({ state: "idle" });
      expect(reconcile).toHaveBeenCalledTimes(1);
      expect(reconcile).toHaveBeenCalledWith({
        generation: GENERATION,
        sequence: 1,
        operationId: `submission-settled:${operationId}`,
        receivedEventIds: [GENERATION],
      });
      expect(admittedDuringSettle).toEqual(["claim-1"]);
      expect(await state.storage.get("cubby_admitted")).toBeUndefined();
      expect(hasSettlementJob()).toBe(false);
      expect(
        state.storage.sql
          .exec("SELECT id, capability, fn, time FROM cf_agents_jobs")
          .toArray(),
      ).toEqual([]);
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });

  it("keeps the dispatch route until work is admitted, answers its pending call, and fences it by claim", async () => {
    const runId = crypto.randomUUID();
    const stub = env.PURCHASE_IMPORT_RUN.getByName(
      importRunAgentIdentity(runId, "mail_import"),
    );
    const sent: string[] = [];
    let read!: RunServices["claimNextWork"];
    let host!: HostInternals;
    let kept: RunServiceCall | undefined;
    const receipt = { operationId: "synthetic-read" };
    let pending: Promise<unknown> | undefined;
    await runInDurableObject(stub, async (instance, state) => {
      ({ host } = await mountTestSettlementHost(state, instance, {
        runId,
        operationId: "mail-op-callback",
        reconcileSettledRun: vi.fn(),
        pending: () => true,
        onWaitUntilParked: async () => {
          await expect(async () => await kept!(...probe)).rejects.toThrow(
            /disposed/i,
          );
          expect(sent).toHaveLength(4);
          await pending;
          await read(receipt);
        },
      }));
      host.settledRepairSignals = async () => ({});
      read = host.remoteServices(fromPartial({})).claimNextWork;
      Object.defineProperty(state, "exports", {
        value: {
          PurchaseRunServices: {
            call: async (turn: Parameters<RunServiceCall>[0]) => {
              sent.push(`loopback:${turn.token}`);
              return { ok: true, value: null };
            },
          },
        },
      });
      (await host.agent!).dispatch = async () => {
        kept = host.placedService?.call;
        return { accepted: true };
      };
    });
    const probe: Parameters<RunServiceCall> = [
      { ...claim("dispatch"), runId, callerIsolateId: "synthetic" },
      "claimNextWork",
      [receipt],
      { holds: async () => true, canceled: async () => null },
    ];
    const callback =
      (route: string): RunServiceCall =>
      async (turn, _method, _args, caller) => {
        expect(await caller.holds()).toBe(true);
        sent.push(`${route}:${turn.token}`);
        // Still unanswered when work() replaces the route.
        if (sent.length === 4)
          await new Promise((resolve) => setTimeout(resolve, 300));
        return { ok: true, value: null };
      };

    await stub.dispatch(
      fromPartial({}),
      claim("dispatch"),
      callback("dispatch"),
    );
    await runInDurableObject(stub, async () => {
      await read(receipt);
      host.claimGeneration = "other-generation";
      await read(receipt);
      host.claimGeneration = GENERATION;
      host.claimToken = "other-token";
      await read(receipt);
      host.claimToken = "dispatch";
      host.agentServices = Promise.resolve({
        ...((await host.agentServices) as object),
        checkCoordinatorAndFenceDispatch: async () => {
          pending = read(receipt);
          await new Promise((resolve) => setTimeout(resolve, 50));
          return { retired: false };
        },
      });
    });
    await stub.work(claim("dispatch"), callback("work"));
    expect(host.pageCalls).toBe(5);
    expect(sent).toEqual([
      "dispatch:dispatch",
      "loopback:dispatch",
      "loopback:other-token",
      "dispatch:dispatch",
      "work:dispatch",
    ]);
    expect(host.placedService).toBeUndefined();
    await runInDurableObject(stub, (_instance, state) =>
      state.storage.deleteAlarm(),
    );
  });

  it.each(["dropped", "rejected", "failed", "retired"])(
    "releases the retained dispatch stub when %s",
    async (outcome) => {
      const runId = crypto.randomUUID();
      const stub = env.PURCHASE_IMPORT_RUN.getByName(
        importRunAgentIdentity(runId, "mail_import"),
      );
      let kept: RunServiceCall | undefined;
      let host: HostInternals;
      await runInDurableObject(stub, (instance) => {
        host = instance;
        host.agentServices = Promise.resolve({
          checkCoordinatorAndFenceDispatch: async () => ({ retired: false }),
          runServicesFor: () => ({
            authorizeRetirement: async () => ({ current: false }),
          }),
        });
        host.agent = Promise.resolve(
          fromPartial({
            __unsafe_ensureInitialized: async () => {},
            working: async () => true,
            flushTracing: async () => {},
            dispatch: async () => {
              kept = host.placedService?.call;
              if (outcome === "failed")
                throw new Error("Synthetic dispatch failure");
              return { accepted: outcome !== "rejected" };
            },
          }),
        );
      });
      const dispatch = stub.dispatch(
        fromPartial({}),
        claim("dispatch"),
        async () => ({
          ok: true,
          value: null,
        }),
      );
      expect(
        await dispatch.then(
          (result: { accepted: boolean }) => result,
          (error: Error) => error.message,
        ),
      ).toEqual(
        outcome === "failed"
          ? "Synthetic dispatch failure"
          : { accepted: outcome !== "rejected" },
      );
      if (outcome === "retired") await stub.retire();
      await runInDurableObject(stub, async (_instance, state) => {
        if (outcome === "dropped") host.dropClaim("dispatch");
        expect(host.placedService).toBeUndefined();
        await expect(
          async () =>
            await kept!(
              { ...claim("dispatch"), runId, callerIsolateId: "synthetic" },
              "claimNextWork",
              [],
              { holds: async () => true, canceled: async () => null },
            ),
        ).rejects.toThrow(/disposed/i);
        await state.storage.deleteAlarm();
      });
    },
  );

  it("reports one lost answer when the placed request ends and loops back only on repeat", async () => {
    const runId = crypto.randomUUID();
    const stub = env.PURCHASE_IMPORT_RUN.getByName(
      importRunAgentIdentity(runId, "mail_import"),
    );
    const loopback = vi.fn(async () => ({ ok: true, value: null }));
    let services!: RunServices;
    await runInDurableObject(stub, (instance, state) => {
      const host = instance as unknown as HostInternals;
      services = host.remoteServices(fromPartial({}));
      host.agentServices = Promise.resolve({
        checkCoordinatorAndFenceDispatch: async () => ({ retired: false }),
      });
      host.agent = Promise.resolve(
        fromPartial({
          __unsafe_ensureInitialized: async () => {},
          flushTracing: async () => {},
          dispatch: async () => ({ accepted: true }),
        }),
      );
      Object.defineProperty(state, "exports", {
        value: { PurchaseRunServices: { call: loopback } },
      });
    });
    expect(
      (await SELF.fetch(`https://${runId}/dispatch-and-exit`)).status,
    ).toBe(204);
    await runInDurableObject(stub, async () => {
      const read = () => services.claimNextWork({ operationId: "same" });
      await expect(read()).rejects.toThrow("outcome is unknown");
      expect(loopback).not.toHaveBeenCalled();
      await expect(read()).resolves.toBeNull();
      expect(loopback).toHaveBeenCalledTimes(1);
    });
  });

  it("keeps the running RPC callback through a busy reply and drops it only for the next call after a lost answer", async () => {
    const runId = crypto.randomUUID();
    const getStub = () =>
      env.PURCHASE_IMPORT_RUN.getByName(
        importRunAgentIdentity(runId, "mail_import"),
      );
    const stub = getStub();
    const sent: string[] = [];
    await runInDurableObject(stub, async (instance, state) => {
      const { host } = await mountTestSettlementHost(state, instance, {
        runId,
        operationId: "mail-op-retry",
        reconcileSettledRun: vi.fn(),
        pending: () => true,
        onWaitUntilParked: async () => {
          const read = () => services.claimNextWork({ operationId: "same" });
          if (host.claimToken === "spent") {
            await read();
            await read();
            return;
          }
          await expect(read()).rejects.toThrow("Synthetic refusal");
          await expect(read()).rejects.toThrow("outcome is unknown");
          expect(sent).toEqual(["answer", "lost"]);
          await read();
        },
      });
      const services = host.remoteServices(fromPartial({}));
      // Keep the page's initial recovery read out of the synthetic sequence.
      host.settledRepairSignals = async () => ({});
      Object.defineProperty(state, "exports", {
        configurable: true,
        value: {
          PurchaseRunServices: {
            call: async () => {
              sent.push("loopback");
              return { ok: true, value: null };
            },
          },
        },
      });
    });
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const callback: RunServiceCall = async (_turn, _method, _args, caller) => {
      expect(await caller.holds()).toBe(true);
      if (sent.length === 0) {
        sent.push("answer");
        entered.resolve();
        await resume.promise;
        return {
          ok: false,
          error: {
            name: "Error",
            message: "Synthetic refusal",
            retryable: false,
          },
        };
      }
      sent.push("lost");
      throw new Error("Synthetic transport loss");
    };
    const first = stub.work(claim("first"), callback);
    try {
      await Promise.race([entered.promise, first]);
      expect(
        await getStub().work(claim("busy"), async () => {
          throw new Error("Busy callback should never run");
        }),
      ).toEqual({ state: "busy" });
    } finally {
      resume.resolve();
    }
    await first;
    expect(sent).toEqual(["answer", "lost", "loopback"]);
    sent.length = 0;
    await stub.work(claim("spent"), async () => {
      sent.push("unstarted");
      return null;
    });
    expect(sent).toEqual(["unstarted", "loopback", "loopback"]);
    await runInDurableObject(stub, (_instance, state) =>
      state.storage.deleteAlarm(),
    );
  });

  it("keeps a page's later calls local, sends the next page's out again, and drops a failed page's claim", async () => {
    const runId = crypto.randomUUID();
    const stub = env.PURCHASE_IMPORT_RUN.getByName(
      importRunAgentIdentity(runId, "mail_import"),
    );
    await runInDurableObject(stub, async (instance, state) => {
      const ran: string[] = [];
      const page = async () => {
        if (host.claimToken === "claim-failed")
          throw new Error("Synthetic page");
        // The recovery read has no database here, but it counts as sent.
        await host.settledRepairSignals().catch(() => undefined);
        for (let index = 0; index < 25; index += 1)
          await services.claimNextWork({ operationId: `claim:${index}` });
        await instance.dispatch(fromPartial({}), claim("dispatched"));
        expect(host.sendsOut()).toBe(false);
      };
      const { host } = await mountTestSettlementHost(state, instance, {
        runId,
        operationId: "mail-op-calls",
        reconcileSettledRun: vi.fn(),
        pending: () => true,
        onWaitUntilParked: page,
      });
      const services = withRemoteRunServices(
        fromPartial({ claimNextWork: async () => void ran.push("here") }),
        fromPartial({
          call: async () => {
            ran.push("sent");
            return { ok: true, value: null };
          },
        }),
        runId,
        () => ({ token: "claim", generation: GENERATION }),
        () => host.sendsOut(),
      );
      (await host.agent!).dispatch = async () => ({ accepted: true });
      const expected = [
        ...Array.from({ length: 22 }, () => "sent"),
        "here",
        "here",
        "here",
      ];
      await instance.work(claim("claim-first"));
      expect(ran.splice(0)).toEqual(expected);
      await instance.work(claim("claim-second"));
      expect(ran).toEqual(expected);
      await expect(instance.work(claim("claim-failed"))).rejects.toThrow(
        "Synthetic page",
      );
      expect(host.claimToken).toBeUndefined();
      await state.storage.deleteAlarm();
    });
  });

  it.each([
    [
      "buffered prompt",
      {
        "cubby_pending_prompt:prompt:synthetic": "Synthetic follow-up",
      },
    ],
    ["buffered abort", { cubby_abort_pending: true }],
  ])(
    "preserves the recovery alarm when %s arrives before idle settlement",
    async (_label, bufferedEntries) => {
      const runId = crypto.randomUUID();
      const operationId = "mail-op-buffered";
      const stub = env.PURCHASE_IMPORT_RUN.getByName(
        importRunAgentIdentity(runId, "mail_import"),
      );

      await runInDurableObject(stub, async (instance, state) => {
        const reconcile = vi.fn().mockResolvedValue({
          reconciled: true,
          status: "completed",
        });
        const { hasSettlementJob } = await mountTestSettlementHost(
          state,
          instance,
          {
            runId,
            operationId,
            reconcileSettledRun: reconcile,
            pending: () => false,
            onWaitUntilParked: async () => {
              await state.storage.put(bufferedEntries);
            },
          },
        );

        const page = await instance.work(claim("claim-buffered"));

        expect(page).toEqual({ state: "idle" });
        expect(reconcile).not.toHaveBeenCalled();
        expect(hasSettlementJob()).toBe(true);
        expect(await state.storage.getAlarm()).not.toBeNull();
        expect(await state.storage.get("cubby_admitted")).toBeUndefined();
        await state.storage.deleteAlarm();
      });
    },
  );

  it("recovers a missed Chrome callback without replaying delivered tasks or replacing buffered results", async () => {
    const runId = crypto.randomUUID();
    const stub = env.PURCHASE_IMPORT_RUN.getByName(
      importRunAgentIdentity(runId, "purchase_repair"),
    );
    await runInDurableObject(stub, async (instance, state) => {
      const key = crypto.randomUUID();
      const tasks = Array.from({ length: 44 }, (_, index) => ({
        signalKind: "browser_command" as const,
        taskId: String(index + 1),
        key,
        value: { commandId: key, status: "completed" },
      }));
      const suffix = (taskId: string) =>
        repairSignalKey("browser_command", key, taskId);
      const fetched: unknown[] = [];
      await mountTestSettlementHost(state, instance, {
        runId,
        operationId: "repair",
        reconcileSettledRun: vi
          .fn()
          .mockResolvedValue({ reconciled: true, status: "completed" }),
        pending: () => false,
        settledRepairSignals: async () => tasks,
        onAgentFetch: async (request) => {
          fetched.push(await request.json());
          return Response.json({ result: "delivered" });
        },
      });
      for (const { taskId } of tasks.slice(0, -2)) {
        await state.storage.put(
          "cubby_delivered_signal:" + suffix(taskId),
          true,
        );
      }
      const buffered = {
        ...tasks[42],
        value: {
          commandId: key,
          status: "completed",
          observedUrl: "https://paper.example/order",
        },
      };
      await state.storage.put(
        "cubby_pending_signal:" + suffix("43"),
        JSON.stringify(buffered),
      );
      expect(await instance.work(claim("repair"))).toEqual({ state: "idle" });
      expect(fetched).toEqual([buffered, tasks[43]]);
      expect(
        (await state.storage.list({ prefix: "cubby_pending_signal:" })).size,
      ).toBe(0);
      expect(
        (await state.storage.list({ prefix: "cubby_delivered_signal:" })).size,
      ).toBe(tasks.length);
    });
  });

  it.each([
    {
      label: "delivers a queued Chrome result before recovery",
      expected: "1 park recover 2 3 park recover",
    },
    {
      label: "saves missed signals when the resumed turn pauses",
      pauses: true,
      expected: "1 park recover 2 3 park recover",
    },
    {
      label: "recovers before parking after a refused Chrome result",
      first: () => Response.json({ error: "stale" }, { status: 409 }),
      expected: "1 recover 3 park recover 2 park recover",
    },
    {
      label: "recovers before parking after an invalid Chrome result",
      first: () => Response.json({ result: "invalid" }),
      expected: "1 recover 3 park recover 2 park recover",
    },
    {
      label:
        "recovers first for a stale Chrome result alongside a member's answer",
      mixed: true,
      first: () => Response.json({ result: "duplicate" }),
      expected: "recover 1 3 4 park recover 2 park recover",
    },
    {
      label: "recovers first when only a member's answer is queued",
      queued: "member_intervention" as const,
      expected: "recover 3 1 park recover 2 park recover",
    },
  ])("warm repair wake $label", async (scenario) => {
    const runId = crypto.randomUUID();
    const stub = env.PURCHASE_IMPORT_RUN.getByName(
      importRunAgentIdentity(runId, "purchase_repair"),
    );
    await runInDurableObject(stub, async (instance, state) => {
      const events: string[] = [];
      const signal = (
        signalKind: "browser_command" | "member_intervention",
        taskId: string,
      ) => ({ signalKind, taskId, key: `synthetic-${taskId}`, value: {} });
      const buffer = (body: ReturnType<typeof signal>) =>
        state.storage.put(
          "cubby_pending_signal:" +
            repairSignalKey(body.signalKind, body.key, body.taskId),
          JSON.stringify(body),
        );
      const pendingSignals = async () =>
        (await state.storage.list({ prefix: "cubby_pending_signal:" })).size;
      const { host } = await mountTestSettlementHost(state, instance, {
        runId,
        operationId: "repair",
        reconcileSettledRun: vi
          .fn()
          .mockResolvedValue({ reconciled: true, status: "completed" }),
        pending: () => false,
        // The result's own callback never reached the coordinator.
        settledRepairSignals: async () => {
          events.push("recover");
          return [
            {
              ...signal("browser_command", "3"),
              signalKind: "browser_command",
            },
          ];
        },
        onAgentFetch: async (request) => {
          const { taskId } = (await request.json()) as { taskId: string };
          events.push(taskId);
          return (
            (taskId === "1" && scenario.first?.()) ||
            Response.json({ result: "delivered" })
          );
        },
        onWaitUntilParked: async () => {
          const firstPark = !events.includes("park");
          events.push("park");
          if (!firstPark) return;
          // A second Chrome result lands while the first page settles.
          await buffer(signal("browser_command", "2"));
          if (scenario.pauses)
            void host.turns.beforeTurn(new AbortController().signal, true);
        },
      });
      await buffer(signal(scenario.queued ?? "browser_command", "1"));
      if (scenario.mixed) await buffer(signal("member_intervention", "4"));

      const pause = scenario.pauses
        ? [
            await instance.work(claim("paused")),
            events.join(" "),
            await pendingSignals(),
          ]
        : null;
      expect(pause).toEqual(
        scenario.pauses ? [{ state: "daylight" }, "1 park recover", 2] : null,
      );
      expect(await instance.work(claim("repair"))).toEqual({ state: "idle" });
      expect(events.join(" ")).toBe(scenario.expected);
      expect(await pendingSignals()).toBe(0);
    });
  });

  it.each([400, 200])(
    "delivers a same-key replacement after the old signal returns %i",
    async (status) => {
      const runId = crypto.randomUUID();
      const stub = env.PURCHASE_IMPORT_RUN.getByName(
        importRunAgentIdentity(runId, "mail_import"),
      );
      await runInDurableObject(stub, async (instance, state) => {
        const original = {
          signalKind: "member_intervention",
          taskId: "7",
          key: "synthetic-replaced",
          value: { approved: false },
        };
        const replacement = { ...original, value: { approved: true } };
        const suffix = repairSignalKey(
          "member_intervention",
          original.key,
          original.taskId,
        );
        const pending = "cubby_pending_signal:" + suffix;
        const delivered = "cubby_delivered_signal:" + suffix;
        const payloads: unknown[] = [];
        await mountTestSettlementHost(state, instance, {
          runId,
          operationId: "synthetic-replaced-signal",
          reconcileSettledRun: vi
            .fn()
            .mockResolvedValue({ reconciled: true, status: "completed" }),
          pending: () => false,
          onAgentFetch: async (request) => {
            payloads.push(await request.json());
            if (payloads.length === 1) {
              await state.storage.put(pending, JSON.stringify(replacement));
              return Response.json({ result: "invalid" }, { status });
            }
            expect(await state.storage.get(delivered)).toBeUndefined();
            return Response.json({ result: "delivered" });
          },
        });
        await state.storage.put(pending, JSON.stringify(original));
        await instance.work(claim("claim-replaced-signal"));
        expect(payloads).toEqual([original, replacement]);
        expect(await state.storage.get(pending)).toBeUndefined();
        expect(await state.storage.get(delivered)).toBe(true);
        await state.storage.deleteAlarm();
      });
    },
  );

  it("preserves the recovery alarm when a buffered signal remains after the callback drain loop", async () => {
    const runId = crypto.randomUUID();
    const operationId = "mail-op-buffered-signal";
    const stub = env.PURCHASE_IMPORT_RUN.getByName(
      importRunAgentIdentity(runId, "mail_import"),
    );

    await runInDurableObject(stub, async (instance, state) => {
      const reconcile = vi.fn().mockResolvedValue({
        reconciled: true,
        status: "completed",
      });
      let parkCount = 0;
      const { hasSettlementJob } = await mountTestSettlementHost(
        state,
        instance,
        {
          runId,
          operationId,
          reconcileSettledRun: reconcile,
          pending: () => false,
          onAgentFetch: async () => Response.json({ result: "delivered" }),
          onWaitUntilParked: async () => {
            parkCount += 1;
            await state.storage.put(
              `cubby_pending_signal:member_intervention:synthetic-${parkCount}:${parkCount}`,
              JSON.stringify({
                signalKind: "member_intervention",
                taskId: String(parkCount),
                key: `synthetic-${parkCount}`,
                value: { approved: true },
              }),
            );
          },
        },
      );

      const page = await instance.work(claim("claim-buffered-signal"));

      expect(page).toEqual({ state: "idle" });
      expect(reconcile).not.toHaveBeenCalled();
      expect(hasSettlementJob()).toBe(true);
      expect(await state.storage.getAlarm()).not.toBeNull();
      expect(
        (await state.storage.list({ prefix: "cubby_pending_signal:" })).size,
      ).toBe(1);
      expect(await state.storage.get("cubby_admitted")).toBeUndefined();
      await state.storage.deleteAlarm();
    });
  });

  it("preserves the recovery alarm when the page signal aborts before idle settlement", async () => {
    const runId = crypto.randomUUID();
    const operationId = "mail-op-page-aborted";
    const stub = env.PURCHASE_IMPORT_RUN.getByName(
      importRunAgentIdentity(runId, "mail_import"),
    );

    await runInDurableObject(stub, async (instance, state) => {
      const reconcile = vi.fn().mockResolvedValue({
        reconciled: true,
        status: "completed",
      });
      const host = instance as HostInternals;
      const { hasSettlementJob } = await mountTestSettlementHost(
        state,
        instance,
        {
          runId,
          operationId,
          reconcileSettledRun: reconcile,
          pending: () => false,
          onWaitUntilParked: async () => {
            host.turns.page?.abort();
          },
        },
      );

      const page = await instance.work(claim("claim-aborted-page"));

      expect(page).toEqual({ state: "idle" });
      expect(reconcile).not.toHaveBeenCalled();
      expect(hasSettlementJob()).toBe(true);
      expect(await state.storage.getAlarm()).not.toBeNull();
      expect(await state.storage.get("cubby_admitted")).toBeUndefined();
      await state.storage.deleteAlarm();
    });
  });

  it("preserves the recovery alarm through pending work and transient failure and reuses the same idempotent report", async () => {
    const runId = crypto.randomUUID();
    const operationId = "mail-op-recovery";
    const stub = env.PURCHASE_IMPORT_RUN.getByName(
      importRunAgentIdentity(runId, "mail_import"),
    );

    await runInDurableObject(stub, async (instance, state) => {
      let pending = true;
      const reconcile = vi
        .fn()
        .mockRejectedValueOnce(new Error("transient outage"))
        .mockResolvedValue({ reconciled: true, status: "completed" });
      const { hasSettlementJob } = await mountTestSettlementHost(
        state,
        instance,
        {
          runId,
          operationId,
          reconcileSettledRun: reconcile,
          pending: () => pending,
        },
      );

      // 1. Submission still pending: reportSettlement returns retry and keeps alarm.
      expect(await instance.work(claim("claim-pending"))).toEqual({
        state: "idle",
      });
      expect(reconcile).not.toHaveBeenCalled();
      expect(hasSettlementJob()).toBe(true);
      expect(await state.storage.getAlarm()).not.toBeNull();

      // 2. Transient settlement failure: keeps recovery job and alarm intact.
      pending = false;
      expect(await instance.work(claim("claim-retry"))).toEqual({
        state: "idle",
      });
      expect(reconcile).toHaveBeenCalledTimes(1);
      expect(reconcile).toHaveBeenCalledWith({
        generation: GENERATION,
        sequence: 1,
        operationId: `submission-settled:${operationId}`,
        receivedEventIds: [GENERATION],
      });
      expect(hasSettlementJob()).toBe(true);
      expect(await state.storage.getAlarm()).not.toBeNull();

      // 3. Recovery reuses the exact same idempotent report and cancels the job.
      expect(await instance.work(claim("claim-recover"))).toEqual({
        state: "idle",
      });
      expect(reconcile).toHaveBeenCalledTimes(2);
      expect(reconcile.mock.calls[0]).toEqual(reconcile.mock.calls[1]);
      expect(hasSettlementJob()).toBe(false);
      expect(await state.storage.getAlarm()).toBeNull();

      // 4. Subsequent idle work does not re-report after cancellation.
      expect(await instance.work(claim("claim-done"))).toEqual({
        state: "idle",
      });
      expect(reconcile).toHaveBeenCalledTimes(2);
    });
  });

  it("serializes a concurrent follow-up prompt against terminal idle settlement and rejects with 409 without stranding", async () => {
    const runId = crypto.randomUUID();
    const operationId = "mail-op-race-terminal";
    const stub = env.PURCHASE_IMPORT_RUN.getByName(
      importRunAgentIdentity(runId, "mail_import"),
    );

    await runInDurableObject(stub, async (instance, state) => {
      let runStatus: "running" | "completed" = "running";
      const enteredReconcile = Promise.withResolvers<void>();
      const releaseReconcile = Promise.withResolvers<void>();
      const reconcile = vi.fn(async () => {
        enteredReconcile.resolve();
        await releaseReconcile.promise;
        runStatus = "completed";
        return { reconciled: true, status: "completed" as const };
      });
      const wake = vi.fn(async (): Promise<WakeOutcome> =>
        runStatus === "running" ? "woken" : "terminal",
      );

      const { host, hasSettlementJob } = await mountTestSettlementHost(
        state,
        instance,
        {
          runId,
          operationId,
          reconcileSettledRun: reconcile,
          pending: () => false,
          wakeWaitingDispatch: wake,
        },
      );

      const workPromise = instance.work(claim("claim-race-terminal"));
      await enteredReconcile.promise;
      const reachedGate = observeIdleSettlementGate(host);

      let promptResolved = false;
      const promptPromise = (async () => {
        const response = await instance.fetch(
          new Request("https://purchase-agent.internal/", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ kind: "user", body: "Synthetic follow-up" }),
          }),
        );
        promptResolved = true;
        return response;
      })();

      await reachedGate;
      expect(promptResolved).toBe(false);
      expect(wake).not.toHaveBeenCalled();
      expect(
        (await state.storage.list({ prefix: "cubby_pending_prompt:" })).size,
      ).toBe(0);

      releaseReconcile.resolve();
      const [page, response] = await Promise.all([workPromise, promptPromise]);

      expect(page).toEqual({ state: "idle" });
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({
        error: "Terminal import runs are view-only",
      });
      expect(wake).toHaveBeenCalledTimes(1);
      expect(hasSettlementJob()).toBe(false);
      expect(await state.storage.getAlarm()).toBeNull();
      expect(
        (await state.storage.list({ prefix: "cubby_pending_prompt:" })).size,
      ).toBe(0);
    });
  });

  it("admits and delivers a concurrent follow-up prompt when in-flight idle settlement does not terminate the Run", async () => {
    const runId = crypto.randomUUID();
    const operationId = "mail-op-race-retry";
    const stub = env.PURCHASE_IMPORT_RUN.getByName(
      importRunAgentIdentity(runId, "mail_import"),
    );

    await runInDurableObject(stub, async (instance, state) => {
      const enteredReconcile = Promise.withResolvers<void>();
      const releaseReconcile = Promise.withResolvers<void>();
      const deliveredPrompts: Array<{
        operationId: string | null;
        body: unknown;
      }> = [];
      const reconcile = vi.fn(
        async (): Promise<{ reconciled: boolean; status: string }> => {
          enteredReconcile.resolve();
          await releaseReconcile.promise;
          throw new Error("transient outage");
        },
      );
      const wake = vi.fn(async (): Promise<WakeOutcome> => "woken");

      const { host, hasSettlementJob } = await mountTestSettlementHost(
        state,
        instance,
        {
          runId,
          operationId,
          reconcileSettledRun: reconcile,
          pending: () => false,
          wakeWaitingDispatch: wake,
          onAgentFetch: async (request) => {
            deliveredPrompts.push({
              operationId: request.headers.get("x-cubby-operation"),
              body: await request.json(),
            });
            return Response.json({ accepted: true });
          },
        },
      );

      const workPromise = instance.work(claim("claim-race-retry"));
      await enteredReconcile.promise;
      const reachedGate = observeIdleSettlementGate(host);

      let promptResolved = false;
      const promptPromise = (async () => {
        const response = await instance.fetch(
          new Request("https://purchase-agent.internal/", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ kind: "user", body: "Synthetic follow-up" }),
          }),
        );
        promptResolved = true;
        return response;
      })();

      await reachedGate;
      expect(promptResolved).toBe(false);
      expect(wake).not.toHaveBeenCalled();

      releaseReconcile.resolve();
      const [page, response] = await Promise.all([workPromise, promptPromise]);

      expect(page).toEqual({ state: "idle" });
      expect(response.status).toBe(202);
      const accepted = (await response.json()) as { operationId: string };
      expect(accepted.operationId).toMatch(/^prompt:/);
      expect(wake).toHaveBeenCalledTimes(1);
      expect(hasSettlementJob()).toBe(true);
      expect(await state.storage.getAlarm()).not.toBeNull();
      expect(
        await state.storage.get<string>(
          `cubby_pending_prompt:${accepted.operationId}`,
        ),
      ).toBe("Synthetic follow-up");

      // Next work page drains and delivers the buffered prompt instead of stranding it.
      reconcile.mockResolvedValue({ reconciled: true, status: "completed" });
      const deliveryPage = await instance.work(claim("claim-deliver"));
      expect(deliveryPage).toEqual({ state: "idle" });
      expect(deliveredPrompts).toEqual([
        {
          operationId: accepted.operationId,
          body: { kind: "user", body: "Synthetic follow-up" },
        },
      ]);
      expect(
        (await state.storage.list({ prefix: "cubby_pending_prompt:" })).size,
      ).toBe(0);
    });
  });

  it("serializes concurrent same-key signal admissions so a failed wake cannot delete an accepted signal", async () => {
    const runId = crypto.randomUUID();
    const operationId = "mail-op-signal-race";
    const stub = env.PURCHASE_IMPORT_RUN.getByName(
      importRunAgentIdentity(runId, "mail_import"),
    );

    await runInDurableObject(stub, async (instance, state) => {
      const enteredWakeA = Promise.withResolvers<void>();
      const releaseWakeA = Promise.withResolvers<void>();
      let wakeCalls = 0;
      const wake = vi.fn(async (): Promise<WakeOutcome> => {
        wakeCalls += 1;
        if (wakeCalls === 1) {
          enteredWakeA.resolve();
          await releaseWakeA.promise;
          throw new Error("transient wake failure");
        }
        return "woken";
      });

      const { host } = await mountTestSettlementHost(state, instance, {
        runId,
        operationId,
        reconcileSettledRun: vi.fn(),
        pending: () => false,
        wakeWaitingDispatch: wake,
      });

      const signalPayload = {
        signalKind: "browser_command",
        taskId: "7",
        key: "synthetic-same-key",
        value: { approved: true },
      };
      const postSignal = (payload: typeof signalPayload = signalPayload) =>
        instance.fetch(
          new Request("https://purchase-agent.internal/signal", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload),
          }),
        );

      const firstPromise = postSignal();
      await enteredWakeA.promise;
      const admissionB = observeNextInputAdmission(host);
      const secondPromise = postSignal();

      // Confirm Admission B has entered admitBufferedInput and its work callback stays parked behind A.
      await admissionB.queued;
      await Promise.resolve();
      expect(admissionB.workStarted()).toBe(false);
      expect(wake).toHaveBeenCalledTimes(1);

      releaseWakeA.resolve();
      const [firstOutcome, secondResponse] = await Promise.all([
        firstPromise.then(
          () => ({ ok: true as const }),
          (error: unknown) => ({ ok: false as const, error }),
        ),
        secondPromise,
      ]);

      expect(admissionB.workStarted()).toBe(true);

      expect(firstOutcome.ok).toBe(false);
      expect(secondResponse.status).toBe(202);
      expect(await secondResponse.json()).toEqual({ queued: true });
      expect(wake).toHaveBeenCalledTimes(2);
      const signalKey = `cubby_pending_signal:${repairSignalKey(
        signalPayload.signalKind,
        signalPayload.key,
        signalPayload.taskId,
      )}`;
      expect(await state.storage.get<string>(signalKey)).toBe(
        JSON.stringify(signalPayload),
      );

      // A subsequent failed wake with a different payload restores the prior accepted signal.
      wake.mockRejectedValueOnce(new Error("transient overwrite failure"));
      await expect(
        postSignal({ ...signalPayload, value: { approved: false } }),
      ).rejects.toThrow("transient overwrite failure");
      expect(await state.storage.get<string>(signalKey)).toBe(
        JSON.stringify(signalPayload),
      );
      await state.storage.deleteAlarm();
    });
  });

  it("rolls back a newly written cold abort flag on wake failure while preserving a pre-existing one", async () => {
    const runId = crypto.randomUUID();
    const operationId = "mail-op-cold-abort";
    const stub = env.PURCHASE_IMPORT_RUN.getByName(
      importRunAgentIdentity(runId, "mail_import"),
    );

    await runInDurableObject(stub, async (instance, state) => {
      const wake = vi
        .fn<() => Promise<WakeOutcome>>()
        .mockRejectedValue(new Error("wake unavailable"));
      const { host } = await mountTestSettlementHost(state, instance, {
        runId,
        operationId,
        reconcileSettledRun: vi.fn(),
        pending: () => false,
        wakeWaitingDispatch: wake,
      });
      host.agent = undefined;

      await expect(
        instance.fetch(
          new Request("https://purchase-agent.internal/abort", {
            method: "POST",
          }),
        ),
      ).rejects.toThrow("wake unavailable");
      expect(await state.storage.get("cubby_abort_pending")).toBeUndefined();

      await state.storage.put("cubby_abort_pending", true);
      await expect(
        instance.fetch(
          new Request("https://purchase-agent.internal/abort", {
            method: "POST",
          }),
        ),
      ).rejects.toThrow("wake unavailable");
      expect(await state.storage.get("cubby_abort_pending")).toBe(true);
      await state.storage.deleteAlarm();
    });
  });

  it("preserves buffered prompt, signal, and abort on a paused Run and returns 202 instead of 409", async () => {
    const runId = crypto.randomUUID();
    const operationId = "mail-op-paused";
    const stub = env.PURCHASE_IMPORT_RUN.getByName(
      importRunAgentIdentity(runId, "mail_import"),
    );

    await runInDurableObject(stub, async (instance, state) => {
      const wake = vi.fn(async (): Promise<WakeOutcome> => "deferred");
      const { host } = await mountTestSettlementHost(state, instance, {
        runId,
        operationId,
        reconcileSettledRun: vi.fn(),
        pending: () => false,
        wakeWaitingDispatch: wake,
      });
      host.agent = undefined;

      const promptResponse = await instance.fetch(
        new Request("https://purchase-agent.internal/", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ kind: "user", body: "Paused follow-up" }),
        }),
      );
      expect(promptResponse.status).toBe(202);
      const { operationId: promptOpId } = (await promptResponse.json()) as {
        operationId: string;
      };
      expect(
        await state.storage.get<string>(`cubby_pending_prompt:${promptOpId}`),
      ).toBe("Paused follow-up");

      const signalPayload = {
        signalKind: "browser_command",
        taskId: "9",
        key: "synthetic-paused",
        value: { approved: true },
      };
      const signalResponse = await instance.fetch(
        new Request("https://purchase-agent.internal/signal", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(signalPayload),
        }),
      );
      expect(signalResponse.status).toBe(202);
      expect(
        await state.storage.get<string>(
          `cubby_pending_signal:${repairSignalKey(
            signalPayload.signalKind,
            signalPayload.key,
            signalPayload.taskId,
          )}`,
        ),
      ).toBe(JSON.stringify(signalPayload));

      const abortResponse = await instance.fetch(
        new Request("https://purchase-agent.internal/abort", {
          method: "POST",
        }),
      );
      expect(abortResponse.status).toBe(200);
      expect(await state.storage.get("cubby_abort_pending")).toBe(true);
      await state.storage.deleteAlarm();
    });
  });

  // A side question sends its own model turn. Resumed after an eviction, it
  // has no live request to borrow a dispatch generation from, and the refusal
  // used to be saved as the tool's answer.
  it.each([
    {
      tool: "escalate_import_work",
      args: {
        category: "identity",
        reason: "Two sellers are printed",
        question: "Which synthetic seller?",
      },
      answer: "Synthetic seller",
      expected: { answered: true, answer: "Synthetic seller" },
    },
    {
      tool: "research_web",
      args: {
        purpose: "vendor_identity",
        question: "Who is Synthetic Seller?",
      },
      answer: JSON.stringify({
        answer: "Synthetic seller",
        sources: [
          {
            url: "https://example.com/about",
            title: "Synthetic seller",
            quote: "Synthetic seller",
          },
        ],
      }),
      expected: { researched: true, answer: "Synthetic seller" },
    },
  ])(
    "resumes $tool in a cold Durable Object under its own generation",
    async ({ tool, args, answer, expected }) => {
      const runId = crypto.randomUUID();
      const identityName = importRunAgentIdentity(runId, "mail_import");
      const stub = env.PURCHASE_IMPORT_RUN.getByName(identityName);
      await runInDurableObject(stub, async (instance, state) => {
        stubAlarmServices(instance);
        const respond = (item: object) => {
          const response = {
            id: `resp_${crypto.randomUUID()}`,
            object: "response",
            status: "completed",
            output: [item],
            usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
          };
          return new Response(
            [
              { type: "response.created", response: { id: response.id } },
              { type: "response.output_item.added", output_index: 0, item },
              { type: "response.output_item.done", output_index: 0, item },
              { type: "response.completed", response },
            ]
              .map((event) => `data: ${JSON.stringify(event)}\n\n`)
              .join(""),
            { headers: { "content-type": "text/event-stream" } },
          );
        };
        const message = (text: string) =>
          respond({
            type: "message",
            id: `msg_${crypto.randomUUID()}`,
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text, annotations: [] }],
          });
        const asked = Promise.withResolvers<void>();
        const toolOutput = Promise.withResolvers<string>();
        const questionGenerations: string[] = [];
        const open = async (question: () => Promise<Response>) => {
          let generation = "";
          const agent = new PurchaseImportRunAgent(
            state,
            fromPartial<PurchaseAgentEnvironment>({
              modelTurn: async (
                input: { generation: string },
                send: () => Promise<Response>,
              ) => {
                generation = input.generation;
                return send();
              },
              gateway: () => ({
                id: "cubby",
                environment: "development",
                send: async () => {
                  throw new Error("testModel handles requests");
                },
              }),
              fixedModel: "openai-responses",
              testModel: {
                fetch: async (request: Request) => {
                  const body = await request.text();
                  const output = body.match(
                    /"type":"function_call_output".*?"output":("(?:[^"\\]|\\.)*")/u,
                  )?.[1];
                  if (output) {
                    toolOutput.resolve(z.string().parse(JSON.parse(output)));
                    return message("Done");
                  }
                  if (!body.includes("Synthetic wake")) {
                    questionGenerations.push(generation);
                    return question();
                  }
                  return respond({
                    type: "function_call",
                    id: "fc_synthetic",
                    call_id: "call_synthetic",
                    name: tool,
                    arguments: JSON.stringify(args),
                    status: "completed",
                  });
                },
              },
              mcpTools: async () => [],
              services: {
                authorize: async () => {},
                admitInference: async () => {},
                recordAgentUsage: async () => {},
                reconcileSettledRun: async () => ({
                  reconciled: true,
                  status: "completed",
                }),
                claimNextWork: async () => ({ kind: "none" }),
                loadScope: async () => ({
                  purpose: "mail_import",
                  agentId: "synthetic-agent",
                  generation: GENERATION,
                }),
                updateAgentProgress: async () => ({ recorded: true }),
              },
              settlementPollMs: 60_000,
            }),
          );
          Object.defineProperty(agent, "name", { value: identityName });
          await agent.__unsafe_ensureInitialized();
          return agent;
        };
        const evicted = await open(() => {
          asked.resolve();
          return new Promise<Response>(() => {});
        });
        await evicted.dispatch({
          identity: { runId, purpose: "mail_import" },
          operationId: "op-cold-question",
          generation: GENERATION,
          signal: {
            type: "purchase-import.member_reply",
            body: "Synthetic wake",
            attributes: { eventId: "evt-cold-question" },
          },
        });
        // An eviction runs no teardown: the first instance just stops here.
        await asked.promise;
        const resumed = await open(async () => message(answer));
        await resumed.harness.pi();
        expect(JSON.parse(await toolOutput.promise)).toMatchObject(expected);
        expect(questionGenerations).toEqual([GENERATION, GENERATION]);
        await resumed.abortForRetirement();
        await resumed.harness.dispose();
        state.storage.sql.exec("DELETE FROM cf_agents_jobs");
        await state.storage.deleteAlarm();
      });
    },
  );

  it("moves a photo Run past its claim when each request's answer is stored", async ({
    signal,
  }) => {
    const runId = crypto.randomUUID();
    const identityName = importRunAgentIdentity(runId, "photo_inventory");
    const stub = env.PURCHASE_IMPORT_RUN.getByName(identityName);
    await runInDurableObject(stub, async (instance, state) => {
      stubAlarmServices(instance);
      const respond = (item: object) => {
        const response = {
          id: `resp_${crypto.randomUUID()}`,
          object: "response",
          status: "completed",
          output: [item],
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        };
        return [
          { type: "response.created", response: { id: response.id } },
          { type: "response.output_item.added", output_index: 0, item },
          { type: "response.output_item.done", output_index: 0, item },
          { type: "response.completed", response },
        ]
          .map((event) => `data: ${JSON.stringify(event)}\n\n`)
          .join("");
      };
      const stored = new Map<string, string>();
      let turns = 0;
      const sent: string[] = [];
      const agent = new PurchaseImportRunAgent(
        state,
        fromPartial<PurchaseAgentEnvironment>({
          // The Ask keeps one Answer per request, as `runAgentTurn` does.
          modelTurn: async (
            input: { request: unknown },
            send: () => Promise<Response>,
          ) => {
            turns += 1;
            if (turns > 5) throw new Error("The photo Run repeated its turns");
            const key = JSON.stringify(input.request);
            const answer = stored.get(key) ?? (await (await send()).text());
            stored.set(key, answer);
            return new Response(answer, {
              headers: { "content-type": "text/event-stream" },
            });
          },
          gateway: () => ({
            id: "cubby",
            environment: "development",
            send: async () => {
              throw new Error("testModel handles requests");
            },
          }),
          fixedModel: "openai-responses",
          testModel: {
            fetch: async (request: Request) => {
              const body = await request.text();
              sent.push(body);
              return new Response(
                respond(
                  body.includes('"function_call_output"')
                    ? {
                        type: "message",
                        id: "msg_synthetic",
                        role: "assistant",
                        status: "completed",
                        content: [
                          {
                            type: "output_text",
                            text: "Done",
                            annotations: [],
                          },
                        ],
                      }
                    : {
                        type: "function_call",
                        id: "fc_synthetic",
                        call_id: "call_synthetic",
                        name: "claim_next_import_work",
                        arguments: "{}",
                        status: "completed",
                      },
                ),
                { headers: { "content-type": "text/event-stream" } },
              );
            },
          },
          mcpTools: async () => [],
          services: {
            authorize: async () => {},
            admitInference: async () => {},
            recordAgentUsage: async () => {},
            reconcileSettledRun: async () => ({
              reconciled: true,
              status: "completed",
            }),
            claimNextWork: async () => ({ kind: "photo_inventory" }),
            updateAgentProgress: async () => ({ recorded: true }),
          },
          settlementPollMs: 60_000,
        }),
      );
      Object.defineProperty(agent, "name", { value: identityName });
      await agent.__unsafe_ensureInitialized();
      await agent.dispatch({
        identity: { runId, purpose: "photo_inventory" },
        operationId: "op-photo-claim",
        generation: GENERATION,
        signal: {
          type: "photo-inventory.start_or_resume",
          body: "Synthetic photo start",
          attributes: { eventId: "evt-photo-claim" },
        },
      });
      await agent.waitUntilParked(signal);
      await agent.abortForRetirement();
      await agent.harness.dispose();
      state.storage.sql.exec("DELETE FROM cf_agents_jobs");
      await state.storage.deleteAlarm();
      expect(turns).toBe(2);
      expect(sent).toHaveLength(2);
      expect(sent[1]).toContain("photo_inventory");
    });
  });

  type PhotoCall = { name: string; arguments?: object };
  const PHOTO_CLAIM: PhotoCall = { name: "claim_next_import_work" };

  /** A synthetic photo Run whose model makes `callsFor(turn)` in one round. */
  async function runPhotoRounds(
    signal: AbortSignal,
    callsFor: (turn: number) => PhotoCall[],
    onClaim: (
      claims: number,
      agent: PurchaseImportRunAgent,
      abortMarked: () => boolean,
    ) => unknown = () => undefined,
  ) {
    const runId = crypto.randomUUID();
    const identityName = importRunAgentIdentity(runId, "photo_inventory");
    const stub = env.PURCHASE_IMPORT_RUN.getByName(identityName);
    let sent = 0;
    let claims = 0;
    const stops: Parameters<RunServices["stopForReview"]>[0][] = [];
    const mcp = createMcpHandler(() => {
      const server = new McpServer({ name: "synthetic", version: "1" });
      server.registerTool("run", { inputSchema: z.looseObject({}) }, () => ({
        content: [
          { type: "text", text: JSON.stringify({ savedGroupKeys: ["a"] }) },
        ],
      }));
      return server;
    });
    await runInDurableObject(stub, async (instance, state) => {
      stubAlarmServices(instance);
      const agent: PurchaseImportRunAgent = new PurchaseImportRunAgent(
        state,
        fromPartial<PurchaseAgentEnvironment>({
          modelTurn: async (_input: unknown, send: () => Promise<Response>) =>
            send(),
          gateway: () => ({
            id: "cubby",
            environment: "development",
            send: async () => {
              throw new Error("testModel handles requests");
            },
          }),
          fixedModel: "openai-responses",
          testModel: {
            // Each answer is new, so no stored Answer hides the repetition.
            fetch: async () => {
              sent += 1;
              if (sent > MAX_PHOTO_CALLS_WITHOUT_PROGRESS + 5)
                throw new Error("The photo Run kept sending paid turns");
              const items = callsFor(sent).map((call, index) => ({
                type: "function_call",
                id: `fc_${sent}_${index}`,
                call_id: `call_${sent}_${index}`,
                name: call.name,
                arguments: JSON.stringify(call.arguments ?? {}),
                status: "completed",
              }));
              const response = {
                id: `resp_${sent}`,
                object: "response",
                status: "completed",
                output: items.length
                  ? items
                  : [
                      {
                        type: "message",
                        id: `msg_${sent}`,
                        role: "assistant",
                        status: "completed",
                        content: [
                          {
                            type: "output_text",
                            text: "Done",
                            annotations: [],
                          },
                        ],
                      },
                    ],
                usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
              };
              return new Response(
                [
                  { type: "response.created", response: { id: response.id } },
                  ...response.output.flatMap((item, output_index) => [
                    { type: "response.output_item.added", output_index, item },
                    { type: "response.output_item.done", output_index, item },
                  ]),
                  { type: "response.completed", response },
                ]
                  .map((event) => `data: ${JSON.stringify(event)}\n\n`)
                  .join(""),
                { headers: { "content-type": "text/event-stream" } },
              );
            },
          },
          mcpTools: async () => [
            {
              name: "run",
              description: "Synthetic photo grouping writer",
              inputSchema: { type: "object" },
            },
          ],
          services: {
            authorize: async () => {},
            admitInference: async () => {},
            recordAgentUsage: async () => {},
            reconcileSettledRun: async () => ({
              reconciled: true,
              status: "needs_review",
            }),
            mcpFetch: (request: Request) => mcp.fetch(request),
            loadScope: async () => ({ purpose: "photo_inventory" }),
            claimNextWork: async () => {
              claims += 1;
              await onClaim(
                claims,
                agent,
                () =>
                  state.storage.sql
                    .exec("SELECT id FROM pi_tasks WHERE abort_requested = 1")
                    .toArray().length > 0,
              );
              return { kind: "photo_inventory" };
            },
            stopForReview: async (
              input: Parameters<RunServices["stopForReview"]>[0],
            ) => {
              stops.push(input);
              return { stopped: true };
            },
            updateAgentProgress: async () => ({ recorded: true }),
          },
          settlementPollMs: 60_000,
        }),
      );
      Object.defineProperty(agent, "name", { value: identityName });
      await agent.__unsafe_ensureInitialized();
      await agent.dispatch({
        identity: { runId, purpose: "photo_inventory" },
        operationId: "op-photo-rounds",
        generation: GENERATION,
        signal: {
          type: "photo-inventory.start_or_resume",
          body: "Synthetic photo start",
          attributes: { eventId: "evt-photo-rounds" },
        },
      });
      await agent.waitUntilParked(signal);
      await agent.abortForRetirement();
      await agent.harness.dispose();
      state.storage.sql.exec("DELETE FROM cf_agents_jobs");
      await state.storage.deleteAlarm();
    });
    return { sent, claims, stops };
  }

  it.for([
    {
      round: "one call",
      before: MAX_PHOTO_CALLS_WITHOUT_PROGRESS - 1,
      last: 1,
    },
    // Only the second call reaches the limit.
    {
      round: "parallel calls that reach it",
      before: MAX_PHOTO_CALLS_WITHOUT_PROGRESS - 2,
      last: 2,
    },
    // Both calls are at or past the limit.
    {
      round: "parallel calls that pass it",
      before: MAX_PHOTO_CALLS_WITHOUT_PROGRESS - 1,
      last: 2,
    },
  ])(
    "stops a photo Run for review once at the no-progress limit: $round",
    async ({ before, last }, { signal }) => {
      const { sent, claims, stops } = await runPhotoRounds(signal, (turn) =>
        Array.from({ length: turn > before ? last : 1 }, () => PHOTO_CLAIM),
      );
      expect(claims).toBe(before + last);
      expect(sent).toBe(before + 1);
      expect(stops).toEqual([
        expect.objectContaining({
          operationId: `photo-progress:${GENERATION}`,
          reason: "other",
        }),
      ]);
    },
  );

  it("does not stop a photo Run for review when its round is aborted", async ({
    signal,
  }) => {
    const { sent, stops } = await runPhotoRounds(
      signal,
      () => [PHOTO_CLAIM],
      async (claims, agent, abortMarked) => {
        if (claims < MAX_PHOTO_CALLS_WITHOUT_PROGRESS) return;
        // The abort waits for this call, which returns once it is marked.
        void agent.abortForRetirement();
        await vi.waitFor(() => expect(abortMarked()).toBe(true));
      },
    );
    expect(sent).toBe(MAX_PHOTO_CALLS_WITHOUT_PROGRESS);
    expect(stops).toEqual([]);
  });

  it("restarts the photo count when any call of a round saves groups", async ({
    signal,
  }) => {
    const save: PhotoCall = {
      name: "mcp__cubby__run",
      arguments: { action: "propose_groups" },
    };
    const { sent, stops } = await runPhotoRounds(signal, (turn) => {
      if (turn < MAX_PHOTO_CALLS_WITHOUT_PROGRESS) return [PHOTO_CLAIM];
      if (turn === MAX_PHOTO_CALLS_WITHOUT_PROGRESS)
        return [PHOTO_CLAIM, save, PHOTO_CLAIM];
      return turn === MAX_PHOTO_CALLS_WITHOUT_PROGRESS + 1 ? [PHOTO_CLAIM] : [];
    });
    expect(sent).toBe(MAX_PHOTO_CALLS_WITHOUT_PROGRESS + 2);
    expect(stops).toEqual([]);
  });

  it("does not stop a photo Run again beside the agent's own stop", async ({
    signal,
  }) => {
    const { sent, stops } = await runPhotoRounds(signal, (turn) =>
      turn < MAX_PHOTO_CALLS_WITHOUT_PROGRESS
        ? [PHOTO_CLAIM]
        : [
            {
              name: "stop_import_run_for_review",
              arguments: {
                operationId: "synthetic-stop",
                reason: "unreadable_evidence",
              },
            },
            PHOTO_CLAIM,
          ],
    );
    expect(sent).toBe(MAX_PHOTO_CALLS_WITHOUT_PROGRESS);
    expect(stops.map(({ operationId }) => operationId)).toEqual([
      "synthetic-stop",
    ]);
  });

  it("keeps local refusals out of agent usage and never marks recovered refusals or 401 quota prose funding-paused", async ({
    signal,
  }) => {
    const runScenario = async (terminalPaidResponse: () => Response) => {
      const runId = crypto.randomUUID();
      const identityName = importRunAgentIdentity(runId, "photo_inventory");
      const stub = env.PURCHASE_IMPORT_RUN.getByName(identityName);
      return runInDurableObject(stub, async (instance, state) => {
        // Pi's wake job fires this host's real alarm while the turn runs.
        stubAlarmServices(instance);
        const usageEvents: Array<{
          provider: string;
          model: string;
          status: string;
        }> = [];
        const agent = new PurchaseImportRunAgent(
          state,
          fromPartial<PurchaseAgentEnvironment>({
            modelTurn: async (_input: unknown, send: () => Promise<Response>) =>
              send(),
            gateway: () => ({
              id: "cubby",
              environment: "development",
              send: async () => {
                throw new Error("testModel handles requests");
              },
            }),
            testModel: {
              fetch: async (request: Request) => {
                const funding = request.headers.get(
                  "x-cubby-inference-funding",
                );
                if (funding === "openai_credit")
                  return creditRefusedResponse(
                    {
                      until: Date.parse("2099-01-01T00:00:00Z"),
                      reason: "local openai hold",
                    },
                    "openai_credit",
                  );
                if (funding === "subscriber_credit")
                  return Response.json(
                    { error: { message: "Your credit balance is too low" } },
                    { status: 400 },
                  );
                if (funding === "subscription")
                  return Response.json(
                    {
                      error: {
                        type: "cubby_subscription_unavailable",
                        code: "subscription_unavailable",
                      },
                    },
                    { status: 429 },
                  );
                if (funding === "google_credit")
                  return Response.json(
                    {
                      error: {
                        message: "Your prepayment credits are depleted.",
                      },
                    },
                    { status: 402 },
                  );
                return terminalPaidResponse();
              },
            },
            mcpTools: async () => [],
            services: {
              authorize: async () => {},
              admitInference: async () => {},
              recordAgentUsage: async (event: {
                provider: string;
                model: string;
                status: string;
              }) => {
                usageEvents.push({
                  provider: event.provider,
                  model: event.model,
                  status: event.status,
                });
              },
              reconcileSettledRun: async () => ({
                reconciled: true,
                status: "paused_review",
              }),
              updateAgentProgress: async () => ({ recorded: true }),
            },
            settlementPollMs: 60_000,
          }),
        );
        Object.defineProperty(agent, "name", { value: identityName });
        await agent.__unsafe_ensureInitialized();
        await agent.dispatch({
          identity: { runId, purpose: "photo_inventory" },
          operationId: "op-funding-check",
          generation: "gen-funding-check",
          signal: {
            type: "photo-inventory.start_or_resume",
            body: "Start photo inventory",
            attributes: { eventId: "evt-funding-check" },
          },
        });
        const parked = await agent.waitUntilParked(signal);
        const fundingUnavailable =
          state.storage.sql
            .exec<{ value: string }>(
              "SELECT value FROM cubby_state WHERE key = 'funding_unavailable'",
            )
            .toArray()[0]?.value ?? "";
        await agent.abortForRetirement();
        await agent.harness.dispose();
        state.storage.sql.exec("DELETE FROM cf_agents_jobs");
        await state.storage.deleteAlarm();
        expect(parked).toMatchObject({ active: false });
        return { usageEvents, fundingUnavailable };
      });
    };

    const nonFunding401 = await runScenario(() =>
      Response.json(
        {
          error: {
            code: "credit_balance_exhausted",
            message: "You have no credits remaining.",
          },
        },
        { status: 401 },
      ),
    );
    // Local openai_credit and local subscription_unavailable recorded no usage;
    // remote subscriber_credit, google_credit, and paid 401 recorded 3 failed rows.
    // Note: pi-durable retry settings only retry retryable errors; 401 stops after 1 round.
    expect(nonFunding401.usageEvents).toEqual([
      {
        provider: "anthropic",
        model: CHAT_PROVIDERS.anthropic.models.standard,
        status: "failed",
      },
      {
        provider: "google-ai-studio",
        model: CHAT_PROVIDERS["google-ai-studio"].models.quality,
        status: "failed",
      },
      { provider: "openai", model: QUALITY_MODEL, status: "failed" },
    ]);
    expect(nonFunding401.fundingUnavailable).toBe("");

    const paid403BalanceEmpty = await runScenario(() =>
      Response.json(
        {
          code: "invalid_prompt",
          message:
            "Insufficient balance; add money to your gateway or use BYOK",
        },
        { status: 403 },
      ),
    );
    expect(paid403BalanceEmpty.usageEvents).toEqual([
      {
        provider: "anthropic",
        model: CHAT_PROVIDERS.anthropic.models.standard,
        status: "failed",
      },
      {
        provider: "google-ai-studio",
        model: CHAT_PROVIDERS["google-ai-studio"].models.quality,
        status: "failed",
      },
      { provider: "openai", model: QUALITY_MODEL, status: "failed" },
    ]);
    expect(paid403BalanceEmpty.fundingUnavailable).toBe("op-funding-check");
  });

  it("requests a page checkpoint at 16 remote service calls and clears idle ephemeral memory", async () => {
    const runId = crypto.randomUUID();
    const stub = env.PURCHASE_IMPORT_RUN.getByName(
      importRunAgentIdentity(runId, "purchase_repair"),
    );
    await runInDurableObject(stub, async (instance, state) => {
      const host = instance as unknown as {
        agent?: Promise<PurchaseImportRunAgent>;
        agentServices?: Promise<unknown>;
        settledRepairSignals: () => Promise<unknown[]>;
        sendsOut: () => boolean;
        turns: { checkpointRequested: boolean };
      };
      host.settledRepairSignals = async () => [];
      const releaseIdleMemory = vi.fn();
      const fakeAgent = fromPartial<PurchaseImportRunAgent>({
        __unsafe_ensureInitialized: async () => {},
        alarm: async () => {},
        waitUntilParked: async () => {
          for (let i = 0; i < 15; i += 1) expect(host.sendsOut()).toBe(true);
          expect(host.turns.checkpointRequested).toBe(false);
          // The 16th remote call still runs remotely and requests a clean checkpoint
          // before the next model turn so the page does not spill into local executor loads.
          expect(host.sendsOut()).toBe(true);
          expect(host.turns.checkpointRequested).toBe(true);
          return { active: false };
        },
        settleIdleRun: async () => {},
        flushTracing: async () => {},
        releaseIdleMemory,
      });
      host.agent = Promise.resolve(fakeAgent);
      host.agentServices = Promise.resolve(
        fromPartial({
          checkCoordinatorAndFenceDispatch: async () => ({ retired: false }),
          fenceDispatch: async () => {},
          runServicesFor: () =>
            fromPartial({
              coordinatorRetired: async () => false,
              settledRepairSignals: async () => [],
            }),
        }),
      );
      const outcome = await instance.work({
        mode: "run_actor",
        token: "claim-checkpoint",
        generation: "gen-checkpoint",
        sendBefore: Date.now() + 60_000,
      });
      expect(outcome).toEqual({ state: "idle" });
      expect(releaseIdleMemory).toHaveBeenCalledTimes(1);
      await state.storage.deleteAlarm();
    });
  });
});
