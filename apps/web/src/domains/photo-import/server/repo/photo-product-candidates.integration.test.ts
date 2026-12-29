import { GTIN_KIND, GTIN_SOURCE } from "@cubby/schemas/external-id";
import {
  parseShortcodeFor,
  userId,
  imageShortcode,
} from "@cubby/schemas/identifiers";
import type {
  PhotoGroupProposal,
  PhotoRunImage,
} from "@cubby/schemas/photo-import-run";
import { nullableWholeCentToMinor } from "@cubby/schemas/values/money";
import { fromPartial } from "@total-typescript/shoehorn";
import { eq } from "drizzle-orm";
import { TEST_HOME_SHORTCODE, withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { createUploadedImageRecord } from "~/domains/image/server/repo/image";
import { memberImport } from "~/domains/purchase-import/server/operations/order-import.fixtures";
import { acceptedOrders } from "~/domains/purchase-money/server/repo/accepted-order-read";
import { mergePurchases } from "~/domains/purchase/server/repo/purchase";
import {
  findOrCreateVendor,
  mergeVendors,
} from "~/domains/vendor/server/repo/vendor";
import type { DecisionPort } from "~/server/ai/decision-model";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { decideProductVariantComparisons } from "~/server/ai/semantic-decisions";
import { getDb } from "~/server/db/helpers/core";
import {
  entityExternalId,
  image,
  sourceOrderObservation,
  user,
  expense,
  purchase,
} from "~/server/db/schema";
import { ensureExternalSources } from "~/server/generic/entity-links/repo/entity-external-ids";
import {
  createInventoryFixture,
  createLocationFixture,
  makeLocationInput,
  createProductFixture,
  createProductIdentityFixture,
  insertEntityAttachments,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

import {
  loadPhotoProductEvidence,
  photoProductCandidates,
  findPhotoProductCandidates as queryPhotoProductCandidates,
} from "./photo-product-candidates";

describe("photo product candidates", () => {
  const ctx = withTestDb();
  const unknownVariant: DecisionPort = async (request) => {
    const criteria = request.questions.selection.criteria;
    const choice = Object.entries(criteria).find(
      ([, value]) => value === "color unknown; size unknown",
    )?.[0];
    if (!choice) throw new Error("Expected unknown variant option");
    const keys = Object.keys(criteria);
    return {
      answers: {
        selection: {
          type: "choice",
          choice,
          confidence: 0.99,
          probabilities: Object.fromEntries(
            keys.map((key) => [
              key,
              key === choice ? 0.99 : 0.01 / (keys.length - 1),
            ]),
          ),
        },
      },
    };
  };
  const findPhotoProductCandidates = (
    db: Parameters<typeof queryPhotoProductCandidates>[0],
    input: Parameters<typeof queryPhotoProductCandidates>[1],
    actor: Parameters<typeof queryPhotoProductCandidates>[2],
    port: DecisionPort = unknownVariant,
  ) =>
    queryPhotoProductCandidates(db, input, actor, (args) =>
      decideProductVariantComparisons({ ...args, port }),
    );

  // #2096: a descriptive brand/item query must recall what a narrow name lookup finds.
  it("recalls a footwear variant from a descriptive brand and item query", async () => {
    const brand = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Strider",
    });
    const trail = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic Strider Ridgeback Trail Shoe",
        brandId: brand.id,
      }),
      ctx.actor,
    );
    await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic Loafer Harbor Slip-On" }),
      ctx.actor,
    );
    const found = async (input: { name: string; brandName?: string }) =>
      (await findPhotoProductCandidates(ctx.db, input, ctx.actor)).map(
        (candidate) => candidate.id,
      );

    expect(await found({ name: "Ridgeback Trail Shoe" })).toContain(trail.id);
    // A typed brand name resolves to the Vendor, so the brand flag holds.
    const typed = await findPhotoProductCandidates(
      ctx.db,
      {
        name: "Synthetic Strider men's waterproof trail running shoes",
        brandName: "synthetic strider",
      },
      ctx.actor,
    );
    expect(typed.map((candidate) => candidate.id)).toContain(trail.id);
    expect(
      typed.find((candidate) => candidate.id === trail.id)?.match.brandMatches,
    ).toBe(true);
    // Leading generic words no longer crowd out the distinctive ones.
    expect(
      await found({ name: "Men's waterproof Ridgeback trail running shoes" }),
    ).toContain(trail.id);
  });

  // A model budget cap or OCR-derived title silently leaves otherwise eligible candidates unchecked.
  it("checks every retrieved candidate concurrently using stable name and identifier inputs", async () => {
    const brand = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Forge",
    });
    for (let index = 0; index < 21; index++)
      await createProductIdentityFixture(
        ctx.db,
        makeProductInput({
          name: `Synthetic Forge canvas boot blue ${index}`,
          brandId: brand.id,
        }),
        ctx.actor,
      );
    let compared = 0;
    const matches = await queryPhotoProductCandidates(
      ctx.db,
      {
        name: "Synthetic Forge canvas boot blue",
        brandId: parseShortcodeFor("vendor", brand.shortcode),
        evidenceTexts: [
          {
            source: "label_ocr",
            text: `${"Unrelated prose ".repeat(100)} FW-7744`,
          },
        ],
      },
      ctx.actor,
      async ({ comparisons }) => {
        compared = comparisons.length;
        expect(
          comparisons.every(
            (pair) =>
              pair.firstTitle === "Synthetic Forge canvas boot blue\nFW-7744",
          ),
        ).toBe(true);
        return comparisons.map((pair) => ({
          color: { relation: "unknown" },
          size: { relation: "unknown" },
          evidence: pair,
        }));
      },
    );
    expect(compared).toBe(21);
    expect(matches).toHaveLength(20);
    expect(
      matches.every((candidate) => candidate.duplicateStrength === "strong"),
    ).toBe(true);
  });

  // Selected evidence cannot depend on lexical retrieval or a successful inference.
  it("reads selected Product dates, vendor and capture time independently of ranking", async () => {
    const category = await insertWithShortcode(ctx.db, "productCategory", {
      name: "Synthetic evidence category",
      sortOrder: 0,
    });
    const item = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic selected object",
        notes: "Synthetic evidence notes",
        tags: ["synthetic"],
        categoryId: parseShortcodeFor("productCategory", category.shortcode),
      }),
      ctx.actor,
    );
    await ensureExternalSources(ctx.db, ["synthetic"]);
    await getDb(ctx.db).insert(entityExternalId).values({
      entityId: item.entityId,
      entityKind: "product",
      source: "synthetic",
      kind: "retailer_sku",
      externalId: "SYN-EVIDENCE-1",
      isPrimary: true,
    });
    const place = await createLocationFixture(
      ctx.db,
      makeLocationInput({
        name: "Synthetic evidence shelf",
        parentId: TEST_HOME_SHORTCODE,
      }),
      ctx.actor,
    );
    await createInventoryFixture(
      ctx.db,
      {
        productId: item.id,
        locationId: place.id,
        amount: { value: 2, unit: "each" },
      },
      ctx.actor,
    );
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic history store",
    });
    const order = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-08-03",
    });
    await insertWithShortcode(ctx.db, "expense", {
      purchaseId: order.id,
      productId: item.entityId,
      name: "Synthetic ordered line",
      date: "2026-09-04",
      cost: 4200n,
      productQuantity: 1,
      costType: "materials",
      trade: "other",
      lineKind: "principal",
      lineBasis: "item_line",
    });
    await insertWithShortcode(ctx.db, "expense", {
      productId: item.entityId,
      name: "Synthetic paid line",
      date: "2026-08-02",
      cost: 2100n,
      productQuantity: 1,
      costType: "materials",
      trade: "other",
      lineKind: "principal",
      lineBasis: "item_line",
    });
    const photo = await createUploadedImageRecord(ctx.db, {
      key: `images/${crypto.randomUUID()}-selected.jpg`,
      filename: "synthetic-selected.jpg",
      contentType: "image/jpeg",
      size: 100,
      source: "own",
    });
    await getDb(ctx.db)
      .update(image)
      .set({ capturedAt: new Date("2026-08-04T18:00:00.000Z") })
      .where(eq(image.id, photo.id));
    await insertEntityAttachments(ctx.db, {
      entityId: item.entityId,
      imageId: photo.id,
    });
    const evidence = (
      await loadPhotoProductEvidence(ctx.db, [item.entityId], ctx.actor)
    ).get(item.entityId);
    // One evidence read must supply comparison fields without separate Product reads.
    expect(evidence).toMatchObject({
      notes: "Synthetic evidence notes",
      fields: {
        tags: {
          current: { assignment: { kind: "value", value: ["synthetic"] } },
          result: {
            decision: { outcome: { kind: "value", value: ["synthetic"] } },
          },
        },
      },
      category: { name: "Synthetic evidence category" },
      externalIds: [
        expect.objectContaining({
          source: "synthetic",
          kind: "retailer_sku",
          externalId: "SYN-EVIDENCE-1",
          isPrimary: true,
        }),
      ],
      identifiers: ["SYN-EVIDENCE-1"],
    });
    expect(evidence).not.toHaveProperty("tags");
    expect(evidence).not.toHaveProperty("brandId");
    expect(evidence).not.toHaveProperty("brandName");
    expect(evidence?.purchaseLines).toEqual([
      expect.objectContaining({
        name: "Synthetic ordered line",
        date: "2026-08-03",
        dateLabel: "Ordered",
        vendor: "Synthetic history store",
        cost: 42,
      }),
      expect.objectContaining({
        name: "Synthetic paid line",
        date: "2026-08-02",
        dateLabel: "Paid",
        vendor: null,
        cost: 21,
      }),
    ]);
    expect(evidence?.purchaseLineCount).toBe(2);
    expect(evidence?.ownPhotos).toEqual([
      expect.objectContaining({ capturedAt: "2026-08-04T18:00:00.000Z" }),
    ]);
    expect(evidence?.quantity?.onHandUnits).toBe(2);
    expect(evidence?.inventoryEntries).toEqual([
      expect.objectContaining({
        location: expect.objectContaining({ name: "Synthetic evidence shelf" }),
      }),
    ]);
  });

  it("exposes only known accepted line selectors owned by the reviewing member", async () => {
    await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic candidate reviewer",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const item = await createProductFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic Outfit canvas shirt blue medium",
        brandId: await findOrCreateVendor(ctx.db, "Synthetic Outfit"),
      }),
      ctx.actor,
    );
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic outfit retailer",
    });
    await memberImport(ctx.db, ctx.actor, {
      key: "synthetic-photo-candidate-source",
      orders: [
        {
          stableOrderId: "synthetic-photo-candidate-source",
          vendorId: vendor.shortcode,
          source: {
            kind: "receipt_photo",
            externalKey: "synthetic:candidate-source",
            checksum: "a".repeat(64),
          },
          extraction: {
            status: "ready",
            candidate: {
              orderId: "SYNTHETIC-CANDIDATE",
              orderedAt: "2026-09-01T18:00:00Z",
              merchant: "Synthetic outfit retailer",
              currency: "USD",
              printedGrandTotal: 40,
              lines: [
                {
                  title: item.name,
                  amount: 40,
                  quantity: 2,
                  lineKind: "principal",
                },
              ],
              payments: [{ amount: 40 }],
              allShipmentsDelivered: true,
            },
          },
          resolutions: [{ kind: "existing", productId: item.id }],
        },
      ],
    });
    const [association] = await getDb(ctx.db)
      .select()
      .from(acceptedOrders)
      .limit(1);
    const [line] = await getDb(ctx.db).select().from(expense).limit(1);
    if (!association || !line)
      throw new Error("Known accepted fixture missing");
    const input = { name: item.name, brandName: "Synthetic Outfit" };
    const [known] = await findPhotoProductCandidates(ctx.db, input, ctx.actor);
    expect(known?.purchaseLines).toContainEqual(
      expect.objectContaining({
        expenseId: line.shortcode,
        acceptedSourceLines: [{ sourceOrderId: association.id, lineIndex: 0 }],
      }),
    );
    const otherReviewer = userId.parse(crypto.randomUUID());
    await getDb(ctx.db).insert(user).values({
      id: otherReviewer,
      name: "Other reviewer",
      email: "other-reviewer@synthetic.invalid",
      emailVerified: true,
    });
    const [otherMember] = await findPhotoProductCandidates(ctx.db, input, {
      ...ctx.actor,
      userId: otherReviewer,
    });
    expect(
      otherMember?.purchaseLines?.every(
        (row) => !row.acceptedSourceLines?.length,
      ),
    ).toBe(true);
  });

  it("keeps accepted photo line selectors discoverable across Purchase and Vendor merges without rewriting original evidence", async () => {
    await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic merge reviewer",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const item = await createProductFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic Outfit canvas shirt blue medium",
        brandId: await findOrCreateVendor(ctx.db, "Synthetic Outfit"),
      }),
      ctx.actor,
    );
    const originalVendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic original retailer",
    });
    await memberImport(ctx.db, ctx.actor, {
      key: "synthetic-photo-merge-source",
      orders: [
        {
          stableOrderId: "synthetic-photo-merge-source",
          vendorId: originalVendor.shortcode,
          source: {
            kind: "receipt_photo",
            externalKey: "synthetic:photo-merge-source",
            checksum: "d".repeat(64),
          },
          extraction: {
            status: "ready",
            candidate: {
              orderId: "SYNTHETIC-MERGE",
              orderedAt: "2026-09-01T18:00:00Z",
              merchant: "Synthetic original retailer",
              currency: "USD",
              printedGrandTotal: 40,
              lines: [
                {
                  title: item.name,
                  amount: 40,
                  quantity: 2,
                  lineKind: "principal",
                },
              ],
              payments: [{ amount: 40 }],
              allShipmentsDelivered: true,
            },
          },
          resolutions: [{ kind: "existing", productId: item.id }],
        },
      ],
    });
    const [association] = await getDb(ctx.db)
      .select()
      .from(acceptedOrders)
      .limit(1);
    const [originalPurchase] = await getDb(ctx.db)
      .select()
      .from(purchase)
      .limit(1);
    const [line] = await getDb(ctx.db).select().from(expense).limit(1);
    if (!association || !originalPurchase || !line)
      throw new Error("Synthetic accepted merge fixture missing");
    const [originalEvidence] = await getDb(ctx.db)
      .select()
      .from(sourceOrderObservation)
      .where(eq(sourceOrderObservation.id, association.id));
    const keeper = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: originalVendor.id,
    });
    await mergePurchases(
      ctx.db,
      {
        keepId: keeper.shortcode,
        mergeIds: [parseShortcodeFor("purchase", originalPurchase.shortcode)],
      },
      ctx.actor,
    );
    const keeperVendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic keeper retailer",
    });
    await mergeVendors(
      ctx.db,
      {
        keepId: parseShortcodeFor("vendor", keeperVendor.shortcode),
        mergeIds: [parseShortcodeFor("vendor", originalVendor.shortcode)],
      },
      ctx.actor,
    );
    const [candidate] = await findPhotoProductCandidates(
      ctx.db,
      { name: item.name, brandName: "Synthetic Outfit" },
      ctx.actor,
    );
    expect(candidate?.purchaseLines).toContainEqual(
      expect.objectContaining({
        expenseId: line.shortcode,
        purchaseId: keeper.shortcode,
        acceptedSourceLines: [{ sourceOrderId: association.id, lineIndex: 0 }],
      }),
    );
    const [unchanged] = await getDb(ctx.db)
      .select()
      .from(sourceOrderObservation)
      .where(eq(sourceOrderObservation.id, association.id));
    // Vendor merges re-index `factKeys` in place (replacing the retired FactKey table) without rewriting evidence.
    if (!originalEvidence)
      throw new Error("Synthetic source observation missing");
    expect(unchanged).toEqual({
      ...originalEvidence,
      factKeys: expect.any(Array),
    });
    // Settlement records the original owner; the merge redirect resolves it.
    expect(unchanged).toMatchObject({
      purchaseId: originalPurchase.id,
      vendorId: originalVendor.id,
    });
    const [current] = await getDb(ctx.db)
      .select()
      .from(acceptedOrders)
      .limit(1);
    expect(current).toMatchObject({
      id: association.id,
      purchaseId: keeper.id,
    });
  });

  it("returns existing variants and their own-photo provenance", async () => {
    const clean = await createProductFixture(
      ctx.db,
      makeProductInput({
        name: "ForgeWear pocket tee black small",
        brandId: await findOrCreateVendor(ctx.db, "ForgeWear"),
      }),
      ctx.actor,
    );
    const photographed = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "ForgeWear pocket tee black small duplicate",
        brandId: await findOrCreateVendor(ctx.db, "ForgeWear"),
      }),
      ctx.actor,
    );
    const photo = await createUploadedImageRecord(ctx.db, {
      key: `images/${crypto.randomUUID()}-own.jpg`,
      filename: "own.jpg",
      contentType: "image/jpeg",
      size: 100,
      source: "own",
    });
    await insertEntityAttachments(ctx.db, {
      entityId: photographed.entityId,
      imageId: photo.id,
    });

    const matches = await findPhotoProductCandidates(
      ctx.db,
      {
        name: "ForgeWear pocket tee black small",
        brandId: clean.brandId,
      },
      ctx.actor,
    );
    expect(matches[0]?.id).toBe(clean.id);
    expect(matches[0]?.match).toMatchObject({
      source: "catalog_name",
      sharedNameTerms: ["pocket", "tee"],
      brandMatches: true,
      variant: {
        color: { relation: "unknown" },
        size: { relation: "unknown" },
        evidence: {
          firstTitle: "ForgeWear pocket tee black small",
          secondTitle: expect.stringContaining(clean.name),
        },
      },
    });
    expect(
      matches.find((item) => item.id === photographed.id)?.hasOwnPhoto,
    ).toBe(true);
    expect(matches[0]?.quantity).toMatchObject({
      onHandUnits: null,
      quantityLedger: { expectedQuantity: 0 },
    });
    expect(matches[0]?.inventoryEntries).toEqual([]);
    expect(
      matches.find((item) => item.id === photographed.id)?.ownPhotos?.length,
    ).toBe(1);
  });

  it("finds an alias and an exact identifier observed on a label", async () => {
    const item = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "ForgeWear Q7",
        brandId: await findOrCreateVendor(ctx.db, "ForgeWear"),
        aliases: ["work boots"],
      }),
      ctx.actor,
    );
    await ensureExternalSources(ctx.db, ["synthetic"]);
    await getDb(ctx.db)
      .insert(entityExternalId)
      .values({
        entityId: item.entityId,
        entityKind: "product" as const,
        source: "synthetic",
        kind: "retailer_sku",
        externalId: "FW-7744",
        isPrimary: true,
      });
    const alias = await findPhotoProductCandidates(
      ctx.db,
      {
        name: "ForgeWear work boots",
        brandName: "ForgeWear",
      },
      ctx.actor,
    );
    expect(alias.some((candidate) => candidate.id === item.id)).toBe(true);
    const exact = await findPhotoProductCandidates(
      ctx.db,
      {
        name: "Unidentified footwear",
        evidenceTexts: [{ source: "label_ocr", text: "SKU FW-7744" }],
      },
      ctx.actor,
    );
    expect(exact[0]?.id).toBe(item.id);
    expect(exact[0]?.match.matchedIdentifiers).toEqual(["FW-7744"]);
    expect(exact[0]?.match.factors).toContainEqual({
      label: "Exact external identifier",
      points: expect.any(Number),
    });
  });

  // Failure: ranking proved again, from the shared barcode alone, a vintage
  // that the catalog proof had left for the member to choose.
  it.each([
    ["wine", "Synthetic Red", "inferred"],
    ["wine", "Synthetic Red 2019", "inferred"],
    ["wine", "Synthetic Red 2018", "proven"],
    [null, "Synthetic Red", "proven"],
  ] as const)(
    "in a %s category, a barcode makes the 2018 for “%s” %s",
    async (ratingProfile, name, proofTier) => {
      const category = await insertWithShortcode(ctx.db, "productCategory", {
        name: "Synthetic cellar",
        ratingProfile,
      });
      const red = await insertWithShortcode(ctx.db, "product", {
        name: "Synthetic Red",
        categoryId: category.id,
        attributes: { vintage: "2018" },
      });
      const gtin = {
        source: GTIN_SOURCE,
        kind: GTIN_KIND,
        externalId: "00036000291452",
      } as const;
      await ensureExternalSources(ctx.db, [GTIN_SOURCE]);
      await getDb(ctx.db)
        .insert(entityExternalId)
        .values({
          ...gtin,
          entityId: red.id,
          entityKind: "product",
          isPrimary: true,
        });
      const [candidate] = await findPhotoProductCandidates(
        ctx.db,
        { name, externalIds: [gtin] },
        ctx.actor,
      );
      const isProven = proofTier === "proven";
      expect(candidate).toMatchObject({
        id: red.shortcode,
        proofTier,
        provenBasis: isProven ? "gtin" : null,
      });
      expect(
        candidate?.match.factors?.some(
          ({ label }) => label === "Proven identity",
        ),
      ).toBe(isProven);
    },
  );

  it("shows returned, concession, and unknown-quantity lines without claiming the photo is absent", async () => {
    const item = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "ForgeWear tan work boots",
        brandId: await findOrCreateVendor(ctx.db, "ForgeWear"),
      }),
      ctx.actor,
    );
    for (const [name, cost, productQuantity] of [
      ["Boot purchase", 120, 2],
      ["Boot return", -60, 1],
      ["Price concession", -10, 0],
      ["Unspecified refund", -20, null],
    ] as const) {
      await insertWithShortcode(ctx.db, "expense", {
        name,
        cost: nullableWholeCentToMinor(cost),
        productQuantity,
        productId: item.entityId,
        date: "2026-01-05",
        costType: "materials",
        trade: "other",
        lineKind: "principal",
        lineBasis: "item_line",
      });
    }
    const [candidate] = await findPhotoProductCandidates(
      ctx.db,
      {
        name: "ForgeWear tan work boots",
        brandName: "ForgeWear",
      },
      ctx.actor,
    );
    expect(candidate?.quantity?.quantityLedger).toMatchObject({
      expectedQuantity: 1,
      acquiredUnits: 2,
      exitedUnits: 1,
      unknownExitLines: 1,
    });
    expect(
      candidate?.purchaseLines?.map((line) => [line.name, line.movement]),
    ).toEqual(
      expect.arrayContaining([
        ["Boot return", "exited"],
        ["Price concession", "adjusted"],
        ["Unspecified refund", "unknown"],
      ]),
    );
  });

  it("excludes packaging descriptions and images from candidate scoring and visual lookup while keeping printed text", async () => {
    const unrelatedDustBag = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic Velvet Drawstring Storage Pouch",
      }),
      ctx.actor,
    );
    const actualSatchel = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic Pebble Leather Satchel",
        model: "SAT-9912",
      }),
      ctx.actor,
    );
    await ensureExternalSources(ctx.db, ["synthetic"]);
    await getDb(ctx.db).insert(entityExternalId).values({
      entityKind: "product",
      entityId: actualSatchel.entityId,
      source: "synthetic",
      kind: "retailer_sku",
      externalId: "SAT-9912",
      isPrimary: true,
    });

    const packagingCode = imageShortcode.parse("IMG-PKG2");
    const itemCode = imageShortcode.parse("IMG-BAG2");
    const runImages: PhotoRunImage[] = [
      fromPartial<PhotoRunImage>({
        id: packagingCode,
        description: "Synthetic Velvet Drawstring Storage Pouch",
        recognizedText: "SKU SAT-9912",
      }),
      fromPartial<PhotoRunImage>({
        id: itemCode,
        description: "Structured black leather satchel",
        recognizedText: null,
      }),
    ];
    const visualCalls: string[][] = [];
    const visualLookup = async (ids: readonly string[]) => {
      visualCalls.push([...ids]);
      if (ids.includes(packagingCode)) {
        return {
          matches: new Map([[unrelatedDustBag.entityId, 0.99]]),
          unavailable: null,
        };
      }
      return { matches: new Map(), unavailable: null };
    };
    const proposal = fromPartial<PhotoGroupProposal>({
      groupKey: "satchel-group",
      images: [
        { id: packagingCode, purpose: "packaging" },
        { id: itemCode, purpose: "item" },
      ],
      product: {
        kind: "create",
        create: { name: "Unidentified bag" },
      },
      inventory: {
        locationId: parseShortcodeFor("location", TEST_HOME_SHORTCODE),
        locationName: "Home",
        quantity: 1,
        mode: "create",
      },
    });

    const withItem = await photoProductCandidates(
      ctx.db,
      proposal,
      runImages,
      ctx.actor,
      (args) =>
        decideProductVariantComparisons({ ...args, port: unknownVariant }),
      [],
      visualLookup,
    );
    expect(visualCalls).toEqual([[itemCode]]);
    expect(
      withItem.candidates.some(
        (candidate) => candidate.id === unrelatedDustBag.id,
      ),
    ).toBe(false);
    const matched = withItem.candidates.find(
      (candidate) => candidate.id === actualSatchel.id,
    );
    expect(matched?.match.matchedIdentifiers).toEqual(["SAT-9912"]);

    // Packaging-only group skips visual lookup altogether while keeping printed text.
    visualCalls.length = 0;
    const packagingOnly = await photoProductCandidates(
      ctx.db,
      {
        ...proposal,
        images: [{ id: packagingCode, purpose: "packaging" }],
      },
      runImages,
      ctx.actor,
      (args) =>
        decideProductVariantComparisons({ ...args, port: unknownVariant }),
      [],
      visualLookup,
    );
    expect(visualCalls).toEqual([]);
    expect(
      packagingOnly.candidates.some(
        (candidate) => candidate.id === unrelatedDustBag.id,
      ),
    ).toBe(false);
    expect(
      packagingOnly.candidates.find(
        (candidate) => candidate.id === actualSatchel.id,
      )?.match.matchedIdentifiers,
    ).toEqual(["SAT-9912"]);
  });
});
