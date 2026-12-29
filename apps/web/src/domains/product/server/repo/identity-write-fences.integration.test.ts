import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  entityExternalId,
  productCatalogLookup,
  qualitySnapshot,
  upcLookupCache,
} from "~/server/db/schema";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";
import {
  createProductFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

import { fillProductIdentityFromCatalog } from "../service/catalog-identity";
import { fillCatalogGtin } from "./catalog-identity";
import { claimCatalogLookups, finishCatalogLookup } from "./catalog-requests";
import { deleteProducts, readProductById, updateProduct } from "./crud";

describe("Product identity writes", () => {
  const ctx = withTestDb();

  it("reports when a Product disappears before either identity writer locks it", async () => {
    const item = await createProductFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic deleted catalog product" }),
      ctx.actor,
    );
    await deleteProducts(ctx.db, [item.entityId], ctx.actor);
    await expect(
      updateProduct(
        ctx.db,
        item.entityId,
        { name: "Synthetic edit" },
        ctx.actor,
      ),
    ).rejects.toMatchObject({ reason: "PRODUCT_NOT_FOUND" });
    await expect(
      fillCatalogGtin(
        ctx.db,
        {
          productId: item.entityId,
          gtin: "00012345678905",
          sourceUrl: null,
          expected: {
            gtins: [],
            shopifyVariantIds: [],
            publicUrls: [],
            kinds: [],
            recordedLineIdentifiers: 0,
            food: false,
          },
        },
        ctx.actor,
      ),
    ).resolves.toEqual({ status: "unchanged", reason: "product_deleted" });
  });
  it("accepts same-ingredient replay and refuses a stale candidate assignment", async () => {
    const linked = await insertFieldsFixture(ctx.db, "ingredient", {
      name: "Synthetic existing ingredient",
    });
    const contender = await insertFieldsFixture(ctx.db, "ingredient", {
      name: "Synthetic earlier candidate",
    });
    const item = await createProductFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic ingredient candidate" }),
      ctx.actor,
    );
    await updateProduct(
      ctx.db,
      item.entityId,
      { ingredientId: linked.id },
      ctx.actor,
    );
    const acceptCandidate = (ingredientId: typeof linked.id) =>
      updateProduct(
        ctx.db,
        item.entityId,
        { ingredientId },
        ctx.actor,
        async (_tx, row) => row.ingredientId,
        { ingredientLinkOnly: true },
      );
    await expect(acceptCandidate(linked.id)).resolves.toMatchObject({
      product: linked.id,
    });
    await expect(acceptCandidate(contender.id)).rejects.toMatchObject({
      reason: "CONSTRAINT_VIOLATION",
    });
    expect((await readProductById(ctx.db, item.entityId)).ingredient?.id).toBe(
      linked.shortcode,
    );
  });

  it.each([false, true])(
    "preserves both the promoted primary and the old primary URL (reverse=%s)",
    async (reverse) => {
      const first = {
        source: "gtin",
        kind: "gtin_14",
        externalId: "00012345678905",
      } as const;
      const second = {
        source: "gtin",
        kind: "gtin_14",
        externalId: "00036000291452",
      } as const;
      const item = await createProductFixture(
        ctx.db,
        makeProductInput({
          name: "Synthetic multi-barcode product",
          externalIds: [
            { ...first, isPrimary: true, url: null },
            { ...second, isPrimary: false, url: null },
          ],
        }),
        ctx.actor,
      );
      const edits = [
        { op: "replace", key: second, value: { isPrimary: true } },
        {
          op: "replace",
          key: first,
          value: { url: "https://example.test/old" },
        },
      ] as const;
      await updateProduct(
        ctx.db,
        item.entityId,
        { externalIds: reverse ? [...edits].reverse() : [...edits] },
        ctx.actor,
      );
      const rows = await getDb(ctx.db)
        .select()
        .from(entityExternalId)
        .where(eq(entityExternalId.entityId, item.entityId));
      expect(
        rows.find((row) => row.externalId === first.externalId),
      ).toMatchObject({
        isPrimary: false,
        url: "https://example.test/old",
      });
      expect(
        rows.find((row) => row.externalId === second.externalId)?.isPrimary,
      ).toBe(true);
    },
  );

  it("keeps an interrupted final catalog attempt fenced against late completion", async () => {
    const item = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic catalog lease product",
    });
    const db = getDb(ctx.db);
    await db.insert(productCatalogLookup).values({
      productId: item.id,
      evidence: "Synthetic lookup evidence",
      attempts: 4,
      nextAttemptAt: new Date(0),
    });
    const [claim] = await claimCatalogLookups(ctx.db, 1);
    expect(claim?.attempts).toBe(5);
    await db
      .update(productCatalogLookup)
      .set({ nextAttemptAt: new Date(0) })
      .where(eq(productCatalogLookup.productId, item.id));
    expect(await claimCatalogLookups(ctx.db, 1)).toEqual([]);
    await finishCatalogLookup(ctx.db, claim!, { status: "filled" });
    const [row] = await db.select().from(productCatalogLookup);
    expect(row).toMatchObject({
      outcome: { status: "failed", reason: "attempt_interrupted" },
      nextAttemptAt: null,
    });
  });

  it("finds cached EAN-8 evidence for a stored GTIN-14", async () => {
    const item = await createProductFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic EAN-8 product",
        barcode: "12345670",
      }),
      ctx.actor,
    );
    const db = getDb(ctx.db);
    await db.insert(qualitySnapshot).values({
      entityId: item.entityId,
      kind: "product",
      rulesVersion: storedEntryFor("product").rulesVersion,
      checks: { product_brand: "gap" },
    });
    await db.insert(upcLookupCache).values({
      upc: "12345670",
      name: "Synthetic EAN-8 catalog result",
      source: "manual",
      fetchedAt: new Date(0),
    });
    expect(
      await fillProductIdentityFromCatalog(ctx.db, [item.entityId], {
        ports: { lookupVariants: async () => [] },
      }),
    ).toEqual([
      {
        productId: item.entityId,
        status: "review",
        provider: "upc_catalog",
        reason: "UPC Synthetic EAN-8 catalog result",
      },
    ]);
  });
});
