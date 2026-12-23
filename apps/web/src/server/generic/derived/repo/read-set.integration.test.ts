import { emailLinkState } from "@cubby/schemas/email-fields";
import {
  type ProductId,
  parseEntityId,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import { HOUSEHOLD_PROJECT_SHORTCODE } from "@cubby/schemas/project-fields";
import { DECISION_MODEL } from "@cubby/schemas/values/ai/models";
import { fromPartial } from "@total-typescript/shoehorn";
import { eq, isNull, sql } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { seedPerformanceCorpus } from "tooling/scenarios/performance";
import { taxonomyShortcode } from "tooling/test/product-category-fixtures";
import { seedFieldSuggestion } from "tooling/test/shared-suggestion-fixtures";
import { seedEntity, withTestDb } from "tooling/test/test-setup";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { upsertCookbook } from "~/domains/cookbook/server/repo/cookbook";
import { reconcileEmail } from "~/domains/email/server/repo/reconcile-email";
import { createImageProcessingJob } from "~/domains/image-processing/server/repo/image-processing";
import { IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION } from "~/domains/image-processing/server/repo/processor-policy";
import { createUploadedImageRecord } from "~/domains/image/server/repo/image";
import { createFinancialEvidenceFixture } from "~/domains/transaction-import/server/repo/source-transaction-record.fixtures";
import type { UsdaReleaseRpc } from "~/domains/usda-release/server/operations/rpc";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { USDAClient } from "~/server/clients/usda";
import { entityStoredDerivedDeclarations } from "~/server/db/derived-declarations";
import { storedSourceSql } from "~/server/db/derived-source-sql";
import { getDb } from "~/server/db/helpers/core";
import {
  email,
  entityAttachment,
  image,
  ledgerParty,
  product,
  project,
} from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import {
  type DerivedAdapter,
  derivedSink,
} from "~/server/generic/derived/repo/compute";
import { runSnapshotPage } from "~/server/generic/derived/snapshot.fixtures";
import { prepareProductConversionCoverage } from "~/server/generic/problems/service/problems.service";
import { captureBackgroundQueue } from "~/server/testing/background-queue";
import {
  createLocationFixture,
  makeLocationInput,
  createProductFixture,
  createInventoryFixture,
  makeProductInput,
  makeCookbookExtraction,
} from "~/server/testing/repo.fixtures";
import { derivedComputes } from "~/server/workflows/derived-computes";

/** USDA is a Worker binding; the tracer needs only the database reads. */
const offlineUsda = new USDAClient(
  fromPartial<UsdaReleaseRpc>({
    lookupBatch: async (lookups: readonly unknown[]) => lookups.map(() => null),
    search: async () => ({ data: [], count: 0 }),
  }),
);
const computes = new Map<string, DerivedAdapter>([
  ...Object.entries(derivedComputes),
  [
    "product.conversionCoverage",
    derivedSink({
      prepare: (db, ids) =>
        // SAFETY: the tracer samples Product ids for this declaration.
        prepareProductConversionCoverage(db, ids as ProductId[], offlineUsda),
      publish: async (tx, ids, prepared) => {
        await prepared.publish(tx, ids);
      },
    }),
  ],
]);

/** Rebuild every deterministic cache from retained synthetic household inputs. */
describe("deterministic cache rebuild", () => {
  const ctx = withTestDb();
  let backgroundQueue: ReturnType<typeof captureBackgroundQueue>;
  beforeEach(() => {
    backgroundQueue = captureBackgroundQueue();
  });
  afterEach(() => backgroundQueue.restore());

  const firstCode = async (table: string) => {
    const [row] = await getDb(ctx.db).execute(
      sql`SELECT shortcode FROM ${sql.identifier(table)} ORDER BY id LIMIT 1`,
      "objects",
    );
    return String((row as { shortcode: string }).shortcode);
  };

  /** Kinds the performance corpus does not create, with their relations. */
  async function seedCorpusGaps() {
    const stock = await createProductFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic purchased stock" }),
      ctx.actor,
    );
    await createRepoEntity(ctx, "expense", {
      name: "Synthetic stock receipt",
      trade: "other",
      productId: stock.id,
      cost: 10,
      productQuantity: 2,
      date: "2025-01-01",
      future: false,
    });
    const shelf = await createLocationFixture(
      ctx.db,
      makeLocationInput({
        name: "Synthetic storage",
        type: "shelf",
        parentId: parseShortcodeFor("location", await firstCode("Location")),
      }),
      ctx.actor,
    );
    await createInventoryFixture(
      ctx.db,
      {
        productId: stock.id,
        locationId: shelf.id,
        amount: { value: 1, unit: "each" },
      },
      ctx.actor,
    );
    // Product Cost publishes a stored result only for service-category charges.
    const service = await createProductFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic read-set service",
        categoryId: taxonomyShortcode("services"),
      }),
      ctx.actor,
    );
    await createRepoEntity(ctx, "expense", {
      name: "Synthetic read-set service charge",
      trade: "other",
      productId: service.id,
      cost: 25,
      date: "2026-01-01",
      future: false,
    });
    const other = await seedEntity(ctx.db, "ledgerParty");
    await seedEntity(ctx.db, "ledgerTransfer", {
      fromPartyId: parseShortcodeFor(
        "ledgerParty",
        await firstCode("LedgerParty"),
      ),
      toPartyId: other.id,
    });
    for (const entity of ["recipe", "ingredient", "meal"] as const)
      await seedEntity(ctx.db, entity);
    await seedEntity(ctx.db, "project");
    await seedEntity(ctx.db, "task", { trade: "other" });
    await seedEntity(ctx.db, "financialTransaction", {
      accountId: parseShortcodeFor(
        "financialAccount",
        await firstCode("FinancialAccount"),
      ),
    });
    const plant = await seedEntity(ctx.db, "plant");
    await seedEntity(ctx.db, "planting", { plantId: plant.id });
    await seedEntity(ctx.db, "gardenEntry", {
      locationId: parseShortcodeFor("location", await firstCode("Location")),
    });
    const seededDevice = await seedEntity(ctx.db, "device");
    await seedEntity(ctx.db, "deviceInstall", {
      deviceId: seededDevice.id,
      installationId: crypto.randomUUID(),
    });
    await upsertCookbook(
      ctx.db,
      {
        name: "Synthetic read-set cookbook",
        rawJson: makeCookbookExtraction(),
        sourceLabel: "read-set.epub",
      },
      ctx.actor,
    );
    await createFinancialEvidenceFixture(ctx.db);
    const photo = await createUploadedImageRecord(ctx.db, {
      key: `tests/${crypto.randomUUID()}.jpg`,
      filename: "read-set.jpg",
      contentType: "image/jpeg",
      size: 512,
    });
    const hash = "d".repeat(64);
    await getDb(ctx.db)
      .update(image)
      .set({ sha256: hash })
      .where(eq(image.id, photo.id));
    const [subject] = await getDb(ctx.db)
      .select({ id: product.id })
      .from(product)
      .limit(1);
    if (!subject) throw new Error("Synthetic Product was not created");
    await seedFieldSuggestion(
      ctx.db,
      {
        entity: "product",
        recordId: subject.id,
        field: "model",
        currentValue: null,
        suggestedValue: "Synthetic read-set model",
        confidence: 0.9,
        model: DECISION_MODEL,
        kind: "addition",
        status: "pending",
      },
      true,
    );
    // Attached descriptions must be traced for the owner as well as the Image.
    await getDb(ctx.db).insert(entityAttachment).values({
      entityKind: "product",
      entityId: subject.id,
      imageId: photo.id,
      purpose: "item",
    });
    await createImageProcessingJob(ctx.db, {
      imageId: parseEntityId("image", photo.id),
      kind: "subject_lift",
      sourceContentHash: hash,
      processorRevision: IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION,
    });
  }

  async function seedCorpus() {
    const member = await createRepoEntity(ctx, "ledgerParty", {
      kind: "member",
      name: "Synthetic read-set member",
    });
    await getDb(ctx.db)
      .update(ledgerParty)
      .set({ userId: ctx.actor.userId })
      .where(eq(ledgerParty.id, member.entityId));
    await seedPerformanceCorpus(ctx.db, ctx.actor.userId, { bundles: 1 });
    await seedCorpusGaps();
    const created = await createRepoEntity(ctx, "project", {
      name: "Synthetic read-set anchor",
    });
    const [row] = await getDb(ctx.db)
      .select()
      .from(project)
      .where(eq(project.id, created.entityId));
    if (!row) throw new Error("Synthetic Project was not persisted");
    // The reserved system code is not assignable through the ordinary create contract.
    const { id: _id, shortcode: _shortcode, ...values } = row;
    await insertWithShortcode(ctx.db, "project", values, {
      generate: (entity) =>
        parseShortcodeFor(entity, HOUSEHOLD_PROJECT_SHORTCODE),
    });
  }

  it("rebuilds every declared cache family idempotently from retained inputs", async () => {
    await seedCorpus();
    const adapters = Object.fromEntries(computes);
    const drain = async () => {
      // Reconciler-owned values (`email.relationshipFacts`) are published by
      // their owning module, not the snapshot pass (ADR 0036).
      const emails = await getDb(ctx.db)
        .select({ id: email.id })
        .from(email)
        .where(isNull(email.deletedAt));
      for (const row of emails) await reconcileEmail(ctx.db, row.id);
      for (let page = 0; page < 1_000; page++) {
        if (!(await runSnapshotPage(ctx.db, adapters, { force: page === 0 })))
          return;
      }
      throw new Error("Synthetic deterministic pass exceeded its page bound");
    };
    const snapshot = async () => ({
      values: await getDb(ctx.db).execute(
        sql`
          SELECT * FROM (${sql.join(
            entityStoredDerivedDeclarations()
              .filter((entry) => entry.publishes === "derivedValue")
              .map(
                (entry) => sql`
            SELECT ${entry.target}::text AS target, e.id::text AS id, projected.value, projected."sortNumber", projected."sortDate", projected."sortText"
            FROM "Entity" e CROSS JOIN LATERAL (${storedSourceSql(entry, sql`e.id`)}) projected WHERE e.kind = ${entry.entity}`,
              ),
            sql` UNION ALL `,
          )}) values ORDER BY target,id`,
        "objects",
      ),
      quality: await getDb(ctx.db).execute(
        sql`
        SELECT "entityId"::text, kind, "rulesVersion", checks FROM "QualitySnapshot" ORDER BY "entityId"`,
        "objects",
      ),
      search: await getDb(ctx.db).execute(
        sql`
          SELECT "entityKind", "entityId"::text, title, body,
            "imageText", "normalizedText", "sourceHash"
          FROM "SearchDocument" WHERE "deletedAt" IS NULL
          ORDER BY "entityKind", "entityId"`,
        "objects",
      ),
      coverage: await getDb(ctx.db).execute(
        sql`
          SELECT to_jsonb(c) - 'computedAt' AS value
          FROM "ProductConversionCoverage" c ORDER BY "productId"`,
        "objects",
      ),
      recipes: await getDb(ctx.db).execute(
        sql`
          SELECT id::text, totals FROM "Recipe" WHERE "deletedAt" IS NULL ORDER BY "Recipe".id`,
        "objects",
      ),
      ingredientSnapshots: await getDb(ctx.db).execute(
        sql`
          SELECT to_jsonb(s) - 'updatedAt' AS value
          FROM "IngredientReadSnapshot" s ORDER BY "ingredientId"`,
        "objects",
      ),
      vendorSnapshots: await getDb(ctx.db).execute(
        sql`
          SELECT to_jsonb(s) - 'updatedAt' AS value
          FROM "VendorReadSnapshot" s ORDER BY "vendorId"`,
        "objects",
      ),
      productListFacts: await getDb(ctx.db).execute(
        sql`
          SELECT "entityId"::text, "expenseTotalCents", "expenseCount",
            "primaryGtin", "locationName", "latestPurchaseDate",
            "quantityVarianceState", "componentCount"
          FROM "ProductReadSnapshot" ORDER BY "entityId"`,
        "objects",
      ),
      shipments: await getDb(ctx.db).execute(
        sql`
          SELECT id::text, "resolvedSellerVendorId"::text
          FROM "Shipment" WHERE "deletedAt" IS NULL ORDER BY "Shipment".id`,
        "objects",
      ),
    });
    await drain();
    const incremental = await snapshot();
    const targets = new Set(
      z
        .array(z.object({ target: z.string() }))
        .parse(incremental.values)
        .map((row) => row.target),
    );
    expect(
      entityStoredDerivedDeclarations()
        .filter(
          (declaration) =>
            declaration.publishes === "derivedValue" &&
            !declaration.snapshotSource?.view,
        )
        .map((declaration) => declaration.target)
        .filter((target) => !targets.has(target)),
    ).toEqual([]);
    expect(
      incremental.values.some(
        (row) => row.target === "inventory.valuation" && row.value !== null,
      ),
    ).toBe(true);
    const searchKinds = new Set(
      z
        .array(z.object({ entityKind: z.string() }))
        .parse(incremental.search)
        .map((row) => row.entityKind),
    );
    expect(
      entityStoredDerivedDeclarations()
        .filter((declaration) => declaration.compute.startsWith("search."))
        .map((declaration) => declaration.entity)
        .filter((entity) => !searchKinds.has(entity)),
    ).toEqual([]);
    expect(
      [
        ...new Set(
          entityStoredDerivedDeclarations()
            .filter((declaration) => declaration.publishes === "ownTable")
            .map((declaration) => declaration.key),
        ),
      ].sort(),
    ).toEqual([
      "contributions",
      "conversionCoverage",
      "dataQuality",
      "emailProjection",
      "listFacts",
      "readSnapshot",
      "searchDocument",
      "seller",
      "shares",
      "totals",
    ]);
    expect(incremental.coverage.length).toBeGreaterThan(0);
    expect(incremental.recipes.some((row) => row.totals !== null)).toBe(true);

    await drain();
    expect(await snapshot()).toEqual(incremental);

    // Clear only disposable projections, leaving all household inputs in place.
    for (const table of new Set(
      entityStoredDerivedDeclarations().flatMap((entry) =>
        entry.snapshotSource && !entry.snapshotSource.view
          ? [entry.snapshotSource.table]
          : [],
      ),
    ))
      await getDb(ctx.db).execute(sql`DELETE FROM ${sql.identifier(table)}`);
    // Rebuild into fresh search indexes as well as an empty search table.
    await getDb(ctx.db).execute(sql`TRUNCATE "SearchDocument"`);
    await getDb(ctx.db).execute(sql`DELETE FROM "ProductConversionCoverage"`);
    await getDb(ctx.db).execute(sql`DELETE FROM "ExpenseShare"`);
    await getDb(ctx.db).execute(sql`DELETE FROM "ExpenseContribution"`);
    await getDb(ctx.db).execute(sql`DELETE FROM "PurchaseReadSnapshot"`);
    await getDb(ctx.db).execute(sql`DELETE FROM "IngredientReadSnapshot"`);
    await getDb(ctx.db).execute(sql`DELETE FROM "VendorReadSnapshot"`);
    await getDb(ctx.db).execute(
      sql`UPDATE "Shipment" SET "resolvedSellerVendorId" = NULL`,
    );
    await getDb(ctx.db).execute(sql`DELETE FROM "EmailPurchaseLink"`);
    await getDb(ctx.db).execute(
      sql`UPDATE "Email" SET "linkState" = ${sqlEnumConstant(emailLinkState, emailLinkState.enum.none)}, "funnelAccepted" = false, "funnelLinked" = false, "funnelFailed" = false, "latestOutcome" = NULL, "latestOutcomeDetail" = NULL, "projectionComputedAt" = NULL`,
    );
    await getDb(ctx.db).execute(
      sql`UPDATE "Recipe" SET totals = NULL, "totalsComputedAt" = NULL`,
    );
    await drain();
    expect(await snapshot()).toEqual(incremental);
  }, 30_000);
});
