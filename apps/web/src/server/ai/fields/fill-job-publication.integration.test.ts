import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import { householdDateTime } from "~/lib/household-date";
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
  WorkDeferredError,
  WorkRetainedOriginalPendingError,
} from "~/server/errors/work-errors";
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

  it("requeues wrapped WorkDeferredError (epoch-0 floor, ADR 0030 quiet hours), preserves parked probes, and rethrows when enqueue returns false", async () => {
    const item = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic coffee grinder",
    });
    const job = {
      entity: "product",
      recordId: item.id,
      fields: ["categoryId"],
    };
    const noonPt = householdDateTime("2026-12-08", 12 * 60);
    vi.stubGlobal(Symbol.for("cubby.test.admission-clock-offset"), 0);
    vi.useFakeTimers({ toFake: ["Date"], now: noonPt });
    try {
      // Wrapped WorkRetainedOriginalPendingError (new Date(0)) clamps delay to >= 15s.
      const enqueue = vi.fn(async () => true);
      const outcome = await runFieldFillJob(ctx.db, job, {
        enqueue,
        produce: async () => {
          throw new Error("wrapped original wait", {
            cause: new WorkRetainedOriginalPendingError(),
          });
        },
      });
      expect(outcome).toMatchObject([{ result: "skipped", inputHash: null }]);
      expect(enqueue).toHaveBeenCalledExactlyOnceWith(
        { version: 4, kind: "field_fill", ...job },
        { delaySeconds: 15 },
      );

      // Parked rendition probe skips without requeuing.
      const probeEnqueue = vi.fn(async () => true);
      const probeOutcome = await runFieldFillJob(ctx.db, job, {
        enqueue: probeEnqueue,
        produce: async () => {
          throw new WorkDeferredError(
            "Rendition pending",
            new Date(0),
            "provider_capacity",
            "rendition",
          );
        },
      });
      expect(probeOutcome).toMatchObject([
        { result: "skipped", reason: "Rendition pending" },
      ]);
      expect(probeEnqueue).not.toHaveBeenCalled();

      // Enqueue returning false MUST rethrow so CF Queue retries.
      const rateLimit = new WorkDeferredError(
        "429 upstream",
        new Date(noonPt.getTime() + 45_000),
        "rate_limit",
      );
      await expect(
        runFieldFillJob(ctx.db, job, {
          enqueue: async () => false,
          produce: async () => {
            throw rateLimit;
          },
        }),
      ).rejects.toBe(rateLimit);

      // ADR 0030: rate_limit during quiet hours (01:00 PT) defers until 07:00 PT.
      const oneAmPt = householdDateTime("2026-12-08", 1 * 60);
      const sevenAmPt = householdDateTime("2026-12-08", 7 * 60);
      vi.setSystemTime(oneAmPt);
      const nightEnqueue = vi.fn(async () => true);
      await runFieldFillJob(ctx.db, job, {
        enqueue: nightEnqueue,
        produce: async () => {
          throw new WorkDeferredError(
            "429 overnight",
            new Date(oneAmPt.getTime() + 30_000),
            "rate_limit",
          );
        },
      });
      expect(nightEnqueue).toHaveBeenCalledExactlyOnceWith(
        { version: 4, kind: "field_fill", ...job },
        {
          delaySeconds: Math.ceil(
            (sevenAmPt.getTime() - oneAmPt.getTime()) / 1_000,
          ),
        },
      );
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});
