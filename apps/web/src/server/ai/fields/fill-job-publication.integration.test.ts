import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import { getDb } from "~/server/db/helpers/core";
import * as entityWrites from "~/server/db/money-lock";
import {
  aiAnalysis,
  answer,
  product,
  productCategory,
  run,
} from "~/server/db/schema";
import {
  createImageFixture,
  insertEntityAttachments,
} from "~/server/testing/repo.fixtures";

import { insertFieldsFixture } from "./fields.fixtures";
import { runFieldFillJob } from "./fill-job";

describe("Field fill publication", () => {
  const ctx = withTestDb();

  it("checks cancellation again after saving the garment answer and before applying it", async () => {
    const db = getDb(ctx.db);
    const [category] = await db
      .select({ id: productCategory.id })
      .from(productCategory)
      .where(eq(productCategory.feature, "apparel"));
    if (!category) throw new Error("Missing synthetic Apparel category");
    const garment = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic dress",
      categoryId: category.id,
    });
    for (const [index, view] of ["front", "back"].entries()) {
      const sourceContentHash = String(index).repeat(64);
      const photo = await createImageFixture(ctx.db, view, {
        sha256: sourceContentHash,
      });
      await insertEntityAttachments(ctx.db, {
        entityId: garment.id,
        imageId: photo.id,
        sortOrder: index,
      });
      await db.insert(aiAnalysis).values({
        entityKind: "image",
        entityId: photo.id,
        feature: "image-description",
        model: "synthetic",
        promptVersion: "4",
        inputFingerprint: JSON.stringify({ sourceContentHash }),
        result: {
          garment: {
            view,
            type: "Dress",
            primary: "Blue",
            secondary: "White",
            colorUncertain: false,
          },
        },
      });
    }

    const runId = await ensureRun(ctx.db, ctx.actor, { purpose: "ai_suggest" });
    const withEntityWrite = entityWrites.withEntityWrite;
    const writer = vi
      .spyOn(entityWrites, "withEntityWrite")
      .mockImplementation(async (...args) => {
        const saved = await db
          .select({ inputHash: answer.inputHash })
          .from(answer)
          .where(eq(answer.runId, runId));
        expect(saved).toHaveLength(1);
        await db
          .update(run)
          .set({ status: "cancelled", failureCode: "user_cancelled" })
          .where(eq(run.id, runId));
        return withEntityWrite(...args);
      });
    const job = {
      entity: "product",
      recordId: garment.id,
      fields: ["garmentType"],
    };
    try {
      expect(await runFieldFillJob(ctx.db, { ...job, runId })).toEqual([
        expect.objectContaining({
          result: "skipped",
          inputHash: expect.any(String),
          reason: expect.stringContaining("cancelled"),
        }),
      ]);
      expect(writer).toHaveBeenCalledOnce();
    } finally {
      writer.mockRestore();
    }

    const read = () =>
      db
        .select({ garmentType: product.garmentType })
        .from(product)
        .where(eq(product.id, garment.id));
    expect(await read()).toEqual([{ garmentType: null }]);
    expect(await runFieldFillJob(ctx.db, job)).toEqual([
      expect.objectContaining({ result: "written" }),
    ]);
    expect(await read()).toEqual([{ garmentType: "Dress" }]);
  });
});
