import { entityRefKey } from "@cubby/schemas/entity";
import { fieldEnvelopeFor, fieldValueOf } from "@cubby/schemas/field-envelope";
import { imageShortcode, parseEntityId } from "@cubby/schemas/identifiers";
import { rawLocationList } from "@cubby/schemas/location-raw-read";
import { recordSourceTransactionRecordsInput } from "@cubby/schemas/source-transaction-record";
import { eq, sql } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { appendDecisionFixtures } from "tooling/test/decision-fixtures";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { upsertCookbook } from "~/domains/cookbook/server/repo/cookbook";
import { createDevice } from "~/domains/device/server/repo/device";
import { createExpense } from "~/domains/expense/server/repo/crud";
import { updateBankTransactionsWhere } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import {
  createGardenEntry,
  createPlanting,
} from "~/domains/garden/server/repo/garden";
import { loadImageRepresentations } from "~/domains/image-processing/server/repo/image-representations";
import { IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION } from "~/domains/image-processing/server/repo/processor-policy";
import { createUploadedImageRecord } from "~/domains/image/server/repo/image";
import { hydrateImageReadProjection } from "~/domains/image/server/repo/image-read-projection";
import {
  getInventoryByLocationIds,
  readInventory,
} from "~/domains/inventory/server/repo/crud";
import {
  getLocationCoverImageUrlsByLocationIds,
  locationSearch,
} from "~/domains/location/server/repo/crud";
import { buildLocationTree } from "~/domains/location/server/repo/tree";
import {
  getProductImagesByProductIds,
  updateProduct,
} from "~/domains/product/server/repo/crud";
import {
  getProductCoverImageUrlsByProductIds,
  productScaffold,
} from "~/domains/product/server/repo/list-scaffold";
import {
  recordSourceTransactionRecords,
  updateSourceTransactionRecords,
} from "~/domains/transaction-import/server/repo/source-transaction-record";
import {
  listSourceTransactionRecords,
  resolveOccurrenceAccountForManualAcceptance,
} from "~/domains/transaction-import/server/repo/source-transaction-record.fixtures";
import { createFinancialEvidenceFixture } from "~/domains/transaction-import/server/repo/source-transaction-record.fixtures";
import { declaredListReadProjectionFromMetadata } from "~/entity/entity-list/list-read-demand-core";
import { locationRepositoryReadSchema } from "~/entity/generated/entity-schema-bindings.location.gen";
import { setFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { recordScopeKey as recordSubject } from "~/server/ai/fields/repo/provenance-keys";
import { getR2PublicUrl } from "~/server/clients/r2-public-url";
import { entityIdentity } from "~/server/db/entity-identity-schema";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import { mapImages } from "~/server/db/helpers/transform";
import {
  entityAttachment,
  financialTransaction,
  financialEvidenceAlias,
  sourceTransactionRecord,
  image,
  imageDerivative,
  vendor,
} from "~/server/db/schema";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { executeEntity } from "~/server/entity-kernel/execute";
import { listOperations } from "~/server/entity-kernel/list-operations";
import { loadEntityMetadata } from "~/server/entity-kernel/metadata/read.boundary";
import { loadDataQualities } from "~/server/generic/data-quality/repo/hydrate";
import {
  setEntityCoverPreference,
  setEntityImageHidden,
  setImageSubjectAssociations,
  setShipmentItemMemberships,
} from "~/server/generic/entity-links/repo/entity-media";
import { explainImageChain } from "~/server/generic/field-explanation/operations/field-explanation.server";
import {
  listReadPlan,
  selectedListProjection,
} from "~/server/generic/list/repo/list-projection";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { publishQualityFixtures } from "~/server/testing/quality.fixtures";
import {
  createIngredientFixture,
  createInventoryFixture,
  createLocationFixture,
  createPlantFixture,
  createProductIdentityFixture,
  makeCookbookExtraction,
  makeExpenseInput,
  makeLocationInput,
  makeProductInput,
  insertEntityAttachments,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

import {
  entityDisplayImagePresenceSql,
  loadDisplayImageSources,
  resolveEntityDisplayImageChainDetailed,
  resolveEntityDisplayMedia,
  resolveEntityDisplayCovers,
  resolvePublicEntityDisplayImages,
  resolveEntityDisplayImages,
  resolveEntityAttachments,
  withDisplayImages,
} from "./entity-display-image";

// One image per test row is enough to prove wiring; the ordering tests below
// use several. Every key is unique per call so the live `Image_key_key`
// index never collides across tests.
describe("entity display image resolver", () => {
  const ctx = withTestDb();

  it("borrows source logos through live transactions and retained historical evidence", async () => {
    const { record } = await createFinancialEvidenceFixture(ctx.db);
    const ref = {
      entityKind: "sourceTransactionRecord",
      entityId: record.shortcode,
    } as const;
    const key = entityRefKey(ref.entityKind, ref.entityId);
    expect(
      (await resolvePublicEntityDisplayImages(ctx.db, [ref])).get(key),
    ).toBeUndefined();
    const logo = await makeImage();
    const seller = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic linked seller",
    });
    await insertEntityAttachments(ctx.db, {
      entityId: seller.entityId,
      role: "logo",
      imageId: logo.id,
    });
    const purchase = await createRepoEntity(ctx, "purchase", {
      vendorId: seller.output.id,
      date: "2026-01-01",
    });
    const account = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic linked account",
    });
    const evidence = (await listSourceTransactionRecords(ctx.db, {})).data.find(
      (row) => row.id === record.shortcode,
    );
    if (!evidence) throw new Error("Synthetic source projection missing");
    await resolveOccurrenceAccountForManualAcceptance(
      ctx.db,
      evidence.id,
      account.output.id,
    );
    const transaction = await createRepoEntity(ctx, "financialTransaction", {
      accountId: account.output.id,
      kind: "purchase",
      status: "posted",
      amount: 1,
      postedDate: "2026-01-01",
      sourceRefs: [{ source: record.source, externalId: evidence.chargeKey }],
      allocations: [{ purchaseId: purchase.output.id, amount: 1 }],
    });
    expect(
      (await resolvePublicEntityDisplayImages(ctx.db, [ref])).get(key),
    ).toEqual(expectedImageUrl(logo));
    const retained = await recordSourceTransactionRecords(
      ctx.db,
      recordSourceTransactionRecordsInput.parse({
        import: {
          source: "synthetic-media-history",
          label: "Synthetic retained media",
          fingerprint: crypto.randomUUID(),
        },
        rows: [
          {
            rowPosition: 1,
            providerTransactionId: "synthetic-historical-media",
            accountDescriptor: "Synthetic retained account",
            statementDate: "2026-01-01",
            providerAmount: -1,
            rawDescription: "SYNTHETIC RETAINED MEDIA",
          },
        ],
      }),
      ctx.actor,
    );
    if (!retained.batchId) throw new Error("Synthetic retained import missing");
    const [historical] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord)
      .where(eq(sourceTransactionRecord.batchId, retained.batchId));
    if (!historical) throw new Error("Synthetic retained source missing");
    const retainedKey = `synthetic-media-${crypto.randomUUID()}`;
    // Tombstoned aliases remain visual history; they do not accept ownership.
    await getDb(ctx.db)
      .insert(financialEvidenceAlias)
      .values([
        {
          source: historical.source,
          kind: "legacyReference",
          value: retainedKey,
          observationId: historical.id,
          eventId: historical.eventId,
          provenanceKey: `${retainedKey}-observation`,
          provenance: { kind: "retained_legacy_binding" },
          scopeEvidence: {},
          deletedAt: new Date(),
        },
        {
          source: historical.source,
          kind: "transaction_ref",
          value: retainedKey,
          historicalTransactionId: transaction.entityId,
          provenanceKey: `${retainedKey}-transaction`,
          provenance: { kind: "retained_legacy_binding" },
          scopeEvidence: {},
          deletedAt: new Date(),
        },
      ]);
    const refs: Parameters<typeof resolveEntityDisplayMedia>[1] = [
      { entityKind: "sourceTransactionRecord", entityId: record.id },
      { entityKind: "sourceTransactionRecord", entityId: historical.id },
      { entityKind: "vendor", entityId: seller.entityId },
    ];
    const full = await resolveEntityDisplayMedia(ctx.db, refs);
    const covers = await resolveEntityDisplayCovers(ctx.db, refs);
    for (const entry of refs) {
      const entryKey = entityRefKey(entry.entityKind, entry.entityId);
      expect(full.displayImages.get(entryKey)).toMatchObject([
        expectedDisplayImage(logo),
      ]);
      expect(covers.displayCovers.get(entryKey)).toMatchObject({
        image: expectedDisplayImage(logo),
        count: entry.entityKind === "vendor" ? 1 : 0,
        coverMode: "auto",
      });
    }
    await updateBankTransactionsWhere(
      ctx.db,
      { deletedAt: new Date() },
      eq(financialTransaction.id, transaction.entityId),
    );
    expect(
      (await resolvePublicEntityDisplayImages(ctx.db, [ref])).get(key),
    ).toBeUndefined();
  });

  it("uses a supported unique merchant logo after confirmed images and rejects ambiguity", async () => {
    const merchant = `Synthetic merchant ${crypto.randomUUID()}`;
    const { record } = await createFinancialEvidenceFixture(ctx.db, {
      merchant,
    });
    const seller = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic inferred seller",
    });
    const logo = await makeImage();
    await insertEntityAttachments(ctx.db, {
      entityId: seller.entityId,
      role: "logo",
      imageId: logo.id,
    });
    const purchase = await createRepoEntity(ctx, "purchase", {
      vendorId: seller.output.id,
      date: "2026-01-01",
    });
    const account = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic merchant history",
    });
    const addHistory = (purchaseId: typeof purchase.output.id) =>
      createRepoEntity(ctx, "financialTransaction", {
        accountId: account.output.id,
        kind: "purchase",
        status: "posted",
        amount: 1,
        postedDate: "2026-01-01",
        merchant,
        notes: crypto.randomUUID(),
        allocations: [{ purchaseId, amount: 1 }],
      });
    const ref = {
      entityKind: "sourceTransactionRecord",
      entityId: record.shortcode,
    } as const;
    const key = entityRefKey(ref.entityKind, ref.entityId);
    await addHistory(purchase.output.id);
    expect(
      (await resolvePublicEntityDisplayImages(ctx.db, [ref])).get(key)?.url,
    ).toBe(getR2PublicUrl(logo.key));
    await addHistory(purchase.output.id);
    const presence = await getDb(ctx.db).execute(
      sql`SELECT ${await entityDisplayImagePresenceSql("sourceTransactionRecord", sql`${record.id}::uuid`)} AS present`,
      "objects",
    );
    expect(presence).toEqual([{ present: true }]);
    const otherSeller = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic competing seller",
    });
    const otherLogo = await makeImage();
    await insertEntityAttachments(ctx.db, {
      entityId: otherSeller.entityId,
      role: "logo",
      imageId: otherLogo.id,
    });
    const otherPurchase = await createRepoEntity(ctx, "purchase", {
      vendorId: otherSeller.output.id,
      date: "2026-01-01",
    });
    const evidence = (await listSourceTransactionRecords(ctx.db, {})).data.find(
      (row) => row.id === record.shortcode,
    );
    if (!evidence) throw new Error("Synthetic source projection missing");
    const history = await getDb(ctx.db).select().from(financialTransaction);
    await appendDecisionFixtures(
      ctx.db,
      ctx.actor,
      history.map((transaction) => ({
        channel: "identity",
        kind: "distinct",
        subject: `bank:${record.eventId}`,
        field: recordSubject("financialTransaction", transaction.id),
      })),
    );
    await updateSourceTransactionRecords(
      ctx.db,
      {
        selector: {
          source: evidence.source,
          externalIds: [evidence.externalId],
        },
        data: { accountId: account.output.id },
      },
      ctx.actor,
    );
    const confirmed = await createRepoEntity(ctx, "financialTransaction", {
      accountId: account.output.id,
      kind: "purchase",
      status: "posted",
      amount: 1,
      postedDate: "2026-01-01",
      sourceRefs: [{ source: record.source, externalId: evidence.chargeKey }],
      allocations: [{ purchaseId: otherPurchase.output.id, amount: 1 }],
    });
    expect(
      (await resolvePublicEntityDisplayImages(ctx.db, [ref])).get(key)?.url,
    ).toBe(getR2PublicUrl(otherLogo.key));
    await updateBankTransactionsWhere(
      ctx.db,
      { deletedAt: new Date() },
      eq(financialTransaction.id, confirmed.entityId),
    );
    await addHistory(otherPurchase.output.id);
    expect(
      (await resolvePublicEntityDisplayImages(ctx.db, [ref])).get(key),
    ).toBeUndefined();
  });

  const expectedRepresentations = (key: string) => {
    const original = getR2PublicUrl(key);
    return {
      original,
      transparent: null,
      preferred: original,
      preferredKind: "original" as const,
    };
  };

  const expectedDisplayImage = (record: {
    shortcode: string;
    key: string;
  }) => ({
    id: record.shortcode,
    ...expectedImageUrl(record),
  });

  const expectedImageUrl = (record: { key: string }) => ({
    url: getR2PublicUrl(record.key),
    representations: expectedRepresentations(record.key),
  });

  const makeImage = (
    overrides: Partial<Parameters<typeof createUploadedImageRecord>[1]> = {},
  ) =>
    createUploadedImageRecord(ctx.db, {
      key: `images/${crypto.randomUUID()}.jpg`,
      filename: "photo.jpg",
      contentType: "image/jpeg",
      size: 100,
      ...overrides,
    });

  it("replaces stale display representations for duplicate nested references", async () => {
    const owner = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic representation reuse" }),
      ctx.actor,
    );
    const photo = await makeImage();
    await insertEntityAttachments(ctx.db, {
      entityId: owner.entityId,
      imageId: photo.id,
      sortOrder: 0,
    });
    const stale = {
      id: photo.shortcode,
      url: getR2PublicUrl(photo.key),
      representations: expectedRepresentations("images/stale.jpg"),
    };
    const rows = await withDisplayImages(
      ctx.db,
      "product",
      [{ id: owner.entityId }],
      (row) => ({
        id: row.id,
        nested: [stale, { photo: stale }],
      }),
    );

    expect(rows).toMatchObject([
      {
        id: owner.entityId,
        nested: [
          expectedDisplayImage(photo),
          { photo: expectedDisplayImage(photo) },
        ],
        displayImages: [
          {
            ...expectedDisplayImage(photo),
            sourceClass: "own",
            ruleId: "own",
            ownerRef: null,
          },
        ],
      },
    ]);
  });

  it("prefetches non-displayable attachments without trusting their supplied representations", async () => {
    const owner = await createLocationFixture(
      ctx.db,
      makeLocationInput({ name: "Synthetic attachment shelf" }),
      ctx.actor,
    );
    const file = await makeImage({ contentType: "application/pdf" });
    await insertEntityAttachments(ctx.db, {
      entityId: owner.entityId,
      imageId: file.id,
      sortOrder: 0,
    });
    const row = {
      id: owner.entityId,
      shortcode: owner.id,
      images: mapImages([file]).map((image) => ({
        ...image,
        representations: expectedRepresentations("images/stale.jpg"),
      })),
    };
    const plan = listReadPlan<typeof row>(locationRepositoryReadSchema, {
      media: true,
      bindings: (bind) => [
        bind(rawLocationList.pick({ images: true }), (row) => ({
          images: row.images,
        })),
      ],
    });
    const projection = selectedListProjection(locationRepositoryReadSchema, [
      "images",
      "displayImages",
    ]);
    const early = plan.prefetch(ctx.db, [owner.entityId], projection);
    await Promise.all([
      early.page.stored,
      ...(early.media ? [early.media] : []),
      ...early.prefetchedBindings.values(),
    ]);
    expect(
      await plan.read(ctx.db, [row], projection, undefined, undefined, early),
    ).toMatchObject([
      {
        images: [
          {
            id: file.shortcode,
            representations: expectedRepresentations(file.key),
          },
        ],
        displayImages: [],
      },
    ]);
    expect(row.images[0]?.representations).toEqual(
      expectedRepresentations("images/stale.jpg"),
    );
  });

  it("hydrates missing nested image codes while preserving trusted preloads and tombstones", async () => {
    const preloadedPhoto = await makeImage();
    const missingPhoto = await makeImage();
    const deletedPhoto = await makeImage();
    await getDb(ctx.db)
      .update(image)
      .set({ deletedAt: new Date() })
      .where(eq(image.id, deletedPhoto.id));
    const preloaded = await loadImageRepresentations(ctx.db, [
      preloadedPhoto.shortcode,
    ]);
    const rawPhoto = {
      id: missingPhoto.shortcode,
      url: getR2PublicUrl(missingPhoto.key),
      representations: expectedRepresentations("images/stale.jpg"),
    };
    const rawDeleted = {
      id: deletedPhoto.shortcode,
      url: getR2PublicUrl(deletedPhoto.key),
    };
    const observedAt = new Date("2026-01-01T00:00:00Z");
    const complete = [expectedDisplayImage(preloadedPhoto)];
    const stalePreloaded = {
      id: preloadedPhoto.shortcode,
      url: getR2PublicUrl(preloadedPhoto.key),
      representations: expectedRepresentations("images/stale-preloaded.jpg"),
    };
    expect(
      await hydrateImageReadProjection(ctx.db, [stalePreloaded], preloaded),
    ).toEqual([expectedDisplayImage(preloadedPhoto)]);
    expect(stalePreloaded.representations).toEqual(
      expectedRepresentations("images/stale-preloaded.jpg"),
    );

    const hydrated = await hydrateImageReadProjection(
      ctx.db,
      {
        images: complete,
        nested: [rawPhoto, { photo: rawPhoto }, rawDeleted],
        scalars: [null, false, 13, "synthetic"],
        unrelated: { id: "PRD-2222", url: "synthetic", photo: rawPhoto },
        observedAt,
      },
      preloaded,
    );
    expect(hydrated).toEqual({
      images: complete,
      nested: [
        expectedDisplayImage(missingPhoto),
        { photo: expectedDisplayImage(missingPhoto) },
        rawDeleted,
      ],
      scalars: [null, false, 13, "synthetic"],
      unrelated: {
        id: "PRD-2222",
        url: "synthetic",
        photo: expectedDisplayImage(missingPhoto),
      },
      observedAt,
    });
    expect(hydrated.observedAt).toBe(observedAt);
    expect(preloaded.size).toBe(1);
    expect(rawPhoto.representations).toEqual(
      expectedRepresentations("images/stale.jpg"),
    );

    const empty: unknown[] = [];
    expect(await hydrateImageReadProjection(ctx.db, empty, preloaded)).toBe(
      empty,
    );
  });

  it("uses a linked product image for a device without image storage", async () => {
    const hardware = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic tablet" }),
      ctx.actor,
    );
    const photo = await makeImage();
    await insertEntityAttachments(ctx.db, {
      entityId: hardware.entityId,
      imageId: photo.id,
      sortOrder: 0,
    });
    const device = await createDevice(
      ctx.db,
      {
        name: "Test device",
        platform: "ios",
        productId: hardware.id,
      },
      ctx.actor,
    );

    const rows = await withDisplayImages(
      ctx.db,
      "device",
      [{ id: device.entityId }],
      (row) => ({ id: row.id }),
    );
    expect(rows[0]?.displayImages).toMatchObject([
      {
        ...expectedDisplayImage(photo),
        sourceClass: "catalog-reference",
        ruleId: "device.hardware",
        ownerRef: { entityKind: "product", entityId: hardware.id },
      },
    ]);

    const { images: chain } = await resolveEntityDisplayImageChainDetailed(
      ctx.db,
      {
        entityKind: "device",
        entityId: device.entityId,
      },
    );
    expect(chain).toMatchObject([
      {
        image: expectedDisplayImage(photo),
        priority: expect.any(Number),
        sourceId: hardware.entityId,
        sourceClass: "catalog-reference",
        ruleId: "device.hardware",
      },
    ]);
    expect(await loadDisplayImageSources(ctx.db, chain)).toEqual(
      new Map([
        [hardware.entityId, { entityKind: "product", entityId: hardware.id }],
      ]),
    );
  });

  describe("product", () => {
    it("uses a Brand logo through Products and their consumers, including quality presence", async () => {
      const brand = await createRepoEntity(ctx, "vendor", {
        name: "Synthetic CAD brand",
      });
      const logo = await makeImage();
      await insertEntityAttachments(ctx.db, {
        entityId: brand.entityId,
        imageId: logo.id,
        role: "logo",
      });
      const item = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({
          name: "Synthetic CAD subscription",
          brandId: brand.output.id,
        }),
        ctx.actor,
      );
      const brandedBin = await createLocationFixture(
        ctx.db,
        makeLocationInput({
          name: "Synthetic branded bin",
          productId: item.id,
        }),
        ctx.actor,
      );
      // Non-transitive policy: Location -> Product stops at Product's own photos
      // and does not inherit the Product's Brand logo.
      expect(
        (
          await getLocationCoverImageUrlsByLocationIds(ctx.db, [
            brandedBin.entityId,
          ])
        ).get(brandedBin.entityId),
      ).toBeUndefined();
      const picker = await locationSearch(
        ctx.db,
        { nameFilter: "Synthetic branded bin" },
        [],
        { pageIndex: 0, pageSize: 10 },
      );
      expect(picker.data[0]?.id).toBe(brandedBin.id);
      expect(picker.data[0]?.coverImage ?? null).toBeNull();
      const tree = await buildLocationTree(ctx.db);
      const locations = tree.flatMap((root) => [
        root,
        ...(root.children ?? []),
      ]);
      const binNode = locations.find(
        (location) => location.id === brandedBin.id,
      );
      expect(binNode).toBeDefined();
      expect(binNode?.displayImages ?? []).toEqual([]);
      const expense = await createRepoEntity(
        ctx,
        "expense",
        makeExpenseInput({ productId: item.id }),
      );
      const location = await createLocationFixture(
        ctx.db,
        makeLocationInput({ name: "Synthetic image shelf" }),
        ctx.actor,
      );
      const entry = await createInventoryFixture(
        ctx.db,
        {
          productId: item.id,
          locationId: location.id,
          amount: { value: 1, unit: "each" },
        },
        ctx.actor,
      );
      const inventoryRead = await getInventoryByLocationIds(ctx.db, [
        location.entityId,
      ]);
      expect(
        inventoryRead.find((row) => row.id === entry.id)?.product
          .displayImages[0]?.id,
      ).toBe(logo.shortcode);
      const inventoryDetail = await readInventory(ctx.db, entry.id);
      expect(inventoryDetail?.product.displayImages[0]?.id).toBe(
        logo.shortcode,
      );
      const refs = [
        { entityKind: "product" as const, entityId: item.entityId },
        { entityKind: "expense" as const, entityId: expense.entityId },
        { entityKind: "inventory" as const, entityId: entry.entityId },
      ];
      const images = await resolveEntityDisplayImages(ctx.db, refs);
      expect(
        refs.map((ref) =>
          images.get(entityRefKey(ref.entityKind, ref.entityId)),
        ),
      ).toEqual(refs.map(() => expectedImageUrl(logo)));
      const publicImages = await resolvePublicEntityDisplayImages(ctx.db, [
        { entityKind: "product", entityId: item.id },
      ]);
      expect(publicImages.get(entityRefKey("product", item.id))).toEqual(
        expectedImageUrl(logo),
      );
      const qualities = await loadDataQualities(ctx.db, "product", [
        item.entityId,
      ]);
      expect(qualities.has(item.entityId)).toBe(true);
      expect(
        qualities.get(item.entityId)?.gaps.map((gap) => gap.check),
      ).not.toContain("product_display_image");
      await publishQualityFixtures(ctx.db, "product");
      const stored = await loadDataQualities(
        ctx.db,
        "product",
        [item.entityId],
        "stored",
      );
      expect(stored.has(item.entityId)).toBe(true);
      expect(
        stored.get(item.entityId)?.gaps.map((gap) => gap.check),
      ).not.toContain("product_display_image");
      const label = await makeImage();
      await insertEntityAttachments(ctx.db, {
        entityId: item.entityId,
        imageId: label.id,
        purpose: "label",
      });
      expect(
        (await resolveEntityDisplayImages(ctx.db, refs)).get(
          entityRefKey("product", item.entityId),
        ),
      ).toEqual(expectedImageUrl(logo));
      const ownImage = await makeImage();
      await insertEntityAttachments(ctx.db, {
        entityId: item.entityId,
        imageId: ownImage.id,
      });
      expect(
        (await resolveEntityDisplayImages(ctx.db, refs)).get(
          entityRefKey("product", item.entityId),
        ),
      ).toEqual(expectedImageUrl(ownImage));
      await getDb(ctx.db)
        .update(image)
        .set({ storageStatus: "missing" })
        .where(eq(image.id, ownImage.id));
      expect(
        (await resolveEntityDisplayImages(ctx.db, refs)).get(
          entityRefKey("product", item.entityId),
        ),
      ).toEqual(expectedImageUrl(logo));
      await getDb(ctx.db)
        .update(vendor)
        .set({ deletedAt: new Date() })
        .where(eq(vendor.id, brand.entityId));
      expect((await resolveEntityDisplayImages(ctx.db, refs)).size).toBe(0);
      const missingQualities = await loadDataQualities(ctx.db, "product", [
        item.entityId,
      ]);
      expect(
        missingQualities.get(item.entityId)?.gaps.map((gap) => gap.check),
      ).toContain("product_display_image");
    });

    it("uses an Expense Vendor logo without Product or Purchase images", async () => {
      const vendor = await createRepoEntity(ctx, "vendor", {
        name: "Synthetic service seller",
      });
      const logo = await makeImage();
      await insertEntityAttachments(ctx.db, {
        entityId: vendor.entityId,
        imageId: logo.id,
        role: "logo",
      });
      const expense = await createRepoEntity(
        ctx,
        "expense",
        makeExpenseInput({ vendor: vendor.output.name }),
      );
      const images = await resolveEntityDisplayImages(ctx.db, [
        { entityKind: "expense", entityId: expense.entityId },
      ]);
      expect(images.get(entityRefKey("expense", expense.entityId))).toEqual(
        expectedImageUrl(logo),
      );
    });

    it("orders displayImages by sortOrder and excludes PDF, missing, and soft-deleted links", async () => {
      const p = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({ name: "Ordered Product" }),
        ctx.actor,
      );
      const imgA = await makeImage();
      const imgB = await makeImage();
      const imgC = await makeImage();
      const imgPdf = await makeImage({ contentType: "application/pdf" });
      const imgMissing = await makeImage({ storageStatus: "missing" });
      const imgSoftDeleted = await makeImage();

      const db = getDb(ctx.db);
      await insertEntityAttachments(db, [
        { entityId: p.entityId, imageId: imgA.id, sortOrder: 2 },
        { entityId: p.entityId, imageId: imgB.id, sortOrder: 0 },
        { entityId: p.entityId, imageId: imgC.id, sortOrder: 1 },
        { entityId: p.entityId, imageId: imgPdf.id, sortOrder: 3 },
        { entityId: p.entityId, imageId: imgMissing.id, sortOrder: 4 },
      ]);
      const [softDeletedLink] = await insertEntityAttachments(db, {
        entityId: p.entityId,
        imageId: imgSoftDeleted.id,
        sortOrder: 5,
      });
      await db
        .update(entityAttachment)
        .set({ deletedAt: new Date() })
        .where(eq(entityAttachment.id, softDeletedLink!.id));

      const rows = await withDisplayImages(
        ctx.db,
        "product",
        [{ id: p.entityId }],
        (row) => ({ id: row.id }),
      );

      expect(rows[0]?.displayImages).toMatchObject([
        expectedDisplayImage(imgB),
        expectedDisplayImage(imgC),
        expectedDisplayImage(imgA),
      ]);
    });

    it("hides label attachments from direct and borrowed covers while keeping items", async () => {
      const labelledProduct = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({ name: "Labelled product" }),
        ctx.actor,
      );
      const label = await makeImage();
      const item = await makeImage();
      await insertEntityAttachments(ctx.db, [
        {
          entityId: labelledProduct.entityId,
          imageId: label.id,
          sortOrder: 0,
          purpose: "label",
        },
        {
          entityId: labelledProduct.entityId,
          imageId: item.id,
          sortOrder: 1,
        },
      ]);
      const direct = await withDisplayImages(
        ctx.db,
        "product",
        [{ id: labelledProduct.entityId }],
        (row) => ({ id: row.id }),
      );
      expect(direct[0]?.displayImages).toMatchObject([
        expectedDisplayImage(item),
      ]);

      const context = entityKernelContextSchema.parse(
        createTestRequestContext(ctx.db, {
          auth: { userId: ctx.actor.userId },
        }),
      );
      const detail = await executeEntity(context, {
        action: "get",
        entity: "product",
        id: labelledProduct.id,
        missing: "error",
      });
      if (detail.action !== "get" || !detail.item)
        throw new Error("Expected Product detail");
      expect(fieldValueOf(detail.item.fields.images)).toMatchObject([
        { id: item.shortcode, purpose: "item" },
      ]);
      expect(detail.item.labelImages).toMatchObject([
        { id: label.shortcode, purpose: "label" },
      ]);
      expect(detail.item.attachments).toHaveLength(2);

      const ingredient = await createIngredientFixture(
        ctx.db,
        { name: "Labelled borrowed ingredient" },
        ctx.actor,
      );
      await setFieldsFixture(ctx.db, "product", labelledProduct.entityId, {
        ingredientId: ingredient.entityId,
      });
      const borrowed = await withDisplayImages(
        ctx.db,
        "ingredient",
        [{ id: ingredient.entityId }],
        (row) => ({ id: row.id }),
      );
      expect(borrowed[0]?.displayImages).toMatchObject([
        expectedDisplayImage(item),
      ]);
    });
  });

  describe("location", () => {
    it("prefers its own gallery, falling back to the identity product's images", async () => {
      const product = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({ name: "Shelf SKU" }),
        ctx.actor,
      );
      const productImg = await makeImage();
      await insertEntityAttachments(ctx.db, {
        entityId: product.entityId,
        imageId: productImg.id,
        sortOrder: 0,
      });

      const location = await createLocationFixture(
        ctx.db,
        makeLocationInput({ name: "Bin A", productId: product.id }),
        ctx.actor,
      );
      const locationImg = await makeImage();
      await insertEntityAttachments(ctx.db, {
        entityId: location.entityId,
        imageId: locationImg.id,
        sortOrder: 0,
      });

      const rows = await withDisplayImages(
        ctx.db,
        "location",
        [{ id: location.entityId }],
        (row) => ({ id: row.id }),
      );

      // Own photos keep the location gallery clean without appending catalog fallbacks.
      expect(rows[0]?.displayImages).toMatchObject([
        {
          ...expectedDisplayImage(locationImg),
          sourceClass: "own",
          ruleId: "own",
        },
      ]);
    });

    it("borrows a stocked product's cover when the bin has no photo of its own", async () => {
      const stocked = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({ name: "Synthetic hex bits" }),
        ctx.actor,
      );
      const stockedImg = await makeImage();
      await insertEntityAttachments(ctx.db, {
        entityId: stocked.entityId,
        imageId: stockedImg.id,
        sortOrder: 0,
      });
      const identity = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({ name: "Synthetic packout drawer" }),
        ctx.actor,
      );
      const identityImg = await makeImage();
      await insertEntityAttachments(ctx.db, {
        entityId: identity.entityId,
        imageId: identityImg.id,
        sortOrder: 0,
      });
      const bin = await createLocationFixture(
        ctx.db,
        makeLocationInput({ name: "Synthetic bits drawer" }),
        ctx.actor,
      );
      const drawer = await createLocationFixture(
        ctx.db,
        makeLocationInput({
          name: "Synthetic named drawer",
          productId: identity.id,
        }),
        ctx.actor,
      );
      await createInventoryFixture(
        ctx.db,
        {
          productId: stocked.id,
          locationId: bin.id,
          amount: { value: 1, unit: "each" },
        },
        ctx.actor,
      );
      await createInventoryFixture(
        ctx.db,
        {
          productId: stocked.id,
          locationId: drawer.id,
          amount: { value: 1, unit: "each" },
        },
        ctx.actor,
      );

      const rows = await withDisplayImages(
        ctx.db,
        "location",
        [{ id: bin.entityId }, { id: drawer.entityId }],
        (row) => ({ id: row.id }),
      );

      expect(rows.map((row) => row.id)).toEqual([
        bin.entityId,
        drawer.entityId,
      ]);
      expect(rows[0]?.displayImages[0]).toMatchObject({
        ...expectedDisplayImage(stockedImg),
        sourceClass: "context",
        ruleId: "location.inventory.product",
      });
      // Identity product (catalog-reference) wins over stocked context without appending context.
      const drawerImages = rows[1]?.displayImages ?? [];
      expect(drawerImages).toHaveLength(1);
      expect(drawerImages[0]).toMatchObject({
        ...expectedDisplayImage(identityImg),
        sourceClass: "catalog-reference",
        ruleId: "location.product",
      });
    });
  });

  describe("direct attachments", () => {
    it("preserves file/status metadata and deterministic order while excluding tombstones", async () => {
      const owner = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({ name: "Attachment policy product" }),
        ctx.actor,
      );
      const associationTime = new Date("2026-09-16T12:00:00.000Z");
      const records = await Promise.all([
        insertWithShortcode(ctx.db, "image", {
          id: parseEntityId("image", "00000000-0000-4000-8000-0000000001a1"),
          key: `images/${crypto.randomUUID()}.heic`,
          filename: "pending.heic",
          contentType: "image/heic",
          size: 101,
          status: "PENDING",
        }),
        insertWithShortcode(ctx.db, "image", {
          id: parseEntityId("image", "00000000-0000-4000-8000-0000000001a2"),
          key: `images/${crypto.randomUUID()}.bin`,
          filename: "legacy.bin",
          contentType: "application/octet-stream",
          size: 102,
          status: "UPLOADED",
          renderStatus: "failed",
          storageStatus: "missing",
        }),
        insertWithShortcode(ctx.db, "image", {
          id: parseEntityId("image", "00000000-0000-4000-8000-0000000001a3"),
          key: `images/${crypto.randomUUID()}.pdf`,
          filename: "receipt.pdf",
          contentType: "application/pdf",
          size: 103,
          status: "UPLOADED",
          renderStatus: "verified",
          storageStatus: "metadata_mismatch",
        }),
        insertWithShortcode(ctx.db, "image", {
          id: parseEntityId("image", "00000000-0000-4000-8000-0000000001a4"),
          key: `images/${crypto.randomUUID()}.jpg`,
          filename: "verified.jpg",
          contentType: "image/jpeg",
          size: 104,
          status: "UPLOADED",
          width: 640,
          height: 480,
          detectedContentType: "image/jpeg",
          sha256: "a".repeat(64),
          renderStatus: "unverified",
          storageStatus: "available",
          verifiedAt: associationTime,
        }),
      ]);
      const deletedImage = await makeImage();
      const deletedAssociationImage = await makeImage();
      await getDb(ctx.db)
        .update(image)
        .set({ deletedAt: associationTime })
        .where(eq(image.id, deletedImage.id));
      await insertEntityAttachments(ctx.db, [
        ...records.map((record, index) => ({
          entityId: owner.entityId,
          imageId: record.id,
          sortOrder: index === 0 ? 0 : index < 3 ? 1 : 2,
          createdAt: associationTime,
        })),
        {
          entityId: owner.entityId,
          imageId: deletedImage.id,
          sortOrder: 3,
        },
        {
          entityId: owner.entityId,
          imageId: deletedAssociationImage.id,
          sortOrder: 4,
          deletedAt: associationTime,
        },
      ]);

      const attachments = (
        await resolveEntityAttachments(ctx.db, "product", [owner.entityId])
      ).get(owner.entityId);
      expect(
        attachments?.map(({ id, position }) => ({ id, position })),
      ).toEqual(
        records.map((record, position) => ({ id: record.shortcode, position })),
      );
      expect(attachments).toMatchObject([
        {
          contentType: "image/heic",
          status: "PENDING",
          width: null,
          renderStatus: null,
          storageStatus: null,
        },
        {
          contentType: "application/octet-stream",
          renderStatus: "failed",
          storageStatus: "missing",
        },
        {
          contentType: "application/pdf",
          renderStatus: "verified",
          storageStatus: "metadata_mismatch",
        },
        {
          contentType: "image/jpeg",
          width: 640,
          height: 480,
          detectedContentType: "image/jpeg",
          sha256: "a".repeat(64),
          storageStatus: "available",
        },
      ]);
    });

    it("kernel get hydrates purchase and project from their real repository shapes", async () => {
      const vendor = await insertWithShortcode(ctx.db, "vendor", {
        name: `Attachment vendor ${crypto.randomUUID()}`,
      });
      const purchase = await insertWithShortcode(ctx.db, "purchase", {
        vendorId: vendor.id,
        date: "2026-09-16",
      });
      const project = await insertWithShortcode(ctx.db, "project", {
        name: `Attachment project ${crypto.randomUUID()}`,
      });
      const purchasePhoto = await makeImage({
        filename: "purchase.heic",
        contentType: "image/heic",
      });
      const projectPhoto = await makeImage();
      await insertEntityAttachments(ctx.db, {
        entityId: purchase.id,
        imageId: purchasePhoto.id,
      });
      await insertEntityAttachments(ctx.db, {
        entityId: project.id,
        imageId: projectPhoto.id,
      });
      const context = entityKernelContextSchema.parse(
        createTestRequestContext(ctx.db, {
          auth: { userId: ctx.actor.userId },
        }),
      );

      const purchaseRead = await executeEntity(context, {
        action: "get",
        entity: "purchase",
        id: purchase.shortcode,
        missing: "error",
      });
      const projectRead = await executeEntity(context, {
        action: "get",
        entity: "project",
        id: project.shortcode,
        missing: "error",
      });
      if (purchaseRead.action !== "get" || projectRead.action !== "get")
        throw new Error("expected get results");
      if (!purchaseRead.item || !projectRead.item)
        throw new Error("expected live items");
      expect(purchaseRead.item.attachments).toMatchObject([
        { id: purchasePhoto.shortcode, contentType: "image/heic" },
      ]);
      expect(projectRead.item.attachments).toMatchObject([
        { id: projectPhoto.shortcode },
      ]);
    });
  });

  describe("inventory and expense (borrowed)", () => {
    it("an inventory entry shows its product's images", async () => {
      const product = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({ name: "Inventoried Product" }),
        ctx.actor,
      );
      const img = await makeImage();
      await insertEntityAttachments(ctx.db, {
        entityId: product.entityId,
        imageId: img.id,
        sortOrder: 0,
      });
      const location = await createLocationFixture(
        ctx.db,
        makeLocationInput({ name: "Inventory Bin" }),
        ctx.actor,
      );
      const entry = await createInventoryFixture(
        ctx.db,
        {
          productId: product.id,
          locationId: location.id,
          amount: { value: 1, unit: "each" },
        },
        ctx.actor,
      );

      const rows = await withDisplayImages(
        ctx.db,
        "inventory",
        [{ id: entry.entityId }],
        (row) => ({ id: row.id }),
      );

      expect(rows[0]?.displayImages).toMatchObject([
        {
          ...expectedDisplayImage(img),
          sourceClass: "catalog-reference",
          ruleId: "inventory.product",
        },
      ]);
    });

    it("an expense shows its product's images", async () => {
      const product = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({ name: "Expensed Product" }),
        ctx.actor,
      );
      const img = await makeImage();
      await insertEntityAttachments(ctx.db, {
        entityId: product.entityId,
        imageId: img.id,
        sortOrder: 0,
      });
      const expense = await createExpense(
        ctx.db,
        makeExpenseInput({ productId: product.id }),
        ctx.actor,
      );

      const rows = await withDisplayImages(
        ctx.db,
        "expense",
        [{ id: expense.entityId }],
        (row) => ({ id: row.id }),
      );

      expect(rows[0]?.displayImages).toMatchObject([
        {
          ...expectedDisplayImage(img),
          sourceClass: "catalog-reference",
          ruleId: "expense.product",
        },
      ]);
    });

    it("a project borrows principal product images from explicit and purchase-default expenses", async () => {
      const owner = await insertWithShortcode(ctx.db, "project", {
        name: `Image owner ${crypto.randomUUID()}`,
      });
      const inherited = await insertWithShortcode(ctx.db, "project", {
        name: `Purchase project ${crypto.randomUUID()}`,
      });
      const unrelated = await insertWithShortcode(ctx.db, "project", {
        name: `Unrelated project ${crypto.randomUUID()}`,
      });
      const purchasedProduct = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({ name: "Synthetic purchased product" }),
        ctx.actor,
      );
      const photo = await makeImage();
      await insertEntityAttachments(ctx.db, {
        entityId: purchasedProduct.entityId,
        imageId: photo.id,
        sortOrder: 0,
      });
      for (let repeat = 0; repeat < 2; repeat++)
        await createExpense(
          ctx.db,
          makeExpenseInput({
            projectId: owner.shortcode,
            productId: purchasedProduct.id,
          }),
          ctx.actor,
        );
      const vendor = await insertWithShortcode(ctx.db, "vendor", {
        name: `Synthetic vendor ${crypto.randomUUID()}`,
      });
      const purchase = await insertWithShortcode(ctx.db, "purchase", {
        vendorId: vendor.id,
        date: "2026-09-01",
        defaultProjectId: inherited.id,
      });
      await createExpense(
        ctx.db,
        makeExpenseInput({
          purchaseId: purchase.shortcode,
          productId: purchasedProduct.id,
        }),
        ctx.actor,
      );
      const overriddenProduct = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({ name: "Synthetic override product" }),
        ctx.actor,
      );
      const overridePhoto = await makeImage();
      await insertEntityAttachments(ctx.db, {
        entityId: overriddenProduct.entityId,
        imageId: overridePhoto.id,
        sortOrder: 0,
      });
      await createExpense(
        ctx.db,
        makeExpenseInput({
          projectId: owner.shortcode,
          purchaseId: purchase.shortcode,
          productId: overriddenProduct.id,
        }),
        ctx.actor,
      );

      const rows = await withDisplayImages(
        ctx.db,
        "project",
        [{ id: owner.id }, { id: inherited.id }, { id: unrelated.id }],
        (row) => ({ id: row.id }),
      );
      expect(rows[0]?.displayImages).toHaveLength(2);
      expect(new Set(rows[0]?.displayImages.map((image) => image.id))).toEqual(
        new Set([photo.shortcode, overridePhoto.shortcode]),
      );
      expect(rows[1]?.displayImages).toMatchObject([
        expectedDisplayImage(photo),
      ]);
      expect(rows[2]?.displayImages).toEqual([]);
      // Non-transitive policy: tasks only borrow their project's OWN photos,
      // never the project's purchased-product fallbacks.
      const parent = await createRepoEntity(ctx, "task", {
        name: "Synthetic purchased-photo Task",
        projectId: inherited.shortcode,
        trade: "other",
      });
      const child = await createRepoEntity(ctx, "task", {
        name: "Synthetic inherited purchased-photo Task",
        parentTaskId: parent.output.id,
        trade: "other",
      });
      for (const task of [parent, child]) {
        const ref = { entityKind: "task", entityId: task.entityId } as const;
        for (const companion of [undefined, inherited, owner, unrelated]) {
          const media = await resolveEntityDisplayMedia(ctx.db, [
            ref,
            ...(companion
              ? [{ entityKind: "project" as const, entityId: companion.id }]
              : []),
          ]);
          expect(
            media.displayImages.get(entityRefKey("task", task.entityId)),
          ).toEqual([]);
        }
      }
    });
  });

  describe("project through tasks", () => {
    it("composes Task/Project fallbacks and deduplicates reciprocal image paths", async () => {
      const project = await createRepoEntity(ctx, "project", {
        name: "Synthetic media project",
        defaultTrade: "other",
      });
      const secondBrand = await createRepoEntity(ctx, "vendor", {
        name: "Synthetic second brand",
      });
      const brand = await createRepoEntity(ctx, "vendor", {
        name: "Synthetic nested brand",
      });
      const oldLogo = await makeImage();
      const newLogo = await makeImage();
      await insertEntityAttachments(ctx.db, [
        { entityId: brand.entityId, imageId: oldLogo.id, role: "logo" },
        { entityId: secondBrand.entityId, imageId: newLogo.id, role: "logo" },
      ]);
      const olderProduct = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({
          name: "Synthetic old subject",
          brandId: brand.output.id,
        }),
        ctx.actor,
      );
      const newerProduct = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({
          name: "Synthetic new subject",
          brandId: secondBrand.output.id,
        }),
        ctx.actor,
      );
      await createRepoEntity(ctx, "task", {
        name: "Synthetic old task",
        projectId: project.output.id,
        subjectProductId: olderProduct.id,
        subjectProductMode: "explicit",
      });
      await createRepoEntity(ctx, "task", {
        name: "Synthetic new task",
        projectId: project.output.id,
        subjectProductId: newerProduct.id,
        subjectProductMode: "explicit",
      });
      // Non-transitive policy: neither Project nor sibling Tasks inherit brand logos
      // from other tasks' subject products.
      const rows = await withDisplayImages(
        ctx.db,
        "project",
        [{ id: project.entityId }],
        (row) => row,
      );
      expect(rows[0]?.displayImages).toEqual([]);
      const bareTask = await createRepoEntity(ctx, "task", {
        name: "Synthetic task without a subject",
        projectId: project.output.id,
      });
      const images = await resolveEntityDisplayImages(ctx.db, [
        { entityKind: "task", entityId: bareTask.entityId },
      ]);
      expect(
        images.get(entityRefKey("task", bareTask.entityId)),
      ).toBeUndefined();
      // Once the project has its own photo, bareTask borrows it as context cover.
      const direct = await makeImage();
      await insertEntityAttachments(ctx.db, {
        entityId: project.entityId,
        imageId: direct.id,
      });
      expect(
        (
          await resolveEntityDisplayImages(ctx.db, [
            { entityKind: "task", entityId: bareTask.entityId },
          ])
        ).get(entityRefKey("task", bareTask.entityId)),
      ).toEqual(expectedImageUrl(direct));
      await insertEntityAttachments(ctx.db, {
        entityId: bareTask.entityId,
        imageId: direct.id,
      });
      const refs = [
        { entityKind: "task" as const, entityId: bareTask.entityId },
        { entityKind: "project" as const, entityId: project.entityId },
      ];
      const full = await resolveEntityDisplayMedia(ctx.db, refs);
      const covers = await resolveEntityDisplayCovers(ctx.db, refs);
      const taskImages = full.displayImages.get(
        entityRefKey("task", bareTask.entityId),
      );
      expect(taskImages).toMatchObject([expectedDisplayImage(direct)]);
      expect(
        covers.displayCovers.get(entityRefKey("task", bareTask.entityId)),
      ).toEqual({
        image: taskImages?.[0],
        count: 1,
        coverMode: "auto",
      });
    });

    // An inherited Task project joins through a statement-local effective
    // relation; a child Task with no project of its own still lends its image
    // to its parent's project, and never to another project.
    it("borrows images from tasks whose project is inherited from a parent task", async () => {
      const owner = await insertWithShortcode(ctx.db, "project", {
        name: `Task image owner ${crypto.randomUUID()}`,
      });
      const unrelated = await insertWithShortcode(ctx.db, "project", {
        name: `Task image unrelated ${crypto.randomUUID()}`,
      });
      const parent = await insertWithShortcode(ctx.db, "task", {
        name: "Synthetic parent task",
        projectId: owner.id,
        projectMode: "explicit",
      });
      const child = await insertWithShortcode(ctx.db, "task", {
        name: "Synthetic inheriting task",
        parentTaskId: parent.id,
        projectMode: "inherit",
      });
      const photo = await makeImage();
      await insertEntityAttachments(ctx.db, {
        entityId: child.id,
        imageId: photo.id,
        sortOrder: 0,
      });

      const rows = await withDisplayImages(
        ctx.db,
        "project",
        [{ id: owner.id }, { id: unrelated.id }],
        (row) => ({ id: row.id }),
      );
      expect(rows[0]?.displayImages).toMatchObject([
        {
          ...expectedDisplayImage(photo),
          sourceClass: "subject-evidence",
          ruleId: "project.tasks",
        },
      ]);
      expect(rows[1]?.displayImages).toEqual([]);
      // Image-presence filters read the same inherited relation.
      const presence = await getDb(ctx.db).execute(
        sql`SELECT
        ${await entityDisplayImagePresenceSql("project", sql`${owner.id}::uuid`)} AS owner,
        ${await entityDisplayImagePresenceSql("project", sql`${unrelated.id}::uuid`)} AS unrelated`,
        "objects",
      );
      expect(presence).toEqual([{ owner: true, unrelated: false }]);
    });
  });

  describe("planting", () => {
    // `createPlanting` returns the public shortcode as `id`; `withDisplayImages`
    // needs the private uuid, resolved the same way `garden.integration.test.ts`
    // does for repo-level assertions.
    const plantingEntityId = async (shortcode: string) =>
      parseEntityId(
        "planting",
        (await resolveLiveShortcode(ctx.db, shortcode, "planting"))!,
      );

    // Planting carries no gallery of its own (decision: journal entries are
    // the only photo surface) — its cover borrows the latest journal entry's
    // first photo, falling back to the seed/source product's.
    it("prefers the newest journal entry's first photo over an older entry's and over the seed product", async () => {
      const seedPacket = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({ name: "Planting fallback seed packet" }),
        ctx.actor,
      );
      const productImg = await makeImage();
      await insertEntityAttachments(ctx.db, {
        entityId: seedPacket.entityId,
        imageId: productImg.id,
        sortOrder: 0,
      });

      const crop = await createPlantFixture(
        ctx.db,
        { name: "Planting fallback crop" },
        ctx.actor,
      );
      const location = await createLocationFixture(
        ctx.db,
        makeLocationInput({ name: "Planting fallback bed", type: "bed" }),
        ctx.actor,
      );
      const planted = await createPlanting(
        ctx.db,
        {
          plantId: crop.id,
          locationId: location.id,
          sourceProductId: seedPacket.id,
          status: "growing",
        },
        ctx.actor,
      );

      const olderImg = await makeImage();
      await createGardenEntry(
        ctx.db,
        {
          locationId: location.id,
          plantingIds: [planted.id],
          kind: "note",
          observedOn: "2026-01-01",
          pendingImageIds: [olderImg.shortcode],
        },
        ctx.actor,
      );
      const newerImg = await makeImage();
      await createGardenEntry(
        ctx.db,
        {
          locationId: location.id,
          plantingIds: [planted.id],
          kind: "note",
          observedOn: "2026-02-01",
          pendingImageIds: [newerImg.shortcode],
        },
        ctx.actor,
      );

      const rows = await withDisplayImages(
        ctx.db,
        "planting",
        [{ id: await plantingEntityId(planted.id) }],
        (row) => ({ id: row.id }),
      );

      // Subject-evidence journal photos do not append catalog source-product images.
      expect(rows[0]?.displayImages).toMatchObject([
        {
          ...expectedDisplayImage(newerImg),
          sourceClass: "subject-evidence",
          ruleId: "planting.entries",
          observedAt: "2026-02-01",
        },
        {
          ...expectedDisplayImage(olderImg),
          sourceClass: "subject-evidence",
          ruleId: "planting.entries",
          observedAt: "2026-01-01",
        },
      ]);
      // The browser injects an image column even though Planting declares no
      // image field; its selected request must keep the borrowed cover.
      const { primary } = await loadEntityMetadata("planting");
      const fields = declaredListReadProjectionFromMetadata(
        primary,
        "planting",
      );
      if (!fields) throw new Error("Missing planting list projection");
      const context = entityKernelContextSchema.parse(
        createTestRequestContext(ctx.db, {
          auth: { userId: ctx.actor.userId },
        }),
      );
      const selected = await (
        await listOperations("planting")
      ).listFields(
        context,
        {
          filters: { ids: [planted.id] },
          pagination: { pageIndex: 0, pageSize: 1 },
        },
        fields,
      );
      expect(selected.items[0]).toHaveProperty("displayCover", {
        image: rows[0]?.displayImages[0] ?? null,
        count: rows[0]?.displayImages.length ?? 0,
        coverMode: "auto",
      });
      expect(
        fieldEnvelopeFor(selected.items[0], "displayImages"),
      ).toBeUndefined();
    });

    it("falls back to the seed product's photo when there are no journal entries", async () => {
      const seedPacket = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({ name: "No-entry seed packet" }),
        ctx.actor,
      );
      const productImg = await makeImage();
      await insertEntityAttachments(ctx.db, {
        entityId: seedPacket.entityId,
        imageId: productImg.id,
        sortOrder: 0,
      });

      const crop = await createPlantFixture(
        ctx.db,
        { name: "No-entry crop" },
        ctx.actor,
      );
      const planted = await createPlanting(
        ctx.db,
        {
          plantId: crop.id,
          sourceProductId: seedPacket.id,
          status: "planned",
        },
        ctx.actor,
      );

      const rows = await withDisplayImages(
        ctx.db,
        "planting",
        [{ id: await plantingEntityId(planted.id) }],
        (row) => ({ id: row.id }),
      );

      expect(rows[0]?.displayImages).toMatchObject([
        {
          ...expectedDisplayImage(productImg),
          sourceClass: "catalog-reference",
          ruleId: "planting.source-product",
        },
      ]);
    });
  });

  describe("resolveEntityDisplayImages", () => {
    it("selects the current ready derivative and honors the original override", async () => {
      const owner = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({ name: "Image representation fixture" }),
        ctx.actor,
      );
      const cover = await makeImage();
      const sourceHash = "a".repeat(64);
      const derivativeKey = `images/${crypto.randomUUID()}.png`;
      await getDb(ctx.db)
        .update(image)
        .set({ sha256: sourceHash })
        .where(eq(image.id, cover.id));
      await insertEntityAttachments(ctx.db, {
        entityId: owner.entityId,
        imageId: cover.id,
        sortOrder: 0,
      });
      // The cutout of an earlier processor revision is still there and loses.
      for (const [processorRevision, key] of [
        [IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION, derivativeKey],
        [
          IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION - 1,
          `images/${crypto.randomUUID()}.png`,
        ],
      ] as const)
        await getDb(ctx.db)
          .insert(imageDerivative)
          .values({
            imageId: parseEntityId("image", cover.id),
            purpose: "transparent",
            status: "ready",
            key,
            sourceContentHash: sourceHash,
            processorRevision,
            contentType: "image/png",
            sha256: "b".repeat(64),
            width: 10,
            height: 10,
          });
      const ref = [
        { entityKind: "product" as const, entityId: owner.entityId },
      ];
      const key = entityRefKey("product", owner.entityId);
      const original = getR2PublicUrl(cover.key);
      const transparent = getR2PublicUrl(derivativeKey);
      const assertProductCover = async (expected: string) => {
        for (const projection of [
          ["id", "coverImageUrl"],
          ["id", "coverImageUrl", "displayImages", "images", "labelImages"],
        ]) {
          const result = await productScaffold.get(
            ctx.db,
            [owner.id],
            projection,
            undefined,
            { includeFieldReads: false },
          );
          expect(result.data).toHaveLength(1);
          expect(result.data[0]?.coverImageUrl).toBe(expected);
        }
      };
      await assertProductCover(transparent);

      expect((await resolveEntityDisplayImages(ctx.db, ref)).get(key)).toEqual({
        url: transparent,
        representations: {
          original,
          transparent,
          preferred: transparent,
          preferredKind: "transparent",
        },
      });

      await getDb(ctx.db)
        .update(image)
        .set({ useOriginal: true })
        .where(eq(image.id, cover.id));
      await assertProductCover(original);
      expect((await resolveEntityDisplayImages(ctx.db, ref)).get(key)).toEqual({
        url: original,
        representations: {
          original,
          transparent,
          preferred: original,
          preferredKind: "original",
        },
      });

      await getDb(ctx.db)
        .update(image)
        .set({ useOriginal: false, sha256: "c".repeat(64) })
        .where(eq(image.id, cover.id));
      await assertProductCover(original);
      expect((await resolveEntityDisplayImages(ctx.db, ref)).get(key)).toEqual(
        expectedImageUrl(cover),
      );
    });

    it("resolves a mixed batch of several entity types independently", async () => {
      const product = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({ name: "Mixed Product" }),
        ctx.actor,
      );
      const productImg = await makeImage();
      await insertEntityAttachments(ctx.db, {
        entityId: product.entityId,
        imageId: productImg.id,
        sortOrder: 0,
      });

      const location = await createLocationFixture(
        ctx.db,
        makeLocationInput({ name: "Mixed Location" }),
        ctx.actor,
      );
      const locationImg = await makeImage();
      await insertEntityAttachments(ctx.db, {
        entityId: location.entityId,
        imageId: locationImg.id,
        sortOrder: 0,
      });

      const cover = await makeImage();
      const cookbook = await upsertCookbook(
        ctx.db,
        {
          name: "Mixed Book",
          rawJson: makeCookbookExtraction(),
          sourceLabel: "mixed.epub",
          coverImageId: cover.id,
        },
        ctx.actor,
      );

      const ingredient = await createIngredientFixture(
        ctx.db,
        { name: "Mixed Ingredient" },
        ctx.actor,
      );
      const ingredientProduct = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({
          name: "Mixed Ingredient Product",
          ingredientId: ingredient.id,
        }),
        ctx.actor,
      );
      const ingredientImg = await makeImage();
      await insertEntityAttachments(ctx.db, {
        entityId: ingredientProduct.entityId,
        imageId: ingredientImg.id,
        sortOrder: 0,
      });

      const invProduct = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({ name: "Mixed Inventory Product" }),
        ctx.actor,
      );
      const invImg = await makeImage();
      await insertEntityAttachments(ctx.db, {
        entityId: invProduct.entityId,
        imageId: invImg.id,
        sortOrder: 0,
      });
      const invLocation = await createLocationFixture(
        ctx.db,
        makeLocationInput({ name: "Mixed Inventory Bin" }),
        ctx.actor,
      );
      const inventoryEntry = await createInventoryFixture(
        ctx.db,
        {
          productId: invProduct.id,
          locationId: invLocation.id,
          amount: { value: 1, unit: "each" },
        },
        ctx.actor,
      );

      const expProduct = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({ name: "Mixed Expense Product" }),
        ctx.actor,
      );
      const expImg = await makeImage();
      await insertEntityAttachments(ctx.db, {
        entityId: expProduct.entityId,
        imageId: expImg.id,
        sortOrder: 0,
      });
      const expense = await createExpense(
        ctx.db,
        makeExpenseInput({ productId: expProduct.id }),
        ctx.actor,
      );

      const gardenLocation = await createLocationFixture(
        ctx.db,
        makeLocationInput({ name: "Mixed Garden Bed" }),
        ctx.actor,
      );
      const gardenEntryRow = await insertWithShortcode(ctx.db, "gardenEntry", {
        locationId: gardenLocation.entityId,
        kind: "note",
        observedOn: "2024-01-01",
      });
      const gardenImg = await makeImage();
      await insertEntityAttachments(ctx.db, {
        entityId: gardenEntryRow.id,
        imageId: gardenImg.id,
        sortOrder: 0,
      });

      const extraPhoto = await makeImage();
      const labelPhoto = await makeImage();
      await insertEntityAttachments(ctx.db, [
        { entityId: product.entityId, imageId: extraPhoto.id, sortOrder: 1 },
        {
          entityId: product.entityId,
          imageId: labelPhoto.id,
          purpose: "label",
          sortOrder: 2,
        },
      ]);
      const refs: Parameters<typeof resolveEntityDisplayMedia>[1] = [
        { entityKind: "product", entityId: product.entityId },
        { entityKind: "location", entityId: location.entityId },
        { entityKind: "cookbook", entityId: cookbook.entityId },
        { entityKind: "ingredient", entityId: ingredient.entityId },
        { entityKind: "inventory", entityId: inventoryEntry.entityId },
        { entityKind: "expense", entityId: expense.entityId },
        { entityKind: "gardenEntry", entityId: gardenEntryRow.id },
        { entityKind: "location", entityId: gardenLocation.entityId },
      ];
      const fullMedia = await resolveEntityDisplayMedia(ctx.db, refs);
      const coverMedia = await resolveEntityDisplayCovers(ctx.db, refs);
      for (const ref of refs) {
        const key = entityRefKey(ref.entityKind, ref.entityId);
        const images = fullMedia.displayImages.get(key) ?? [];
        const fullCover = fullMedia.displayCovers.get(key);
        expect(coverMedia.displayCovers.get(key)).toEqual({
          image: images[0] ?? null,
          count: fullCover?.count ?? 0,
          coverMode: "auto",
        });
      }
      expect(
        coverMedia.displayCovers.get(entityRefKey("product", product.entityId))
          ?.count,
      ).toBe(2);
      expect(
        coverMedia.displayCovers.get(
          entityRefKey("location", gardenLocation.entityId),
        ),
      ).toEqual({ image: null, count: 0, coverMode: "auto" });

      const result = await resolveEntityDisplayImages(ctx.db, refs);
      expect(
        result.get(entityRefKey("location", gardenLocation.entityId)),
      ).toBeUndefined();

      expect(result.get(entityRefKey("product", product.entityId))).toEqual(
        expectedImageUrl(productImg),
      );
      expect(result.get(entityRefKey("location", location.entityId))).toEqual(
        expectedImageUrl(locationImg),
      );
      expect(result.get(entityRefKey("cookbook", cookbook.entityId))).toEqual(
        expectedImageUrl(cover),
      );
      expect(
        result.get(entityRefKey("ingredient", ingredient.entityId)),
      ).toEqual(expectedImageUrl(ingredientImg));
      expect(
        result.get(entityRefKey("inventory", inventoryEntry.entityId)),
      ).toEqual(expectedImageUrl(invImg));
      expect(result.get(entityRefKey("expense", expense.entityId))).toEqual(
        expectedImageUrl(expImg),
      );
      expect(
        result.get(entityRefKey("gardenEntry", gardenEntryRow.id)),
      ).toEqual(expectedImageUrl(gardenImg));
    });
  });

  describe("non-transitive policy, domain ordering, scoping, and curation", () => {
    const plantingEntityId = async (shortcode: string) =>
      parseEntityId(
        "planting",
        (await resolveLiveShortcode(ctx.db, shortcode, "planting"))!,
      );

    it("prevents sibling leakage across two plantings sharing a bed and orders backdated entries by observedOn", async () => {
      const bed = await createLocationFixture(
        ctx.db,
        makeLocationInput({ name: "Synthetic shared bed", type: "bed" }),
        ctx.actor,
      );
      const bedPhoto = await makeImage();
      await insertEntityAttachments(ctx.db, {
        entityId: bed.entityId,
        imageId: bedPhoto.id,
        sortOrder: 0,
      });

      const stockedSeed = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({ name: "Synthetic bed sibling product" }),
        ctx.actor,
      );
      const stockedPhoto = await makeImage();
      await insertEntityAttachments(ctx.db, {
        entityId: stockedSeed.entityId,
        imageId: stockedPhoto.id,
        sortOrder: 0,
      });
      await createInventoryFixture(
        ctx.db,
        {
          productId: stockedSeed.id,
          locationId: bed.id,
          amount: { value: 1, unit: "each" },
        },
        ctx.actor,
      );

      const cropA = await createPlantFixture(
        ctx.db,
        { name: "Synthetic citrus A" },
        ctx.actor,
      );
      const cropB = await createPlantFixture(
        ctx.db,
        { name: "Synthetic passionfruit B" },
        ctx.actor,
      );
      const plantingA = await createPlanting(
        ctx.db,
        { plantId: cropA.id, locationId: bed.id, status: "growing" },
        ctx.actor,
      );
      const plantingB = await createPlanting(
        ctx.db,
        { plantId: cropB.id, locationId: bed.id, status: "growing" },
        ctx.actor,
      );

      // Entry 1 has newer observedOn (2026-06-15) created FIRST;
      // Entry 2 is backdated (2026-05-01) created SECOND.
      const junePhoto = await makeImage();
      await createGardenEntry(
        ctx.db,
        {
          locationId: bed.id,
          plantingIds: [plantingA.id],
          kind: "harvest",
          observedOn: "2026-06-15",
          pendingImageIds: [junePhoto.shortcode],
        },
        ctx.actor,
      );
      const mayBackdatedPhoto = await makeImage();
      await createGardenEntry(
        ctx.db,
        {
          locationId: bed.id,
          plantingIds: [plantingA.id],
          kind: "note",
          observedOn: "2026-05-01",
          pendingImageIds: [mayBackdatedPhoto.shortcode],
        },
        ctx.actor,
      );

      const plantingAId = await plantingEntityId(plantingA.id);
      const plantingBId = await plantingEntityId(plantingB.id);
      const media = await resolveEntityDisplayMedia(ctx.db, [
        { entityKind: "planting", entityId: plantingAId },
        { entityKind: "planting", entityId: plantingBId },
      ]);

      const imagesA = media.displayImages.get(
        entityRefKey("planting", plantingAId),
      );
      expect(imagesA?.map((img) => img.id)).toEqual([
        junePhoto.shortcode,
        mayBackdatedPhoto.shortcode,
      ]);
      expect(
        media.displayCovers.get(entityRefKey("planting", plantingAId))?.count,
      ).toBe(2);

      // Planting B shares the bed but has no own entries and must NOT leak bed or planting A photos.
      expect(
        media.displayImages.get(entityRefKey("planting", plantingBId)),
      ).toEqual([]);
      expect(
        media.displayCovers.get(entityRefKey("planting", plantingBId)),
      ).toEqual({ image: null, count: 0, coverMode: "auto" });

      // Plant prefers household plantings.entries photos over catalog products.
      const cropAId = parseEntityId(
        "plant",
        (await resolveLiveShortcode(ctx.db, cropA.id, "plant"))!,
      );
      const catalogSeed = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({ name: "Synthetic catalog seed" }),
        ctx.actor,
      );
      await setFieldsFixture(ctx.db, "product", catalogSeed.entityId, {
        plantId: cropAId,
      });
      const catalogPhoto = await makeImage();
      await insertEntityAttachments(ctx.db, {
        entityId: catalogSeed.entityId,
        imageId: catalogPhoto.id,
        sortOrder: 0,
      });
      const laterPlanting = await createPlanting(
        ctx.db,
        { plantId: cropA.id, locationId: bed.id, status: "growing" },
        ctx.actor,
      );
      const laterPlantingPhoto = await makeImage();
      await createGardenEntry(
        ctx.db,
        {
          locationId: bed.id,
          plantingIds: [laterPlanting.id],
          kind: "note",
          observedOn: "2026-07-01",
          pendingImageIds: [laterPlantingPhoto.shortcode],
        },
        ctx.actor,
      );
      const plantMedia = await resolveEntityDisplayMedia(ctx.db, [
        { entityKind: "plant", entityId: cropAId },
      ]);
      const plantImages = plantMedia.displayImages.get(
        entityRefKey("plant", cropAId),
      );
      expect(plantImages?.map((img) => img.id)).toEqual([
        laterPlantingPhoto.shortcode,
        junePhoto.shortcode,
        mayBackdatedPhoto.shortcode,
      ]);
      expect(plantImages?.[0]).toMatchObject({
        sourceClass: "subject-evidence",
        ruleId: "plant.plantings.entries",
        viaRef: { entityKind: "planting", entityId: laterPlanting.id },
      });
    });

    it("scopes multi-plant garden entry photos with ImageSubject tagging", async () => {
      const bed = await createLocationFixture(
        ctx.db,
        makeLocationInput({ name: "Synthetic multi-plant bed", type: "bed" }),
        ctx.actor,
      );
      const crop1 = await createPlantFixture(
        ctx.db,
        { name: "Synthetic tomato" },
        ctx.actor,
      );
      const crop2 = await createPlantFixture(
        ctx.db,
        { name: "Synthetic basil" },
        ctx.actor,
      );
      const planting1 = await createPlanting(
        ctx.db,
        { plantId: crop1.id, locationId: bed.id, status: "growing" },
        ctx.actor,
      );
      const planting2 = await createPlanting(
        ctx.db,
        { plantId: crop2.id, locationId: bed.id, status: "growing" },
        ctx.actor,
      );

      const sharedPhoto = await makeImage();
      const tomatoOnlyPhoto = await makeImage();
      await createGardenEntry(
        ctx.db,
        {
          locationId: bed.id,
          plantingIds: [planting1.id, planting2.id],
          kind: "note",
          observedOn: "2026-07-04",
          pendingImageIds: [sharedPhoto.shortcode, tomatoOnlyPhoto.shortcode],
        },
        ctx.actor,
      );

      // Tag tomatoOnlyPhoto specifically to planting1; leave sharedPhoto untagged.
      await setImageSubjectAssociations(ctx.db, {
        imageId: tomatoOnlyPhoto.shortcode,
        subjects: [{ entityKind: "planting", entityId: planting1.id }],
      });

      const p1Id = await plantingEntityId(planting1.id);
      const p2Id = await plantingEntityId(planting2.id);
      const media = await resolveEntityDisplayMedia(ctx.db, [
        { entityKind: "planting", entityId: p1Id },
        { entityKind: "planting", entityId: p2Id },
      ]);

      // Planting 1 sees both, with its tagged photo boosted ahead of the untagged photo.
      expect(
        media.displayImages
          .get(entityRefKey("planting", p1Id))
          ?.map((img) => img.id),
      ).toEqual([tomatoOnlyPhoto.shortcode, sharedPhoto.shortcode]);
      // Planting 2 sees only the untagged shared photo.
      expect(
        media.displayImages
          .get(entityRefKey("planting", p2Id))
          ?.map((img) => img.id),
      ).toEqual([sharedPhoto.shortcode]);
    });

    it("prevents sibling leakage between two inventory items in one bin and two expenses on one purchase", async () => {
      const bin = await createLocationFixture(
        ctx.db,
        makeLocationInput({ name: "Synthetic shared bin" }),
        ctx.actor,
      );
      const prodWithPhoto = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({ name: "Synthetic photographed item" }),
        ctx.actor,
      );
      const prodBare = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({ name: "Synthetic unphotographed item" }),
        ctx.actor,
      );
      const itemPhoto = await makeImage();
      await insertEntityAttachments(ctx.db, {
        entityId: prodWithPhoto.entityId,
        imageId: itemPhoto.id,
        sortOrder: 0,
      });

      const invWithPhoto = await createInventoryFixture(
        ctx.db,
        {
          productId: prodWithPhoto.id,
          locationId: bin.id,
          amount: { value: 1, unit: "each" },
        },
        ctx.actor,
      );
      const invBare = await createInventoryFixture(
        ctx.db,
        {
          productId: prodBare.id,
          locationId: bin.id,
          amount: { value: 1, unit: "each" },
        },
        ctx.actor,
      );

      const invMedia = await resolveEntityDisplayMedia(ctx.db, [
        { entityKind: "inventory", entityId: invWithPhoto.entityId },
        { entityKind: "inventory", entityId: invBare.entityId },
      ]);
      expect(
        invMedia.displayImages
          .get(entityRefKey("inventory", invWithPhoto.entityId))
          ?.map((img) => img.id),
      ).toEqual([itemPhoto.shortcode]);
      expect(
        invMedia.displayImages.get(entityRefKey("inventory", invBare.entityId)),
      ).toEqual([]);

      // Two expenses on one purchase: bare expense does NOT inherit sibling expense's product photo.
      const seller = await createRepoEntity(ctx, "vendor", {
        name: "Synthetic multi-line store",
      });
      const purchase = await createRepoEntity(ctx, "purchase", {
        vendorId: seller.output.id,
        date: "2026-08-10",
      });
      const expWithPhoto = await createExpense(
        ctx.db,
        makeExpenseInput({
          purchaseId: purchase.output.id,
          productId: prodWithPhoto.id,
        }),
        ctx.actor,
      );
      const expBare = await createExpense(
        ctx.db,
        makeExpenseInput({
          purchaseId: purchase.output.id,
          productId: prodBare.id,
        }),
        ctx.actor,
      );
      const expMedia = await resolveEntityDisplayMedia(ctx.db, [
        { entityKind: "expense", entityId: expWithPhoto.entityId },
        { entityKind: "expense", entityId: expBare.entityId },
      ]);
      expect(
        expMedia.displayImages
          .get(entityRefKey("expense", expWithPhoto.entityId))
          ?.map((img) => img.id),
      ).toEqual([itemPhoto.shortcode]);
      expect(
        expMedia.displayImages.get(entityRefKey("expense", expBare.entityId)),
      ).toEqual([]);
    });

    it("guards split shipments and scopes parcel display images with ShipmentItem", async () => {
      const seller = await createRepoEntity(ctx, "vendor", {
        name: "Synthetic parcel seller",
      });
      const purchase = await createRepoEntity(ctx, "purchase", {
        vendorId: seller.output.id,
        date: "2026-08-12",
      });
      const prod1 = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({ name: "Synthetic box 1 item" }),
        ctx.actor,
      );
      const prod2 = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({ name: "Synthetic box 2 item" }),
        ctx.actor,
      );
      const img1 = await makeImage();
      const img2 = await makeImage();
      await insertEntityAttachments(ctx.db, [
        { entityId: prod1.entityId, imageId: img1.id, sortOrder: 0 },
        { entityId: prod2.entityId, imageId: img2.id, sortOrder: 0 },
      ]);
      await createExpense(
        ctx.db,
        makeExpenseInput({
          purchaseId: purchase.output.id,
          productId: prod1.id,
        }),
        ctx.actor,
      );
      await createExpense(
        ctx.db,
        makeExpenseInput({
          purchaseId: purchase.output.id,
          productId: prod2.id,
        }),
        ctx.actor,
      );

      const box1 = await insertWithShortcode(ctx.db, "shipment", {
        name: "Synthetic parcel box 1",
        purchaseId: purchase.entityId,
      });
      // Single shipment falls back to purchase.products.
      const singleMedia = await resolveEntityDisplayMedia(ctx.db, [
        { entityKind: "shipment", entityId: box1.id },
      ]);
      expect(
        new Set(
          singleMedia.displayImages
            .get(entityRefKey("shipment", box1.id))
            ?.map((img) => img.id),
        ),
      ).toEqual(new Set([img1.shortcode, img2.shortcode]));

      // Add a second shipment on the same purchase: split-shipment guard blocks purchase.products.
      const box2 = await insertWithShortcode(ctx.db, "shipment", {
        name: "Synthetic parcel box 2",
        purchaseId: purchase.entityId,
      });
      const splitUnscoped = await resolveEntityDisplayMedia(ctx.db, [
        { entityKind: "shipment", entityId: box1.id },
        { entityKind: "shipment", entityId: box2.id },
      ]);
      expect(
        splitUnscoped.displayImages.get(entityRefKey("shipment", box1.id)),
      ).toEqual([]);
      expect(
        splitUnscoped.displayImages.get(entityRefKey("shipment", box2.id)),
      ).toEqual([]);

      // Scope box1 to prod1 and box2 to prod2 via setShipmentItemMemberships.
      await setShipmentItemMemberships(ctx.db, {
        shipmentId: box1.shortcode,
        items: [{ productId: prod1.id, quantity: 1 }],
      });
      await setShipmentItemMemberships(ctx.db, {
        shipmentId: box2.shortcode,
        items: [{ productId: prod2.id, quantity: 1 }],
      });
      const splitScoped = await resolveEntityDisplayMedia(ctx.db, [
        { entityKind: "shipment", entityId: box1.id },
        { entityKind: "shipment", entityId: box2.id },
      ]);
      expect(
        splitScoped.displayImages
          .get(entityRefKey("shipment", box1.id))
          ?.map((img) => img.id),
      ).toEqual([img1.shortcode]);
      expect(
        splitScoped.displayImages
          .get(entityRefKey("shipment", box2.id))
          ?.map((img) => img.id),
      ).toEqual([img2.shortcode]);
    });

    it("labels inferred merchant logos with vendor provenance instead of Own in explainImageChain", async () => {
      const merchant = `Synthetic inferred explain ${crypto.randomUUID()}`;
      const { record } = await createFinancialEvidenceFixture(ctx.db, {
        merchant,
      });
      const seller = await createRepoEntity(ctx, "vendor", {
        name: "Synthetic Explained Merchant",
      });
      const logo = await makeImage();
      await insertEntityAttachments(ctx.db, {
        entityId: seller.entityId,
        imageId: logo.id,
        role: "logo",
      });
      const purchase = await createRepoEntity(ctx, "purchase", {
        vendorId: seller.output.id,
        date: "2026-08-15",
      });
      const account = await createRepoEntity(ctx, "financialAccount", {
        name: "Synthetic explain account",
      });
      await createRepoEntity(ctx, "financialTransaction", {
        accountId: account.output.id,
        kind: "purchase",
        status: "posted",
        amount: 10,
        postedDate: "2026-08-15",
        merchant,
        allocations: [{ purchaseId: purchase.output.id, amount: 10 }],
      });

      const explained = await explainImageChain(
        entityKernelContextSchema.parse(
          createTestRequestContext(ctx.db, {
            auth: { userId: ctx.actor.userId },
          }),
        ),
        {
          entityKind: "sourceTransactionRecord",
          entityId: record.shortcode,
        },
      );
      expect(explained.levels).toHaveLength(1);
      expect(explained.levels[0]).toMatchObject({
        sourceClass: "brand-mark",
        ruleId: "sourceTransactionRecord.inferred-merchant",
        source: { entityKind: "vendor", entityId: seller.output.id },
        label: "Inferred merchant logo · Synthetic Explained Merchant",
      });
    });

    it("supports root-local cover pin, explicit none cover, deleted-pin fallback, and root-local hide", async () => {
      const crop = await createPlantFixture(
        ctx.db,
        { name: "Synthetic curated crop" },
        ctx.actor,
      );
      const bed = await createLocationFixture(
        ctx.db,
        makeLocationInput({ name: "Synthetic curated bed", type: "bed" }),
        ctx.actor,
      );
      const planted = await createPlanting(
        ctx.db,
        { plantId: crop.id, locationId: bed.id, status: "growing" },
        ctx.actor,
      );
      const olderImg = await makeImage();
      await createGardenEntry(
        ctx.db,
        {
          locationId: bed.id,
          plantingIds: [planted.id],
          kind: "note",
          observedOn: "2026-03-01",
          pendingImageIds: [olderImg.shortcode],
        },
        ctx.actor,
      );
      const newerImg = await makeImage();
      const newerEntry = await createGardenEntry(
        ctx.db,
        {
          locationId: bed.id,
          plantingIds: [planted.id],
          kind: "harvest",
          observedOn: "2026-04-01",
          pendingImageIds: [newerImg.shortcode],
        },
        ctx.actor,
      );

      const plantingId = await plantingEntityId(planted.id);
      const ref = { entityKind: "planting" as const, entityId: plantingId };
      const key = entityRefKey("planting", plantingId);

      // Pin olderImg as cover on the planting.
      await setEntityCoverPreference(ctx.db, {
        entity: { entityKind: "planting", entityId: planted.id },
        mode: "pinned",
        imageId: olderImg.shortcode,
      });
      const pinned = await resolveEntityDisplayMedia(ctx.db, [ref]);
      expect(pinned.displayCovers.get(key)).toMatchObject({
        coverMode: "pinned",
        count: 2,
        image: { id: olderImg.shortcode, pinned: true },
      });

      // Explicit coverMode "none" hides cover while keeping gallery intact.
      await setEntityCoverPreference(ctx.db, {
        entity: { entityKind: "planting", entityId: planted.id },
        mode: "none",
      });
      const noneCover = await resolveEntityDisplayMedia(ctx.db, [ref]);
      expect(noneCover.displayCovers.get(key)).toEqual({
        coverMode: "none",
        count: 2,
        image: null,
      });
      expect(noneCover.displayImages.get(key)?.map((img) => img.id)).toEqual([
        newerImg.shortcode,
        olderImg.shortcode,
      ]);

      // Reset to auto and hide newerImg locally on the planting without detaching from the entry.
      await setEntityCoverPreference(ctx.db, {
        entity: { entityKind: "planting", entityId: planted.id },
        mode: "auto",
      });
      const entity = { entityKind: "planting" as const, entityId: planted.id };
      const imageId = newerImg.shortcode;
      await withTransaction(ctx.db, async (tx) => {
        await setEntityImageHidden(tx, { entity, imageId, hidden: true });
        // A competing pin must wait until it can see the hidden row.
        const available = await getDb(ctx.db)
          .select({ id: entityIdentity.id })
          .from(entityIdentity)
          .where(eq(entityIdentity.id, plantingId))
          .for("no key update", { skipLocked: true });
        expect(available).toEqual([]);
      });
      await expect(
        setEntityCoverPreference(ctx.db, { entity, imageId, mode: "pinned" }),
      ).rejects.toThrow("not an eligible cover candidate");
      const afterHide = await resolveEntityDisplayMedia(ctx.db, [ref]);
      expect(afterHide.displayImages.get(key)?.map((img) => img.id)).toEqual([
        olderImg.shortcode,
      ]);
      expect(afterHide.displayCovers.get(key)).toMatchObject({
        count: 1,
        coverMode: "auto",
      });

      // The hidden photo is still attached to its owning GardenEntry!
      const newerEntryId = (await resolveLiveShortcode(
        ctx.db,
        newerEntry.id,
        "gardenEntry",
      ))!;
      const entryMedia = await resolveEntityDisplayMedia(ctx.db, [
        { entityKind: "gardenEntry", entityId: newerEntryId },
      ]);
      expect(
        entryMedia.displayImages
          .get(entityRefKey("gardenEntry", newerEntryId))
          ?.map((img) => img.id),
      ).toEqual([newerImg.shortcode]);

      // Re-pin olderImg, then soft-delete olderImg: resolver falls back cleanly to auto-empty (since newerImg is hidden).
      await setEntityCoverPreference(ctx.db, {
        entity: { entityKind: "planting", entityId: planted.id },
        mode: "pinned",
        imageId: olderImg.shortcode,
      });
      await getDb(ctx.db)
        .update(image)
        .set({ deletedAt: new Date() })
        .where(eq(image.id, olderImg.id));
      const afterDeletePin = await resolveEntityDisplayMedia(ctx.db, [ref]);
      expect(afterDeletePin.displayCovers.get(key)?.image).toBeNull();
      expect(afterDeletePin.displayImages.get(key)).toEqual([]);
    });

    it("ranks item photos ahead of packaging for product and inventory covers, falls back to packaging only when no item exists, honors pinned packaging, and follows product.update purpose flips", async () => {
      const location = await createLocationFixture(
        ctx.db,
        makeLocationInput({ name: "Synthetic Closet" }),
        ctx.actor,
      );

      // 1. Packaging first by capture order (sortOrder 0), then item (sortOrder 1), plus label (sortOrder 2).
      const tote = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({ name: "Synthetic Canvas Tote" }),
        ctx.actor,
      );
      const toteEntry = await createInventoryFixture(
        ctx.db,
        {
          productId: tote.id,
          locationId: location.id,
          amount: { value: 1, unit: "each" },
        },
        ctx.actor,
      );
      const dustBag = await makeImage();
      const canvasTote = await makeImage();
      const careTag = await makeImage();
      await insertEntityAttachments(ctx.db, [
        {
          entityId: tote.entityId,
          imageId: dustBag.id,
          sortOrder: 0,
          purpose: "packaging",
        },
        {
          entityId: tote.entityId,
          imageId: canvasTote.id,
          sortOrder: 1,
          purpose: "item",
        },
        {
          entityId: tote.entityId,
          imageId: careTag.id,
          sortOrder: 2,
          purpose: "label",
        },
      ]);

      const toteRef = {
        entityKind: "product" as const,
        entityId: tote.entityId,
      };
      const toteKey = entityRefKey("product", tote.entityId);
      const entryRef = {
        entityKind: "inventory" as const,
        entityId: toteEntry.entityId,
      };
      const entryKey = entityRefKey("inventory", toteEntry.entityId);

      const toteMedia = await resolveEntityDisplayMedia(ctx.db, [
        toteRef,
        entryRef,
      ]);
      const toteCovers = await resolveEntityDisplayCovers(ctx.db, [
        toteRef,
        entryRef,
      ]);
      // Item wins cover on both Product and Inventory; packaging stays in gallery after item; label excluded.
      expect(toteMedia.displayCovers.get(toteKey)?.image?.id).toBe(
        canvasTote.shortcode,
      );
      expect(toteCovers.displayCovers.get(toteKey)?.image?.id).toBe(
        canvasTote.shortcode,
      );
      expect(
        toteMedia.displayImages.get(toteKey)?.map((img) => img.id),
      ).toEqual([canvasTote.shortcode, dustBag.shortcode]);
      expect(toteMedia.displayCovers.get(entryKey)?.image?.id).toBe(
        canvasTote.shortcode,
      );
      expect(toteCovers.displayCovers.get(entryKey)?.image?.id).toBe(
        canvasTote.shortcode,
      );
      expect(
        (await getProductImagesByProductIds(ctx.db, [tote.entityId]))[
          tote.entityId
        ]?.map((img) => img.id),
      ).toEqual([canvasTote.shortcode, dustBag.shortcode]);
      expect(
        (
          await getProductCoverImageUrlsByProductIds(ctx.db, [tote.entityId])
        ).get(tote.entityId),
      ).toBe(getR2PublicUrl(canvasTote.key));

      // 2. Pinned packaging wins over item.
      await setEntityCoverPreference(ctx.db, {
        entity: { entityKind: "product", entityId: tote.id },
        mode: "pinned",
        imageId: dustBag.shortcode,
      });
      const pinnedMedia = await resolveEntityDisplayMedia(ctx.db, [toteRef]);
      const pinnedCovers = await resolveEntityDisplayCovers(ctx.db, [toteRef]);
      expect(pinnedMedia.displayCovers.get(toteKey)).toMatchObject({
        coverMode: "pinned",
        image: { id: dustBag.shortcode, pinned: true },
      });
      expect(pinnedCovers.displayCovers.get(toteKey)).toMatchObject({
        coverMode: "pinned",
        image: { id: dustBag.shortcode, pinned: true },
      });

      // 3. Only packaging -> packaging is cover on both Product and Inventory.
      const boxedShoes = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({ name: "Synthetic Boxed Boots" }),
        ctx.actor,
      );
      const boxedEntry = await createInventoryFixture(
        ctx.db,
        {
          productId: boxedShoes.id,
          locationId: location.id,
          amount: { value: 1, unit: "each" },
        },
        ctx.actor,
      );
      const shoebox = await makeImage();
      const boxLabel = await makeImage();
      await insertEntityAttachments(ctx.db, [
        {
          entityId: boxedShoes.entityId,
          imageId: shoebox.id,
          sortOrder: 0,
          purpose: "packaging",
        },
        {
          entityId: boxedShoes.entityId,
          imageId: boxLabel.id,
          sortOrder: 1,
          purpose: "label",
        },
      ]);
      const boxedRef = {
        entityKind: "product" as const,
        entityId: boxedShoes.entityId,
      };
      const boxedKey = entityRefKey("product", boxedShoes.entityId);
      const boxedEntryRef = {
        entityKind: "inventory" as const,
        entityId: boxedEntry.entityId,
      };
      const boxedEntryKey = entityRefKey("inventory", boxedEntry.entityId);
      const boxedMedia = await resolveEntityDisplayMedia(ctx.db, [
        boxedRef,
        boxedEntryRef,
      ]);
      const boxedCovers = await resolveEntityDisplayCovers(ctx.db, [
        boxedRef,
        boxedEntryRef,
      ]);
      expect(boxedMedia.displayCovers.get(boxedKey)?.image?.id).toBe(
        shoebox.shortcode,
      );
      expect(boxedCovers.displayCovers.get(boxedKey)?.image?.id).toBe(
        shoebox.shortcode,
      );
      expect(
        boxedMedia.displayImages.get(boxedKey)?.map((img) => img.id),
      ).toEqual([shoebox.shortcode]);
      expect(boxedMedia.displayCovers.get(boxedEntryKey)?.image?.id).toBe(
        shoebox.shortcode,
      );
      expect(boxedCovers.displayCovers.get(boxedEntryKey)?.image?.id).toBe(
        shoebox.shortcode,
      );

      // 4. product.update flips the first photo from item -> packaging (via pendingImagePurposes alone) and cover follows.
      const jacket = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({ name: "Synthetic Garment Jacket" }),
        ctx.actor,
      );
      const jacketEntry = await createInventoryFixture(
        ctx.db,
        {
          productId: jacket.id,
          locationId: location.id,
          amount: { value: 1, unit: "each" },
        },
        ctx.actor,
      );
      const garmentBag = await makeImage();
      const jacketPhoto = await makeImage();
      await insertEntityAttachments(ctx.db, [
        {
          entityId: jacket.entityId,
          imageId: garmentBag.id,
          sortOrder: 0,
          purpose: "item",
        },
        {
          entityId: jacket.entityId,
          imageId: jacketPhoto.id,
          sortOrder: 1,
          purpose: "item",
        },
      ]);
      const jacketRef = {
        entityKind: "product" as const,
        entityId: jacket.entityId,
      };
      const jacketKey = entityRefKey("product", jacket.entityId);
      const jacketEntryRef = {
        entityKind: "inventory" as const,
        entityId: jacketEntry.entityId,
      };
      const jacketEntryKey = entityRefKey("inventory", jacketEntry.entityId);

      // Initially both are item, so sortOrder 0 (garmentBag) is cover.
      expect(
        (
          await resolveEntityDisplayCovers(ctx.db, [jacketRef])
        ).displayCovers.get(jacketKey)?.image?.id,
      ).toBe(garmentBag.shortcode);

      // Flip garmentBag to packaging without passing pendingImageIds.
      await updateProduct(
        ctx.db,
        jacket.entityId,
        {
          pendingImagePurposes: { [garmentBag.shortcode]: "packaging" },
        },
        ctx.actor,
      );
      const flippedMedia = await resolveEntityDisplayMedia(ctx.db, [
        jacketRef,
        jacketEntryRef,
      ]);
      expect(flippedMedia.displayCovers.get(jacketKey)?.image?.id).toBe(
        jacketPhoto.shortcode,
      );
      expect(flippedMedia.displayCovers.get(jacketEntryKey)?.image?.id).toBe(
        jacketPhoto.shortcode,
      );
      expect(
        flippedMedia.displayImages.get(jacketKey)?.map((img) => img.id),
      ).toEqual([jacketPhoto.shortcode, garmentBag.shortcode]);

      // Flip back to item -> garmentBag (sortOrder 0) regains cover.
      await updateProduct(
        ctx.db,
        jacket.entityId,
        {
          pendingImagePurposes: { [garmentBag.shortcode]: "item" },
        },
        ctx.actor,
      );
      const revertedCovers = await resolveEntityDisplayCovers(ctx.db, [
        jacketRef,
        jacketEntryRef,
      ]);
      expect(revertedCovers.displayCovers.get(jacketKey)?.image?.id).toBe(
        garmentBag.shortcode,
      );
      expect(revertedCovers.displayCovers.get(jacketEntryKey)?.image?.id).toBe(
        garmentBag.shortcode,
      );
    });

    it("rejects product.update pendingImagePurposes for unknown or unattached images and rolls back the whole update", async () => {
      const target = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({ name: "Synthetic Target Bag" }),
        ctx.actor,
      );
      const other = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({ name: "Synthetic Other Bag" }),
        ctx.actor,
      );
      const otherPhoto = await makeImage();
      await insertEntityAttachments(ctx.db, [
        {
          entityId: other.entityId,
          imageId: otherPhoto.id,
          sortOrder: 0,
          purpose: "item",
        },
      ]);

      await expect(
        updateProduct(
          ctx.db,
          target.entityId,
          {
            name: "Synthetic Should Roll Back Unknown",
            pendingImagePurposes: {
              [imageShortcode.parse("IMG-ZZZZ")]: "packaging",
            },
          },
          ctx.actor,
        ),
      ).rejects.toMatchObject({ reason: "REFERENCED_RECORD_MISSING" });

      await expect(
        updateProduct(
          ctx.db,
          target.entityId,
          {
            name: "Synthetic Should Roll Back Unattached",
            pendingImagePurposes: { [otherPhoto.shortcode]: "packaging" },
          },
          ctx.actor,
        ),
      ).rejects.toMatchObject({ reason: "CONSTRAINT_VIOLATION" });

      const readBack = await getDb(ctx.db).execute<{ name: string }>(
        sql`SELECT name FROM "Product" WHERE id = ${target.entityId}::uuid`,
      );
      expect(readBack.rows[0]?.name).toBe("Synthetic Target Bag");
    });
  });
});
