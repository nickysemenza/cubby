import { entitySummary } from "@cubby/schemas/entity-summary";
import { parseShortcodeFor, type ProductId } from "@cubby/schemas/identifiers";
import { productFiltersSchema } from "@cubby/schemas/product";
import { workQueueInput } from "@cubby/schemas/work-queue";
import { memberCanWork } from "@cubby/schemas/work-queue-policy";
import { sql } from "drizzle-orm";
import { taxonomyShortcode } from "tooling/test/product-category-fixtures";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import {
  createExpense,
  updateExpense,
} from "~/domains/expense/server/repo/crud";
import {
  attachExistingImageToEntity,
  updateImageIntegrity,
} from "~/domains/image/server/repo/image";
import { updateProduct } from "~/domains/product/server/repo/crud";
import {
  attachProductComponents,
  detachProductComponents,
} from "~/domains/product/server/repo/product-components";
import { fetchProductPageMarkdownForProduct } from "~/domains/product/server/repo/public-urls";
import { findOrCreateVendor } from "~/domains/vendor/server/repo/vendor";
import { workQueueComposition } from "~/domains/work/server/service/work-queue-composition";
import { readRecordWorkQueue } from "~/domains/work/server/service/work-queue-read";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";
import { compileProblemFilters } from "~/server/generic/problems/repo/problem-filter-semantics";
import { readWorkCausesWith } from "~/server/generic/work-queue/repo/work-queue";
import {
  drainFixtureDerivedWrites,
  drainStoredDerived,
} from "~/server/testing/derived-refresh";
import {
  createImageFixture,
  createInventoryFixture,
  createLocationFixture,
  createProductIdentityFixture,
  listProductsFixture,
  makeExpenseInput,
  makeLocationInput,
  makeProductInput,
  savePriceFixture,
} from "~/server/testing/repo.fixtures";
import { readWorkQueueFixture as readWorkQueue } from "~/server/testing/work-queue.fixtures";

import { clearDataException, setDataException } from "./exceptions";
import { loadDataQualities } from "./hydrate";

