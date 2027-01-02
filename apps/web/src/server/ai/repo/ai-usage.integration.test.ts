import { parseEntityId } from "@cubby/schemas/identifiers";
import { QUALITY_MODEL } from "@cubby/schemas/values/ai/models";
import type { AiModelPricing } from "@cubby/schemas/values/ai/pricing";
import { generateShortcode } from "@cubby/schemas/values/shortcode";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import {
  describe,
  expect,
  it,
  vi,
  afterEach,
  beforeEach,
} from "vite-plus/test";

import { seedImageExecutionReceipts } from "~/domains/image-processing/server/testing/image-execution.fixtures";
import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import { getDb } from "~/server/db/helpers/core";
import {
  aiUsage,
  imageProcessingJob,
  run as runTable,
} from "~/server/db/schema";
import {
  createImageFixture,
  insertEntityFixtures,
} from "~/server/testing/repo.fixtures";

import {
  listAiUsageForRun,
  listRecentAiUsage,
  summarizeAiLadderHealth,
  summarizeAiUsage,
} from "./ai-usage";
import { seedImageAnswerCost } from "./image-answer-cost.fixtures";

type ModelCost = NonNullable<AiModelPricing[keyof AiModelPricing]["cost"]>;

// Integration files share a module graph; create the pricing client only
// after this file installs its catalog socket, even after another file priced.
vi.hoisted(() => {
  vi.resetModules();
  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) =>
    String(input).includes("models.dev")
      ? Response.json({
          openai: {
            models: {
              [QUALITY_MODEL]: {
                cost: { input: 2, output: 10, cache_read: 0.2 },
              },
            },
          },
        })
      : realFetch(input, init),
  );
});

