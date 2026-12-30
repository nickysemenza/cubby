import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { getDb } from "~/server/db/helpers/core";
import { image } from "~/server/db/schema";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import {
  createImageFixture,
  insertEntityAttachments,
} from "~/server/testing/repo.fixtures";

import { productOperatorReport } from "./report-product-operator";

describe("Product operator image integrity", () => {
  const ctx = withTestDb();

  it("reports a hidden failure after the 24 displayed attachments", async () => {
    const product = await insertWithShortcode(ctx.db, "product", {
      name: "Example multi-image product",
    });
    const photos = await Promise.all(
      Array.from({ length: 25 }, (_, index) =>
        createImageFixture(ctx.db, `operator-file-${index}`, {
          storageStatus: index === 24 ? "missing" : "available",
          renderStatus: "verified",
        }),
      ),
    );
    await insertEntityAttachments(
      ctx.db,
      photos.map(({ id }, sortOrder) => ({
        imageId: id,
        entityId: product.id,
        sortOrder,
      })),
    );

    const report = await productOperatorReport(ctx.db, product.shortcode);
    const block = report.blocks.find(
      (block) => block.kind === "records" && block.key === "operator:images",
    );
    expect(block).toMatchObject({
      kind: "records",
      rows: photos
        .slice(0, 24)
        .map(({ shortcode }) => expect.objectContaining({ id: shortcode })),
    });
    expect(report.operator).toMatchObject({
      health: "error",
      summary: expect.stringContaining("1 file missing from storage"),
    });

    await getDb(ctx.db)
      .update(image)
      .set({ storageStatus: "available" })
      .where(eq(image.id, photos[24]!.id));
    expect(
      (await productOperatorReport(ctx.db, product.shortcode)).operator,
    ).toMatchObject({
      health: "ok",
      summary: "25 images verified",
    });
  });
});
