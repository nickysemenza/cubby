import { agentConversationSchema } from "@cubby/schemas/agent-conversation";
import { importRunAgentIdentity } from "@cubby/schemas/import-run-agent";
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
import { fromPartial } from "@total-typescript/shoehorn";
import { openPiSessionStore } from "agents/harness/pi";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { BrowserInvestigationDoc } from "~/domains/purchase-agent/server/service/browser-tools";
import { RunSettlement } from "~/domains/purchase-agent/server/service/run-settlement";
import { recordWorkerTrace } from "~/domains/purchase-agent/server/service/run-tracing";

import {
  readStoredAgentConversation,
  readStoredBrowserProgress,
} from "../service/agent-transcript";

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
      await state.storage.put(entries);
      // An alarm that is not deferred goes on to the Run's database.
      const settled = await instance.alarm().then(
        () => "resolved" as const,
        () => "reached the database" as const,
      );
      const alarm = await state.storage.getAlarm();
      await state.storage.deleteAlarm();
      return { settled, alarm };
    });
  };

  it("parks a cold automatic alarm before opening the database", async () => {
    expect(await alarmAfter({ cubby_work_class: "routine" })).toEqual({
      settled: "resolved",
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
    const outcome = await alarmAfter(entries);
    expect(outcome.alarm).toBeNull();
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

it("releases a finished page when the queue caller never returns", async () => {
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
    page.resolve({ state: "idle" });
    await first;
    expect((await acquire("next")).acquired).toBe(true);
    // A late queue cleanup must leave the successor's lease intact.
    expect(await gate.releaseSlot("coordinator", runId, "first")).toBe(false);
    expect((await acquire("third")).acquired).toBe(false);
    await gate.releaseSlot("coordinator", runId, "next");
  });
});
