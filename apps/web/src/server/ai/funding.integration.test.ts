import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test-setup";
import { describe, expect, it, vi } from "vitest";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { ask } from "~/server/db/kernel-schema";
import { aiUsage, run } from "~/server/db/schema";
import { ensureRun } from "~/server/domains/run/repo/ensure-run";
import { captureBackgroundQueue } from "~/server/testing/background-queue";

import { readAiBudget } from "./budget";
import * as funding from "./funding";
import * as fundingSources from "./funding-sources";
import { readFundingWaits, resumeFundingPausedRuns } from "./funding-wait";

describe("AI window spend", () => {
  const ctx = withTestDb();
  it("reads filtered frontier usage per source, including an empty ledger", async () => {
    const now = new Date("2026-10-01T01:00:00.000Z");
    expect(await readAiBudget(ctx.db, now)).toMatchObject({
      credit: { spentUsd: 0 },
      plan: { spentUsd: 0 },
      paid: { spentUsd: 0 },
    });
    const runId = await ensureRun(ctx.db, ctx.actor, { purpose: "ai_suggest" });
    for (const [billingReason, standardCost, chargedCost] of [
      ["subscriber_credit", 0.25, 0],
      ["plan", 0.5, 0],
      ["standard", 0.75, 0.6],
      ["cache", 9, 0],
    ] as const) {
      await getDb(ctx.db)
        .insert(aiUsage)
        .values({
          runId,
          feature: "synthetic-budget",
          provider: "openai",
          model: "gpt-6.1-sol",
          operation: "synthetic.generation",
          durationMs: 1,
          createdAt: now,
          standardCost,
          chargedCost,
          costEvidence: {
            standard: { source: "estimate", pricingSource: "pi_sdk" },
            charged: { source: "estimate", pricingSource: "pi_sdk" },
            billingReason,
          },
        });
    }
    await getDb(ctx.db)
      .insert(aiUsage)
      .values([
        {
          runId,
          feature: "synthetic-budget",
          provider: "openai",
          model: "gpt-6.1-sol",
          operation: "synthetic.generation",
          durationMs: 1,
          standardCost: 10,
          createdAt: new Date("2026-09-30T23:59:59.999Z"),
        },
        {
          runId,
          feature: "synthetic-budget",
          provider: "typesafe",
          model: "typesafe/jev",
          operation: "synthetic.decision",
          durationMs: 1,
          standardCost: 10,
          createdAt: now,
        },
      ]);
    expect(await readAiBudget(ctx.db, now)).toMatchObject({
      credit: { spentUsd: 0 },
      openaiCredit: { spentUsd: 0.25 },
      plan: { spentUsd: 0.5 },
      paid: { spentUsd: 0.6 },
    });
  });
});

