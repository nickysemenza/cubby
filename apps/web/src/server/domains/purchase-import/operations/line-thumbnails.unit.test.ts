import type { PurchaseId } from "@cubby/schemas/identifiers";
import { fromAny } from "@total-typescript/shoehorn";
import { describe, expect, it, vi } from "vite-plus/test";

import { upgradeShopifyThumbnailUrl } from "~/server/domains/product/repo/order-line-cover";

import { attachShopOrderLineThumbnails } from "./line-thumbnails";

const PRODUCT_ID = "00000000-0000-4000-8000-000000000001";
const PURCHASE_ID = fromAny<PurchaseId, string>(
  "00000000-0000-4000-8000-000000000003",
);

type Ports = Parameters<typeof attachShopOrderLineThumbnails>[2];
type Db = Parameters<typeof attachShopOrderLineThumbnails>[0];

const db = fromAny<Db, object>({});

/** Every line names one image-less Product; attached covers are recorded. */
function fakeCovers() {
  const attached: Array<{ productId: string; imageId: string }> = [];
  const covers: NonNullable<NonNullable<Ports>["covers"]> = {
    lineProduct: vi.fn(async () => PRODUCT_ID),
    hasCover: async () => false,
    attachCover: async ({ productId, imported }) => {
      attached.push({ productId, imageId: imported.imageId });
    },
  };
  return { covers, attached };
}

describe("upgradeShopifyThumbnailUrl", () => {
  it("strips Shopify size suffixes and keeps the query", () => {
    expect(
      upgradeShopifyThumbnailUrl(
        "https://cdn.shopify.com/s/files/1/0001/products/mug_compact_cropped.jpg?v=12",
      ),
    ).toBe("https://cdn.shopify.com/s/files/1/0001/products/mug.jpg?v=12");
    for (const suffix of ["_small", "_thumb", "_pico", "_icon", "_100x100"])
      expect(
        upgradeShopifyThumbnailUrl(
          `https://cdn.shopify.com/s/files/1/products/mug${suffix}.png`,
        ),
      ).toBe("https://cdn.shopify.com/s/files/1/products/mug.png");
  });

  it("leaves full-size and non-Shopify URLs alone", () => {
    expect(
      upgradeShopifyThumbnailUrl("https://cdn.shopify.com/files/mug.jpg"),
    ).toBeNull();
    expect(
      upgradeShopifyThumbnailUrl("https://cdn.example.test/mug_small.jpg"),
    ).toBeNull();
    expect(upgradeShopifyThumbnailUrl("not a url")).toBeNull();
  });
});

describe("line thumbnail import", () => {
  it("imports the full-resolution Shopify image first", async () => {
    const { covers, attached } = fakeCovers();
    const importImage = vi.fn(async () => ({
      imageId: "IMG-SYN1",
      created: true,
    }));

    await attachShopOrderLineThumbnails(
      db,
      {
        purchaseId: PURCHASE_ID,
        lines: [
          {
            title: "Synthetic Mug",
            imageUrl: "https://cdn.shopify.com/files/mug_compact_cropped.jpg",
          },
        ],
      },
      { importImage, covers },
    );

    expect(importImage).toHaveBeenCalledTimes(1);
    expect(importImage).toHaveBeenCalledWith(db, {
      sourceUrl: "https://cdn.shopify.com/files/mug.jpg",
      filenamePrefix: `order-line-${PRODUCT_ID}`,
    });
    expect(attached).toEqual([{ productId: PRODUCT_ID, imageId: "IMG-SYN1" }]);
  });

  it("falls back to the thumbnail when the upgraded URL fails", async () => {
    const { covers, attached } = fakeCovers();
    const importImage = vi
      .fn<NonNullable<Ports>["importImage"]>()
      .mockRejectedValueOnce(new Error("404"))
      .mockResolvedValueOnce({ imageId: "IMG-SYN2", created: false });

    await attachShopOrderLineThumbnails(
      db,
      {
        purchaseId: PURCHASE_ID,
        lines: [
          {
            title: "Synthetic Mug",
            imageUrl: "https://cdn.shopify.com/files/mug_small.jpg",
          },
        ],
      },
      { importImage, covers },
    );

    expect(
      importImage.mock.calls.map(([, params]) => params.sourceUrl),
    ).toEqual([
      "https://cdn.shopify.com/files/mug.jpg",
      "https://cdn.shopify.com/files/mug_small.jpg",
    ]);
    expect(attached).toEqual([{ productId: PRODUCT_ID, imageId: "IMG-SYN2" }]);
  });

  it("takes only Shopify CDN images and never throws on a failed fetch", async () => {
    const { covers, attached } = fakeCovers();
    const importImage = vi.fn(async () => {
      throw new Error("fetch failed");
    });

    await expect(
      attachShopOrderLineThumbnails(
        db,
        {
          purchaseId: PURCHASE_ID,
          lines: [
            { title: "Other host", imageUrl: "https://img.example.test/a.jpg" },
            { title: "No image" },
            { title: "Shop", imageUrl: "https://cdn.shopify.com/files/a.jpg" },
          ],
        },
        { importImage, covers },
      ),
    ).resolves.toBeUndefined();

    expect(importImage).toHaveBeenCalledTimes(1);
    expect(importImage).toHaveBeenCalledWith(db, {
      sourceUrl: "https://cdn.shopify.com/files/a.jpg",
      filenamePrefix: `order-line-${PRODUCT_ID}`,
    });
    expect(attached).toEqual([]);
  });

  it("never guesses a Product for a title two lines share", async () => {
    const { covers, attached } = fakeCovers();
    const importImage = vi.fn(async () => ({
      imageId: "IMG-SYN4",
      created: true,
    }));

    await attachShopOrderLineThumbnails(
      db,
      {
        purchaseId: PURCHASE_ID,
        lines: [
          { title: "Synthetic Tee", imageUrl: "https://cdn.shopify.com/s.jpg" },
          { title: "Synthetic Tee", imageUrl: "https://cdn.shopify.com/m.jpg" },
        ],
      },
      { importImage, covers },
    );

    expect(covers.lineProduct).not.toHaveBeenCalled();
    expect(importImage).not.toHaveBeenCalled();
    expect(attached).toEqual([]);
  });

  it("skips a Product that already has a cover", async () => {
    const { covers, attached } = fakeCovers();
    const importImage = vi.fn(async () => ({
      imageId: "IMG-SYN3",
      created: true,
    }));

    await attachShopOrderLineThumbnails(
      db,
      {
        purchaseId: PURCHASE_ID,
        lines: [
          { title: "Covered", imageUrl: "https://cdn.shopify.com/c.jpg" },
        ],
      },
      { importImage, covers: { ...covers, hasCover: async () => true } },
    );

    expect(importImage).not.toHaveBeenCalled();
    expect(attached).toEqual([]);
  });
});
