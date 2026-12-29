/**
 * Failures: an order line bound one vintage's purchase to another that shares
 * its barcode or name, dropped the Brand of a new size because a sibling had
 * the name, or aborted the money commit by filling a size its sibling already
 * holds.
 */
import { GTIN_KIND, GTIN_SOURCE } from "@cubby/schemas/external-id";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type { ProductAttributes } from "@cubby/schemas/product-rating-profiles";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import {
  findProvenProducts,
  findUnstatedVariants,
} from "~/domains/product/server/repo/proven-identity";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import { entityExternalId, product } from "~/server/db/schema";
import { ensureExternalSources } from "~/server/generic/entity-links/repo/entity-external-ids";

import { prepareProductCandidates } from "../operations/import-orders";
import {
  lineProductResolver,
  resolveAcceptedReceiptProduct,
  writableBrand,
} from "./writer";

const GTIN = "00036000291452";

describe("order lines beside Product variants", () => {
  const ctx = withTestDb();

  async function setup(ratingProfile: "wine" | null = "wine") {
    const category = await insertFieldsFixture(ctx.db, "productCategory", {
      name: "Synthetic cellar",
      ratingProfile,
    });
    const brand = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Maker",
    });
    const seller = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Shop",
    });
    const make = (
      size: string | null,
      attributes: ProductAttributes = {},
      name = "Synthetic Red",
    ) =>
      insertFieldsFixture(ctx.db, "product", {
        name,
        brandId: brand.id,
        categoryId: category.id,
        size,
        attributes,
      });
    const barcode = (entityId: string) =>
      withTransaction(ctx.db, async (tx) => {
        await ensureExternalSources(tx, [GTIN_SOURCE]);
        await tx.insert(entityExternalId).values({
          entityId,
          entityKind: "product",
          source: GTIN_SOURCE,
          kind: GTIN_KIND,
          externalId: GTIN,
          isPrimary: true,
        });
      });
    return { brand, seller, make, barcode };
  }
  const line = (title: string, more: { size?: string; sku?: string } = {}) => ({
    title,
    amount: 20,
    quantity: 1,
    lineKind: "principal" as const,
    costType: "materials" as const,
    ...more,
  });

  it("holds a barcode for review until the line names the variant", async () => {
    const { seller, make, barcode } = await setup();
    const red = await make(null, { vintage: "2018" });
    await barcode(red.id);
    const lookup = (name: string) =>
      findProvenProducts(ctx.db, { name, gtins: [GTIN] });
    expect(await lookup("Synthetic Red")).toMatchObject({
      status: "ambiguous",
      winner: null,
    });
    expect(await lookup("Synthetic Red 2018")).toMatchObject({
      status: "unique",
      winner: { productId: red.id },
    });
    expect(
      await findUnstatedVariants(ctx.db, { name: "Synthetic Red" }, [red.id]),
    ).toEqual(new Set([red.id]));

    const lines = [
      line("Synthetic Red", { sku: GTIN }),
      line("Synthetic Red 2018", { sku: GTIN }),
    ];
    const candidates = await prepareProductCandidates(ctx.db, seller.id, lines);
    expect(
      lines.map((entry) => {
        const found = candidates
          .get(entry)
          ?.find(({ productId }) => productId === red.shortcode);
        return [found?.proofTier === "proven", found?.mailCommitAccepts];
      }),
    ).toEqual([
      [false, false],
      [true, true],
    ]);
  });

  it("still lets an ordinary Product's barcode settle it", async () => {
    const { make, barcode } = await setup(null);
    const plain = await make(null, { vintage: "2018" });
    await barcode(plain.id);
    expect(
      await findProvenProducts(ctx.db, {
        name: "Synthetic Red",
        gtins: [GTIN],
      }),
    ).toMatchObject({ status: "unique", winner: { productId: plain.id } });
  });

  it("keeps the Brand of a new size, and drops it only for the same Product", async () => {
    const { brand, make } = await setup();
    const small = await make("375 ml", { vintage: "2018" });
    const brandFor = (
      identity: { size?: string; attributes?: ProductAttributes },
      except?: typeof small.id,
    ) =>
      withTransaction(ctx.db, (tx) =>
        writableBrand(
          tx,
          { name: "Synthetic Red", ...identity },
          brand.id,
          except,
        ),
      );
    const same = { size: "375 ml", attributes: { vintage: "2018" } };
    expect(await brandFor({ ...same, size: "750 ml" })).toBe(brand.shortcode);
    expect(await brandFor({ ...same, attributes: { vintage: "2019" } })).toBe(
      brand.shortcode,
    );
    expect(await brandFor(same)).toBeNull();
    expect(await brandFor(same, small.id)).toBe(brand.shortcode);
  });

  it("binds a line without filling a size that would duplicate a sibling", async () => {
    const { seller, make } = await setup(null);
    const bare = await make(null);
    await make("750 ml");
    const bound = line("Synthetic Red", { size: "750 ml" });
    const decision = {
      productId: bare.id,
      lineKind: "principal" as const,
      promote: false,
      variantDoubt: false,
      unresolvedReason: null,
      probability: 1,
      kitKind: "single" as const,
      reversalKind: null,
    };
    const resolved = await withTransaction(ctx.db, (tx) =>
      lineProductResolver(tx, seller.id, [{ line: bound, decision }], {
        actor: ctx.actor,
      }).resolve(bound, decision),
    );
    expect(resolved).toBe(bare.id);
    const [row] = await getDb(ctx.db)
      .select({ size: product.size })
      .from(product)
      .where(eq(product.id, bare.id));
    expect(row?.size).toBeNull();
  });

  describe("choosing an existing Product for a verified receipt", () => {
    const VINTAGE = { vintage: "2018" };
    it.each([
      {
        label: "refuses a barcode's holder when the title omits its variant",
        profile: "wine" as const,
        name: "Synthetic Red",
        title: "Synthetic Red",
        sku: GTIN,
        binds: false,
      },
      {
        label: "refuses the only namesake when the title omits its variant",
        profile: "wine" as const,
        name: "Synthetic Red",
        title: "Synthetic Red",
        binds: false,
      },
      {
        label: "refuses a namesake whose stored variant the title contradicts",
        profile: "wine" as const,
        name: "Synthetic Red 2019",
        title: "Synthetic Red 2019",
        sku: GTIN,
        binds: false,
      },
      {
        label: "binds a barcode's holder when the title names its variant",
        profile: "wine" as const,
        name: "Synthetic Red",
        title: "Synthetic Red 2018",
        sku: GTIN,
        binds: true,
      },
      {
        label: "binds the only namesake when the title names its variant",
        profile: "wine" as const,
        name: "Synthetic Red 2018",
        title: "Synthetic Red 2018",
        binds: true,
      },
      {
        label: "binds the only namesake of an ordinary Product",
        profile: null,
        name: "Synthetic Red",
        title: "Synthetic Red",
        binds: true,
      },
    ])("$label", async ({ profile, name, title, sku, binds }) => {
      const { seller, make, barcode } = await setup(profile);
      const red = await make(null, VINTAGE, name);
      await barcode(red.id);
      const resolved = await resolveAcceptedReceiptProduct(
        ctx.db,
        ctx.actor,
        seller.id,
        line(title, { sku }),
        {
          kind: "existing",
          productId: parseShortcodeFor("product", red.shortcode),
        },
      ).catch((error: Error) => error.message);
      expect(resolved).toMatch(
        binds ? new RegExp(`^${red.shortcode}$`) : /does not uniquely identify/,
      );
    });

    it("keeps an existing link without extending it to an unstated variant on the same order", async () => {
      const { seller, make } = await setup();
      const red = await make(null, VINTAGE);
      const bound = line("Synthetic Red", { sku: GTIN });
      const other = line("Synthetic Red 2019", { sku: GTIN });
      const decision = {
        productId: red.id,
        reviewedExisting: { retainedMatch: true },
        lineKind: "principal" as const,
        promote: false,
        variantDoubt: false,
        unresolvedReason: null,
        probability: 1,
        kitKind: "single" as const,
        reversalKind: null,
      };
      const unresolved = {
        ...decision,
        productId: null,
        reviewedExisting: undefined,
        unresolvedReason: "unknown variant",
      };
      await withTransaction(ctx.db, async (tx) => {
        const resolver = lineProductResolver(
          tx,
          seller.id,
          [
            { line: bound, decision },
            { line: other, decision: unresolved },
          ],
          {
            actor: ctx.actor,
            bindingOnly: true,
            verifyReceiptProduct: true,
          },
        );
        expect(await resolver.resolve(bound, decision)).toBe(red.id);
        expect(await resolver.resolve(other, unresolved)).toBeNull();
      });
    });
  });
});
