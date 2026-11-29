import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test-setup";
import { describe, expect, it } from "vitest";

import { getDb, withTransaction } from "~/server/db/helpers/core";
import { entityExternalId, product } from "~/server/db/schema";
import { findProductExternalIdCollisions } from "~/server/domains/product/repo/external-id-collisions";
import { ensureExternalSources } from "~/server/generic/entity-links/repo/entity-external-ids";
import {
  createProductFixture,
  createProductIdentityFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

describe("product external-id ownership", () => {
  const ctx = withTestDb();

  it("names the single live owner of each identifier relative to the product being written", async () => {
    const owner = await createProductFixture(
      ctx.db,
      makeProductInput({ name: "ForgeWear trail shirt, blue, medium" }),
      ctx.actor,
    );
    const other = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "ForgeWear trail shirt, blue, large" }),
      ctx.actor,
    );
    await withTransaction(ctx.db, async (tx) => {
      await ensureExternalSources(tx, ["amazon"]);
      await tx.insert(entityExternalId).values({
        entityId: owner.entityId,
        entityKind: "product" as const,
        source: "amazon",
        kind: "asin",
        externalId: "B0OWNED001",
        isPrimary: true,
      });
    });
    const shortcode = async (id: typeof owner.entityId) =>
      parseShortcodeFor(
        "product",
        (
          await getDb(ctx.db)
            .select({ shortcode: product.shortcode })
            .from(product)
            .where(eq(product.id, id))
        )[0]!.shortcode,
      );
    const identifiers = [
      { source: "Amazon", kind: "asin", externalId: "B0OWNED001" },
      { source: "amazon", kind: "asin", externalId: "B0MISSING1" },
    ];

    const asOther = await findProductExternalIdCollisions(ctx.db, {
      productId: await shortcode(other.entityId),
      identifiers,
    });
    expect(asOther.results.map((row) => row.status)).toEqual([
      "owned_by_other",
      "missing",
    ]);
    expect(asOther.results[0]?.products).toEqual([
      {
        id: await shortcode(owner.entityId),
        name: "ForgeWear trail shirt, blue, medium",
      },
    ]);

    const asOwner = await findProductExternalIdCollisions(ctx.db, {
      productId: await shortcode(owner.entityId),
      identifiers,
    });
    expect(asOwner.results[0]?.status).toBe("owned_by_this");
    const unscoped = await findProductExternalIdCollisions(ctx.db, {
      identifiers,
    });
    expect(unscoped.results[0]?.status).toBe("unique");
  });
});
