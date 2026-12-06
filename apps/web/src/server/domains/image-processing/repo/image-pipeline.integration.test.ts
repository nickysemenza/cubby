import { parseEntityId } from "@cubby/schemas/identifiers";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test-setup";
import { afterEach, describe, expect, it, vi } from "vitest";

import { getDb } from "~/server/db/helpers/core";
import { answer, ask } from "~/server/db/kernel-schema";
import { aiAnalysis, imageProcessingJob } from "~/server/db/schema";
import { imageProcessAsk } from "~/server/domains/image-processing/module";
import { syntheticImageProviders } from "~/server/domains/image-processing/repo/image-pipeline.fixtures";
import {
  associateImagesWithProduct,
  createUploadedImageRecord,
} from "~/server/domains/image/repo/image";
import { readBackgroundWork } from "~/server/domains/work/repo/background-work-read";
import {
  activateExternalAsk,
  expireAsks,
  markExternalAskSent,
  settleAskOutcome,
  runQueuedAsks,
} from "~/server/kernel/ask";
import { readAskRetryWork } from "~/server/kernel/ask-gap";
import { claimAsks } from "~/server/kernel/claim";
import { productionKernel } from "~/server/kernel/kernel";
import {
  createProductIdentityFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

describe("work admitted by a verified image upload", () => {
  const ctx = withTestDb();
  const hash = "b".repeat(64);
  afterEach(() => vi.restoreAllMocks());

  async function upload() {
    const uploaded = await createUploadedImageRecord(ctx.db, {
      key: `tests/${crypto.randomUUID()}.jpg`,
      filename: "sample.jpg",
      contentType: "image/jpeg",
      size: 512,
      sha256: hash,
    });
    const product = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic pipeline item" }),
      ctx.actor,
    );
    await associateImagesWithProduct(ctx.db, product.entityId, [
      uploaded.shortcode,
    ]);
    return parseEntityId("image", uploaded.id);
  }

  async function drain() {
    const { registry } = await productionKernel();
    for (let i = 0; i < 15; i++)
      if (!(await runQueuedAsks(ctx.db, registry, 4))) break;
  }

  const jobs = (id: Awaited<ReturnType<typeof upload>>) =>
    getDb(ctx.db)
      .select()
      .from(imageProcessingJob)
      .where(eq(imageProcessingJob.imageId, id));

  it("drains cloud work while cutouts wait for a device", async () => {
    const ports = syntheticImageProviders(hash);
    const id = await upload();
    const { registry } = await productionKernel();
    expect(await runQueuedAsks(ctx.db, registry, 1)).toBe(1);
    expect(
      (await jobs(id)).find((job) => job.kind === "subject_lift"),
    ).toMatchObject({ askId: null, state: "pending" });
    await drain();
    expect(
      (await jobs(id)).map(({ kind, state, lastError }) => ({
        kind,
        state,
        lastError,
      })),
    ).toEqual(
      expect.arrayContaining([
        { kind: "identify_image", state: "ready", lastError: null },
        { kind: "describe_image", state: "ready", lastError: null },
        {
          kind: "subject_lift",
          state: "pending",
          lastError: null,
        },
      ]),
    );
    const work = await readBackgroundWork(ctx.db, ctx.actor, { summary: true });
    expect(work.imagesWaitingForDevice).toBe(1);
    expect(work.groups.map((group) => group.label)).not.toContain(
      "an Apple image result",
    );
    expect(ports.describeImage.mock.calls[0]?.[1].funding).toBe(
      "openai_credit",
    );
  });

  it.each(["apple_device", "subscriber_credit", "openai_credit"] as const)(
    "offers an automatic retry when a lapsed %s description may have spent credit",
    async (route) => {
      syntheticImageProviders(hash);
      const id = await upload();
      const { registry } = await productionKernel();
      const claims = await claimAsks(ctx.db, [imageProcessAsk], 2);
      expect(new Set(claims.map((claim) => claim.token)).size).toBe(2);
      const entry = (await jobs(id)).find(
        (job) => job.kind === "describe_image",
      );
      const claim = claims.find((candidate) => candidate.id === entry?.askId);
      if (!claim) throw new Error("Missing description claim");
      expect(await activateExternalAsk(ctx.db, claim, "kernel")).toBe(true);
      await markExternalAskSent(ctx.db, claim, route);
      // Retained sends can carry an old credit pin.
      await getDb(ctx.db).execute(
        sql`UPDATE "Ask" SET "includedRoute"=${route} WHERE id=${claim.id}::uuid`,
      );
      await getDb(ctx.db).execute(
        sql`UPDATE "Ask" SET "claimDeadline" = now() - interval '1 second' WHERE feature = 'image.process'`,
      );
      await expireAsks(ctx.db, registry);
      await getDb(ctx.db).execute(
        sql`UPDATE "Ask" SET "availableAt"=now() WHERE id=${claim.id}::uuid`,
      );
      await drain();
      const [held] = await getDb(ctx.db)
        .select()
        .from(ask)
        .where(eq(ask.id, claim.id));
      expect(held).toMatchObject({
        state: "unknown",
        includedRoute: null,
        cancelledAt: null,
        attempts: route === "apple_device" ? 1 : 0,
      });
      expect((await jobs(id)).find((job) => job.id === entry?.id)?.state).toBe(
        "pending",
      );
      expect(
        await getDb(ctx.db)
          .select()
          .from(answer)
          .where(eq(answer.askId, claim.id)),
      ).toHaveLength(0);
      const disposition = await readAskRetryWork(ctx.db, registry, undefined);
      expect(disposition.automatic).toContainEqual(
        expect.objectContaining({ feature: imageProcessAsk.feature }),
      );
      await settleAskOutcome(
        ctx.db,
        registry,
        held!.inputHash,
        "retry",
        "system",
      );
      await drain();
      const [settled] = await getDb(ctx.db)
        .select()
        .from(ask)
        .where(eq(ask.id, claim.id));
      expect(settled).toMatchObject({
        state: "answered",
        attempts: held!.maxAttempts - 1,
      });
      const analyses = await getDb(ctx.db)
        .select()
        .from(aiAnalysis)
        .where(eq(aiAnalysis.entityId, id));
      expect(
        analyses.filter((row) => row.feature === "image-description"),
      ).toHaveLength(1);
    },
  );
});
