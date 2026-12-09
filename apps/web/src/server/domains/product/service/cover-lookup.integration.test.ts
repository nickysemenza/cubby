import {
  parseEntityId,
  parseEntityRef,
  parseShortcodeFor,
  type ProductId,
} from "@cubby/schemas/identifiers";
import { and, eq, isNull, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vitest";

import type { UPCLookupResponse } from "~/contracts/upc.contract";
import { getR2PublicUrl } from "~/server/clients/r2-public-url";
import type { UsdaFoodLookupPort } from "~/server/clients/usda";
import type { Database } from "~/server/db";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import { repositoryTransactionDatabase } from "~/server/db/repository-access.boundary";
import {
  auditLog,
  entityAttachment,
  image,
  productCoverLookup,
} from "~/server/db/schema";
import {
  associateImagesWithProduct,
  attachExistingImageToProduct,
  createPendingImageRecord,
  createUploadedImageRecord,
  detachImagesFromEntity,
} from "~/server/domains/image/repo/image";
import {
  createImageStorageService,
  productionImageStoragePorts,
} from "~/server/domains/image/repo/image-storage";
import {
  deleteProducts,
  updateProduct,
} from "~/server/domains/product/repo/crud";
import {
  createProductWithSideEffects,
  findOrCreateByUPC,
} from "~/server/domains/product/repo/write/product-orchestration";
import { createProductWriteActions } from "~/server/domains/product/repo/write/product-writes";
import { RecipeCostingService } from "~/server/domains/recipe/repo/recipe-costing";
import type { UsdaFoodBatchPort } from "~/server/domains/usda-food/repo/usda-helpers";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { makeProductInput } from "~/server/testing/repo.fixtures";
import { productCoverLookupPass } from "~/server/workflows/product-cover-lookup-pass";

import {
  type ProductCoverLookupPorts,
  runProductCoverLookupPage,
} from "./cover-lookup";

const ONE_PIXEL_PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  ),
  (character) => character.charCodeAt(0),
);
const CATALOG_URL = "https://catalog.example.com/covers/synthetic.png";

const usdaClient = (): UsdaFoodLookupPort & UsdaFoodBatchPort => ({
  findFood: async () => null,
  findFoodsBatch: async (lookups) => lookups.map(() => null),
});

const identity = (upc: string): UPCLookupResponse => ({
  upc,
  name: `Synthetic catalog item ${upc}`,
  manufacturer: "Synthetic Co",
  brand: null,
  category: null,
  description: null,
  priceDollars: null,
  imageUrl: CATALOG_URL,
  source: "upcitemdb",
  cached: false,
});

/**
 * Only the catalog provider, the image host and the object store are fake.
 * Staging, publication and cleanup run the production repository against the
 * real database.
 */
class CatalogSeams {
  readonly lookups: string[] = [];
  readonly uploads = new Map<string, number>();
  readonly deletedKeys: string[] = [];
  imageUrl: string | null | Error = CATALOG_URL;
  /** Runs while the provider is answering: the window a late result races. */
  duringLookup: (() => Promise<void>) | null = null;

  readonly storage = createImageStorageService({
    ...productionImageStoragePorts,
    objectStorage: {
      ...productionImageStoragePorts.objectStorage,
      upload: async ({ key, body }) => {
        this.uploads.set(key, body.byteLength);
      },
      deleteObject: async (key) => {
        this.deletedKeys.push(key);
      },
    },
    externalFetch: {
      ...productionImageStoragePorts.externalFetch,
      fetchResponse: async () =>
        new Response(new Uint8Array(ONE_PIXEL_PNG), {
          headers: { "content-type": "image/png" },
        }),
    },
  });

  readonly ports: ProductCoverLookupPorts = {
    imageUrlFor: async (code) => {
      this.lookups.push(code);
      await this.duringLookup?.();
      if (this.imageUrl instanceof Error) throw this.imageUrl;
      return this.imageUrl;
    },
    stage: (db, input) => this.storage.stageCatalogImage(db, input),
    discard: (db, staged) => this.storage.discardStagedCatalogImage(db, staged),
  };
}

