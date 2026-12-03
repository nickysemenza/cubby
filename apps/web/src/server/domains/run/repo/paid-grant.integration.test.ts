import { runEntityId, type RunId } from "@cubby/schemas/identifiers";
import { coordinatorModelFor } from "@cubby/schemas/import-run-agent";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test-setup";
import { beforeEach, describe, expect, it, vi } from "vitest";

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
  it("reserves a sub-dollar cohort send once and asks at one dollar", async () => {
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
    const automatic = await createCohort("synthetic-automatic");
    await expect(send(automatic, "first request", 0.99)).resolves.toBe(
      "synthetic-automatic",
    );
    await expect(send(automatic, "different request", 0.99)).rejects.toThrow(
      "provider outcome",
    );
    expect(
      (await readAiBudget(ctx.db, new Date(), true)).paid.spentUsd,
    ).toBeCloseTo(0.99);
    const member = await createCohort("synthetic-member");
    await expect(send(member, "priced request", 1)).rejects.toThrow("$1.00");
    expect(
      (await readAiBudget(ctx.db, new Date(), true)).paid.spentUsd,
    ).toBeCloseTo(0.99);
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
