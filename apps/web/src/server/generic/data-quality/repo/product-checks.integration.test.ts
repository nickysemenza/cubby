import { entitySummary } from "@cubby/schemas/entity-summary";
import { productFiltersSchema } from "@cubby/schemas/product";
import { workQueueInput } from "@cubby/schemas/work-queue";
import { sql } from "drizzle-orm";
import { withTestDb } from "tooling/test-setup";
import { describe, expect, it } from "vitest";

import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  createExpense,
  updateExpense,
} from "~/server/domains/expense/repo/crud";
import {
  attachExistingImageToEntity,
  updateImageIntegrity,
} from "~/server/domains/image/repo/image";
import { updateProduct } from "~/server/domains/product/repo/crud";
import {
  attachProductComponents,
  detachProductComponents,
} from "~/server/domains/product/repo/product-components";
import { readRecordWorkQueue } from "~/server/domains/work/service/work-queue-read";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";
import { compileProblemFilters } from "~/server/generic/problems/repo/problem-filter-semantics";
import { drainStoredDerived } from "~/server/testing/background-queue";
import {
  createImageFixture,
  createInventoryFixture,
  createLocationFixture,
  createProductIdentityFixture,
  listProductsFixture,
  makeExpenseInput,
  makeLocationInput,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import { readWorkQueueFixture as readWorkQueue } from "~/server/testing/work-queue.fixtures";

import { clearDataException, setDataException } from "./exceptions";
import { loadDataQualities } from "./hydrate";

// Failure modes: reads repair missing/stale publications; related writes miss
// quality enrollment; queue research reconstructs kit prices before paging.
describe("stored Product quality", () => {
  const ctx = withTestDb();
  const refresh = () => drainStoredDerived(ctx.db);
  // A source write marks the record's stored quality with a fresh ticket.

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
    await refresh();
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
      reason: "research_not_identifiable",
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
    await refresh();
    expect(await offersCategory()).toBe(true);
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
    expect(quality.gaps.map((gap) => gap.check)).not.toContain("product_price");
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
});
