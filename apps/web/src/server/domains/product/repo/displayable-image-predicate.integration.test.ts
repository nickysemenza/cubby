import {
  isDisplayableImageFile,
  type DisplayableFile,
} from "@cubby/schemas/image";
import { and, eq, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { withTestDb } from "tooling/test-setup";
import { describe, expect, it } from "vitest";

import { getDb } from "~/server/db/helpers/core";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import { image } from "~/server/db/schema";
import {
  displayableImageSql,
  displayableImageWhere,
} from "~/server/domains/image/repo/image-displayability";
import { selectUpcImageBackfill } from "~/server/domains/product/repo/write/product-orchestration";
import { setDataException } from "~/server/generic/data-quality/repo/exceptions";
import { findProductsWithUpcGaps } from "~/server/generic/problems/repo/detectors-product";
import { publishQualityFixtures } from "~/server/testing/quality.fixtures";
import {
  createImageFixture,
  createInventoryFixture,
  createLocationFixture,
  createProductFixture,
  insertEntityAttachments,
  makeLocationInput,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

import {
  countProductsWithNoImagesWithGtin,
  findProductsWithNoImages,
} from "./analytics";

// One "displayable Product image" definition (live attachment, live Image, not a
// label) must drive every worklist. These pin the divergences that existed when
// each caller hand-copied it, plus the backfill honouring `product_image`
// exceptions so a recorded dead end is not re-researched on every sweep.
describe("displayable Product image predicate", () => {
  const ctx = withTestDb();

  it("compiles the same exclusions as in-memory displayability", async () => {
    const files: DisplayableFile[] = [
      { contentType: "image/jpeg" },
      {
        contentType: "application/octet-stream",
        renderStatus: null,
        storageStatus: null,
      },
      { contentType: "application/pdf" },
      { contentType: "image/jpeg", renderStatus: "failed" },
      { contentType: "image/jpeg", storageStatus: "missing" },
      { contentType: "image/jpeg", storageStatus: "metadata_mismatch" },
    ];
    for (const file of files) {
      const result = await getDb(ctx.db).execute<{ displayable: boolean }>(sql`
        SELECT ${displayableImageSql("i")} AS displayable FROM
        (SELECT ${file.contentType}::text AS "contentType",
          ${file.renderStatus ?? null}::text AS "renderStatus",
          ${file.storageStatus ?? null}::text AS "storageStatus") i
      `);
      expect(result.rows[0]?.displayable).toBe(isDisplayableImageFile(file));
    }
    const stored = await createImageFixture(ctx.db, "synthetic-alias-check");
    const relational = await getDb(ctx.db).query.image.findMany({
      where: {
        RAW: (table: PgTable) =>
          relationalSql(
            table,
            and(eq(image.id, stored.id), displayableImageWhere),
          ),
      },
    });
    expect(relational.map((row) => row.id)).toContain(stored.id);
  });

  const stocked = async (name: string, upc: string) => {
    const shelf = await createLocationFixture(
      ctx.db,
      makeLocationInput({ name: `${name} shelf` }),
      ctx.actor,
    );
    const product = await createProductFixture(
      ctx.db,
      makeProductInput({ name, brandId: null, barcode: upc }),
      ctx.actor,
    );
    await createInventoryFixture(
      ctx.db,
      {
        productId: product.id,
        locationId: shelf.id,
        amount: { value: 1, unit: "each" },
        placement: "stock",
      },
      ctx.actor,
    );
    return product;
  };

  it("treats a soft-deleted Image as no image in the backfill selection and count", async () => {
    const product = await stocked("Deleted image product", "036000291452");
    const photo = await createImageFixture(ctx.db, "predicate-deleted");
    await insertEntityAttachments(ctx.db, {
      entityId: product.entityId,
      imageId: photo.id,
    });
    await getDb(ctx.db)
      .update(image)
      .set({ deletedAt: new Date() })
      .where(eq(image.id, photo.id));

    await publishQualityFixtures(ctx.db, "product");
    const noImages = await findProductsWithNoImages(ctx.db);
    expect(noImages.map((row) => row.id)).toContain(product.entityId);
    expect(await countProductsWithNoImagesWithGtin(ctx.db)).toBe(
      (await selectUpcImageBackfill(ctx.db)).length,
    );
  });

  it("does not let a label-only attachment count as the UPC-gap image", async () => {
    const product = await stocked("Label only product", "012345678905");
    const label = await createImageFixture(ctx.db, "predicate-label");
    await insertEntityAttachments(ctx.db, {
      entityId: product.entityId,
      imageId: label.id,
      purpose: "label",
    });

    await publishQualityFixtures(ctx.db, "product");
    const candidates = await findProductsWithUpcGaps(ctx.db);
    expect(
      candidates.find((row) => row.id === product.entityId)?.hasImage,
    ).toBe(false);
  });

  it("skips Products with an active product_image exception in the backfill", async () => {
    const open = await stocked("Open backfill product", "042100005264");
    const excepted = await stocked("Excepted backfill product", "036000291452");
    await setDataException(
      ctx.db,
      {
        entityId: excepted.id,
        check: "product_image",
        reason: "unavailable",
        note: "Discontinued; every listing retired.",
      },
      ctx.actor,
    );

    await publishQualityFixtures(ctx.db, "product");
    const selected = (await selectUpcImageBackfill(ctx.db)).map(
      (row) => row.productId,
    );
    expect(selected).toContain(open.entityId);
    expect(selected).not.toContain(excepted.entityId);
    expect(await countProductsWithNoImagesWithGtin(ctx.db)).toBe(
      selected.length,
    );
  });
});
