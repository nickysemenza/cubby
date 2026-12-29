import type { R2ObjectBody } from "@cloudflare/workers-types";
import { parseShortcodeFor, type ProductId } from "@cubby/schemas/identifiers";
import type { GarmentPhotoObservation } from "@cubby/schemas/image-processing";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { fromPartial } from "@total-typescript/shoehorn";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { queueGarmentPhotoFields } from "~/domains/image-processing/server/repo/image-processing";
import { IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION } from "~/domains/image-processing/server/repo/processor-policy";
import { createUploadedImageRecord } from "~/domains/image/server/repo/image";
import { insertInventoryEntry } from "~/domains/inventory/server/repo/crud";
import {
  editInventoryShelf,
  undoInventoryShelf,
} from "~/domains/inventory/server/repo/inventory-shelf-write";
import { loadInventoryShelfVersions } from "~/domains/inventory/server/repo/inventory-shelf-write-state";
import { updateProduct } from "~/domains/product/server/repo/crud";
import { withCfEnv } from "~/server/cf-env";
import { getDb } from "~/server/db/helpers/core";
import {
  aiAnalysis,
  image,
  imageDerivative,
  product,
  productCategory,
} from "~/server/db/schema";
import { captureBackgroundQueue } from "~/server/testing/background-queue";
import {
  createLocationFixture,
  insertEntityAttachments,
  makeLocationInput,
} from "~/server/testing/repo.fixtures";
import { executeBackgroundJobV4 } from "~/server/workflows/background-tasks/dispatch-v4";

import { insertFieldsFixture } from "./fields.fixtures";

// A synthetic 50x50 RGBA PNG with a blue subject and a transparent border.
const cutout = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAADIAAAAyCAYAAAAeP4ixAAAASUlEQVR42u3PMQEAIAwDsMpCGEanaGjox5EjApJzJ6X9UUREREREREREREREREREREREREREREREREREREREREREREREREREGg/Rfu6EMeE4fgAAAABJRU5ErkJggg==",
    "base64",
  ),
).buffer;

