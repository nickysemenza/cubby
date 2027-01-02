import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { attachExistingImageToEntity } from "~/domains/image/server/repo/image";
import { attachPurchaseProducts } from "~/domains/purchase/server/repo/purchase-products";
import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { image, photoRunImage } from "~/server/db/schema";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { createImageFixture } from "~/server/testing/repo.fixtures";

import { loadEmbeddedSameBrandPhotoPurchaseCandidates } from "./product-identity-convergence";

describe("loadEmbeddedSameBrandPhotoPurchaseCandidates", () => {
  const ctx = withTestDb();

  it("includes photo-import products whose image source is not 'own'", async () => {
    const brand = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Visual Brand",
    });
    const photoOnly = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic Imported Photo Item",
      brandId: brand.id,
    });
    const purchaseOnly = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic Purchased Item",
      brandId: brand.id,
    });
    const purchaseRow = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: brand.id,
      date: "2026-04-01",
      statedTotal: 2_500n,
    });
    await attachPurchaseProducts(
      ctx.db,
      purchaseRow.id,
      [purchaseOnly.id],
      ctx.actor,
    );

    const photoImg = await createImageFixture(ctx.db, "synthetic-photo");
    const purchaseImg = await createImageFixture(ctx.db, "synthetic-purchase");
    const embeddedAt = new Date("2026-04-02T00:00:00.000Z");
    await getDb(ctx.db)
      .update(image)
      .set({ source: "catalog", photoEmbeddedAt: embeddedAt })
      .where(eq(image.id, photoImg.id));
    await getDb(ctx.db)
      .update(image)
      .set({ source: "catalog", photoEmbeddedAt: embeddedAt })
      .where(eq(image.id, purchaseImg.id));

    await attachExistingImageToEntity(
      ctx.db,
      {
        imageId: parseShortcodeFor("image", photoImg.shortcode),
        targetId: photoOnly.shortcode,
        purpose: "item",
      },
      ctx.actor,
    );
    await attachExistingImageToEntity(
      ctx.db,
      {
        imageId: parseShortcodeFor("image", purchaseImg.shortcode),
        targetId: purchaseOnly.shortcode,
        purpose: "item",
      },
      ctx.actor,
    );

    const party = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Visual Reviewer",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const runId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "photo_inventory",
      trigger: "manual",
      ledgerPartyId: party.id,
      execution: false,
    });
    await getDb(ctx.db).insert(photoRunImage).values({
      runId,
      imageId: photoImg.id,
      workKey: "synthetic-work-key",
      targetFingerprint: "synthetic-fp",
    });

    const candidates = await loadEmbeddedSameBrandPhotoPurchaseCandidates(
      ctx.db,
    );
    expect(candidates).toContainEqual({
      photoProductId: photoOnly.id,
      purchaseProductId: purchaseOnly.id,
      photoImageIds: [photoImg.id],
      purchaseImageIds: [purchaseImg.id],
    });
  });
});
