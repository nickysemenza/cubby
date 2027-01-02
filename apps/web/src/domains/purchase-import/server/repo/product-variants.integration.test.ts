/**
 * Failures: an order line bound one vintage's purchase to another that shares
 * its barcode or name, dropped the Brand of a new size because a sibling had
 * the name, or aborted the money commit by filling a size its sibling already
 * holds.
 */
import { GTIN_KIND, GTIN_SOURCE } from "@cubby/schemas/external-id";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import type { ProductAttributes } from "@cubby/schemas/product-rating-profiles";
import type {
  ExtractedPurchaseLine,
  ImportWriterInput,
} from "@cubby/schemas/purchase-import";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { resolveProductIdentifierSource } from "~/domains/product/server/repo/product-identifier-source";
import {
  findProvenProducts,
  findUnstatedVariants,
} from "~/domains/product/server/repo/proven-identity";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import { entityExternalId, product } from "~/server/db/schema";
import { ensureExternalSources } from "~/server/generic/entity-links/repo/entity-external-ids";
import * as shortcodeResolver from "~/server/generic/shortcode/repo/shortcode-resolver";

import { prepareProductCandidates } from "../operations/import-orders";
import {
  lineProductResolver,
  resolveAcceptedReceiptProduct,
  resolvePreparedImportProducts,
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
  const line = (
    title: string,
    more: { size?: string; sku?: string; amount?: number } = {},
  ) => ({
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

  describe("same-order shared identifier resolution", () => {
    const SHARED_SKU = "SYN-RED-1";
    const checksum = "a".repeat(64);

    async function preparedOrderTarget(
      seller: { id: ReturnType<typeof parseEntityId<"vendor">>; name: string },
      lines: ExtractedPurchaseLine[],
    ) {
      const party = await insertFieldsFixture(ctx.db, "ledgerParty", {
        name: "Synthetic Member",
        kind: "member",
        userId: ctx.actor.userId,
      });
      const input: ImportWriterInput = {
        runId: parseEntityId("run", "00000000-0000-4000-8000-000000000001"),
        ledgerPartyId: party.id,
        vendorId: seller.id,
        vendorAccountId: null,
        source: {
          kind: "receipt_photo",
          externalKey: "synthetic:shared-sku-order",
          checksum,
        },
        extraction: {
          status: "ready",
          candidate: {
            orderId: "SYN-ORDER-1",
            orderedAt: "2026-09-20T12:00:00.000Z",
            merchant: seller.name,
            currency: "USD",
            printedGrandTotal: lines.reduce(
              (total, entry) => total + (entry.amount ?? 0),
              0,
            ),
            lines,
            payments: [],
            allShipmentsDelivered: true,
          },
        },
        primaryDocumentImageId: null,
        screenshotImageId: null,
      };
      return {
        purchaseId: null,
        capture: { orderKey: "syn-order-1", input },
      };
    }

    it("creates explicit new sibling variants on an unowned shared SKU without claiming it or mislinking a third line", async () => {
      const { seller, make } = await setup();
      const red2018 = await make(null, { vintage: "2018" });
      const lines = [
        line("Synthetic Red 2018", { sku: SHARED_SKU }),
        line("Synthetic Red 2019", { sku: SHARED_SKU, amount: 22 }),
        line("Synthetic Red 2020", { sku: SHARED_SKU, amount: 24 }),
      ];
      const target = await preparedOrderTarget(seller, lines);
      const resolved = await resolvePreparedImportProducts(
        ctx.db,
        seller.id,
        [
          {
            lineIndex: 0,
            line: lines[0]!,
            resolution: {
              kind: "existing",
              productId: parseShortcodeFor("product", red2018.shortcode),
            },
          },
          { lineIndex: 1, line: lines[1]!, resolution: { kind: "new" } },
          { lineIndex: 2, line: lines[2]!, resolution: { kind: "new" } },
        ],
        true,
        ctx.actor,
        target,
      );

      const id0 = resolved.products.get(0);
      const id1 = resolved.products.get(1);
      const id2 = resolved.products.get(2);
      expect(id0).toBe(red2018.id);
      expect(id1).toBeTruthy();
      expect(id2).toBeTruthy();
      expect(new Set([id0, id1, id2]).size).toBe(3);
      expect(resolved.createdProductIds).toEqual([id1, id2]);

      const rows = await getDb(ctx.db)
        .select({ id: product.id, name: product.name })
        .from(product);
      expect(new Map(rows.map((row) => [row.id, row.name]))).toEqual(
        new Map([
          [red2018.id, "Synthetic Red"],
          [id1!, "Synthetic Red 2019"],
          [id2!, "Synthetic Red 2020"],
        ]),
      );

      // Neither existing nor newly created variants may claim a SKU already
      // proven shared across distinct variants in the same order.
      const claims = await getDb(ctx.db)
        .select({
          entityId: entityExternalId.entityId,
          externalId: entityExternalId.externalId,
        })
        .from(entityExternalId)
        .where(eq(entityExternalId.externalId, SHARED_SKU));
      expect(claims).toEqual([]);
    });

    it("returns a structured conflict instead of an unhandled error when a new second variant reuses an already-owned SKU", async () => {
      const { seller, make } = await setup();
      const red2018 = await make(null, { vintage: "2018" });
      await withTransaction(ctx.db, async (tx) => {
        const source = await resolveProductIdentifierSource(tx, {
          vendorId: seller.id,
        });
        await ensureExternalSources(tx, [source]);
        await tx.insert(entityExternalId).values({
          entityId: red2018.id,
          entityKind: "product",
          source,
          kind: "retailer_sku",
          externalId: SHARED_SKU,
          isPrimary: true,
        });
      });

      const lines = [
        line("Synthetic Red 2018", { sku: SHARED_SKU }),
        line("Synthetic Red 2019", { sku: SHARED_SKU, amount: 22 }),
      ];
      const target = await preparedOrderTarget(seller, lines);
      await expect(
        resolvePreparedImportProducts(
          ctx.db,
          seller.id,
          [
            {
              lineIndex: 0,
              line: lines[0]!,
              resolution: {
                kind: "existing",
                productId: parseShortcodeFor("product", red2018.shortcode),
              },
            },
            { lineIndex: 1, line: lines[1]!, resolution: { kind: "new" } },
          ],
          true,
          ctx.actor,
          target,
        ),
      ).rejects.toMatchObject({
        reason: "CONSTRAINT_VIOLATION",
        message: expect.stringContaining(red2018.shortcode),
      });

      const rows = await getDb(ctx.db).select({ id: product.id }).from(product);
      expect(rows).toEqual([{ id: red2018.id }]);
    });

    it("reuses an exact matching variant or ordinary Product on the same SKU, and keeps a third unresolved line after a split from mislinking", async () => {
      const { seller, make } = await setup();
      const red2018 = await make(null, { vintage: "2018" });
      const exactLines = [
        line("Synthetic Red 2018", { sku: SHARED_SKU }),
        line("Synthetic Red 2018", { sku: SHARED_SKU }),
      ];
      const exactResolved = await resolvePreparedImportProducts(
        ctx.db,
        seller.id,
        [
          {
            lineIndex: 0,
            line: exactLines[0]!,
            resolution: {
              kind: "existing",
              productId: parseShortcodeFor("product", red2018.shortcode),
            },
          },
          { lineIndex: 1, line: exactLines[1]!, resolution: { kind: "new" } },
        ],
        true,
        ctx.actor,
        await preparedOrderTarget(seller, exactLines),
      );
      expect(exactResolved.products.get(0)).toBe(red2018.id);
      expect(exactResolved.products.get(1)).toBe(red2018.id);
      expect(exactResolved.createdProductIds).toEqual([]);

      // After a shared SKU resolves to both red2018 and a new red2019, a third
      // unresolved line stays null, a repeated 2019 new line reuses red2019,
      // and a repeated existing red2018 line binds cleanly without claiming SKU.
      const line0 = line("Synthetic Red 2018", { sku: SHARED_SKU });
      const line1 = line("Synthetic Red 2019", { sku: SHARED_SKU, amount: 22 });
      const line2 = line("Synthetic Red 2020", { sku: SHARED_SKU, amount: 24 });
      const line3 = line("Synthetic Red 2019", { sku: SHARED_SKU, amount: 22 });
      const line4 = line("Synthetic Red 2018", { sku: SHARED_SKU });
      const baseDecision = {
        lineKind: "principal" as const,
        variantDoubt: false,
        unresolvedReason: null,
        probability: 1,
        kitKind: "single" as const,
        reversalKind: null,
      };
      const existing2018 = {
        ...baseDecision,
        productId: red2018.id,
        promote: false,
        reviewedExisting: { retainedMatch: false },
      };
      const newLine = {
        ...baseDecision,
        productId: null,
        promote: true,
      };
      const unresolvedLine = {
        ...baseDecision,
        productId: null,
        promote: false,
        unresolvedReason: "unknown variant",
      };
      await withTransaction(ctx.db, async (tx) => {
        const resolver = lineProductResolver(
          tx,
          seller.id,
          [
            { line: line0, decision: existing2018 },
            { line: line1, decision: newLine },
            { line: line2, decision: unresolvedLine },
            { line: line3, decision: newLine },
            { line: line4, decision: existing2018 },
          ],
          { actor: ctx.actor },
        );
        expect(await resolver.resolve(line0, existing2018)).toBe(red2018.id);
        const created2019 = await resolver.resolve(line1, newLine);
        expect(created2019).toBeTruthy();
        expect(created2019).not.toBe(red2018.id);
        expect(await resolver.resolve(line2, unresolvedLine)).toBeNull();
        expect(await resolver.resolve(line3, newLine)).toBe(created2019);
        expect(await resolver.resolve(line4, existing2018)).toBe(red2018.id);
        await resolver.flush();
      });

      const claims = await getDb(ctx.db)
        .select({ externalId: entityExternalId.externalId })
        .from(entityExternalId)
        .where(eq(entityExternalId.externalId, SHARED_SKU));
      expect(claims).toEqual([]);
    });

    it("still reuses an ordinary Product across a shared SKU on the same order", async () => {
      const { seller, make } = await setup(null);
      const plain = await make(null, { vintage: "2018" });
      const lines = [
        line("Synthetic Red", { sku: "SYN-PLAIN-1" }),
        line("Synthetic Red", { sku: "SYN-PLAIN-1" }),
      ];
      const resolved = await resolvePreparedImportProducts(
        ctx.db,
        seller.id,
        [
          {
            lineIndex: 0,
            line: lines[0]!,
            resolution: {
              kind: "existing",
              productId: parseShortcodeFor("product", plain.shortcode),
            },
          },
          { lineIndex: 1, line: lines[1]!, resolution: { kind: "new" } },
        ],
        true,
        ctx.actor,
        await preparedOrderTarget(seller, lines),
      );
      expect(resolved.products.get(0)).toBe(plain.id);
      expect(resolved.products.get(1)).toBe(plain.id);
      expect(resolved.createdProductIds).toEqual([]);
    });

    it("resolves product shortcodes on the transaction handle inside withTransaction", async () => {
      const { seller, make } = await setup(null);
      const plain = await make(null, {});
      const lines = [line("Synthetic Red", { sku: "SYN-TX-1" })];
      const resolveSpy = vi.spyOn(shortcodeResolver, "resolveOrThrow");
      try {
        const prepared = await resolvePreparedImportProducts(
          ctx.db,
          seller.id,
          [
            {
              lineIndex: 0,
              line: lines[0]!,
              resolution: {
                kind: "existing",
                productId: parseShortcodeFor("product", plain.shortcode),
              },
            },
          ],
          true,
          ctx.actor,
          await preparedOrderTarget(seller, lines),
        );
        expect(prepared.products.get(0)).toBe(plain.id);
        expect(resolveSpy).toHaveBeenCalled();
        for (const [passedDb] of resolveSpy.mock.calls) {
          expect(passedDb).not.toBe(ctx.db);
        }

        resolveSpy.mockClear();
        const acceptedCode = await resolveAcceptedReceiptProduct(
          ctx.db,
          ctx.actor,
          seller.id,
          lines[0]!,
          {
            kind: "existing",
            productId: parseShortcodeFor("product", plain.shortcode),
          },
        );
        expect(acceptedCode).toBe(plain.shortcode);
        expect(resolveSpy).toHaveBeenCalled();
        for (const [passedDb] of resolveSpy.mock.calls) {
          expect(passedDb).not.toBe(ctx.db);
        }
      } finally {
        resolveSpy.mockRestore();
      }
    });
  });
});
