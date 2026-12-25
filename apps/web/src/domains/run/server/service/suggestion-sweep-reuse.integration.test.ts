import type { ActorContext } from "@cubby/schemas/context";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  loadFinanceSuggestionContext,
  loadFinanceSuggestionContexts,
} from "~/domains/financial-transaction/server/repo/finance-suggestion-context";
import { createPurchaseEventRecord } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { runHandlers } from "~/domains/run/server/operations/run.server";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { runFieldFillJob } from "~/server/ai/fields/fill-job";
import { getDb } from "~/server/db/helpers/core";
import { expense, run, runStep, vendor } from "~/server/db/schema";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import { captureBackgroundQueue } from "~/server/testing/background-queue";
import { createTestRequestContext } from "~/server/testing/request-context";
import { executeRunStepJob } from "~/server/workflows/runs/run-step-executor";

import { ensureRun } from "../repo/ensure-run";
import { rosterSuggestionTargetsPage } from "./suggestion-sweep";
import { kernelCtx } from "./suggestion-sweep.fixtures";
import { normalizeFieldTargets, refreshTaxonomyPredictions } from "./sweep";

// Failure mode: every edit in a burst swept thousands of records whose answers
// were already current, and each one reread the whole category policy.
describe("Field sweeps over answered records", () => {
  const ctx = withTestDb();

  async function fixture() {
    const category = await insertFieldsFixture(ctx.db, "spendingCategory", {
      name: "Synthetic goods",
    });
    const shop = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic shop",
    });
    const order = await createPurchaseEventRecord(ctx.db, "purchase", {
      date: "2026-09-01",
      vendorId: shop.id,
    });
    const line = (
      name: string,
      values: Partial<
        Parameters<typeof createPurchaseEventRecord<"expense">>[2]
      > = {},
    ) =>
      createPurchaseEventRecord(ctx.db, "expense", {
        name: `Synthetic ${name}`,
        date: "2026-09-01",
        cost: 1000n,
        costType: "materials",
        trade: "other",
        lineKind: "principal",
        future: false,
        purchaseId: order.id,
        ...values,
      });
    return {
      shop,
      order,
      expenses: [
        await line("item"),
        await line("decided item", { spendingCategoryId: category.id }),
        await line("item without an order", { purchaseId: null }),
      ],
      tax: await line("tax", { lineKind: "tax", trade: null }),
    };
  }

  const answered = vi.fn(async () => ({ proposal: null, outcome: "none" }));
  const answerAll = async (
    entity: "expense" | "purchase" | "vendor",
    fields: string[],
    records: readonly { id: string }[],
  ) => {
    for (const { id } of records)
      await runFieldFillJob(
        ctx.db,
        { entity, recordId: id, fields },
        { produce: answered },
      );
  };
  const page = async (
    entity: "expense" | "purchase" | "vendor",
    fields: string[],
    records: readonly { shortcode: string }[],
  ) => {
    const queue = captureBackgroundQueue();
    try {
      const { queued } = await rosterSuggestionTargetsPage(
        ctx.db,
        await ensureRun(ctx.db, ctx.actor, { purpose: "ai_suggest" }),
        {
          entity,
          fields,
          filters: { ids: records.map(({ shortcode }) => shortcode) },
        },
        kernelCtx(ctx),
        0,
      );
      const jobs = queue.messages.flatMap((message) =>
        "kind" in message && message.kind === "field_fill"
          ? [{ id: message.recordId, fields: message.fields }]
          : [],
      );
      return { queued, jobs };
    } finally {
      queue.restore();
    }
  };

  it("queues only the records whose question changed", async () => {
    const f = await fixture();
    const category = ["spendingCategoryId"];
    const policy = ["spendingProfile", "defaultSpendingCategoryId"];
    expect((await page("expense", category, f.expenses)).queued).toBe(3);
    await answerAll("expense", category, f.expenses);
    await answerAll("purchase", category, [f.order]);
    await answerAll("vendor", ["spendingProfile"], [f.shop]);
    const none = { queued: 0, jobs: [] };
    expect(await page("expense", category, f.expenses)).toEqual(none);
    expect(await page("purchase", category, [f.order])).toEqual(none);
    // One answered field does not settle the other.
    expect(await page("vendor", policy, [f.shop])).toEqual({
      queued: 1,
      jobs: [{ id: f.shop.id, fields: ["defaultSpendingCategoryId"] }],
    });

    const [, , alone] = f.expenses;
    await getDb(ctx.db)
      .update(expense)
      .set({ notes: "Synthetic new evidence" })
      .where(eq(expense.id, alone!.id));
    expect(await page("expense", category, f.expenses)).toEqual({
      queued: 1,
      jobs: [{ id: alone!.id, fields: category }],
    });
    // Linked evidence counts too: each line of the order names its seller.
    await getDb(ctx.db)
      .update(vendor)
      .set({ name: "Synthetic renamed shop" })
      .where(eq(vendor.id, f.shop.id));
    expect((await page("expense", category, f.expenses)).queued).toBe(3);
    const asked = answered.mock.calls.length;
    await answerAll("expense", category, f.expenses);
    expect(answered).toHaveBeenCalledTimes(asked + 3);
    expect(await page("expense", category, f.expenses)).toEqual(none);
  });

  // A tax line's evidence names its siblings' categories, including one a
  // person set, which that sibling's own question must leave out.
  it("reads each record's evidence as if it were alone", async () => {
    const f = await fixture();
    const lines = [...f.expenses, f.tax];
    const together = await loadFinanceSuggestionContexts(
      ctx.db,
      "expense",
      lines.map(({ id }) => id),
    );
    for (const { id, shortcode } of lines) {
      const { declinesSuggestion: _, ...alone } =
        await loadFinanceSuggestionContext(ctx.db, "expense", shortcode);
      expect(together.get(id)).toMatchObject(alone);
    }
    expect(together.get(f.tax.id)?.subject).toContain("Synthetic goods");
  });

  const sweeps = () =>
    getDb(ctx.db)
      .select({ id: run.id, input: run.input })
      .from(run)
      .where(eq(run.purpose, "sweep"))
      .orderBy(run.createdAt, run.id);

  it("adds a burst's records to the refresh that has not started", async () => {
    const f = await fixture();
    const other = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic other shop",
    });
    const order = await createPurchaseEventRecord(ctx.db, "purchase", {
      date: "2026-09-02",
      vendorId: other.id,
    });
    await answerAll("purchase", ["spendingCategoryId"], [f.order, order]);
    const queue = captureBackgroundQueue();
    try {
      const refresh = (vendorId: string, actor: ActorContext = ctx.actor) =>
        refreshTaxonomyPredictions(ctx.db, {
          version: 4,
          kind: "taxonomy_refresh",
          catalogs: [],
          vendorIds: [vendorId],
          userId: actor.userId,
          channel: actor.channel,
          parentRunId: null,
        });
      // An order qualifies through a line, so give the second one a line too.
      await createPurchaseEventRecord(ctx.db, "expense", {
        name: "Synthetic other item",
        date: "2026-09-02",
        cost: 1000n,
        costType: "materials",
        trade: "other",
        lineKind: "principal",
        future: false,
        purchaseId: order.id,
      });
      await Promise.all([refresh(f.shop.id), refresh(f.shop.id)]);
      await refresh(other.id);
      const [first, ...rest] = await sweeps();
      expect(rest).toEqual([]);
      expect(first?.input).toMatchObject({
        families: [
          {
            family: "field",
            scope: {
              targets: [
                {
                  entity: "purchase",
                  fields: ["spendingCategoryId"],
                  filters: { ids: [f.order.shortcode, order.shortcode].sort() },
                },
              ],
            },
          },
        ],
      });
      // A started refresh may be past the record this edit changed.
      await getDb(ctx.db).insert(runStep).values({
        runId: first!.id,
        key: "field_roster",
        label: "Fields",
        position: 0,
        state: "running",
      });
      await refresh(other.id);
      expect(await sweeps()).toHaveLength(2);
      // Another member's refresh spends under its own name.
      await refresh(other.id, { ...ctx.actor, channel: "mcp" });
      expect(await sweeps()).toHaveLength(3);
    } finally {
      queue.restore();
    }
  });

  // The page that read the old input refuses to start, and it was the only
  // job the Run had.
  it("wakes a Sweep whose input grew under its first page", async () => {
    const sweep = (ids: string[]) => ({
      kind: "sweep" as const,
      families: [
        {
          family: "field" as const,
          scope: {
            targets: [
              {
                entity: "expense",
                fields: ["spendingCategoryId"],
                filters: { ids },
              },
            ],
          },
        },
      ],
    });
    const runId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "sweep",
      trigger: "manual",
      status: "running",
      input: sweep(["EXP-2222"]),
    });
    const stepRun = await import("~/server/workflows/runs/hosted-step-run");
    const advance = vi
      .spyOn(stepRun, "advanceHostedStepRun")
      .mockResolvedValue({ kind: "lost" });
    const queue = captureBackgroundQueue();
    try {
      const job = { runId, purpose: "sweep" as const };
      expect(await executeRunStepJob(ctx.db, job)).toMatchObject({
        status: "skipped",
      });
      expect(queue.messages).toEqual([]);
      advance.mockImplementation(async () => {
        await getDb(ctx.db)
          .update(run)
          .set({ input: sweep(["EXP-2222", "EXP-3333"]) })
          .where(eq(run.id, runId));
        return { kind: "lost" };
      });
      expect(await executeRunStepJob(ctx.db, job)).toMatchObject({
        status: "continued",
      });
      expect(queue.runStep(runId)).toMatchObject(job);
      // Another job started the grown input, and its own pages continue it.
      const queued = queue.messages.length;
      advance.mockImplementation(async () => {
        await getDb(ctx.db)
          .update(run)
          .set({ input: sweep(["EXP-2222", "EXP-3333", "EXP-4444"]) })
          .where(eq(run.id, runId));
        await getDb(ctx.db).insert(runStep).values({
          runId,
          key: "field_roster",
          label: "Fields",
          position: 0,
          state: "running",
        });
        return { kind: "lost" };
      });
      expect(await executeRunStepJob(ctx.db, job)).toMatchObject({
        status: "skipped",
      });
      expect(queue.messages).toHaveLength(queued);
    } finally {
      advance.mockRestore();
      queue.restore();
    }
  });

  it("gives one form to targets listed in any order", () => {
    const targets = ["purchase", "expense"].map((entity) => ({
      entity,
      fields: ["spendingCategoryId"],
      filters: {},
    }));
    expect(normalizeFieldTargets(targets)).toEqual(
      normalizeFieldTargets(targets.toReversed()),
    );
  });

  it("returns the active Run for the same request until it finishes", async () => {
    await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic sweep member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const f = await fixture();
    const principal = systemPrincipal(
      requireActor(
        createTestRequestContext(ctx.db, {
          auth: { userId: ctx.actor.userId },
        }),
      ),
    );
    const start = async (records: readonly { shortcode: string }[]) => {
      const result = await runHandlers.operations.sweep({
        data: {
          families: [
            {
              family: "field",
              targets: [
                {
                  entity: "expense",
                  fields: ["spendingCategoryId"],
                  filters: { ids: records.map(({ shortcode }) => shortcode) },
                },
              ],
            },
          ],
        },
        request: {
          principal,
          headers: new Headers(),
          signal: new AbortController().signal,
        },
      });
      if (!result.ok) throw new Error(result.error.message);
      return result.data;
    };
    const queue = captureBackgroundQueue();
    try {
      const first = await start(f.expenses);
      // Order does not make it another request; a different scope does.
      expect(await start([...f.expenses].reverse())).toEqual(first);
      expect(await start(f.expenses.slice(1))).not.toEqual(first);
      await getDb(ctx.db)
        .update(run)
        .set({ status: "completed", endedAt: new Date() })
        .where(sql`${run.shortcode} = ${first.runId}`);
      expect(await start(f.expenses)).not.toEqual(first);
    } finally {
      queue.restore();
    }
  });
});