function stubPricingCatalog(catalog: {
  openai: { models: Record<string, { cost: ModelCost }> };
}) {
  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) =>
    String(input).includes("models.dev")
      ? Response.json(catalog)
      : realFetch(input, init),
  );
}
beforeEach(() =>
  stubPricingCatalog({
    openai: {
      models: {
        [QUALITY_MODEL]: { cost: { input: 2, output: 10, cache_read: 0.2 } },
      },
    },
  }),
);
afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("listAiUsageForRun", () => {
  const ctx = withTestDb();

  const imageJob = async (runId: Awaited<ReturnType<typeof ensureRun>>) => {
    const image = await createImageFixture(
      ctx.db,
      `synthetic-cost-${crypto.randomUUID()}`,
    );
    const [job] = await insertEntityFixtures(
      ctx.db,
      imageProcessingJob,
      "imageJob",
      [
        {
          lane: "cloud",
          shortcode: generateShortcode("imageJob"),
          imageId: parseEntityId("image", image.id),
          runId,
          kind: "describe_image",
          state: "ready",
          sourceContentHash: "a".repeat(64),
          processorRevision: 1,
        },
      ],
    );
    if (!job) throw new Error("fixture: image job not created");
    return job;
  };

  // Legacy job links remain attributable even when their call names another
  // Run. Deleted jobs and an empty live Run scope must not widen membership.
  it("retains legacy job attribution and excludes deleted jobs and Runs", async () => {
    const root = await ensureRun(ctx.db, ctx.actor, { purpose: "ai_suggest" });
    const unrelated = await ensureRun(ctx.db, ctx.actor, {
      purpose: "ai_suggest",
    });
    const job = await imageJob(root);
    const usage = {
      feature: "synthetic-cost",
      provider: "test",
      model: "test-model",
      operation: "suggest",
      durationMs: 1,
      standardCost: 2,
      chargedCost: 1,
    };
    await getDb(ctx.db)
      .insert(aiUsage)
      .values([
        { ...usage, runId: root },
        {
          ...usage,
          runId: unrelated,
          jobKind: "describe_image",
          jobId: job.id,
        },
      ]);
    await seedImageAnswerCost(ctx.db, {
      jobId: job.id,
      token: crypto.randomUUID(),
      chargedCost: 1,
      standardCost: 2,
      includesJobCost: true,
    });
    expect(await listAiUsageForRun(ctx.db, root)).toMatchObject({
      count: 2,
      chargedCost: 2,
    });
    await getDb(ctx.db)
      .update(imageProcessingJob)
      .set({ deletedAt: new Date() })
      .where(eq(imageProcessingJob.id, job.id));
    expect(await listAiUsageForRun(ctx.db, root)).toMatchObject({
      count: 1,
      chargedCost: 1,
    });
    await getDb(ctx.db)
      .update(runTable)
      .set({ deletedAt: new Date() })
      .where(eq(runTable.id, root));
    expect(await listAiUsageForRun(ctx.db, root)).toMatchObject({
      count: 0,
      chargedCost: 0,
      records: [],
      chargedComplete: true,
      standardComplete: true,
    });
  });

  // Descendant usage must contribute once to the root, including paid failures;
  // unrelated runs and pagination must not change the total.
  it("includes descendant calls exactly once in the full Run subtotal", async () => {
    const root = await ensureRun(ctx.db, ctx.actor, { purpose: "ai_suggest" });
    const child = await ensureRun(ctx.db, ctx.actor, {
      purpose: "ai_suggest",
      parentRunId: root,
    });
    const grandchild = await ensureRun(ctx.db, ctx.actor, {
      purpose: "ai_suggest",
      parentRunId: child,
    });
    const unrelated = await ensureRun(ctx.db, ctx.actor, {
      purpose: "ai_suggest",
    });
    await getDb(ctx.db)
      .insert(aiUsage)
      .values(
        [root, child, grandchild, unrelated].map((runId, index) => ({
          runId,
          feature: "synthetic",
          provider: "test",
          model: "test-model",
          operation: "review",
          createdAt: new Date(Date.UTC(2026, 0, 1, 0, index)),
          inputTokens: 10 + index,
          chargedCost: index + 1,
          standardCost: index + 2,
          status: index === 1 ? ("failed" as const) : ("succeeded" as const),
          durationMs: 1,
        })),
      );
    const result = await listAiUsageForRun(ctx.db, root, {
      limit: 1,
      includeTimeline: true,
    });
    expect(result.timeline).toMatchObject(
      [0, 1, 2].map((index) => ({
        atMs: Date.UTC(2026, 0, 1, 0, index),
        calls: 1,
        inputTokens: 10 + index,
        outputTokens: null,
        chargedCost: index + 1,
      })),
    );
    expect(result.tokensByModel).toMatchObject([
      { chargedCost: 6, chargedUnpricedCount: 0 },
    ]);
    expect(result.chargedCost).toBe(6);
    expect(result.count).toBe(3);
    expect(result.records).toHaveLength(1);
    expect((await listAiUsageForRun(ctx.db, child)).chargedCost).toBe(5);
  });

  it("bounds the timeline and preserves token evidence in mixed buckets", async () => {
    const runId = await ensureRun(ctx.db, ctx.actor, { purpose: "ai_suggest" });
    const measured = {
      inputTokens: 10,
      outputTokens: 4,
      cacheReadTokens: 3,
      cacheWriteTokens: 2,
    };
    const failed = { status: "failed" as const };
    const evidence = [
      measured,
      {},
      measured,
      failed,
      measured,
      { inputTokens: 10, outputTokens: 4 },
      failed,
    ];
    await getDb(ctx.db)
      .insert(aiUsage)
      .values(
        Array.from({ length: 259 }, (_, index) => ({
          runId,
          feature: "synthetic",
          provider: "test",
          model: "test-model",
          operation: "review",
          ...(evidence[index] ?? measured),
          durationMs: 1,
          chargedCost: 1,
          createdAt: new Date(Date.UTC(2026, 0, 1, 0, index)),
        })),
      );
    const page = await listAiUsageForRun(ctx.db, runId, { limit: 1 });
    expect(page.timeline).toBeUndefined();
    const { timeline } = await listAiUsageForRun(ctx.db, runId, {
      limit: 1,
      includeTimeline: true,
    });
    expect(timeline).toHaveLength(256);
    expect(timeline?.slice(0, 4)).toMatchObject([
      {
        atMs: Date.UTC(2026, 0, 1, 0, 1),
        calls: 2,
        inputTokens: null,
        outputTokens: null,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        chargedCost: 2,
      },
      { calls: 2, ...measured },
      { calls: 2, ...measured, inputTokens: 20, outputTokens: 8 },
      {
        calls: 1,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
    ]);
    expect(timeline?.reduce((sum, point) => sum + point.calls, 0)).toBe(259);
  });

  // Usage can carry both run attribution and attempt lineage; OR membership
  // must count that row once, and retain failed attempts alongside their retry.
  // Each call is priced by its own row: image jobs store no cost Answer now.
  it("deduplicates linked image calls and exposes a retry with missing usage", async () => {
    const root = await ensureRun(ctx.db, ctx.actor, { purpose: "ai_suggest" });
    const child = await ensureRun(ctx.db, ctx.actor, {
      purpose: "ai_suggest",
      parentRunId: root,
    });
    const job = await imageJob(child);
    const unrelated = await ensureRun(ctx.db, ctx.actor, {
      purpose: "ai_suggest",
    });
    const attempts = [crypto.randomUUID(), crypto.randomUUID()];
    await seedImageExecutionReceipts(
      ctx.db,
      attempts.map((id, index) => ({
        id,
        jobId: job.id,
        number: index + 1,
        state: index ? "ready" : "failed",
      })),
    );
    const usage = (
      attempt: number,
      chargedCost: number,
      directlyAttributed: boolean,
    ) => ({
      runId: directlyAttributed ? child : unrelated,
      jobKind: "image_processing_attempt",
      jobId: attempts[attempt - 1]!,
      attempt,
      feature: "synthetic-image",
      provider: "test",
      model: "test-model",
      operation: "describe",
      chargedCost,
      standardCost: chargedCost * 2,
      status: attempt === 1 ? ("failed" as const) : ("succeeded" as const),
      durationMs: 1,
    });
    await getDb(ctx.db)
      .insert(aiUsage)
      .values(usage(1, 0.2, true));
    expect(await listAiUsageForRun(ctx.db, root)).toMatchObject({
      count: 1,
      chargedCost: 0.2,
      chargedComplete: false,
      standardComplete: false,
    });
    await getDb(ctx.db)
      .insert(aiUsage)
      .values(usage(2, 0.3, false));
    const complete = await listAiUsageForRun(ctx.db, root, { limit: 1 });
    expect(complete).toMatchObject({
      count: 2,
      chargedCost: 0.5,
      standardCost: 1,
      chargedComplete: true,
      standardComplete: true,
    });
    expect(complete.records).toHaveLength(1);
  });

  it.each(["ready", "skipped"])(
    "records device %s image work as zero charge with an unknown standard comparison",
    async (state) => {
      const root = await ensureRun(ctx.db, ctx.actor, {
        purpose: "ai_suggest",
      });
      const job = await imageJob(root);
      await seedImageExecutionReceipts(ctx.db, {
        id: crypto.randomUUID(),
        jobId: job.id,
        number: 1,
        state,
        executor: {
          kind: "device",
          name: "Synthetic device",
          deviceId: crypto.randomUUID(),
          platform: "macos",
          appVersion: "1",
          osVersion: "1",
        },
      });
      expect(await listAiUsageForRun(ctx.db, root)).toMatchObject({
        count: 0,
        chargedCost: 0,
        chargedComplete: true,
        standardComplete: false,
      });
    },
  );
});

describe("AiUsage transport", () => {
  const ctx = withTestDb();

  async function insertCalls(
    calls: (Partial<typeof aiUsage.$inferInsert> & { minute: number })[],
  ) {
    const runId = await ensureRun(ctx.db, ctx.actor, { purpose: "ai_suggest" });
    // Keep ordered calls inside one recent household day, including near midnight.
    const now = new Date(Date.now());
    const base = Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate() - 1,
      18,
    );
    await getDb(ctx.db)
      .insert(aiUsage)
      .values(
        calls.map(({ minute, ...call }) => ({
          feature: "field-suggestion",
          provider: "openai",
          model: QUALITY_MODEL,
          operation: "suggestFields.product.categoryId",
          runId,
          status: "succeeded" as const,
          transport: "gateway" as const,
          durationMs: 1,
          createdAt: new Date(base + minute * 60_000),
          ...call,
        })),
      );
    return runId;
  }

  it("keeps transports apart in the daily summary and run usage", async () => {
    // Hour-relative fixture rows used to straddle household midnight here.
    const clock = vi
      .spyOn(Date, "now")
      .mockReturnValue(Date.UTC(2026, 8, 21, 7, 57, 30));
    try {
      const runId = await insertCalls([
        { minute: 1, transport: "gateway" },
        { minute: 2, transport: "chatgpt" },
        { minute: 3, transport: "chatgpt" },
      ]);

      const summary = await summarizeAiUsage(ctx.db, 7);
      expect(
        summary
          .map((row) => ({ transport: row.transport, count: row.count }))
          .sort((a, b) => a.transport.localeCompare(b.transport)),
      ).toEqual([
        { transport: "chatgpt", count: 2 },
        { transport: "gateway", count: 1 },
      ]);

      const run = await listAiUsageForRun(ctx.db, runId);
      expect(run.records.map((row) => row.transport)).toEqual([
        "chatgpt",
        "chatgpt",
        "gateway",
      ]);
    } finally {
      clock.mockRestore();
    }
  });

  // Rows persisted with null cost stay null on read across every transport.
  it("never prices an unpriced cache or ChatGPT row from its tokens", async () => {
    stubPricingCatalog({
      openai: {
        models: {
          [QUALITY_MODEL]: { cost: { input: 2, output: 10, cache_read: 0.2 } },
        },
      },
    });
    const tokens = { inputTokens: 1_000_000, outputTokens: 1_000_000 };
    const runId = await insertCalls([
      { minute: 1, transport: "cache", attempt: 1, ...tokens },
      { minute: 2, transport: "chatgpt", ...tokens },
      { minute: 3, transport: "gateway", ...tokens },
    ]);

    const recent = await listRecentAiUsage(ctx.db, { limit: 10 });
    const recentCost = Object.fromEntries(
      recent.map((row) => [row.transport, row.chargedCost]),
    );
    expect(recentCost.cache).toBeNull();
    expect(recentCost.chatgpt).toBeNull();
    expect(recentCost.gateway).toBeNull();

    const summary = await summarizeAiUsage(ctx.db, 7);
    const summaryCost = Object.fromEntries(
      summary.map((row) => [row.transport, row.chargedCost]),
    );
    expect(summaryCost).toMatchObject({ cache: 0, chatgpt: 0 });
    expect(summaryCost.gateway).toBe(0);

    const run = await listAiUsageForRun(ctx.db, runId, {
      includeTimeline: true,
    });
    expect(run.chargedUnpricedCount).toBe(3);
    expect(run.timeline?.map((point) => point.chargedUnpricedCount)).toEqual([
      1, 1, 1,
    ]);
    expect(
      run.tokensByModel.reduce((n, model) => n + model.chargedUnpricedCount, 0),
    ).toBe(3);
    expect(
      Object.fromEntries(
        run.records.map((row) => [row.transport, row.chargedCost]),
      ),
    ).toEqual({ cache: null, chatgpt: null, gateway: null });
  });

  it("rejects a transport outside the shared vocabulary", async () => {
    const runId = await ensureRun(ctx.db, ctx.actor, { purpose: "ai_suggest" });
    await expect(
      getDb(ctx.db).execute(
        sql`INSERT INTO "AiUsage" ("feature", "provider", "model", "operation", "runId", "durationMs", "transport") VALUES ('f', 'p', 'm', 'o', ${runId}, 1, 'api')`,
      ),
    ).rejects.toMatchObject({
      cause: { constraint: "AiUsage_transport_check" },
    });
  });
});

