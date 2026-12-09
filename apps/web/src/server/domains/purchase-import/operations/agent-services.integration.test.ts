import { cubbyPiProviders, piTokenUsage } from "@cubby/shared/ai/pi-providers";
import { createModels } from "@earendil-works/pi-ai";
import { fromPartial } from "@total-typescript/shoehorn";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { setCfEnv } from "~/server/cf-env";
import { withDatabaseOperationMetrics } from "~/server/db/db-observability";
import { getDb } from "~/server/db/helpers/core";
import { run, aiUsage } from "~/server/db/schema";

import { authorizePurchaseAgent } from "../repo/purchase-agent-workerd.fixtures";
import { startAgentRunFixture } from "../service/import-run.fixtures";
import {
  checkCoordinatorAndFenceDispatch,
  fenceDispatchOnDb,
  runServicesFor,
} from "./agent-services";

// Integration files share a worker's module graph, and the pricing client
// caches its first catalog (or a failed fetch, as null) per instance. Load a
// fresh instance and price against a pinned catalog, never the network; later
// files in the worker must not inherit that pinned catalog either.
vi.hoisted(() => vi.resetModules());
afterAll(() => vi.resetModules());
beforeEach(() => {
  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) =>
    String(input).includes("models.dev")
      ? Response.json({
          openai: {
            models: { "gpt-6.1-sol": { cost: { input: 2, output: 10 } } },
          },
        })
      : realFetch(input, init),
  );
});

