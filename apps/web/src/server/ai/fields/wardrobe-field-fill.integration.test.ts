import type { R2ObjectBody } from "@cloudflare/workers-types";
import {
  parseShortcodeFor,
  type ProductId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import type { GarmentPhotoObservation } from "@cubby/schemas/image-processing";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { fromPartial } from "@total-typescript/shoehorn";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { deleteColor, setColor } from "~/domains/color/server/repo/color";
import { setProductColor } from "~/domains/color/server/repo/color-read";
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
import type { ColorPorts } from "~/server/ai/fields/color-names";
import { withCfEnv } from "~/server/cf-env";
import { getDb } from "~/server/db/helpers/core";
import {
  aiAnalysis,
  image,
  imageDerivative,
  product,
  productCategory,
} from "~/server/db/schema";
import { color } from "~/server/db/tables/color";
import { captureBackgroundQueue } from "~/server/testing/background-queue";
import {
  createLocationFixture,
  insertEntityAttachments,
  makeLocationInput,
} from "~/server/testing/repo.fixtures";

import { insertFieldsFixture } from "./fields.fixtures";
import { runFieldFillJob } from "./fill-job";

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
      "brandId" | "color" | "colorFamily" | "garmentType"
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

  /** Run what a new photo analysis queues for each product. */
  async function fillFromPhotos(
    productIds: readonly ProductId[],
    meaning: ColorPorts["meaning"] = async () => ({
      family: "Blue",
      common: false,
      hex: null,
    }),
  ) {
    const views = [];
    for (const id of productIds) views.push(await attachPhotos(id));
    const queue = captureBackgroundQueue();
    try {
      for (const photoId of views)
        await queueGarmentPhotoFields(ctx.db, photoId);
      const jobs = queue.messages.flatMap((job) =>
        job.version === 4 && job.kind === "field_fill" ? [job] : [],
      );
      expect(jobs).toHaveLength(views.length);
      const getCutout = vi.fn(async () =>
        fromPartial<R2ObjectBody>({
          size: cutout.byteLength,
          arrayBuffer: async () => cutout,
        }),
      );
      await withCfEnv(
        fromPartial<Env>({ MEDIA_BUCKET: { get: getCutout } }),
        async () => {
          for (const job of jobs)
            await runFieldFillJob(ctx.db, job, {
              color: {
                meaning,
                titleColor: async () => ({ color: null, answerHash: "none" }),
              },
            });
        },
      );
    } finally {
      queue.restore();
    }
  }

  const noOwnColor = {
    colorFamily: null,
    secondaryColorFamily: null,
    colorSwatchHex: null,
  };

  it("fills the garment type from agreeing photos and never the product's own color", async () => {
    const matching = await apparelProduct();
    const boot = await apparelProduct({ garmentType: "Boot" });
    const blueBoot = await apparelProduct({
      garmentType: "Boot",
      colorFamily: "Blue",
    });
    await fillFromPhotos([matching.id, boot.id, blueBoot.id]);
    expect(await read(matching.id)).toMatchObject({
      garmentType: "Dress",
      ...noOwnColor,
    });
    expect(await read(boot.id)).toMatchObject({
      garmentType: "Boot",
      ...noOwnColor,
    });
    expect(await read(blueBoot.id)).toMatchObject({
      ...noOwnColor,
      garmentType: "Boot",
      colorFamily: "Blue",
    });
  });

  it("gives a named color's measured shade to the brand", async () => {
    const brandNamed = (name: string) =>
      insertFieldsFixture(ctx.db, "vendor", { name });
    const colorsOf = async (brand: { id: VendorId }) =>
      (
        await getDb(ctx.db)
          .select()
          .from(color)
          .where(eq(color.brandId, brand.id))
      ).map(({ name, family, hex, source }) => ({ name, family, hex, source }));
    const [guessed, stated, differs, dark, held, deleted] = [
      await brandNamed("Synthetic Guessed"),
      await brandNamed("Synthetic Stated"),
      await brandNamed("Synthetic Differs"),
      await brandNamed("Synthetic Dark"),
      await brandNamed("Synthetic Held"),
      await brandNamed("Synthetic Deleted"),
    ];
    const named = (brand: { id: VendorId }) =>
      apparelProduct({ brandId: brand.id, color: "Quiet Harbor" });
    const save = (
      brand: { shortcode: string },
      family: "Blue" | "Green" | "Black",
      source: "manufacturer" | "ai",
    ) =>
      setColor(
        ctx.db,
        {
          name: "Quiet Harbor",
          brandId: parseShortcodeFor("vendor", brand.shortcode),
          family,
          hex: null,
          source,
        },
        ctx.actor,
      );
    await save(stated, "Blue", "manufacturer");
    await save(differs, "Green", "ai");
    await save(dark, "Black", "ai");

    const filled = await named(guessed);
    // Nobody is on record for this shade, which is no reason to erase it.
    await getDb(ctx.db)
      .update(product)
      .set({ colorSwatchHex: "#000080" })
      .where(eq(product.id, filled.id));
    // Somebody deleted this one; photos do not bring it back.
    const { id: rejected } = await save(deleted, "Blue", "ai");
    await deleteColor(ctx.db, rejected, ctx.actor);
    const personal = await named(held);
    await setProductColor(
      ctx.db,
      {
        productId: parseShortcodeFor("product", personal.shortcode),
        own: { family: "Red", secondaryFamily: null, hex: "#AA0000" },
      },
      ctx.actor,
    );
    const others = [
      await named(stated),
      await named(differs),
      await named(dark),
      await named(deleted),
    ];
    await fillFromPhotos([
      filled.id,
      personal.id,
      ...others.map(({ id }) => id),
    ]);

    const measured = {
      name: "Quiet Harbor",
      family: "Blue",
      hex: "#3874D1",
      source: "photo",
    };
    expect(await colorsOf(guessed)).toEqual([measured]);
    expect(await colorsOf(held)).toEqual([measured]);
    // Never over a maker's fact, against the name's family, or for a shade
    // that light decides.
    expect(await colorsOf(stated)).toMatchObject([
      { hex: null, source: "manufacturer" },
    ]);
    expect(await colorsOf(differs)).toMatchObject([
      { family: "Green", hex: null, source: "ai" },
    ]);
    expect(await colorsOf(dark)).toMatchObject([{ hex: null, source: "ai" }]);
    expect(await colorsOf(deleted)).toHaveLength(1);
    expect(await read(filled.id)).toMatchObject({ colorSwatchHex: "#000080" });
    for (const item of others)
      expect(await read(item.id)).toMatchObject({
        color: "Quiet Harbor",
        ...noOwnColor,
      });
    expect(await read(personal.id)).toMatchObject({
      colorFamily: "Red",
      colorSwatchHex: "#AA0000",
    });
  });
});