describe("daily context tier pricing", () => {
  const ctx = withTestDb();
  it("never reprices stored token evidence when the current catalog changes", async () => {
    stubPricingCatalog({
      openai: {
        models: {
          [QUALITY_MODEL]: {
            cost: {
              input: 2,
              output: 10,
              tiers: [
                {
                  tier: { type: "context", size: 272000 },
                  input: 4,
                  output: 20,
                },
              ],
            },
          },
        },
      },
    });
    vi.resetModules();
    const { summarizeAiUsage: summarize } = await import("./ai-usage");
    const runId = await ensureRun(ctx.db, ctx.actor, { purpose: "ai_suggest" });
    await getDb(ctx.db)
      .insert(aiUsage)
      .values(
        [0, 1].map(() => ({
          runId,
          feature: "synthetic-tier",
          operation: "price",
          provider: "openai",
          model: QUALITY_MODEL,
          transport: "gateway" as const,
          inputTokens: 150_000,
          outputTokens: 0,
          durationMs: 1,
          chargedCost: null,
        })),
      );
    const summaries = await summarize(ctx.db, 7);
    expect(summaries[0]).toMatchObject({
      chargedCost: 0,
      chargedUnpricedCount: 2,
      standardCost: 0,
      standardUnpricedCount: 2,
    });
  });
});