// A Run without an agent must not acquire agent MCP/legacy mutation authority
// through the host adapter, even if a caller bypasses the tool registry.
describe("non-agent host service authority", () => {
  const ctx = withTestDb();
  const pendingWaitUntil: Promise<unknown>[] = [];
  const testExecutionCtx = {
    waitUntil: (promise: Promise<unknown>) => {
      pendingWaitUntil.push(promise);
    },
  };
  afterEach(async () => {
    if (pendingWaitUntil.length > 0) {
      await Promise.allSettled(pendingWaitUntil.splice(0));
    }
    setCfEnv(undefined);
    vi.unstubAllGlobals();
  });
  async function services() {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic import member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const owned = await insertWithShortcode(ctx.db, "run", {
      // An agent identity on a non-agent purpose must still be refused.
      agentSessionId: "synthetic-legacy-agent",
      purpose: "file_import",
      trigger: "manual",
      status: "running",
      ledgerPartyId: party.id,
      actorUserId: ctx.actor.userId,
      actorName: party.name,
      actorEmail: "member@example.test",
      actorLedgerPartyShortcode: party.shortcode,
      actorLedgerPartyName: party.name,
      actorLedgerPartyKind: party.kind,
    });
    const env = fromPartial<Env>({
      HYPERDRIVE: fromPartial({ connectionString: ctx.databaseUrl }),
    });
    return {
      party,
      env,
      owned,
      host: runServicesFor(env, testExecutionCtx, owned.id),
    };
  }
  it("rejects broad MCP on a non-agent Run before delegation or endpoint dispatch", async () => {
    const { host } = await services();
    await expect(
      host.mcpFetch(
        new Request("https://cubby.internal/api/mcp", {
          method: "POST",
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        }),
        "synthetic-model",
      ),
    ).rejects.toThrow(/photo.inventory/i);
  }, 60_000);
  it("rejects legacy photo review on a non-agent Run without stopping its work", async () => {
    const { owned, host } = await services();
    await expect(
      host.stopForReview({
        operationId: "synthetic-review",
        reason: "other",
        detail: "A legacy caller cannot stop a member import.",
      }),
    ).rejects.toThrow(/photo.inventory/i);
    const [current] = await getDb(ctx.db)
      .select({ status: run.status, endedAt: run.endedAt })
      .from(run)
      .where(eq(run.id, owned.id));
    expect(current).toEqual({ status: "running", endedAt: null });
  }, 60_000);
  // The RPC input parser must retain the SDK comparison snapshot before plan normalization.
  it("keeps a plan turn's SDK comparison price and snapshot through host ingestion", async () => {
    const { party, env } = await services();
    const owned = await startAgentRunFixture(ctx.db, {
      ledgerPartyId: party.id,
    });
    const models = createModels();
    for (const provider of cubbyPiProviders(
      (_provider, markUnbilled) => async () => {
        markUnbilled?.();
        return new Response(
          `data: ${JSON.stringify({ type: "response.completed", response: { id: "synthetic-response", status: "completed", output: [], usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 } } })}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    ))
      models.setProvider(provider);
    const model = models.getModel("openai", "gpt-6.1-sol");
    if (!model) throw new Error("The fixture model must be declared");
    const message = await models.complete(model, { messages: [] });
    const accounting = piTokenUsage(message);
    expect(accounting.standardCost).toBeGreaterThan(0);
    expect(accounting.chargedCost).toBe(0);
    await runServicesFor(env, testExecutionCtx, owned.id).recordAgentUsage({
      ...accounting,
      eventId: "synthetic-response",
      provider: "openai",
      model: model.id,
      feature: "purchase_import_agent",
      operation: "agent.generation",
      attempt: 1,
      durationMs: 1,
      status: "succeeded",
      transport: "chatgpt",
    });
    await Promise.all(pendingWaitUntil.splice(0));
    const [recorded] = await getDb(ctx.db)
      .select()
      .from(aiUsage)
      .where(eq(aiUsage.runId, owned.id));
    expect(recorded).toMatchObject({
      standardCost: accounting.standardCost,
      chargedCost: 0,
      costEvidence: {
        standard: accounting.costEvidence?.standard,
        charged: accounting.costEvidence?.charged,
        billingReason: "plan",
      },
    });
  }, 60_000);

  it("records coordinator progress for a Mail import agent Run", async () => {
    const { party, env } = await services();
    const owned = await startAgentRunFixture(ctx.db, {
      ledgerPartyId: party.id,
    });
    const host = runServicesFor(env, testExecutionCtx, owned.id);
    const eventId = crypto.randomUUID();
    expect(
      await host.updateAgentProgress({
        eventId,
        generation: owned.dispatchEventId!,
        sequence: 1,
        phase: "preparing",
        detail: "Coordinator started Mail import.",
      }),
    ).toEqual({ recorded: true });
    const [row] = await getDb(ctx.db)
      .select({ history: run.progressHistory })
      .from(run)
      .where(eq(run.id, owned.id));
    expect(row?.history).toMatchObject([
      {
        eventId,
        generation: owned.dispatchEventId!,
        sequence: 1,
        phase: "preparing",
        detail: "Coordinator started Mail import.",
      },
    ]);
  }, 60_000);

  it("routes coordinator RPCs through HYPERDRIVE_BACKGROUND with minimal queries and preserved fences", async () => {
    const { party } = await services();
    const owned = await startAgentRunFixture(ctx.db, {
      ledgerPartyId: party.id,
    });
    const { syntheticRetainedMail } =
      await import("../service/gmail/retained-mail.fixtures");
    const mailboxId = crypto.randomUUID();
    const messageId = "synthetic-msg-1";
    const retained = await syntheticRetainedMail(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId,
      messageId,
      threadId: "synthetic-thread-1",
      sender: "sender@example.test",
      subject: "Synthetic order",
      receivedAt: new Date(),
      rawChecksum: "0".repeat(64),
    });
    await getDb(ctx.db)
      .update(run)
      .set({
        input: {
          kind: "mail_research",
          sources: [{ orderMailId: retained.id, checksum: "0".repeat(64) }],
        },
      })
      .where(eq(run.id, owned.id));
    await authorizePurchaseAgent(ctx.db, ctx.actor.userId);
    await getDb(ctx.db)
      .update(run)
      .set({ commitSeq: 0 })
      .where(eq(run.id, owned.id));
    // Route explicitly through HYPERDRIVE_BACKGROUND; HYPERDRIVE points nowhere.
    const telemetryEvents: unknown[] = [];
    const pendingBackground: Promise<unknown>[] = [];
    try {
      const bgEnv = fromPartial<Env>({
        HYPERDRIVE: fromPartial({
          connectionString: "postgres://synthetic:synthetic@127.0.0.1:1/unused",
        }),
        HYPERDRIVE_BACKGROUND: fromPartial({
          connectionString: ctx.databaseUrl,
        }),
        TELEMETRY_QUEUE: fromPartial({
          send: async (event: unknown) => {
            telemetryEvents.push(event);
          },
        }),
      });
      let activeGeneration: string | undefined = owned.dispatchEventId!;
      const host = runServicesFor(
        bgEnv,
        {
          waitUntil: (promise) => {
            pendingBackground.push(promise);
          },
        },
        owned.id,
        {
          fence: (db) => {
            if (!activeGeneration)
              throw new Error("Coordinator has no Run claim");
            return fenceDispatchOnDb(
              db,
              owned.id,
              activeGeneration,
              activeGeneration,
            );
          },
          claimToken: () => activeGeneration,
        },
      );

      // 1. In-process mcpFetch verifies Run + grant + party + Pass in 2 SQL queries (down from 8 + 2 pools).
      const { runMcpClient } =
        await import("~/server/domains/purchase-agent/service/cubby-mcp");
      const callMcp = runMcpClient(
        () => host,
        () => "synthetic-model",
      );
      // Warm up the MCP client connection; measure one steady-state tools/call round-trip.
      const firstCall = await callMcp("entity_read", {
        action: "resolve",
        input: {
          entity: "product",
          names: ["Synthetic nonexistent material"],
        },
        _runExecution: {
          runId: owned.id,
          operationId: "synthetic-mcp-warmup",
          generation: owned.dispatchEventId!,
        },
      });
      expect(firstCall.isError ?? false).toBe(false);
      const mcpResult = await withDatabaseOperationMetrics(async (metrics) => {
        const result = await callMcp("purchase_import", {
          action: "describe",
          input: { actions: ["review_import_evidence"] },
        });
        return {
          isError: result.isError ?? false,
          queries: metrics.queryCount,
        };
      });
      expect(mcpResult).toEqual({ isError: false, queries: 2 });

      // 2. claimNextWork runs loadRunScope once (not twice) alongside the folded fence.
      const runControl = await import("~/server/domains/run/repo/run-control");
      const loadScopeSpy = vi.spyOn(runControl, "loadRunScope");
      try {
        await host.claimNextWork({ operationId: "synthetic-claim-1" });
        expect(loadScopeSpy).toHaveBeenCalledTimes(1);
      } finally {
        loadScopeSpy.mockRestore();
      }

      // 3. recordAgentUsage skips Pass fence DB queries and caches (mailboxId, messageId) -> emailId.
      const usageInput = (eventId: string) => ({
        eventId,
        provider: "openai" as const,
        model: "gpt-6.1-sol",
        feature: "purchase_import_agent" as const,
        operation: "agent.generation",
        attempt: 1,
        durationMs: 1,
        status: "succeeded" as const,
        transport: "chatgpt" as const,
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        standardCost: 0,
        chargedCost: 0,
        source: { mailboxId, messageId },
      });
      const firstUsageQueries = await withDatabaseOperationMetrics(
        async (metrics) => {
          await host.recordAgentUsage(usageInput("synthetic-usage-1"));
          return metrics.queryCount;
        },
      );
      const secondUsageQueries = await withDatabaseOperationMetrics(
        async (metrics) => {
          await host.recordAgentUsage(usageInput("synthetic-usage-2"));
          return metrics.queryCount;
        },
      );
      await Promise.all(pendingBackground);
      // 1st call: readRunEmailId only (no Pass fence); 2nd call: cached emailId (0 SQL queries).
      expect(firstUsageQueries).toBe(1);
      expect(secondUsageQueries).toBe(0);
      expect(telemetryEvents).toHaveLength(2);
      expect(telemetryEvents).toMatchObject([
        { entityKind: "email", entityId: retained.emailId },
        { entityKind: "email", entityId: retained.emailId },
      ]);

      // 4. updateAgentProgress folds fence into recordRunProgress's single transaction.
      const progressRes = await withDatabaseOperationMetrics(
        async (metrics) => {
          const result = await host.updateAgentProgress({
            eventId: crypto.randomUUID(),
            generation: owned.dispatchEventId!,
            sequence: 1,
            phase: "preparing",
            detail: "Synthetic progress.",
          });
          return { result, queries: metrics.queryCount };
        },
      );
      expect(progressRes.result).toEqual({ recorded: true });
      // Single transaction (BEGIN, Run FOR NO KEY UPDATE, folded Pass fence, work progress, UPDATE, ChangeLog, COMMIT).
      expect(progressRes.queries).toBeLessThanOrEqual(10);

      // 5. Lapsed Run generation still blocks updateAgentProgress and mcpFetch, and missing claimToken blocks usage.
      const { ClaimLapsedError } = await import("~/server/kernel/claim");
      const supersededToken = crypto.randomUUID();
      activeGeneration = supersededToken;
      await expect(
        host.updateAgentProgress({
          eventId: crypto.randomUUID(),
          generation: owned.dispatchEventId!,
          sequence: 2,
          phase: "working",
          detail: "Superseded progress must not commit.",
        }),
      ).rejects.toThrow(ClaimLapsedError);
      await expect(
        host.mcpFetch(
          new Request("https://cubby.internal/api/mcp", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 2,
              method: "tools/list",
            }),
          }),
          "synthetic-model",
        ),
      ).rejects.toThrow(ClaimLapsedError);
      activeGeneration = undefined;
      await expect(
        host.recordAgentUsage(usageInput("synthetic-usage-3")),
      ).rejects.toThrow(/no (?:active|Run) claim/i);

      // 6. checkCoordinatorAndFenceDispatch coalesces retirement + fence into one scope and one query.
      const hostCtx = {
        waitUntil: (promise: Promise<unknown>) => {
          pendingBackground.push(promise);
        },
      };
      const coalesced = await withDatabaseOperationMetrics(async (metrics) => {
        const result = await checkCoordinatorAndFenceDispatch(
          bgEnv,
          hostCtx,
          owned.id,
          owned.dispatchEventId!,
          owned.dispatchEventId!,
        );
        return {
          result,
          queries: metrics.queryCount,
          acquires: metrics.acquireCount,
        };
      });
      expect(coalesced).toEqual({
        result: { retired: false },
        queries: 1,
        acquires: 1,
      });
      await expect(
        checkCoordinatorAndFenceDispatch(
          bgEnv,
          hostCtx,
          owned.id,
          supersededToken,
          supersededToken,
        ),
      ).rejects.toThrow(ClaimLapsedError);
      expect(
        await checkCoordinatorAndFenceDispatch(
          bgEnv,
          hostCtx,
          crypto.randomUUID(),
          owned.dispatchEventId!,
          owned.dispatchEventId!,
        ),
      ).toEqual({ retired: true });
      await getDb(ctx.db)
        .update(run)
        .set({ retiredAt: new Date() })
        .where(eq(run.id, owned.id));
      expect(
        await checkCoordinatorAndFenceDispatch(
          bgEnv,
          hostCtx,
          owned.id,
          owned.dispatchEventId!,
          owned.dispatchEventId!,
        ),
      ).toEqual({ retired: true });
    } finally {
      if (pendingBackground.length > 0) {
        await Promise.allSettled(pendingBackground.splice(0));
      }
    }
  }, 60_000);
});
