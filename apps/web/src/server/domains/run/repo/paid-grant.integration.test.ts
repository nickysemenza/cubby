import { runEntityId, type RunId } from "@cubby/schemas/identifiers";
import { coordinatorModelFor } from "@cubby/schemas/import-run-agent";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test-setup";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";

import { admitAgentPaidSend } from "~/server/ai/agent-spend-context";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import * as pricing from "~/server/ai/pricing";
import { getDb } from "~/server/db/helpers/core";
import { run, runControlEvent } from "~/server/db/schema";
import { approvePaidSend } from "~/server/domains/run/repo/paid-send";
import { controlRun } from "~/server/domains/run/repo/run-control";
import { sessionReceiptRun } from "~/server/domains/run/repo/session-operation";

import { ensureRun } from "./ensure-run";
import { readPaidGrant, recordPaidGrant } from "./paid-grant";

describe("fresh paid grant lineage reads", () => {
  const ctx = withTestDb();
  beforeEach(async () => {
    await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic grant member",
      kind: "member",
      userId: ctx.actor.userId,
    });
  });
  it("keeps a priced request on hold until the member confirms that offer, and spends it once", async () => {
    const actor = { ...ctx.actor, agentId: "member-session:synthetic" };
    const runId = await sessionReceiptRun(ctx.db, actor);
    const model = coordinatorModelFor("mail_import");
    const quote = vi.spyOn(pricing, "quoteAiChatRequestUsd").mockResolvedValue({
      model,
      provider: "openai",
      inputTokens: 100,
      outputTokens: 10,
      maxCostUsd: 0.03,
    });
    try {
      const send = (input = "first synthetic request") =>
        admitAgentPaidSend(
          ctx.db,
          runId,
          {
            endpoint: "responses",
            headers: new Headers(),
            input: "https://synthetic.invalid",
            init: undefined,
            signal: undefined,
            query: async () => ({ model, input }),
          },
          actor,
        );
      await expect(send()).rejects.toThrow("$0.03");
      const [row] = await getDb(ctx.db)
        .select()
        .from(run)
        .where(eq(run.id, runId));
      const offer = row!.dispatchError!;
      await expect(send("second synthetic request")).rejects.toThrow("$0.03");
      await expect(send()).rejects.toThrow(offer);
      await expect(
        approvePaidSend(
          ctx.db,
          { ...actor, agentId: "pi:synthetic" },
          runId,
          offer,
        ),
      ).rejects.toThrow("member");
      await controlRun(ctx.db, ctx.actor, {
        runPublicId: row!.shortcode,
        action: "run_now_paid",
        expectedPaidOffer: offer,
      });
      await expect(send()).resolves.toBeUndefined();
      await expect(send()).rejects.toThrow("$0.03");
      await expect(
        approvePaidSend(ctx.db, ctx.actor, runId, offer),
      ).rejects.toThrow("expired");
    } finally {
      quote.mockRestore();
    }
  });
  it("refuses paid coordinator turns and shares the allowance with priced retries", async () => {
    const { authorizePurchaseAgent } =
      await import("~/server/domains/purchase-import/repo/purchase-agent-workerd.fixtures");
    const { reservePricedCohort } = await import("~/server/ai/priced-cohort");
    const { reserveAgentPaidSend } = await import("./paid-send");
    const { insertOperation } = await import("./run-operation");
    const { readAiBudget } = await import("~/server/ai/budget");
    await authorizePurchaseAgent(ctx.db, ctx.actor.userId);
    const createCohort = async (basis: string) => {
      const runId = await ensureRun(ctx.db, ctx.actor, {
        purpose: "agent_work",
        trigger: "manual",
      });
      await insertOperation(getDb(ctx.db), {
        runId,
        operationId: "cohort",
        kind: "agent_work_cohort",
        inputFingerprint: basis,
        state: "completed",
      });
      return runId;
    };
    const send = (runId: RunId, basis: string, maxCostUsd: number) =>
      reserveAgentPaidSend(
        ctx.db,
        runId,
        basis,
        {
          model: coordinatorModelFor("agent_work"),
          maxCostUsd,
        },
        reservePricedCohort,
      );
    const small = await createCohort("synthetic-small");
    const { householdWrite } = await import("~/server/kernel/gate");
    const window = (await readAiBudget(ctx.db)).windowStart;
    const mail = await ensureRun(ctx.db, ctx.actor, {
      purpose: "mail_import",
      trigger: "manual",
    });
    const history = await ensureRun(ctx.db, ctx.actor, {
      purpose: "background",
      trigger: "manual",
    });
    await insertOperation(getDb(ctx.db), [
      {
        runId: mail,
        operationId: "synthetic-mail-price",
        kind: "paid_send_offer",
        inputFingerprint: "synthetic-mail",
        result: {
          approvedBy: "system",
          batch: {
            automaticWindow: window,
            maxCostPerRequestUsd: 0.01,
            requests: ["synthetic-mail"],
            remaining: ["synthetic-mail"],
          },
        },
      },
      {
        runId: history,
        operationId: "synthetic-history-price",
        kind: "paid_send_offer",
        inputFingerprint: "synthetic-history",
        result: {
          approvedBy: "system",
          selection: { automaticWindow: window, automaticMicros: 10_000 },
        },
      },
    ]);
    await expect(send(small, "first request", 0.97)).rejects.toThrow(
      "included models only",
    );
    const reserve = (basis: string, max: number) =>
      householdWrite(ctx.db, (tx) => reservePricedCohort(tx, basis, max));
    await expect(reserve("first retry", 0.97)).resolves.toBe("reserved");
    await expect(reserve("first retry", 0.97)).resolves.toBe("consumed");
    await expect(reserve("additional retry", 0.01)).resolves.toBe("approval");
    expect(
      (await readAiBudget(ctx.db, new Date(), true)).paid.spentUsd,
    ).toBeCloseTo(0.97);
  });
  it("fences Workers AI retry sends and releases only the unsent shares", async () => {
    const { gatewayFetch } = await import("~/server/ai/gateway");
    const { ask, askScope, decision } =
      await import("~/server/db/kernel-schema");
    const { householdWrite } = await import("~/server/kernel/gate");
    const { readAiBudget } = await import("~/server/ai/budget");
    const { defineAsk, defineModule } = await import("~/server/kernel/define");
    const { createKernel } = await import("~/server/kernel/kernel");
    const { runQueuedAsks } = await import("~/server/kernel/ask");
    const { resumeAutomaticAi, stopAutomaticAi } =
      await import("~/server/domains/run/repo/automatic-ai-stop");
    const daylight = vi
      .spyOn(await import("~/lib/household-date"), "quietHoursEnd")
      .mockReturnValue(null);
    const physical = vi.fn(async () => {
      await stopAutomaticAi(ctx.db, ctx.actor);
      return Response.json(
        {},
        { headers: { "cf-aig-log-id": "synthetic-priced-send" } },
      );
    });
    const peer = vi
      .spyOn(await import("~/server/cf-env"), "getTestAiGateway")
      .mockReturnValue({ fetch: physical });
    onTestFinished(() => {
      daylight.mockRestore();
      peer.mockRestore();
    });

    const kind = defineAsk({
      feature: "synthetic-priced-ask",
      producer: "model",
      promptVersion: "v1",
      input: z.string(),
      output: z.string(),
      retryMaximumUsd: async () => 0.3,
      produce: async (input) => {
        const send = gatewayFetch("workers-ai", {
          metadata: { feature: "synthetic", operation: "retry" },
        });
        for (let attempt = 0; attempt < 2; attempt++)
          await send("https://gateway.invalid/run/typesafe/jev", {
            method: "POST",
            body: JSON.stringify({ input }),
          });
        return { output: input };
      },
    });
    const kernel = createKernel([
      defineModule({ name: "synthetic-retry", asks: [kind] }),
    ]);
    const { authorizeCohortRetry } = await import("~/server/ai/priced-cohort");
    const runId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "agent_work",
      trigger: "manual",
    });
    const seed = async (hash: string, availableAt: Date) => {
      const [row] = await getDb(ctx.db)
        .insert(ask)
        .values({
          inputHash: hash,
          feature: kind.feature,
          producer: kind.producer,
          promptVersion: kind.promptVersion,
          input: { input: hash, promptVersion: "v1" },
          availableAt,
        })
        .returning({ id: ask.id });
      if (!row) throw new Error("Missing synthetic Ask");
      await getDb(ctx.db).insert(askScope).values({
        askId: row.id,
        scopeKind: "run",
        scopeKey: runId,
        runId,
      });
      return { id: row.id, hash };
    };
    const first = await seed(
      "synthetic-first-share",
      new Date(Date.now() - 1000),
    );
    const remaining = await seed(
      "synthetic-second-share",
      new Date(Date.now() + 300_000),
    );
    await expect(
      householdWrite(ctx.db, (tx) =>
        authorizeCohortRetry(
          tx,
          {
            owner: runId,
            fundingBasis: "synthetic-cohort",
            memberBasis: "synthetic-roster",
            maximumUsd: 0.75,
            shares: [
              { hash: first.hash, micros: 300_000 },
              { hash: remaining.hash, micros: 450_000 },
            ],
          },
          false,
        ),
      ),
    ).resolves.toBe(true);
    const budget = () => readAiBudget(ctx.db, new Date(), true);
    expect((await budget()).paid.spentUsd).toBeCloseTo(0.75);
    await runQueuedAsks(ctx.db, kernel.registry, 1);
    expect(physical).toHaveBeenCalledTimes(1);
    expect(
      await getDb(ctx.db)
        .select()
        .from(decision)
        .where(eq(decision.slot, "pricedRetrySent")),
    ).toHaveLength(1);
    await resumeAutomaticAi(ctx.db);
    // Re-deliver the reserved input without an Answer after the first send.
    await getDb(ctx.db)
      .update(ask)
      .set({
        state: "queued",
        waitCause: null,
        availableAt: new Date(Date.now() - 1000),
        lastError: null,
      })
      .where(eq(ask.id, first.id));
    const replayed = await runQueuedAsks(ctx.db, kernel.registry, 1);
    expect(physical).toHaveBeenCalledTimes(1);
    const [replay] = await getDb(ctx.db)
      .select()
      .from(ask)
      .where(eq(ask.id, first.id));
    expect({
      replayed,
      state: replay?.state,
      waitCause: replay?.waitCause,
      error: replay?.lastError,
    }).toMatchObject({ replayed: 1, state: "queued", waitCause: null });
    expect(replay?.attempts).toBe(replay?.maxAttempts);
    await getDb(ctx.db)
      .update(run)
      .set({ status: "completed", endedAt: new Date() })
      .where(eq(run.id, runId));
    expect((await budget()).paid.spentUsd).toBeCloseTo(0.3);
    const { aiUsage } = await import("~/server/db/schema");
    await getDb(ctx.db).insert(aiUsage).values({
      runId,
      provider: "typesafe",
      model: "typesafe/jev",
      operation: "retry",
      feature: "synthetic-priced-ask",
      durationMs: 1,
      gatewayLogId: "synthetic-priced-send",
      chargedCost: 0.05,
    });
    expect((await readAiBudget(ctx.db)).paid.spentUsd).toBeCloseTo(0.05);
    expect((await budget()).paid.spentUsd).toBeCloseTo(0.3);
  });
  const create = () => ensureRun(ctx.db, ctx.actor, { purpose: "ai_suggest" });
  const grant = async (runId: RunId, amount: number, order: number) => {
    await recordPaidGrant(ctx.db, ctx.actor, {
      runId,
      paidOverBudgetUsd: amount,
    });
    await getDb(ctx.db)
      .update(runControlEvent)
      .set({
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, order)),
      })
      .where(eq(runControlEvent.runId, runId));
  };

  it("reads a fresh grant for each admission", async () => {
    const runId = await create();
    await grant(runId, 1, 1);
    const grants = await Promise.all(
      Array.from({ length: 32 }, () => readPaidGrant(ctx.db, runId)),
    );
    expect(grants.every((value) => value?.paidOverBudgetUsd === 1)).toBe(true);
    await recordPaidGrant(ctx.db, ctx.actor, { runId, paidOverBudgetUsd: 2 });
    expect(await readPaidGrant(ctx.db, runId)).toMatchObject({
      paidOverBudgetUsd: 2,
    });
    expect(
      await readPaidGrant(ctx.db, runEntityId.parse(crypto.randomUUID())),
    ).toBeNull();
  });

  it("includes each predecessor's direct parent without following parent ancestry or cycles", async () => {
    const [current, predecessor, parent, ancestor, unrelated] =
      await Promise.all(Array.from({ length: 5 }, create));
    await getDb(ctx.db)
      .update(run)
      .set({ predecessorRunId: predecessor! })
      .where(eq(run.id, current!));
    await getDb(ctx.db)
      .update(run)
      .set({ predecessorRunId: current!, parentRunId: parent! })
      .where(eq(run.id, predecessor!));
    await getDb(ctx.db)
      .update(run)
      .set({ parentRunId: ancestor! })
      .where(eq(run.id, parent!));
    await grant(current!, 1, 1);
    await grant(predecessor!, 2, 2);
    await grant(parent!, 3, 3);
    await grant(ancestor!, 4, 4);
    await grant(unrelated!, 5, 5);
    expect(await readPaidGrant(ctx.db, current!)).toMatchObject({
      paidOverBudgetUsd: 3,
    });
  });

  it.each([false, true])(
    "stops before a predecessor already included as a parent (earlier ancestor: %s)",
    async (earlier) => {
      const [current, middle, parent, ancestor] = await Promise.all(
        Array.from({ length: 4 }, create),
      );
      await getDb(ctx.db)
        .update(run)
        .set({
          parentRunId: parent!,
          predecessorRunId: earlier ? middle! : parent!,
        })
        .where(eq(run.id, current!));
      await getDb(ctx.db)
        .update(run)
        .set({ predecessorRunId: parent! })
        .where(eq(run.id, middle!));
      await getDb(ctx.db)
        .update(run)
        .set({ parentRunId: ancestor! })
        .where(eq(run.id, parent!));
      await grant(current!, 1, 1);
      await grant(parent!, 2, 2);
      await grant(ancestor!, 3, 3);
      expect(await readPaidGrant(ctx.db, current!)).toMatchObject({
        paidOverBudgetUsd: 2,
      });
    },
  );

  it("retains the fifty-Run traversal boundary", async () => {
    const ids: RunId[] = [];
    for (let index = 0; index < 51; index++) ids.push(await create());
    for (let index = 0; index < ids.length - 1; index++)
      await getDb(ctx.db)
        .update(run)
        .set({ predecessorRunId: ids[index + 1]! })
        .where(eq(run.id, ids[index]!));
    await grant(ids[49]!, 1, 1);
    await grant(ids[50]!, 2, 2);
    expect(await readPaidGrant(ctx.db, ids[0]!)).toMatchObject({
      paidOverBudgetUsd: 1,
    });
  });
});
