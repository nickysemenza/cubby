import { fromPartial } from "@total-typescript/shoehorn";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { withCfEnv } from "~/server/cf-env";

import { ensureRun } from "../repo/ensure-run";
import { rosterSuggestionTargetsPage } from "./suggestion-sweep";
import { kernelCtx } from "./suggestion-sweep.fixtures";
import { estimateSweep } from "./sweep";

describe("Field sweep dispatch", () => {
  const ctx = withTestDb();

  it("previews matching records without enqueueing or counting extra fields", async () => {
    const ids: string[] = [];
    for (const name of ["Synthetic flask", "Synthetic jar", "Synthetic bowl"]) {
      const row = await insertFieldsFixture(ctx.db, "product", { name });
      ids.push(row.shortcode);
    }
    const sendBatch = vi.fn(async () => {});
    const estimate = (fields: string[]) =>
      withCfEnv(fromPartial<Env>({ BACKGROUND_QUEUE: { sendBatch } }), () =>
        estimateSweep(kernelCtx(ctx), [
          {
            family: "field",
            scope: {
              targets: [
                {
                  entity: "product",
                  fields,
                  filters: { ids: ids.slice(0, 2) },
                },
              ],
            },
          },
        ]),
      );
    await expect(
      estimate(["categoryId", "brandId", "categoryId"]),
    ).resolves.toEqual([{ family: "field", records: 2 }]);
    await expect(estimate(["shortcode"])).resolves.toEqual([
      { family: "field", records: 0 },
    ]);
    expect(sendBatch).not.toHaveBeenCalled();
  });

  it("counts the default all-entity selection using live rosters", async () => {
    await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic all-entity preview",
    });
    const [estimate] = await estimateSweep(kernelCtx(ctx), [
      { family: "field", scope: {} },
    ]);
    expect(estimate?.records).toBeGreaterThan(0);
  });

  it("skips a selection without any fillable field", async () => {
    const runId = await ensureRun(ctx.db, ctx.actor, { purpose: "ai_suggest" });
    const page = await rosterSuggestionTargetsPage(
      ctx.db,
      runId,
      { entity: "product", fields: ["shortcode"], filters: {} },
      kernelCtx(ctx),
      0,
    );
    expect(page).toEqual({
      queued: 0,
      rowsSeen: 0,
      totalCount: 0,
      hasMore: false,
    });
  });

  it("counts only distinct questions accepted by the queue", async () => {
    const product = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic flask",
    });
    const runId = await ensureRun(ctx.db, ctx.actor, { purpose: "ai_suggest" });
    const page = () =>
      rosterSuggestionTargetsPage(
        ctx.db,
        runId,
        {
          entity: "product",
          fields: ["categoryId", "categoryId", "shortcode"],
          filters: { ids: [product.shortcode] },
        },
        kernelCtx(ctx),
        0,
      );
    const sendBatch = vi.fn(async () => {});
    await expect(
      withCfEnv(fromPartial<Env>({ BACKGROUND_QUEUE: { sendBatch } }), page),
    ).resolves.toMatchObject({ queued: 1 });
    expect(sendBatch).toHaveBeenCalledWith([
      {
        body: expect.objectContaining({
          recordId: product.id,
          fields: ["categoryId"],
          runId,
        }),
      },
    ]);
    await expect(
      withCfEnv(fromPartial<Env>({ BACKGROUND_QUEUE: undefined }), page),
    ).rejects.toThrow("queue is unavailable");
  });
});
