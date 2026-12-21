import { fromPartial } from "@total-typescript/shoehorn";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { withCfEnv } from "~/server/cf-env";

import { ensureRun } from "../repo/ensure-run";
import { rosterSuggestionTargetsPage } from "./suggestion-sweep";
import { kernelCtx } from "./suggestion-sweep.fixtures";

describe("Field sweep dispatch", () => {
  const ctx = withTestDb();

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
