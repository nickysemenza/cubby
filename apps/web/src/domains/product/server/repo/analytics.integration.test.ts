import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { getDb } from "~/server/db/helpers/core";
import { location } from "~/server/db/schema";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";

import {
  findDuplicateUniqueProducts,
  getCategoryDistribution,
} from "./analytics";

describe("product analytics soft-deleted locations (Postgres integration)", () => {
  const ctx = withTestDb();

  it("excludes soft-deleted locations from duplicate unique products and category distribution", async () => {
    const category = await insertWithShortcode(ctx.db, "productCategory", {
      name: "Synthetic Analytics Category",
    });
    const liveLocA = await insertWithShortcode(ctx.db, "location", {
      name: "Synthetic Pantry A",
      type: "room",
    });
    const liveLocB = await insertWithShortcode(ctx.db, "location", {
      name: "Synthetic Pantry B",
      type: "room",
    });
    const deletedLoc = await insertWithShortcode(ctx.db, "location", {
      name: "Synthetic Retired Shelf",
      type: "room",
    });

    const falsePositiveCandidate = await insertWithShortcode(
      ctx.db,
      "product",
      {
        name: "Synthetic Unique Item One Live One Deleted",
        categoryId: category.id,
        expectedQuantity: 1,
      },
    );
    const genuineDuplicate = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic Unique Item Two Live One Deleted",
      categoryId: category.id,
      expectedQuantity: 1,
    });

    for (const [productId, locationId] of [
      [falsePositiveCandidate.id, liveLocA.id],
      [falsePositiveCandidate.id, deletedLoc.id],
      [genuineDuplicate.id, liveLocA.id],
      [genuineDuplicate.id, liveLocB.id],
      [genuineDuplicate.id, deletedLoc.id],
    ] as const) {
      await insertWithShortcode(ctx.db, "inventory", {
        productId,
        locationId,
        amountValue: 1,
        amountUnit: "each",
      });
    }

    await getDb(ctx.db)
      .update(location)
      .set({ deletedAt: new Date("2026-03-01T00:00:00.000Z") })
      .where(eq(location.id, deletedLoc.id));

    const duplicates = await findDuplicateUniqueProducts(ctx.db);
    expect(duplicates.map((row) => row.id)).toEqual([genuineDuplicate.id]);
    expect(
      duplicates[0]?.inventoryEntry.map((entry) => entry.location.id).sort(),
    ).toEqual([liveLocA.id, liveLocB.id].sort());

    const distribution = await getCategoryDistribution(ctx.db);
    const bucket = distribution.find(
      (entry) => entry.category?.id === category.shortcode,
    );
    expect(bucket).toBeDefined();
    expect(bucket?.locations.map((loc) => loc.id).sort()).toEqual(
      [liveLocA.id, liveLocB.id].sort(),
    );
    expect(bucket?.locations.some((loc) => loc.id === deletedLoc.id)).toBe(
      false,
    );
  });
});
