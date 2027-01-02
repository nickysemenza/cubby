import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { insertInventoryEntry } from "~/domains/inventory/server/repo/crud";
import { readLocationAiDescription } from "~/domains/location/server/repo/ai-description";
import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import { runRecordAnalysisJob } from "~/server/ai/fields/fill-job";
import { getDb } from "~/server/db/helpers/core";
import { answer, location, run } from "~/server/db/schema";
import * as semanticSearch from "~/server/generic/embedding/service/semantic-search.service";
import {
  createImageFixture,
  createLocationFixture,
  createProductIdentityFixture,
  insertEntityAttachments,
  makeLocationInput,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

import {
  describeLocation,
  detectInventoryItems,
  enqueueLocationDescriptionBackfill,
  productionLocationVisionAiPort,
} from "./location-vision";

describe("Location vision publication", () => {
  const ctx = withTestDb();

  async function shelf(name: string, photoCount: number) {
    const { entityId } = await createLocationFixture(
      ctx.db,
      makeLocationInput({ name }),
      ctx.actor,
    );
    const photos = [];
    for (let i = 0; i < photoCount; i++)
      photos.push(await createImageFixture(ctx.db, `synthetic-shelf-${i}`));
    photos.sort((a, b) => a.shortcode.localeCompare(b.shortcode));
    await insertEntityAttachments(
      ctx.db,
      photos.map((photo, index) => ({
        entityId,
        imageId: photo.id,
        sortOrder: photoCount - index,
      })),
    );
    return { entityId, photos };
  }

  it("keeps a cancelled result invisible until a live request publishes the cached answer", async () => {
    const { entityId } = await shelf("Synthetic shelf", 1);
    const runId = await ensureRun(ctx.db, ctx.actor, { purpose: "background" });
    const provider = vi
      .spyOn(productionLocationVisionAiPort, "describeLocation")
      .mockImplementation(async () => {
        await getDb(ctx.db)
          .update(run)
          .set({ status: "cancelled", failureCode: "user_cancelled" })
          .where(eq(run.id, runId));
        return { description: "Synthetic two paint cans", confidence: "high" };
      });
    try {
      await expect(
        describeLocation(ctx.db, entityId, { runId }),
      ).rejects.toThrow(/cancelled/);
      expect(await readLocationAiDescription(ctx.db, entityId)).toBeNull();
      const next = await describeLocation(ctx.db, entityId, {
        interactive: true,
      });
      expect(next).toMatchObject({
        description: "Synthetic two paint cans",
        previousDescription: null,
        cache: { status: "hit" },
      });
      expect(await readLocationAiDescription(ctx.db, entityId)).toBe(
        next.description,
      );
      expect(provider).toHaveBeenCalledTimes(1);
      expect(
        await getDb(ctx.db)
          .select({ recordKey: answer.recordKey })
          .from(answer),
      ).toEqual(
        expect.arrayContaining([
          { recordKey: null },
          { recordKey: `location:${entityId}` },
        ]),
      );
    } finally {
      provider.mockRestore();
    }
  });

  it("keeps newer text when a backfill's inputs change and reuses the same ordered answer when restored", async () => {
    const before = "Synthetic old shelf";
    const after = "Synthetic new shelf";
    const { entityId, photos } = await shelf(before, 2);
    const rename = (name: string) =>
      getDb(ctx.db)
        .update(location)
        .set({ name })
        .where(eq(location.id, entityId));
    const provider = vi
      .spyOn(productionLocationVisionAiPort, "describeLocation")
      .mockImplementation(async (urls, name) => {
        expect(urls).toEqual(photos.map((photo) => photo.url));
        if (name === before) {
          await rename(after);
          await describeLocation(ctx.db, entityId, { interactive: true });
        }
        return { description: name, confidence: "high" };
      });
    try {
      const job = () =>
        runRecordAnalysisJob(ctx.db, {
          entity: "location",
          recordId: entityId,
        });
      expect(await job()).toMatchObject({ produced: false });
      expect(provider).toHaveBeenNthCalledWith(
        1,
        photos.map((photo) => photo.url),
        before,
        expect.objectContaining({ funding: "included" }),
      );
      expect(await readLocationAiDescription(ctx.db, entityId)).toBe(after);
      expect(await job()).toMatchObject({
        produced: false,
        inputHash: expect.any(String),
      });
      await rename(before);
      expect(
        await describeLocation(ctx.db, entityId, { interactive: true }),
      ).toMatchObject({
        description: before,
        previousDescription: after,
        cache: { status: "hit" },
      });
      expect(await readLocationAiDescription(ctx.db, entityId)).toBe(before);
      await rename(after);
      await job();
      expect(await readLocationAiDescription(ctx.db, entityId)).toBe(after);
      expect(provider).toHaveBeenCalledTimes(2);
    } finally {
      provider.mockRestore();
    }
  });

  it("suppresses a detected item with a confident semantic match to current stock", async () => {
    const { entityId } = await shelf("Synthetic wiper shelf", 1);
    const stocked = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Universal windshield wiper" }),
      ctx.actor,
    );
    await insertInventoryEntry(
      ctx.db,
      {
        locationId: entityId,
        productId: stocked.entityId,
        amount: { value: 1, unit: "each" },
      },
      ctx.actor,
    );
    const semantic = vi
      .spyOn(semanticSearch, "semanticProductCandidates")
      .mockResolvedValue([
        {
          item: {
            entityId: stocked.entityId,
            groupProductId: null,
            entityKind: "product",
            id: stocked.id,
            name: "Universal windshield wiper",
            title: "Universal windshield wiper",
            subtitle: null,
            imageUrl: null,
            typeHint: null,
            facts: [],
            matchKind: "semantic",
            matchField: "embedding",
            matchReason: "Synthetic comparable item",
            matchTerms: [],
          },
          similarity: 0.95,
          reranked: false,
          reason: "Synthetic comparable item",
        },
      ]);
    const provider = vi
      .spyOn(productionLocationVisionAiPort, "detectInventoryItems")
      .mockResolvedValue({
        items: [
          {
            name: "Rain blade refill",
            manufacturer: "",
            estimatedQuantity: 1,
            unit: "each",
            confidence: "high",
            evidence: "Synthetic wrapper",
            isMisc: false,
          },
        ],
        summary: "Synthetic package on shelf",
      });
    try {
      const result = await detectInventoryItems(ctx.db, entityId, {
        interactive: true,
      });
      expect(semantic).toHaveBeenCalledOnce();
      expect(result.items).toEqual([]);
    } finally {
      provider.mockRestore();
      semantic.mockRestore();
    }
  });

  it("reports zero accepted backfill jobs when the queue binding is absent", async () => {
    const { entityId } = await shelf("Synthetic backfill shelf", 1);
    await expect(enqueueLocationDescriptionBackfill([entityId])).resolves.toBe(
      0,
    );
  });
});