describe("AI funding availability", () => {
  const ctx = withTestDb();
  it("wakes only queued asks waiting for funding", async () => {
    const later = new Date(Date.now() + 60 * 60_000);
    const [fundingAsk, providerAsk, unknownAsk] = await getDb(ctx.db)
      .insert(ask)
      .values(
        (
          [
            { state: "queued", waitCause: "funding" },
            { state: "queued", waitCause: "provider_capacity" },
            { state: "unknown", waitCause: "funding" },
          ] as const
        ).map((state) => ({
          inputHash: crypto.randomUUID(),
          feature: "synthetic.funding",
          producer: "model" as const,
          promptVersion: "1",
          input: {},
          availableAt: later,
          ...state,
        })),
      )
      .returning({ id: ask.id });
    // The funding page names what the wake brings back and when it retries.
    expect((await funding.readAiFundingStatus(ctx.db)).waiting).toEqual({
      resumeAt: expect.any(String),
      runs: 0,
      work: 1,
    });
    const now = new Date();
    expect(await resumeFundingPausedRuns(ctx.db, now)).toBe(1);
    expect(await readFundingWaits(ctx.db, now)).toEqual({ runs: 0, work: 0 });
    const storedAsks = await getDb(ctx.db).select().from(ask);
    expect(
      storedAsks.find((row) => row.id === fundingAsk!.id)?.waitCause,
    ).toBeNull();
    expect(
      storedAsks.find((row) => row.id === providerAsk!.id)?.waitCause,
    ).toBe("provider_capacity");
    expect(storedAsks.find((row) => row.id === unknownAsk!.id)?.state).toBe(
      "unknown",
    );
  });

  it("counts and releases eligible Run and Job rows in a funding wake", async () => {
    const queue = captureBackgroundQueue();
    try {
      await insertWithShortcode(ctx.db, "ledgerParty", {
        name: "Synthetic funding member",
        kind: "member",
        userId: ctx.actor.userId,
      });
      const discovery = await ensureRun(ctx.db, ctx.actor, {
        purpose: "mail_discovery",
        trigger: "scheduled",
        status: "running",
        input: {
          emailAuditVersion: 1,
          mailboxId: "synthetic-funding-mailbox",
          scopedQueries: [],
          executionPolicy: "import",
        },
      });
      const imported = await ensureRun(ctx.db, ctx.actor, {
        purpose: "mail_import",
        trigger: "scheduled",
        status: "running",
      });
      const unrelated = await ensureRun(ctx.db, ctx.actor, {
        purpose: "ai_suggest",
      });
      const predecessor = await ensureRun(ctx.db, ctx.actor, {
        purpose: "mail_import",
        trigger: "scheduled",
        execution: false,
      });
      await getDb(ctx.db)
        .update(run)
        .set({ predecessorRunId: predecessor })
        .where(eq(run.id, unrelated));
      const past = new Date(Date.now() - 60_000);
      for (const [id, status] of [
        [discovery, "paused_auth"],
        [imported, "needs_review"],
        [unrelated, "paused_auth"],
        [predecessor, "paused_auth"],
      ] as const)
        await getDb(ctx.db)
          .update(run)
          .set({ status, failureCode: "execution_limit", updatedAt: past })
          .where(eq(run.id, id));
      await queue.machinery.schedulePass({
        name: "synthetic.funding",
        key: "future",
        availableAtMs: Date.now() + 60_000,
        routine: false,
      });
      const fundingPass = queue.machinery.passes.get(
        "synthetic.funding\u0000future",
      )!;
      fundingPass.waitCause = "funding";
      fundingPass.state = "waiting";
      const now = new Date(Date.now() + 1000);
      const waiting = { runs: 2, work: 0 };
      expect(await readFundingWaits(ctx.db, now)).toEqual(waiting);
      const refuse = async () => ({
        until: now.getTime() + 60_000,
        reason: "Synthetic funding refusal",
      });
      const unavailable = await fundingSources.readAiFundingSources({
        creditRefusal: refuse,
        openaiCreditRefusal: refuse,
        paidRefusal: refuse,
        planAvailability: async () => null,
      });
      const sources = vi
        .spyOn(fundingSources, "readAiFundingSources")
        .mockResolvedValueOnce(unavailable);
      try {
        expect(await resumeFundingPausedRuns(ctx.db, now)).toBe(0);
        expect(await readFundingWaits(ctx.db, now)).toEqual(waiting);
      } finally {
        sources.mockRestore();
      }
      expect(await resumeFundingPausedRuns(ctx.db, now)).toBe(3);
      expect(await readFundingWaits(ctx.db, now)).toEqual({ runs: 0, work: 0 });
      expect(
        await queue.machinery.getScheduledPass("synthetic.funding", "future"),
      ).toMatchObject({ state: "due", waitCause: null });
      const [untouched] = await getDb(ctx.db)
        .select({ status: run.status })
        .from(run)
        .where(eq(run.id, unrelated));
      expect(untouched?.status).toBe("paused_auth");
      const [superseded] = await getDb(ctx.db)
        .select({ status: run.status })
        .from(run)
        .where(eq(run.id, predecessor));
      expect(superseded?.status).toBe("paused_auth");
    } finally {
      queue.restore();
    }
  });
});