describe("independent persisted cost totals", () => {
  const ctx = withTestDb();
  it("compares only matched calls and retains independent unknown coverage", async () => {
    const runId = await ensureRun(ctx.db, ctx.actor, { purpose: "ai_suggest" });
    await getDb(ctx.db)
      .insert(aiUsage)
      .values(
        [
          {
            standardCost: 0.4,
            chargedCost: 0,
            costEvidence: {
              standard: { source: "estimate" as const },
              charged: { source: "estimate" as const },
              billingReason: "plan" as const,
            },
          },
          {
            standardCost: null,
            chargedCost: 0.2,
            costEvidence: {
              standard: null,
              charged: { source: "provider_reported" as const },
              billingReason: "discount" as const,
            },
          },
          {
            standardCost: 0.3,
            chargedCost: null,
            costEvidence: {
              standard: { source: "estimate" as const },
              charged: null,
              billingReason: "unknown" as const,
            },
          },
        ].map((costs) => ({
          ...costs,
          runId,
          feature: "synthetic-costs",
          operation: "compare",
          provider: "synthetic",
          model: "synthetic",
          transport: "gateway" as const,
          durationMs: 1,
        })),
      );
    const expected = {
      standardCost: 0.7,
      chargedCost: 0.2,
      standardUnpricedCount: 1,
      chargedUnpricedCount: 1,
      savings: 0.4,
      comparedCalls: 1,
      count: 3,
    };
    const run = await listAiUsageForRun(ctx.db, runId);
    expect(run).toMatchObject(expected);
    expect(run.billingReasons?.sort()).toEqual(["discount", "plan", "unknown"]);
    expect((await summarizeAiUsage(ctx.db, 7))[0]).toMatchObject(expected);
  });
});