describe("product.cover-lookup", () => {
  const ctx = withTestDb();

  const fenced = <T>(work: (tx: Database) => Promise<T>) =>
    repositoryTransactionDatabase(ctx.db, work);

  const runPage = (seams: CatalogSeams) =>
    runProductCoverLookupPage(ctx.db, seams.ports, fenced, { limit: 3 });

  const scanCreate = async (upc: string): Promise<ProductId> => {
    const result = await findOrCreateByUPC(
      ctx.db,
      usdaClient(),
      {
        lookup: async (code) => identity(code),
        lookupBatch: async () => new Map(),
      },
      upc,
      undefined,
      ctx.actor,
    );
    expect(result.created).toBe(true);
    const id = await resolveLiveShortcode(ctx.db, result.product.id, "product");
    if (!id) throw new Error("scan create left no live Product");
    return parseEntityId("product", id);
  };

  const request = async (productId: ProductId) => {
    const [row] = await getDb(ctx.db)
      .select()
      .from(productCoverLookup)
      .where(eq(productCoverLookup.productId, productId));
    return row;
  };

  const gallery = (productId: ProductId) =>
    getDb(ctx.db)
      .select({ imageId: entityAttachment.imageId })
      .from(entityAttachment)
      .where(
        and(
          eq(entityAttachment.entityId, productId),
          isNull(entityAttachment.deletedAt),
        ),
      );

  const makeDue = (productId: ProductId) =>
    getDb(ctx.db)
      .update(productCoverLookup)
      .set({ nextAttemptAt: sql`now()` })
      .where(eq(productCoverLookup.productId, productId));

  it("records the request inside the create and rolls back with it", async () => {
    const services = (db: Database) => ({
      db,
      product: createProductWriteActions(db, usdaClient()),
      recipeCosting: new RecipeCostingService(db, usdaClient()),
    });
    await expect(
      repositoryTransactionDatabase(ctx.db, async (tx) => {
        await createProductWithSideEffects(
          services(tx),
          makeProductInput({
            name: "Rolled back item",
            barcode: "012345678905",
          }),
          ctx.actor,
        );
        throw new Error("synthetic rollback");
      }),
    ).rejects.toThrow("synthetic rollback");
    expect(await getDb(ctx.db).select().from(productCoverLookup)).toEqual([]);

    // A committed create carries no provider port at all: it only records.
    const { entityId } = await repositoryTransactionDatabase(ctx.db, (tx) =>
      createProductWithSideEffects(
        services(tx),
        makeProductInput({ name: "Committed item", barcode: "012345678912" }),
        ctx.actor,
      ),
    );
    expect(await request(entityId)).toMatchObject({
      status: "pending",
      attempts: 0,
      lookupCode: "012345678912",
      gtin: "00012345678912",
    });
    expect(await gallery(entityId)).toEqual([]);
  });

  it("publishes a request whose wake was lost, capturing its endpoints once", async () => {
    // No HouseholdMachineryDO is bound here, so the save's wake went nowhere;
    // the page reads due rows directly, as the daytime repair run does.
    const productId = await scanCreate("036000291452");
    expect(await gallery(productId)).toEqual([]);
    const seams = new CatalogSeams();

    const page = await runPage(seams);
    expect(page).toMatchObject({ claimed: 1, failures: [], more: false });
    const settled = await request(productId);
    expect(settled).toMatchObject({
      status: "attached",
      attempts: 1,
      sourceUrl: CATALOG_URL,
      lastError: null,
    });
    expect(await gallery(productId)).toEqual([{ imageId: settled?.imageId }]);
    const [stored] = await getDb(ctx.db)
      .select({ status: image.status, source: image.source, key: image.key })
      .from(image)
      .where(eq(image.id, settled!.imageId!));
    expect(stored).toMatchObject({ status: "UPLOADED", source: "catalog" });
    expect([...seams.uploads.keys()]).toEqual([stored?.key]);
    expect(seams.deletedKeys).toEqual([]);
    const audits = await getDb(ctx.db)
      .select({ changes: auditLog.changes })
      .from(auditLog)
      .where(eq(auditLog.entityId, productId));
    expect(audits.map(({ changes }) => changes)).toContainEqual({
      images: { from: [], to: [settled?.imageId] },
    });

    expect(await runPage(seams)).toMatchObject({ claimed: 0 });
    expect(seams.lookups).toEqual(["036000291452"]);
  });

  it("restarts a running Pass when a create wakes it", () => {
    expect(productCoverLookupPass.activeStart).toBe("restart-now");
  });

  it("claims one request at a time and leaves the rest unspent past the slice deadline", async () => {
    const products = [
      await scanCreate("012000161155"),
      await scanCreate("012000161162"),
    ];
    const seams = new CatalogSeams();

    // An already-expired deadline still works the first request, then stops.
    const page = await runProductCoverLookupPage(ctx.db, seams.ports, fenced, {
      limit: 3,
      expired: () => true,
    });
    expect(page).toMatchObject({
      claimed: 1,
      failures: [],
      more: true,
      nextAt: null,
    });
    const rows = await Promise.all(products.map(request));
    expect(rows.map((row) => row?.status).toSorted()).toEqual([
      "attached",
      "pending",
    ]);
    const untouched = rows.find((row) => row?.status === "pending");
    expect(untouched).toMatchObject({ attempts: 0, lastError: null });
    expect(untouched!.nextAttemptAt!.getTime()).toBeLessThanOrEqual(Date.now());

    expect(await runPage(seams)).toMatchObject({ claimed: 1, more: false });
    expect(seams.lookups).toHaveLength(2);
  });

  it("refuses to share a PENDING or non-image Image into a Product gallery", async () => {
    const productId = await scanCreate("016000275270");
    const pending = await createPendingImageRecord(ctx.db, {
      key: `images/${crypto.randomUUID()}.png`,
      filename: "someone-elses-upload.png",
      contentType: "image/png",
      size: ONE_PIXEL_PNG.byteLength,
    });
    const document = await createUploadedImageRecord(ctx.db, {
      key: `images/${crypto.randomUUID()}.pdf`,
      filename: "manual.pdf",
      contentType: "application/pdf",
      size: 128,
    });

    for (const row of [pending, document])
      await expect(
        attachExistingImageToProduct(
          ctx.db,
          productId,
          parseEntityId("image", row.id),
          ctx.actor,
        ),
      ).rejects.toThrow("is not a live uploaded image");
    expect(await gallery(productId)).toEqual([]);
    const [stillPending] = await getDb(ctx.db)
      .select({ status: image.status })
      .from(image)
      .where(eq(image.id, pending.id));
    expect(stillPending).toEqual({ status: "PENDING" });
  });

  it("reuses an Image our bucket already holds instead of copying it", async () => {
    const key = `images/${crypto.randomUUID()}.png`;
    const existing = await createUploadedImageRecord(ctx.db, {
      key,
      filename: "shared-cover.png",
      contentType: "image/png",
      size: ONE_PIXEL_PNG.byteLength,
    });
    const productId = await scanCreate("042100005264");
    const seams = new CatalogSeams();
    seams.imageUrl = getR2PublicUrl(key);

    await runPage(seams);
    expect(await request(productId)).toMatchObject({
      status: "attached",
      imageId: existing.id,
    });
    expect(await gallery(productId)).toEqual([{ imageId: existing.id }]);
    expect(seams.uploads.size).toBe(0);
  });

  it("cancels a late result after an explicit gallery clear and discards its staging", async () => {
    const productId = await scanCreate("050000000012");
    const explicit = await createUploadedImageRecord(ctx.db, {
      key: `images/${crypto.randomUUID()}.png`,
      filename: "member-photo.png",
      contentType: "image/png",
      size: ONE_PIXEL_PNG.byteLength,
    });
    const seams = new CatalogSeams();
    seams.duringLookup = async () => {
      await associateImagesWithProduct(ctx.db, productId, [
        parseShortcodeFor("image", explicit.shortcode),
      ]);
      await withTransaction(ctx.db, (tx) =>
        detachImagesFromEntity(tx, parseEntityRef("product", productId), [
          parseEntityId("image", explicit.id),
        ]),
      );
    };

    expect(await runPage(seams)).toMatchObject({ claimed: 1, failures: [] });
    expect(await request(productId)).toMatchObject({
      status: "cancelled",
      imageId: null,
      lastError: "The Product's gallery was edited before its cover arrived",
    });
    expect(await gallery(productId)).toEqual([]);
    const [stagedKey] = [...seams.uploads.keys()];
    expect(seams.deletedKeys).toEqual([stagedKey]);
    expect(
      await getDb(ctx.db).select().from(image).where(eq(image.key, stagedKey!)),
    ).toEqual([]);
  });

  it("cancels a late result after the catalog code changes", async () => {
    const productId = await scanCreate("070847811169");
    const seams = new CatalogSeams();
    seams.duringLookup = async () => {
      await updateProduct(
        ctx.db,
        productId,
        { barcode: "070847811176" },
        ctx.actor,
      );
    };

    await runPage(seams);
    expect(await request(productId)).toMatchObject({
      status: "cancelled",
      lastError: "The Product's catalog code changed before its cover arrived",
    });
    expect(await gallery(productId)).toEqual([]);
    expect(seams.deletedKeys).toHaveLength(1);
  });

  it("cancels deleted Products before and after the provider answers", async () => {
    const late = await scanCreate("073141554138");
    const early = await scanCreate("073141554145");
    await deleteProducts(ctx.db, [early], ctx.actor);
    const seams = new CatalogSeams();
    seams.duringLookup = async () => {
      await deleteProducts(ctx.db, [late], ctx.actor);
    };

    await runPage(seams);
    expect(seams.lookups).toEqual(["073141554138"]);
    for (const productId of [early, late])
      expect(await request(productId)).toMatchObject({
        status: "cancelled",
        lastError: "The Product was deleted before its cover arrived",
      });
    expect(seams.deletedKeys).toHaveLength(1);
  });

  it("settles a code without an image once", async () => {
    const productId = await scanCreate("079400266149");
    const seams = new CatalogSeams();
    seams.imageUrl = null;

    await runPage(seams);
    await makeDue(productId);
    expect(await runPage(seams)).toMatchObject({ claimed: 0 });
    expect(await request(productId)).toMatchObject({ status: "no_image" });
    expect(seams.lookups).toHaveLength(1);
  });

  it("keeps provider failures visible and stops after the attempt cap", async () => {
    const productId = await scanCreate("085239311103");
    const seams = new CatalogSeams();
    seams.imageUrl = new Error("synthetic provider outage");

    const first = await runPage(seams);
    expect(first.failures.map((failure) => failure.message)).toEqual([
      "Cover lookup for 085239311103 failed: synthetic provider outage (attempt 1, will retry)",
    ]);
    const retrying = await request(productId);
    expect(retrying).toMatchObject({
      status: "pending",
      attempts: 1,
      lastError:
        "Cover lookup for 085239311103 failed: synthetic provider outage",
    });
    expect(retrying!.nextAttemptAt!.getTime()).toBeGreaterThan(Date.now());
    expect(first.nextAt).toEqual(retrying!.nextAttemptAt);
    // Not due yet: nothing is claimed early.
    expect(await runPage(seams)).toMatchObject({ claimed: 0 });

    for (let attempt = 2; attempt <= 5; attempt++) {
      await makeDue(productId);
      await runPage(seams);
    }
    expect(await request(productId)).toMatchObject({
      status: "failed",
      attempts: 5,
      nextAttemptAt: null,
    });
    await makeDue(productId);
    expect(await runPage(seams)).toMatchObject({ claimed: 0, nextAt: null });
    expect(seams.lookups).toHaveLength(5);
    expect(await gallery(productId)).toEqual([]);
  });
});
