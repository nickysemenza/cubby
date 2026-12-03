import { sql } from "drizzle-orm";
import { withTestDb } from "tooling/test-setup";
import { describe, expect, it } from "vitest";

import { setFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { product, suggestionTable } from "~/server/db/schema";
import { mergeProducts } from "~/server/domains/product/repo/merge";
import { productPairIdentityFingerprint } from "~/server/domains/product/repo/product-variant-evidence";
import {
  productFixture,
  recordId,
} from "~/server/domains/run/service/suggestion-sweep.fixtures";
import { findOrCreateVendor } from "~/server/domains/vendor/repo/vendor";

type PairIds = Parameters<typeof productPairIdentityFingerprint>[1];

const literal = (productId: string, value: string) => ({
  productId,
  sourceId: crypto.randomUUID(),
  field: "name",
  valueFingerprint: "synthetic-legacy",
  quote: value,
  start: 0,
  end: value.length,
  value,
  binding: "unambiguous",
  selectedVariant: null,
});
// A legacy variant receipt: the color words differ while models match.
const differentColor = (ids: PairIds) => ({
  dimensions: ["color", "size", "pack"].map((dimension) => ({
    dimension,
    first: dimension === "color" ? literal(ids[0], "blue") : null,
    second: dimension === "color" ? literal(ids[1], "red") : null,
    relation: dimension === "color" ? "different" : "unknown",
    decisions: [],
  })),
});

describe("retained Product variant conflict guard", () => {
  const ctx = withTestDb();
  const pair = async () => {
    const first = await productFixture(ctx, "Synthetic history first", {
      model: "SYNTH-SAME",
    });
    const second = await productFixture(ctx, "Synthetic history second", {
      model: "SYNTH-SAME",
    });
    const ids: PairIds = [
      await recordId(ctx.db, first.id, "product"),
      await recordId(ctx.db, second.id, "product"),
    ];
    return { first, second, ids };
  };
  const retainConflict = async (ids: PairIds, kind: "flag" | "variant") => {
    const [first, second] = [...ids].sort();
    const conflict = kind === "flag";
    const json = (value: unknown) => sql`${JSON.stringify(value)}::jsonb`;
    const fingerprint = await productPairIdentityFingerprint(ctx.db, ids);
    // Raw insert: the typed columns no longer name the retired family.
    await getDb(ctx.db).execute(sql`
      INSERT INTO "Suggestion" ("publicationKey", family, entity, "recordId",
        status, active, data, subject, judgment, evidence, fingerprint)
      VALUES (${`synthetic:historical:${crypto.randomUUID()}`}, ${"product_pair"},
        ${"product"}, ${first!}, ${"superseded"}, false,
        ${json({ otherId: second, conflict })},
        ${json({ kind: "product_pair", entity: "product", recordId: first, otherId: second })},
        ${json({ actionable: true, conflict })},
        ${json({
          conflict,
          signals: conflict ? {} : { variantEvidence: differentColor(ids) },
        })},
        ${fingerprint})`);
  };

  it.each(
    (["flag", "variant"] as const).flatMap((kind) =>
      [false, true].map((multiway) => ({ kind, multiway })),
    ),
  )(
    "refuses a same-model merge over recorded conflict atomically: %j",
    async ({ kind, multiway }) => {
      const { first, second, ids } = await pair();
      await retainConflict(ids, kind);
      const neutral = await productFixture(ctx, "Synthetic neutral keeper", {
        model: null,
      });
      const readPreserved = () =>
        Promise.all([
          getDb(ctx.db).select().from(product).orderBy(product.id),
          getDb(ctx.db)
            .select()
            .from(suggestionTable)
            .orderBy(suggestionTable.id),
        ]);
      const before = await readPreserved();
      await expect(
        mergeProducts(
          ctx.db,
          multiway
            ? { keepId: neutral.id, mergeIds: [first.id, second.id] }
            : { keepId: first.id, mergeIds: [second.id] },
          ctx.actor,
        ),
      ).rejects.toThrow(/Recorded variant conflict/);
      expect(await readPreserved()).toEqual(before);
    },
  );

  it("allows the merge once identity inputs change", async () => {
    const { first, second, ids } = await pair();
    await retainConflict(ids, "flag");
    const correctedBrand = await findOrCreateVendor(
      ctx.db,
      "Corrected synthetic maker",
    );
    for (const id of ids)
      await setFieldsFixture(ctx.db, "product", id, {
        brandId: correctedBrand,
      });
    await expect(
      mergeProducts(
        ctx.db,
        { keepId: first.id, mergeIds: [second.id] },
        ctx.actor,
      ),
    ).resolves.toBeDefined();
  });
});