describe("Wardrobe photo field fills", () => {
  const ctx = withTestDb();

  async function apparelProduct(
    facts: Pick<
      Partial<typeof product.$inferInsert>,
      "colorFamily" | "garmentType"
    > = {},
  ) {
    const [category] = await getDb(ctx.db)
      .select({ id: productCategory.id })
      .from(productCategory)
      .where(eq(productCategory.feature, "apparel"));
    if (!category) throw new Error("Missing synthetic Apparel category");
    return insertFieldsFixture(ctx.db, "product", {
      name: `Synthetic photo garment ${crypto.randomUUID()}`,
      categoryId: category.id,
      ...facts,
    });
  }

  async function attachPhotos(
    productId: ProductId,
    rearType: GarmentPhotoObservation["type"] = "Dress",
  ) {
    const db = getDb(ctx.db);
    const cutoutHash = await sha256Hex(cutout);
    const photos = [];
    for (const [view, type] of [
      ["front", "Dress"],
      ["back", rearType],
    ] as const) {
      const photo = await createUploadedImageRecord(ctx.db, {
        key: `tests/${crypto.randomUUID()}.jpg`,
        filename: `${view}.jpg`,
        contentType: "image/jpeg",
        size: 64,
      });
      const sourceContentHash = await sha256Hex(
        new TextEncoder().encode(photo.id),
      );
      await db
        .update(image)
        .set({ sha256: sourceContentHash })
        .where(eq(image.id, photo.id));
      await insertEntityAttachments(ctx.db, {
        entityId: productId,
        imageId: photo.id,
        purpose: "item",
        sortOrder: view === "front" ? 0 : 1,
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
            type,
            primary: "Blue",
            secondary: "White",
            colorUncertain: false,
          },
        },
      });
      await db.insert(imageDerivative).values({
        imageId: photo.id,
        purpose: "transparent",
        status: "ready",
        key: `tests/${photo.id}.png`,
        sourceContentHash,
        processorRevision: IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION,
        contentType: "image/png",
        sha256: cutoutHash,
        width: 50,
        height: 50,
        maskMetrics: {
          instanceCount: 1,
          foregroundShare: 0.76,
          dominantInstanceShare: 1,
          edgeContactShare: 0.04,
        },
      });
      photos.push(photo.id);
    }
    const rear = photos[1];
    if (!rear) throw new Error("Missing synthetic back view");
    return rear;
  }

  const read = async (productId: ProductId) =>
    (
      await getDb(ctx.db)
        .select()
        .from(product)
        .where(eq(product.id, productId))
    )[0];

  it.each(["colorFamily", "title"] as const)(
    "keeps apparel photo field and swatch jobs quiet during an inventory shelf %s correction and its undo",
    async (field) => {
      const before = await apparelProduct({
        colorFamily: field === "colorFamily" ? "Red" : "Blue",
      });
      await attachPhotos(before.id);
      const owner = await insertFieldsFixture(ctx.db, "ledgerParty", {
        name: "Synthetic Wardrobe Owner",
        kind: "member",
        userId: ctx.actor.userId,
      });
      const location = await createLocationFixture(
        ctx.db,
        makeLocationInput(),
        ctx.actor,
      );
      const item = await insertInventoryEntry(
        ctx.db,
        {
          productId: before.id,
          locationId: location.entityId,
          amount: { value: 1, unit: "each" },
          ownershipMode: "explicit",
          ownerLedgerPartyId: owner.id,
        },
        ctx.actor,
      );
      const version = (await loadInventoryShelfVersions(ctx.db, [item.id])).get(
        item.id,
      );
      if (!version)
        throw new Error("Missing synthetic inventory shelf version");
      const queue = captureBackgroundQueue();
      const fillJobs = () =>
        queue.messages.filter(
          (job) =>
            job.version === 4 &&
            job.kind === "field_fill" &&
            job.recordId === before.id,
        );
      const correctedTitle = "Synthetic Wardrobe Renamed Garment";
      try {
        const saved = await editInventoryShelf(ctx.db, ctx.actor, {
          inventoryId: parseShortcodeFor("inventory", item.shortcode),
          version,
          requestId: crypto.randomUUID(),
          change: {
            kind: "correction",
            ...(field === "colorFamily"
              ? { colorFamily: "Blue" }
              : { title: correctedTitle }),
          },
        });
        expect(fillJobs()).toEqual([]);
        expect(await read(before.id)).toMatchObject({
          name: field === "title" ? correctedTitle : before.name,
          colorFamily: "Blue",
          secondaryColorFamily: null,
          colorSwatchHex: null,
        });
        await undoInventoryShelf(ctx.db, ctx.actor, {
          undoToken: saved.undoToken,
          requestId: crypto.randomUUID(),
        });
        expect(fillJobs()).toEqual([]);
        expect(await read(before.id)).toMatchObject({
          name: before.name,
          colorFamily: before.colorFamily,
          secondaryColorFamily: null,
          colorSwatchHex: null,
        });

        await updateProduct(
          ctx.db,
          before.id,
          { name: "Synthetic Generic Product Rename" },
          ctx.actor,
        );
        expect(fillJobs()).toHaveLength(1);
      } finally {
        queue.restore();
      }
    },
  );

  it("processes fresh compatible photos and leaves conflicting identities untouched", async () => {
    const matching = await apparelProduct();
    const mixed = await apparelProduct();
    const boot = await apparelProduct({ garmentType: "Boot" });
    const blueBoot = await apparelProduct({
      garmentType: "Boot",
      colorFamily: "Blue",
    });
    const frontAndBack = await attachPhotos(matching.id);
    const mixedViews = await attachPhotos(mixed.id, "Shirt");
    const bootViews = await attachPhotos(boot.id);
    const blueBootViews = await attachPhotos(blueBoot.id);
    const queue = captureBackgroundQueue();
    const getCutout = vi.fn(async () =>
      fromPartial<R2ObjectBody>({
        size: cutout.byteLength,
        arrayBuffer: async () => cutout,
      }),
    );
    try {
      for (const photoId of [
        frontAndBack,
        mixedViews,
        bootViews,
        blueBootViews,
      ]) {
        await queueGarmentPhotoFields(ctx.db, photoId);
      }
      const jobs = queue.messages.filter(
        (job) => job.version === 4 && job.kind === "field_fill",
      );
      expect(jobs).toHaveLength(4);
      await withCfEnv(
        fromPartial<Env>({ MEDIA_BUCKET: { get: getCutout } }),
        async () => {
          for (const job of jobs) await executeBackgroundJobV4(ctx.db, job);
        },
      );
      expect(getCutout).toHaveBeenCalledTimes(2);
      expect(await read(matching.id)).toMatchObject({
        garmentType: "Dress",
        colorFamily: "Blue",
        secondaryColorFamily: "White",
        colorSwatchHex: "#3874D1",
      });
      expect(await read(mixed.id)).toMatchObject({
        garmentType: null,
        colorFamily: null,
        secondaryColorFamily: null,
        colorSwatchHex: null,
      });
      expect(await read(boot.id)).toMatchObject({
        garmentType: "Boot",
        colorFamily: null,
        secondaryColorFamily: null,
        colorSwatchHex: null,
      });
      expect(await read(blueBoot.id)).toMatchObject({
        garmentType: "Boot",
        colorFamily: "Blue",
        secondaryColorFamily: null,
        colorSwatchHex: null,
      });
    } finally {
      queue.restore();
    }
  });
});