describe("summarizeAiLadderHealth", () => {
  const ctx = withTestDb();
  it("partitions plan vs credit rows cleanly and computes exact raw p95 and failure counts", async () => {
    const runId = await ensureRun(ctx.db, ctx.actor, { purpose: "ai_suggest" });
    const now = new Date();
    const durations = [100, 200, 300, 400, 1000];
    await getDb(ctx.db)
      .insert(aiUsage)
      .values([
        ...durations.map((durationMs, index) => ({
          runId,
          feature: "synthetic-health",
          operation: "chat",
          provider: "openai",
          model: QUALITY_MODEL,
          transport: "chatgpt" as const,
          status: index === 4 ? ("failed" as const) : ("succeeded" as const),
          durationMs,
          costEvidence: {
            standard: { source: "estimate" as const },
            charged: { source: "estimate" as const },
            billingReason: "plan" as const,
          },
          createdAt: now,
        })),
        {
          runId,
          feature: "synthetic-health",
          operation: "chat",
          provider: "openai",
          model: QUALITY_MODEL,
          transport: "gateway" as const,
          status: "succeeded" as const,
          durationMs: 250,
          costEvidence: {
            standard: { source: "estimate" as const },
            charged: { source: "estimate" as const },
            billingReason: "subscriber_credit" as const,
          },
          createdAt: now,
        },
        {
          runId,
          feature: "synthetic-health",
          operation: "legacy",
          provider: "legacy-vendor",
          model: "legacy-model-v1",
          transport: "gateway" as const,
          status: "failed" as const,
          durationMs: 500,
          createdAt: now,
        },
      ]);

    const rows = await summarizeAiLadderHealth(ctx.db, 7, now);
    const byRung = new Map(rows.map((row) => [row.rungId, row]));

    expect(byRung.get("chat:plan")).toMatchObject({
      ladderId: "chat",
      observedCalls: 5,
      failedCalls: 1,
      p95DurationMs: 880,
    });
    expect(
      Object.values(byRung.get("chat:plan")?.dailyFailedCalls ?? {}).reduce(
        (sum, n) => sum + n,
        0,
      ),
    ).toBe(1);

    expect(byRung.get("chat:openaiCredit")).toMatchObject({
      ladderId: "chat",
      observedCalls: 1,
      failedCalls: 0,
      p95DurationMs: 250,
      dailyFailedCalls: {},
    });

    expect(
      byRung.get("historical:legacy-vendor:legacy-model-v1"),
    ).toMatchObject({
      ladderId: "historical",
      observedCalls: 1,
      failedCalls: 1,
      p95DurationMs: 500,
    });

    // Server-side rung filter applies before SQL LIMIT so newer rows on
    // another rung never hide earlier rows on the selected rung.
    const creditRecent = await listRecentAiUsage(ctx.db, {
      limit: 1,
      filters: { rung: "chat:openaiCredit" },
    });
    expect(creditRecent).toHaveLength(1);
    expect(creditRecent[0]).toMatchObject({
      provider: "openai",
      model: QUALITY_MODEL,
      transport: "gateway",
      durationMs: 250,
    });
  });

  it("pages microsecond-separated AiUsage rows in the same millisecond without skipping", async () => {
    const runId = await ensureRun(ctx.db, ctx.actor, { purpose: "ai_suggest" });
    const idHigh = "00000000-0000-4000-8000-000000000003";
    const idMid = "00000000-0000-4000-8000-000000000002";
    const idLow = "00000000-0000-4000-8000-000000000001";

    await getDb(ctx.db)
      .insert(aiUsage)
      .values(
        [idHigh, idMid, idLow].map((id) => ({
          id,
          feature: "synthetic-micro",
          provider: "test",
          model: "test-model",
          operation: "suggest",
          runId,
          durationMs: 10,
          status: "succeeded" as const,
          transport: "direct" as const,
        })),
      );
    await getDb(ctx.db).execute(sql`
      UPDATE "AiUsage"
      SET "createdAt" = CASE id
        WHEN ${idHigh}::uuid THEN '2026-05-01T12:00:00.123789'::timestamp
        WHEN ${idMid}::uuid  THEN '2026-05-01T12:00:00.123456'::timestamp
        WHEN ${idLow}::uuid  THEN '2026-05-01T12:00:00.123456'::timestamp
      END
      WHERE id IN (${idHigh}::uuid, ${idMid}::uuid, ${idLow}::uuid)
    `);

    const seen: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 5; page++) {
      const result = await listAiUsageForRun(ctx.db, runId, {
        limit: 1,
        cursor,
      });
      for (const record of result.records) {
        expect("cursorCreatedAt" in record).toBe(false);
        seen.push(record.id);
      }
      if (!result.nextCursor) break;
      cursor = result.nextCursor;
    }

    expect(seen).toEqual([idHigh, idMid, idLow]);
  });
});