// Failure modes: reads repair missing/stale publications; related writes miss
// quality enrollment; queue research reconstructs kit prices before paging.
describe("stored Product quality", () => {
  const ctx = withTestDb();
  // Exercise the publication triggered by each write. Rebuilding every
  // snapshot here could hide a missing captured-write dependency.
  const refresh = () => drainFixtureDerivedWrites(ctx.db);

  const seed = async () => {
    const item = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic quality component",
      }),
      ctx.actor,
    );
    const shelf = await createLocationFixture(
      ctx.db,
      makeLocationInput({ name: "Synthetic quality shelf" }),
      ctx.actor,
    );
    await createInventoryFixture(
      ctx.db,
      {
        productId: item.id,
        locationId: shelf.id,
        amount: { value: 1, unit: "each" },
        placement: "stock",
      },
      ctx.actor,
    );
    const kit = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic quality kit" }),
      ctx.actor,
    );
    await attachProductComponents(
      ctx.db,
      kit.entityId,
      [{ productId: item.entityId, quantity: 2 }],
      ctx.actor,
    );
    return { item, kit };
  };

  it("rebuilds Expense, kit, attachment and image-integrity changes through the family", async () => {
    const { item, kit } = await seed();
    const gaps = async () =>
      (await loadDataQualities(ctx.db, "product", [item.entityId], "stored"))
        .get(item.entityId)!
        .gaps.map((gap) => gap.check);
    const writeAndRefresh = async <T>(write: () => Promise<T>) => {
      await write();

      await refresh();
    };
    await drainStoredDerived(ctx.db);
    const line = await createExpense(
      ctx.db,
      makeExpenseInput({
        name: "Synthetic kit acquisition",
        productId: kit.id,
        cost: 12,
        productQuantity: 1,
      }),
      ctx.actor,
    );
    await refresh();
    expect(await gaps()).not.toContain("product_price");
    await writeAndRefresh(() =>
      updateExpense(ctx.db, line.output.id, { cost: 0 }, ctx.actor),
    );
    expect(await gaps()).toContain("product_price");
    await writeAndRefresh(() =>
      updateExpense(ctx.db, line.output.id, { cost: 12 }, ctx.actor),
    );
    expect(await gaps()).not.toContain("product_price");
    await writeAndRefresh(() =>
      detachProductComponents(ctx.db, kit.entityId, [item.entityId], ctx.actor),
    );
    expect(await gaps()).toContain("product_price");
    await writeAndRefresh(() =>
      attachProductComponents(
        ctx.db,
        kit.entityId,
        [{ productId: item.entityId, quantity: 2 }],
        ctx.actor,
      ),
    );
    expect(await gaps()).not.toContain("product_price");
    const photo = await createImageFixture(
      ctx.db,
      "synthetic-stored-quality-cover",
    );
    expect(await gaps()).toContain("product_image");
    await writeAndRefresh(() =>
      attachExistingImageToEntity(
        ctx.db,
        { targetId: item.id, imageId: photo.shortcode },
        ctx.actor,
      ),
    );
    expect(await gaps()).not.toContain("product_image");
    await writeAndRefresh(() =>
      updateImageIntegrity(ctx.db, photo.id, {
        width: 10,
        height: 10,
        detectedContentType: "image/png",
        sha256: null,
        renderStatus: "failed",
        storageStatus: "available",
        verifiedAt: new Date(),
      }),
    );
    expect(await gaps()).toContain("product_image");
    expect(await gaps()).toContain("product_display_image");
    await updateProduct(ctx.db, item.entityId, { commodity: true }, ctx.actor);
    expect(await gaps()).not.toContain("product_image");
    await updateProduct(
      ctx.db,
      item.entityId,
      { commodity: false, name: "Misc: synthetic bin contents" },
      ctx.actor,
    );
    expect(await gaps()).not.toContain("product_image");
  });

  it("does not log a change when resaving the first of two unchanged waivers", async () => {
    const { item } = await seed();
    const categoryWaiver = {
      entityId: item.id,
      check: "product_category",
      reason: "not_applicable",
      note: "Synthetic uncatalogued part.",
    } as const;
    await setDataException(ctx.db, categoryWaiver, ctx.actor);
    await setDataException(
      ctx.db,
      {
        entityId: item.id,
        check: "product_image",
        reason: "not_applicable",
        note: "Synthetic missing photo waiver.",
      },
      ctx.actor,
    );
    const waiverChanges = async () => {
      const { rows } = await repositoryQueries(ctx.db).execute<{
        count: number;
      }>(
        sql`SELECT count(*)::int AS count FROM "AuditLog"
          WHERE "entityId" = ${item.entityId} AND changes ? 'dataExceptions'`,
      );
      return rows[0]?.count;
    };
    expect(await waiverChanges()).toBe(2);
    await setDataException(ctx.db, categoryWaiver, ctx.actor);
    expect(await waiverChanges()).toBe(2);
  });

  it("keeps an absence decision through unrelated edits and retires it after contradictory evidence", async () => {
    const { item } = await seed();
    await updateProduct(ctx.db, item.entityId, { model: null }, ctx.actor);
    await refresh();
    const check = "product_external_id";
    await setDataException(
      ctx.db,
      {
        entityId: item.id,
        check,
        reason: "not_issued",
        note: "Synthetic manufacturer confirms this item has no identifier.",
      },
      ctx.actor,
    );
    const composition = workQueueComposition();
    const shared = { memberOnly: true, memberPartyId: null };
    const imageSummary = await readWorkCausesWith(ctx.db, composition, {
      ...shared,
      input: { reason: "product_image" },
    });
    const imageWork = await readWorkCausesWith(ctx.db, composition, {
      ...shared,
      input: { cause: imageSummary.causes[0]!.key },
    });
    const details = imageWork.items
      .find((row) => row.id === item.id)
      ?.assessments?.map((result) => result.check);
    expect(details).toContain("product_image");
    expect(details).not.toContain("amazon_asin");
    const explanation = async () => {
      const view = { memberOnly: false, memberPartyId: null };
      const { causes } = await readWorkCausesWith(ctx.db, composition, {
        ...view,
        input: { reason: "product_category" },
      });
      const cause = causes.find((group) => group.source === "research:product");
      if (!cause) throw new Error("Expected product category work");
      const { items } = await readWorkCausesWith(ctx.db, composition, {
        ...view,
        input: { cause: cause.key },
      });
      return items
        .find((row) => row.id === item.id)
        ?.assessments?.find((entry) => entry.check === check);
    };
    const quality = async () =>
      (
        await loadDataQualities(ctx.db, "product", [item.entityId], "stored")
      ).get(item.entityId)!;
    await updateProduct(
      ctx.db,
      item.entityId,
      { notes: "Storage instructions" },
      ctx.actor,
    );
    await refresh();
    expect((await quality()).exceptions).toContainEqual(
      expect.objectContaining({ check, state: "active" }),
    );
    expect(await explanation()).toEqual({
      check,
      state: "confirmed_absent",
      reason: "not_issued",
      recordedAt: expect.any(String),
    });
    await updateProduct(ctx.db, item.entityId, { model: "EX-101" }, ctx.actor);
    await refresh();
    expect((await quality()).exceptions).toContainEqual(
      expect.objectContaining({ check, state: "stale" }),
    );
    expect(await explanation()).toEqual({ check, state: "passed" });
    await updateProduct(ctx.db, item.entityId, { model: null }, ctx.actor);
    await refresh();
    expect(await explanation()).toEqual({ check, state: "unresolved" });
    const reopened = await quality();
    expect(reopened.exceptions).toContainEqual(
      expect.objectContaining({ check, state: "stale" }),
    );
    expect(reopened.gaps.map((gap) => gap.check)).toContain(check);
  });

  it("parks a researched missing fact and reopens it only on that record's evidence", async () => {
    const { item, kit } = await seed();
    const checkedAt = async () => {
      const {
        rows: [clock],
      } = await repositoryQueries(ctx.db).execute<{ time: string }>(
        sql`SELECT clock_timestamp()::text AS time`,
      );
      return new Date(clock!.time).toISOString();
    };
    const outcome = {
      entityId: item.id,
      check: "product_category",
      reason: "research_unresolvable",
      note: "The synthetic packaging gives no item identity.",
    } as const;
    await expect(setDataException(ctx.db, outcome, ctx.actor)).rejects.toThrow(
      /evidence read time/,
    );
    await setDataException(
      ctx.db,
      { ...outcome, checkedAt: await checkedAt() },
      ctx.actor,
    );
    const offersCategory = async () =>
      (
        await listProductsFixture(
          ctx.db,
          productFiltersSchema.parse({
            dataGap: ["product_category"],
          }),
          [],
          { pageIndex: 0, pageSize: 50 },
        )
      ).data.some((row) => row.id === item.id);
    expect(await offersCategory()).toBe(false);
    const categoryWork = async () => {
      const read = { memberPartyId: null, memberOnly: false };
      const list = await readWorkQueue(ctx.db, {
        ...read,
        input: workQueueInput.parse({
          entity: "product",
          reason: outcome.check,
        }),
      });
      const record = await readRecordWorkQueue(ctx.db, {
        ...read,
        id: item.id,
      });
      return [list, record].map((page) =>
        page.items
          .filter(
            (row) =>
              row.id === item.id && row.reasonKeys.includes(outcome.check),
          )
          .map((row) => ({
            executor: row.executor,
            claimable: memberCanWork(row),
          })),
      );
    };
    const waiting = [{ executor: "external", claimable: false }];
    expect(await categoryWork()).toEqual([waiting, waiting]);

    await logAuditEntry(ctx.db, ctx.actor, {
      entityKind: "product",
      entityId: item.entityId,
      action: "update",
      changes: {
        model: { from: null, to: null },
      },
    });
    await refresh();
    expect(await offersCategory()).toBe(false);

    await updateProduct(
      ctx.db,
      kit.entityId,
      { model: "Other-model-1" },
      ctx.actor,
    );
    await refresh();
    expect(await offersCategory()).toBe(false);

    await updateProduct(
      ctx.db,
      item.entityId,
      { model: "New-model-1" },
      ctx.actor,
    );
    const reopened = [{ executor: "external", claimable: true }];
    expect(await categoryWork()).toEqual([reopened, reopened]);
    await refresh();
    expect(await offersCategory()).toBe(true);
    expect(await categoryWork()).toEqual([reopened, reopened]);
    await setDataException(
      ctx.db,
      { ...outcome, checkedAt: await checkedAt() },
      ctx.actor,
    );
    await createExpense(
      ctx.db,
      makeExpenseInput({
        name: "Synthetic new order evidence",
        productId: item.id,
        cost: 4,
        productQuantity: 1,
      }),
      ctx.actor,
    );
    await refresh();
    expect(await offersCategory()).toBe(true);
  });

  it("keeps durable waivers across input changes, Research saved views, and record queues", async () => {
    const { item, kit } = await seed();
    const missingPriceView = entitySummary.product.list.savedViews.find(
      (view) => view.id === "unpriced-stocked",
    )!;
    const missingPriceFilters = productFiltersSchema.parse(
      compileProblemFilters("product", missingPriceView.filters),
    );
    const missingPriceList = () =>
      listProductsFixture(ctx.db, missingPriceFilters, [], {
        pageIndex: 0,
        pageSize: 100,
      });
    const view = entitySummary.product.list.savedViews.find(
      (view) => view.id === "research-queue",
    )!;
    const filters = productFiltersSchema.parse(
      compileProblemFilters("product", view.filters),
    );
    const saved = () =>
      listProductsFixture(ctx.db, filters, [], { pageIndex: 0, pageSize: 100 });
    await refresh();
    expect((await saved()).data.map((row) => row.id)).toContain(item.id);
    const research = () =>
      readWorkQueue(ctx.db, {
        input: workQueueInput.parse({
          entity: "product",
          family: "research",
          pageSize: 100,
        }),
        memberPartyId: null,
        memberOnly: false,
      });
    const record = () =>
      readRecordWorkQueue(ctx.db, {
        id: item.id,
        memberPartyId: null,
        memberOnly: false,
      });
    expect(
      (await research()).items.some(
        (row) => row.family === "research" && row.id === item.id,
      ),
    ).toBe(true);
    expect(
      (await record()).items.some(
        (row) => row.family === "research" && row.id === item.id,
      ),
    ).toBe(true);
    await setDataException(
      ctx.db,
      {
        entityId: item.id,
        check: "product_price",
        reason: "unavailable",
        note: "Synthetic unknown historical value",
      },
      ctx.actor,
    );
    await refresh();
    expect((await missingPriceList()).data.map((row) => row.id)).not.toContain(
      item.id,
    );
    await detachProductComponents(
      ctx.db,
      kit.entityId,
      [item.entityId],
      ctx.actor,
    );
    await refresh();
    const quality = (
      await loadDataQualities(ctx.db, "product", [item.entityId], "stored")
    ).get(item.entityId)!;
    expect(quality.exceptions).toContainEqual(
      expect.objectContaining({ check: "product_price", state: "active" }),
    );
    expect(quality.gaps.map((gap) => gap.check)).toContain("product_price");
    expect(
      (await record()).items.filter((row) =>
        row.reasonKeys.includes("product_price"),
      ),
    ).toMatchObject([{ executor: "external" }]);
    await clearDataException(
      ctx.db,
      { entityId: item.id, check: "product_price" },
      ctx.actor,
    );
    await refresh();
    expect((await missingPriceList()).data.map((row) => row.id)).toContain(
      item.id,
    );
  });

  it("narrows Product research queue to active, stocked, recurring, or durable goods and treats missing images as optional polish", async () => {
    const view = entitySummary.product.list.savedViews.find(
      (entry) => entry.id === "research-queue",
    )!;
    expect(view.filters).toEqual([
      {
        id: "dataGaps",
        value: ["product_brand", "product_external_id", "product_category"],
      },
    ]);
    const filters = productFiltersSchema.parse(
      compileProblemFilters("product", view.filters),
    );
    const queuedIds = async () =>
      (
        await listProductsFixture(ctx.db, filters, [], {
          pageIndex: 0,
          pageSize: 100,
        })
      ).data.map((row) => row.id);

    const recentDate = new Date().toISOString().slice(0, 10);
    const oldDate = "2023-01-15";

    // 1. One-off consumable (unstocked, bought once recently): skipped.
    const oneOffConsumable = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic one-off consumable",
        kind: "consumable",
      }),
      ctx.actor,
    );
    await createExpense(
      ctx.db,
      makeExpenseInput({
        name: "Synthetic one-off snack",
        productId: oneOffConsumable.id,
        cost: 5,
        date: recentDate,
      }),
      ctx.actor,
    );

    // 2. Recurring consumable (unstocked, bought twice): flagged.
    const recurringConsumable = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic recurring consumable",
        kind: "consumable",
      }),
      ctx.actor,
    );
    await createExpense(
      ctx.db,
      makeExpenseInput({
        name: "Synthetic repeat buy 1",
        productId: recurringConsumable.id,
        cost: 8,
        date: oldDate,
      }),
      ctx.actor,
    );
    await createExpense(
      ctx.db,
      makeExpenseInput({
        name: "Synthetic repeat buy 2",
        productId: recurringConsumable.id,
        cost: 8,
        date: recentDate,
      }),
      ctx.actor,
    );

    // 3. Historical non-stocked non-durable (>1 year old): skipped.
    const historicalItem = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic historical unstocked item" }),
      ctx.actor,
    );
    await createExpense(
      ctx.db,
      makeExpenseInput({
        name: "Synthetic old one-time buy",
        productId: historicalItem.id,
        cost: 12,
        date: oldDate,
      }),
      ctx.actor,
    );

    // 4. Durable unstocked item (>1 year old): flagged.
    const durableOld = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic historical durable tool",
        kind: "durable",
      }),
      ctx.actor,
    );
    await createExpense(
      ctx.db,
      makeExpenseInput({
        name: "Synthetic old durable buy",
        productId: durableOld.id,
        cost: 90,
        date: oldDate,
      }),
      ctx.actor,
    );

    // 5. Stocked product with brand/model/category complete and only missing images: NOT queued.
    const shelf = await createLocationFixture(
      ctx.db,
      makeLocationInput({ name: "Synthetic image-optional shelf" }),
      ctx.actor,
    );
    const imageOptionalCategory = await insertFieldsFixture(
      ctx.db,
      "productCategory",
      {
        name: "Synthetic image-optional category",
        commodity: false,
      },
    );
    const stockedOnlyImageMissing = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic image-optional stocked item",
        model: "SYN-IMG-OPT",
        brandId: await findOrCreateVendor(
          ctx.db,
          "Synthetic image-optional brand",
        ),
        categoryId: parseShortcodeFor(
          "productCategory",
          imageOptionalCategory.shortcode,
        ),
        acquisitionOrigin: "gift",
        commodity: false,
      }),
      ctx.actor,
    );
    await savePriceFixture(
      ctx.db,
      { shortcode: stockedOnlyImageMissing.id },
      10,
      ctx.actor,
    );
    await createInventoryFixture(
      ctx.db,
      {
        productId: stockedOnlyImageMissing.id,
        locationId: shelf.id,
        amount: { value: 1, unit: "each" },
        placement: "stock",
      },
      ctx.actor,
    );

    // 6. Stocked consumable: flagged because it is stocked.
    const stockedConsumable = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic stocked consumable",
        kind: "consumable",
      }),
      ctx.actor,
    );
    await createInventoryFixture(
      ctx.db,
      {
        productId: stockedConsumable.id,
        locationId: shelf.id,
        amount: { value: 2, unit: "each" },
        placement: "stock",
      },
      ctx.actor,
    );

    await drainStoredDerived(ctx.db);
    const ids = await queuedIds();
    expect(ids).not.toContain(oneOffConsumable.id);
    expect(ids).not.toContain(historicalItem.id);
    expect(ids).toContain(recurringConsumable.id);
    expect(ids).toContain(durableOld.id);
    expect(ids).toContain(stockedConsumable.id);
    expect(ids).not.toContain(stockedOnlyImageMissing.id);
    const stockedImageQuality = (
      await loadDataQualities(
        ctx.db,
        "product",
        [stockedOnlyImageMissing.entityId],
        "live",
      )
    ).get(stockedOnlyImageMissing.entityId);
    expect(stockedImageQuality?.gaps.map((gap) => gap.check)).toContain(
      "product_image",
    );

    const qualities = await loadDataQualities(
      ctx.db,
      "product",
      [oneOffConsumable.entityId, historicalItem.entityId],
      "live",
    );
    for (const entityId of [
      oneOffConsumable.entityId,
      historicalItem.entityId,
    ]) {
      const checks = qualities.get(entityId)!.gaps.map((g) => g.check);
      expect(checks).not.toContain("product_brand");
      expect(checks).not.toContain("product_external_id");
      expect(checks).not.toContain("product_category");
    }
  });

  it("resolves recorded public product URLs through fetchPageMarkdown before signed-in Chrome work", async () => {
    const withAsin = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic public-URL product",
        externalIds: [
          {
            source: "amazon",
            kind: "asin",
            externalId: "B0SYNTH123",
            isPrimary: true,
          },
        ],
      }),
      ctx.actor,
    );
    const seen: string[] = [];
    const result = await fetchProductPageMarkdownForProduct(
      ctx.db,
      withAsin.entityId,
      async (url) => {
        seen.push(url);
        return {
          outcome: "ok",
          url,
          finalUrl: url,
          title: "Synthetic listing",
          markdown: "# Synthetic listing",
          truncated: false,
          source: "fetch",
          status: 200,
          browserMsUsed: null,
        };
      },
    );
    expect(seen).toEqual(["https://www.amazon.com/dp/B0SYNTH123"]);
    expect(result).toMatchObject({
      outcome: "ok",
      markdown: "# Synthetic listing",
    });

    const withoutUrl = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic no-URL product" }),
      ctx.actor,
    );
    const missing = await fetchProductPageMarkdownForProduct(
      ctx.db,
      withoutUrl.entityId,
      async () => {
        throw new Error("should not be called");
      },
    );
    expect(missing).toMatchObject({
      outcome: "unavailable",
      reason: "missing_public_url",
      nextAction: "use_signed_in_chrome",
      attemptedUrls: [],
    });
  });

  it("flags product_image for unstocked durables, software, and subscriptions while exempting pure services", async () => {
    const gapsOf = async (id: ProductId) => {
      await refresh();
      const map = await loadDataQualities(ctx.db, "product", [id]);
      return (map.get(id)?.gaps ?? []).map((g) => g.check);
    };

    const durableNoInv = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic historical durable without inventory",
        categoryId: taxonomyShortcode("electronics"),
        kind: "durable",
      }),
      ctx.actor,
    );
    const activeSoftware = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic active desktop app",
        categoryId: taxonomyShortcode("software"),
      }),
      ctx.actor,
    );
    const activeSubscription = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic recurring bundle subscription",
        categoryId: taxonomyShortcode("subscriptions"),
      }),
      ctx.actor,
    );
    const pureService = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic battery replacement service",
        categoryId: taxonomyShortcode("services"),
      }),
      ctx.actor,
    );

    expect(await gapsOf(durableNoInv.entityId)).toContain("product_image");
    expect(await gapsOf(activeSoftware.entityId)).toContain("product_image");
    expect(await gapsOf(activeSubscription.entityId)).toContain(
      "product_image",
    );
    expect(await gapsOf(pureService.entityId)).not.toContain("product_image");
  });
});
