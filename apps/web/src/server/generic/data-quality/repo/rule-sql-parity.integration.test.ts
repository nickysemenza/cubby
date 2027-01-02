import {
  entityQualityCheckState,
  type EntityQualityCheckState,
} from "@cubby/schemas/data-quality-shape";
import type { ProductCategoryFeature } from "@cubby/schemas/product-category-fields";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { productCategory } from "~/server/db/schema";

import { storedEntryFor } from "./entry";
import { liveChecksOverlaySql } from "./stored";

const storedRows = z.array(
  z.object({
    id: z.string(),
    checks: z.record(z.string(), entityQualityCheckState),
    live: z.record(z.string(), entityQualityCheckState),
  }),
);

/**
 * Snapshot reads overlay these checks in SQL while the evaluator decides them
 * from facts. The two spellings must agree on every record, or a list badge
 * contradicts the record's own page.
 */
describe("checks decided in both SQL and TypeScript agree", () => {
  const ctx = withTestDb();

  const expectParity = async (entity: "product" | "vendor") => {
    const entry = storedEntryFor(entity);
    const { rows } = await unwrapDb(ctx.db).execute<Record<string, unknown>>(
      sql`SELECT ${entry.table.id} AS id, '{}'::jsonb ${liveChecksOverlaySql(entry)} AS checks,
        jsonb_build_object(${sql.join(
          Object.entries(entry.liveChecks!(entry.table)).map(
            ([key, state]) => sql`${key}::text, ${state}`,
          ),
          sql`, `,
        )}) AS live FROM ${entry.table} WHERE ${notDeleted(entry.table)}`,
    );
    const stored = new Map(storedRows.parse(rows).map((row) => [row.id, row]));
    const seen = new Map<string, Set<EntityQualityCheckState>>();
    const evaluated = await entry.evaluate(ctx.db, [...stored.keys()]);
    expect(evaluated.map((record) => record.id).sort()).toEqual(
      [...stored.keys()].sort(),
    );
    for (const record of evaluated) {
      const { checks: overlay, live } = stored.get(record.id)!;
      expect(record.checks).toMatchObject(overlay);
      expect(record.checks).toMatchObject(live);
      for (const [key, state] of Object.entries(overlay))
        seen.set(key, (seen.get(key) ?? new Set()).add(state));
    }
    return Object.fromEntries(
      [...seen].map(([key, states]) => [key, [...states].toSorted()]),
    );
  };
  const every = ["gap", "not_applicable", "pass"];

  it("for Products", async () => {
    const brand = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic brand",
    });
    // Seeded roots own each live feature; subcategories inherit it.
    const under = async (feature: ProductCategoryFeature, fields = {}) => {
      const [root] = await unwrapDb(ctx.db)
        .select({ id: productCategory.id })
        .from(productCategory)
        .where(eq(productCategory.feature, feature));
      const child = await insertFieldsFixture(ctx.db, "productCategory", {
        name: `Synthetic ${feature} ${JSON.stringify(fields)}`,
        parentId: root!.id,
        ...fields,
      });
      return child.id;
    };
    const categories = [
      null,
      await under("tools"),
      await under("food"),
      await under("tools", { commodity: true }),
      await under("software"),
      await under("subscriptions"),
      await under("services"),
      await under("tools", { deletedAt: new Date() }),
    ];
    const shelf = await insertFieldsFixture(ctx.db, "location", {
      name: "Synthetic shelf",
      type: "shelf",
    });
    const old = new Date("2020-01-01");
    for (const category of categories)
      for (const kind of [null, "durable", "consumable"] as const)
        for (const current of [true, false])
          for (const stocked of [true, false]) {
            const identified = kind !== "durable";
            const item = await insertFieldsFixture(ctx.db, "product", {
              name: `${category === null && kind === null && current ? "misc: " : ""}Synthetic ${category} ${kind} ${current} ${stocked}`,
              categoryId: category,
              kind,
              stockTracked: kind === "consumable" && current,
              brandId: identified ? brand.id : null,
              model: identified ? "MODEL" : " ",
              ...(current ? {} : { createdAt: old, updatedAt: old }),
            });
            if (stocked)
              await insertFieldsFixture(ctx.db, "inventory", {
                productId: item.id,
                locationId: shelf.id,
                amountValue: 1,
                amountUnit: "each",
              });
          }
    expect(await expectParity("product")).toEqual({
      product_brand: every,
      product_external_id: every,
      product_category: every,
      // Image presence is one shared SQL fact; no synthetic photo is attached.
      product_image: ["gap", "not_applicable"],
    });
  });

  it("for Vendors", async () => {
    for (const kind of ["business", "individual"] as const)
      for (const orderEvidence of [
        null,
        "not_expected",
        "online_account",
        "receipt_only",
      ] as const)
        for (const purchases of [0, 1, 3])
          for (const known of [true, false]) {
            const seller = await insertFieldsFixture(ctx.db, "vendor", {
              name: `Synthetic ${kind} ${orderEvidence} ${purchases} ${known}`,
              kind,
              orderEvidence,
              itemizationExpectation: known ? "required" : "unknown",
              website: known ? "https://example.com" : null,
              browserDomains: known ? ["example.com"] : [],
            });
            for (let index = 0; index < purchases; index++)
              await insertFieldsFixture(ctx.db, "purchase", {
                vendorId: seller.id,
              });
          }
    const house = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic brand owner",
    });
    await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic branded",
      brandId: house.id,
    });
    expect(await expectParity("vendor")).toEqual({
      vendor_order_evidence: every,
      vendor_order_evidence_conflict: ["gap", "pass"],
      vendor_logo: ["gap", "not_applicable"],
      vendor_website: every,
      vendor_capture_routing: every,
    });
  });
});
