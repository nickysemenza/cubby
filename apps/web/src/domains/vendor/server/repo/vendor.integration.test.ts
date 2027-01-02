import type {
  LedgerPartyId,
  PurchaseId,
  VendorId,
  VendorShortcode,
} from "@cubby/schemas/identifiers";
import { parseEntityId } from "@cubby/schemas/identifiers";
import {
  vendorMergePreviewOut,
  type VendorMergePreviewOut,
} from "@cubby/schemas/vendor";
import { fromPartial } from "@total-typescript/shoehorn";
import { and, eq, sql } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { insertSettlementTransaction } from "tooling/test/settlement-fixtures";
import { expectStatementBudget } from "tooling/test/statement-budget";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import {
  createPurchaseEventRecord,
  updatePurchaseEventWhere,
} from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { householdContributionLedger } from "~/domains/household-contribution/server/repo/reports";
import {
  updateProduct,
  deleteProducts,
} from "~/domains/product/server/repo/crud";
import {
  mailSource,
  memberImport,
  memberImportWorld,
  retainedMailFixture,
  type MemberImportOrder,
} from "~/domains/purchase-import/server/operations/order-import.fixtures";
import { acceptedOrdersBoundTo } from "~/domains/purchase-money/server/repo/accepted-order-read";
import {
  readPurchaseById,
  getPurchaseExpenses,
} from "~/domains/purchase/server/repo/purchase";
import { resolveProductBrandName } from "~/domains/vendor/server/repo/product-brand";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { runFieldFillJob } from "~/server/ai/fields/fill-job";
import * as fieldDecisions from "~/server/ai/fields/repo/field-decisions";
import { withCfEnv } from "~/server/cf-env";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { insertAndReturn } from "~/server/db/helpers/crud";
import { notDeleted } from "~/server/db/helpers/predicates";
import { acquireMoneyLock } from "~/server/db/money-lock";
import {
  entityAttachment,
  entityExternalId,
  expense,
  externalSource,
  financialTransactionAllocation,
  ledgerSourceClaim,
  purchase,
  product,
  vendor,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { loadRelatedPreviews } from "~/server/generic/entity-links/repo/related-view";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { createMcpServer } from "~/server/mcp/server";
import { captureBackgroundQueue } from "~/server/testing/background-queue";
import {
  callMcpTool,
  kernelRequestContext,
} from "~/server/testing/mcp-test-utils";
import {
  createProductFixture,
  makeProductInput,
  makeExpenseInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

import {
  decideVendorIdentity,
  findOrCreateVendor,
  readVendorById,
  mergeVendors,
  previewVendorMerge,
  vendorScaffold,
  updateVendor,
} from "./vendor";

const page = { pageIndex: 0, pageSize: 50 };

describe("Vendor classification worklist", () => {
  const ctx = withTestDb();

  it("requires review when another writer books the first Expense while the Vendor edit waits", async () => {
    const savedVendor = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic classification race",
    });
    const savedPurchase = await createRepoEntity(ctx, "purchase", {
      vendorId: savedVendor.output.id,
    });
    const locked = Promise.withResolvers<number>();
    const release = Promise.withResolvers<void>();
    const booking = withTransactionDatabase(ctx.db, async (txDb) => {
      const tx = getDb(txDb);
      await acquireMoneyLock(tx);
      const result = await tx.execute<{ pid: number }>(
        sql`SELECT pg_backend_pid() AS pid`,
      );
      locked.resolve(result.rows[0]!.pid);
      await release.promise;
      await insertWithShortcode(txDb, "expense", {
        purchaseId: savedPurchase.entityId,
        name: "Synthetic newly booked line",
        cost: 1200n,
        date: "2026-09-01",
        costType: "materials",
        trade: "other",
        lineKind: "principal",
      });
    });
    void booking.catch(locked.reject);
    const pid = await locked.promise;
    const updating = updateVendor(
      ctx.db,
      savedVendor.output.id,
      { spendingProfile: "restaurant" },
      ctx.actor,
    ).then(
      () => null,
      (error: unknown) => error,
    );
    try {
      await expect
        .poll(
          async () =>
            (
              await getDb(ctx.db).execute<{ waiting: boolean }>(
                sql`SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))) AS waiting`,
              )
            ).rows[0]?.waiting,
        )
        .toBe(true);
    } finally {
      release.resolve();
      await booking;
    }
    expect(await updating).toMatchObject({
      message: expect.stringContaining("moves existing Expense history"),
    });
    const persisted = await readVendorById(ctx.db, savedVendor.entityId);
    expect(persisted.spendingProfile).toBe("unspecified");
  });

  it("finds dormant defaults and missing defaults for profiles that use them", async () => {
    const category = await insertWithShortcode(ctx.db, "spendingCategory", {
      name: "Synthetic vendor spending",
    });
    const dormant = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic vendor with dormant default",
      spendingProfile: "unspecified",
      defaultSpendingCategoryId: category.id,
    });
    const missing = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic vendor missing default",
      spendingProfile: "food_retail",
    });
    const configured = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic vendor with active default",
      spendingProfile: "single_category",
      defaultSpendingCategoryId: category.id,
    });
    const mixed = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic vendor with mixed inventory",
      spendingProfile: "mixed_retail",
    });
    const result = await vendorScaffold.read(ctx.db, {
      filters: {
        ids: [
          dormant.shortcode,
          missing.shortcode,
          configured.shortcode,
          mixed.shortcode,
        ],
        needsClassification: true,
      },
      sorts: [],
      pagination: page,
    });
    expect(result.data.map(({ id }) => id).sort()).toEqual(
      [dormant.shortcode, missing.shortcode].sort(),
    );
  });
});

const sameOrders = (preview: VendorMergePreviewOut) =>
  preview.orderChoices.map(({ survivor, absorbed }) => ({
    survivor,
    absorbed,
    choice: "same" as const,
  }));

describe("Brand creation identity", () => {
  const ctx = withTestDb();

  it("requires a reviewed Vendor when only a loose seller key matches", async () => {
    const { output: existing } = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Trail  Goods",
    });
    await expect(
      resolveProductBrandName(ctx.db, "Synthetic Trail Goods"),
    ).rejects.toThrow(existing.id);
    await expect(
      resolveProductBrandName(ctx.db, "synthetic trail  goods"),
    ).resolves.toBe(existing.id);
  });
});

describe("Brand lifecycle serialization", () => {
  const ctx = withTestDb();
  it("finishes an edit resubmitting its Brand before a concurrent Vendor merge", async () => {
    const keeper = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic kept Brand",
    });
    const donor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic merged Brand",
    });
    const item = await createProductFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic Brand lock item",
        brandId: donor.id,
      }),
      ctx.actor,
    );
    let updating: Promise<unknown> | undefined;
    let merging: Promise<unknown> | undefined;
    try {
      await withTransactionDatabase(ctx.db, async (holder) => {
        await getDb(holder)
          .select({ id: product.id })
          .from(product)
          .where(eq(product.id, item.entityId))
          .for("update");
        const holderPid = (
          await getDb(holder).execute<{ pid: number }>(
            sql`SELECT pg_backend_pid() AS pid`,
          )
        ).rows[0]?.pid;
        if (!holderPid)
          throw new Error("Synthetic Product lock holder is missing");
        updating = updateProduct(
          ctx.db,
          item.entityId,
          {
            name: "Synthetic edited Brand lock item",
            brandId: donor.shortcode,
          },
          ctx.actor,
        ).catch((error: unknown) => error);
        let updaterPid: number | undefined;
        await expect
          .poll(
            async () => {
              updaterPid = (
                await getDb(ctx.db).execute<{ pid: number }>(sql`
            SELECT pid FROM pg_stat_activity WHERE datname=current_database()
              AND ${holderPid}::int = ANY(pg_blocking_pids(pid)) LIMIT 1`)
              ).rows[0]?.pid;
              return updaterPid !== undefined;
            },
            { timeout: 5_000, interval: 20 },
          )
          .toBe(true);
        merging = mergeVendors(
          ctx.db,
          { keepId: keeper.shortcode, mergeIds: [donor.shortcode] },
          ctx.actor,
        ).catch((error: unknown) => error);
        // With Vendor-before-Product ordering, merge waits on the editing transaction.
        // Reversed ordering instead leaves both writers waiting on the held Product.
        await expect
          .poll(
            async () =>
              (
                await getDb(ctx.db).execute<{ waiting: boolean }>(sql`
          SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
            AND ${updaterPid}::int = ANY(pg_blocking_pids(pid))) AS waiting`)
              ).rows[0]?.waiting,
            { timeout: 5_000, interval: 20 },
          )
          .toBe(true);
      });
    } finally {
      await Promise.all([updating, merging]);
    }
    expect(await updating).not.toBeInstanceOf(Error);
    expect(await merging).not.toBeInstanceOf(Error);
    expect(
      await getDb(ctx.db)
        .select({ name: product.name, brandId: product.brandId })
        .from(product)
        .where(eq(product.id, item.entityId)),
    ).toEqual([
      { name: "Synthetic edited Brand lock item", brandId: keeper.id },
    ]);
  });
});

describe("vendor repository — findOrCreateVendor", () => {
  const ctx = withTestDb();

  it("two concurrent calls for one new name produce exactly one vendor", async () => {
    const [a, b] = await Promise.all([
      findOrCreateVendor(ctx.db, " FLOW   FORM PLUMBING "),
      findOrCreateVendor(ctx.db, "Flow Form Plumbing"),
    ]);

    expect(a).toBe(b);
    const rows = await getDb(ctx.db)
      .select({ id: vendor.id })
      .from(vendor)
      .where(
        sql`lower(regexp_replace(btrim(${vendor.name}), '[[:space:]]+', ' ', 'g')) = 'flow form plumbing'`,
      );
    expect(rows).toHaveLength(1);
  });

  it("rejects duplicate live names and permits reuse after deletion", async () => {
    const original = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic maker",
    });
    await expect(
      insertWithShortcode(ctx.db, "vendor", { name: " SYNTHETIC MAKER " }),
    ).rejects.toMatchObject({ cause: { constraint: "Vendor_name_live_key" } });
    await getDb(ctx.db)
      .update(vendor)
      .set({ deletedAt: new Date() })
      .where(eq(vendor.id, original.id));
    const replacement = await findOrCreateVendor(ctx.db, "Synthetic maker");
    expect(replacement).not.toBe(original.id);
  });
});

describe("vendor repository — spend rollup", () => {
  const ctx = withTestDb();

  it("separates brand catalog and spend from seller history and coverage", async () => {
    const seller = await findOrCreateVendor(ctx.db, "Synthetic Seller");
    const brand = await findOrCreateVendor(ctx.db, "Synthetic Brand");
    const sellerRef = (await readVendorById(ctx.db, seller)).id;
    const { output: category } = await createRepoEntity(
      ctx,
      "productCategory",
      { name: "Synthetic category" },
    );
    await updateVendor(
      ctx.db,
      sellerRef,
      { itemizationExpectation: "required" },
      ctx.actor,
    );
    const branded = await createProductFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic branded item",
        brandId: brand,
        categoryId: category.id,
      }),
      ctx.actor,
    );
    const removed = await createProductFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic removed item", brandId: brand }),
      ctx.actor,
    );
    await deleteProducts(ctx.db, [removed.entityId], ctx.actor);
    const { output: order } = await createRepoEntity(ctx, "purchase", {
      date: "2024-01-15",
      vendorId: sellerRef,
      itemizationExpectation: "required",
    });
    await createRepoEntity(ctx, "expense", {
      date: "2024-01-15",
      name: "Synthetic item line",
      trade: "other",
      costType: "materials",
      cost: 10,
      purchaseId: order.id,
      productId: branded.id,
    });
    await createRepoEntity(ctx, "expense", {
      date: "2024-01-15",
      name: "Synthetic brand refund",
      trade: "other",
      costType: "materials",
      cost: -3,
      purchaseId: order.id,
      productId: branded.id,
    });
    await createRepoEntity(ctx, "expense", {
      date: "2024-01-15",
      name: "Synthetic unattributed line",
      trade: "other",
      costType: "materials",
      cost: 5,
      purchaseId: order.id,
      lineKind: "unclassified",
    });
    const sellerRow = await readVendorById(ctx.db, seller);
    expect(sellerRow).toMatchObject({
      brandedProductCount: 0,
      brandSpend: 0,
      spend: 12,
      expenseCount: 3,
      firstPurchaseDate: "2024-01-15",
      documentedPurchaseCount: 0,
      missingItemizationCount: 1,
    });
    expect(await readVendorById(ctx.db, brand)).toMatchObject({
      brandedProductCount: 1,
      brandCategoryCount: 1,
      purchasedBrandProductCount: 1,
      brandSpend: 7,
      spend: 0,
      expenseCount: 0,
      firstPurchaseDate: null,
      missingItemizationCount: 0,
    });
    const listed = await expectStatementBudget(
      () =>
        vendorScaffold.read(ctx.db, {
          filters: {},
          sorts: [],
          pagination: page,
        }),
      // Includes the batched kernel read and BEGIN, local timeout, COMMIT for quality.
      { statements: 19, parameters: 27 },
    );
    expect(
      listed.data.find((row) => row.id === sellerRef)?.brandedProductCount,
    ).toBe(0);
    expect(
      listed.data.find((row) => row.id === branded.brandId)
        ?.brandedProductCount,
    ).toBe(1);
    const brandRef = (await readVendorById(ctx.db, brand)).id;
    expect(listed.data.find((row) => row.id === brandRef)?.brandSpend).toBe(7);
    expect(listed.data.find((row) => row.id === sellerRef)?.brandSpend).toBe(0);
    const byBrandSpend = await vendorScaffold.read(ctx.db, {
      filters: {},
      sorts: [{ orderBy: "brandSpend", direction: "desc" }],
      pagination: page,
    });
    expect(byBrandSpend.data[0]).toMatchObject({
      id: brandRef,
      brandSpend: 7,
    });
    const previews = await loadRelatedPreviews(ctx.db, {
      source: "vendor",
      sourceIds: [sellerRef, brandRef],
      relationKeys: ["vendor.brandedProducts", "vendor.products"],
    });
    expect(
      previews
        .find(
          (preview) =>
            preview.sourceId === brandRef &&
            preview.relationKey === "vendor.brandedProducts",
        )
        ?.items.map((item) => item.id),
    ).toEqual([branded.id]);
    expect(
      previews.find(
        (preview) =>
          preview.sourceId === sellerRef &&
          preview.relationKey === "vendor.brandedProducts",
      )?.totalCount ?? 0,
    ).toBe(0);
    expect(
      previews
        .find(
          (preview) =>
            preview.sourceId === sellerRef &&
            preview.relationKey === "vendor.products",
        )
        ?.items.map((item) => item.id),
    ).toEqual([branded.id]);
  });

  it("spend is SUM(expense.cost), never the charge's statedTotal", async () => {
    const vendorId = await findOrCreateVendor(ctx.db, "Spend Rollup Vendor");
    const vendorShortcode = (await readVendorById(ctx.db, vendorId)).id;
    const { output: charge } = await createRepoEntity(ctx, "purchase", {
      date: "2024-01-15",
      vendorId: vendorShortcode,
      orderId: "SPEND-1",
      // Wildly wrong on purpose. `statedTotal` is only a reconciliation cue;
      // if it ever reached `spend` this assertion would read 99999.
      statedTotal: 99999,
    });

    await createRepoEntity(ctx, "expense", {
      date: "2024-01-15",
      name: "spend line",
      trade: "other",
      costType: "materials",
      cost: 100,
      purchaseId: charge.id,
    });
    // A negative line (a refund) is real spend and must net in — never filtered
    // out, or the vendor's total stops reconciling.
    await createRepoEntity(ctx, "expense", {
      date: "2024-01-15",
      name: "spend refund",
      trade: "other",
      costType: "materials",
      cost: -25,
      purchaseId: charge.id,
    });

    // A planned line is not spend yet.
    await createRepoEntity(ctx, "expense", {
      date: "2027-01-15",
      name: "planned line",
      trade: "other",
      costType: "materials",
      cost: 400,
      future: true,
      purchaseId: charge.id,
    });

    const row = await readVendorById(ctx.db, vendorId);
    expect(row.spend).toBe(75);
    expect(row.purchaseCount).toBe(1);
  });
});

describe("vendor repository — mergeVendors", () => {
  const ctx = withTestDb();

  it("retains the donor alias when case deduplication keeps the same alias count", async () => {
    const keep = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic maker",
      aliases: ["Example", "EXAMPLE"],
    });
    const lose = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic donor",
    });
    const [before] = await getDb(ctx.db)
      .select({ aliases: vendor.aliases })
      .from(vendor)
      .where(eq(vendor.id, keep.entityId));
    expect(before?.aliases).toEqual(["Example", "EXAMPLE"]);

    await mergeVendors(
      ctx.db,
      { keepId: keep.output.id, mergeIds: [lose.output.id] },
      ctx.actor,
    );
    const [after] = await getDb(ctx.db)
      .select({ aliases: vendor.aliases })
      .from(vendor)
      .where(eq(vendor.id, keep.entityId));
    expect(after?.aliases).toEqual(["Example", "Synthetic donor"]);
  });

  it("preserves concurrent research and newly added sender identities while a Vendor merge waits", async () => {
    const keep = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic locked keeper",
    });
    const lose = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic locked donor",
    });
    const keeper = await createRepoEntity(ctx, "purchase", {
      vendorId: keep.output.id,
      orderId: "SYNTHETIC-LOCKED-ORDER",
      notes: "Keeper research",
    });
    const donor = await createRepoEntity(ctx, "purchase", {
      vendorId: lose.output.id,
      orderId: "SYNTHETIC-LOCKED-ORDER",
      notes: "Donor research",
    });
    const locked = Promise.withResolvers<number>();
    const release = Promise.withResolvers<void>();
    const editing = getDb(ctx.db).transaction(async (tx) => {
      await acquireMoneyLock(tx);
      await tx
        .select({ id: vendor.id })
        .from(vendor)
        .where(eq(vendor.id, lose.entityId))
        .for("update");

      await tx
        .select({ id: purchase.id })
        .from(purchase)
        .where(eq(purchase.id, keeper.entityId))
        .for("update");
      const result = await tx.execute(
        sql`SELECT pg_backend_pid() AS pid`,
        "objects",
      );
      locked.resolve(z.object({ pid: z.number() }).parse(result[0]).pid);
      await release.promise;
      await tx
        .update(vendor)
        .set({ orderEmailSenders: ["late@synthetic-seller.example"] })
        .where(eq(vendor.id, lose.entityId));

      await updatePurchaseEventWhere(
        tx,
        "purchase",
        { notes: sql`${purchase.notes} || E'\nConcurrent research'` },
        eq(purchase.id, keeper.entityId),
      );
    });
    const pid = await locked.promise;
    const merging = mergeVendors(
      ctx.db,
      {
        keepId: keep.output.id,
        mergeIds: [lose.output.id],
        orderChoices: [
          {
            survivor: keeper.output.id,
            absorbed: donor.output.id,
            choice: "same",
          },
        ],
      },
      ctx.actor,
    );
    try {
      await expect
        .poll(async () => {
          const result = await getDb(ctx.db).execute(
            sql`SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))) AS waiting`,
            "objects",
          );
          return z.object({ waiting: z.boolean() }).parse(result[0]).waiting;
        })
        .toBe(true);
    } finally {
      release.resolve();
      await editing;
    }
    await merging;
    const [identity] = await getDb(ctx.db)
      .select({ senders: vendor.orderEmailSenders })
      .from(vendor)
      .where(eq(vendor.id, keep.entityId));
    expect(identity?.senders).toEqual(["late@synthetic-seller.example"]);

    const editLocked = Promise.withResolvers<number>();
    const editRelease = Promise.withResolvers<void>();
    const learning = getDb(ctx.db).transaction(async (tx) => {
      await acquireMoneyLock(tx);
      await tx
        .select({ id: vendor.id })
        .from(vendor)
        .where(eq(vendor.id, keep.entityId))
        .for("update");
      const pid = (
        await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`)
      ).rows[0]?.pid;
      if (!pid) throw new Error("Synthetic Vendor lock is missing");
      editLocked.resolve(pid);
      await editRelease.promise;
      await tx
        .update(vendor)
        .set({
          orderEmailSenders: [
            "late@synthetic-seller.example",
            "learned@synthetic-seller.example",
          ],
          orderEmailSenderPolicies: {
            "late@synthetic-seller.example": "confirmed",
            "learned@synthetic-seller.example": "learned",
          },
        })
        .where(eq(vendor.id, keep.entityId));
    });
    const editPid = await editLocked.promise;
    const clearing = updateVendor(
      ctx.db,
      keep.output.id,
      { orderEmailSenders: [] },
      ctx.actor,
    );
    try {
      await expect
        .poll(
          async () =>
            (
              await getDb(ctx.db).execute<{ waiting: boolean }>(
                sql`SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE ${editPid}::int = ANY(pg_blocking_pids(pid))) AS waiting`,
              )
            ).rows[0]?.waiting,
        )
        .toBe(true);
    } finally {
      editRelease.resolve();
      await learning;
    }
    await clearing;
    const [cleared] = await getDb(ctx.db)
      .select({
        senders: vendor.orderEmailSenders,
        policies: vendor.orderEmailSenderPolicies,
      })
      .from(vendor)
      .where(eq(vendor.id, keep.entityId));
    expect(cleared).toEqual({
      senders: [],
      policies: {
        "late@synthetic-seller.example": "excluded",
        "learned@synthetic-seller.example": "excluded",
      },
    });
    const [saved] = await getDb(ctx.db)
      .select({ notes: purchase.notes })
      .from(purchase)
      .where(eq(purchase.id, keeper.entityId));
    expect(saved?.notes).toBe(
      "Keeper research\nConcurrent research\n\nDonor research",
    );
  });

  /** `SUM(cost)` over EVERY live expense in the database, charge or no charge. */
  const liveExpenseTotal = async (): Promise<number> => {
    const [row] = await getDb(ctx.db)
      .select({
        total: sql<number>`COALESCE(sum(${expense.cost}), 0)::double precision`,
      })
      .from(expense)
      .where(notDeleted(expense));
    return Number(row?.total ?? 0);
  };

  const chargeRow = async (id: PurchaseId) => {
    const [row] = await getDb(ctx.db)
      .select({
        vendorId: purchase.vendorId,
        vendorAccountId: purchase.vendorAccountId,
        orderId: purchase.orderId,
        statedTotal: purchase.statedTotal,
        deletedAt: purchase.deletedAt,
      })
      .from(purchase)
      .where(eq(purchase.id, id))
      .limit(1);
    return row;
  };

  // Retained receipts can prove a purchaser without proving a Vendor Account.
  // Model that state even while the import path still fills its sole-account fallback.
  const leaveReceiptAccountUnassigned = async (
    id: PurchaseId,
    purchaserOverrideId?: LedgerPartyId,
  ) =>
    updatePurchaseEventWhere(
      ctx.db,
      "purchase",
      {
        vendorAccountId: null,
        ...(purchaserOverrideId && { purchaserOverrideId }),
      },
      eq(purchase.id, id),
      ctx.actor,
    );

  const vendorCode = async (id: VendorId): Promise<VendorShortcode> =>
    (await readVendorById(ctx.db, id)).id;

  const addLine = async (
    name: string,
    cost: number,
    purchaseId: PurchaseId,
    overrides: Parameters<typeof makeExpenseInput>[0] = {},
  ) =>
    createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name,
        cost,
        purchaseId: (await readPurchaseById(ctx.db, purchaseId)).id,
        ...overrides,
      }),
    );

  const attachDocumentRow = async (purchaseId: PurchaseId, label: string) => {
    const img = await insertWithShortcode(ctx.db, "image", {
      key: `test-documents/${label}.pdf`,
      filename: `${label}.pdf`,
      contentType: "application/pdf",
      size: 100,
      status: "UPLOADED",
    });
    const join = await insertAndReturn(ctx.db, entityAttachment, {
      entityId: purchaseId,
      entityKind: "purchase",
      imageId: img.id,
    });
    return { imageId: img.id, joinId: join.id };
  };

  // Returns the charge's internal uuid — every downstream helper here
  // (`chargeRow`, `getPurchaseExpenses`, `readPurchaseById`) is keyed on it,
  // even though `createPurchase` itself now speaks shortcodes at its public
  // boundary.
  const charge = async (
    vendorId: VendorId,
    orderId: string | null,
    statedTotal: number | null = null,
    date = "2024-01-15",
  ): Promise<PurchaseId> => {
    const { entityId } = await createRepoEntity(ctx, "purchase", {
      date,
      vendorId: await vendorCode(vendorId),
      orderId,
      statedTotal,
    });
    return parseEntityId("purchase", entityId);
  };

  it("folds two full bookings to the itemized booking and retains their sources", async () => {
    const keeper = await findOrCreateVendor(ctx.db, "Synthetic Acme");
    const { vendor: donorVendor, party } = await memberImportWorld(
      ctx.db,
      ctx.actor,
    );
    const loser = donorVendor.id;
    const survivor = await charge(keeper, "SYN-1001", 40);
    const { output: project } = await createRepoEntity(ctx, "project", {
      name: "Synthetic project",
    });
    const funder = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic funder",
      kind: "member",
    });
    const lump = await addLine("order total", 40, survivor, {
      projectId: project.id,
      beneficiaries: [{ partyId: party.shortcode, weight: 1 }],
      funders: [{ partyId: funder.shortcode, weight: 1 }],
    });
    const payment = await settle(survivor, 40);
    const mail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      messageId: "synthetic-fold-receipt",
      checksum: "b".repeat(64),
    });
    const importReceipt = (key: string, vendorId: VendorShortcode) =>
      memberImport(ctx.db, ctx.actor, {
        key,
        defaultTrade: "other",
        orders: [
          {
            stableOrderId: "synthetic-fold-receipt",
            vendorId,
            source: mailSource(mail),
            extraction: {
              status: "ready",
              candidate: {
                orderId: "SYN-1001",
                orderedAt: "2024-01-15T12:00:00Z",
                merchant: "Synthetic service merchant",
                currency: "USD",
                printedGrandTotal: 40,
                lines: [
                  {
                    title: "first item",
                    amount: 15,
                    quantity: 1,
                    lineKind: "principal",
                  },
                  {
                    title: "second item",
                    amount: 25,
                    quantity: 1,
                    lineKind: "fee",
                  },
                ],
                payments: [],
                allShipmentsDelivered: true,
              },
            },
          },
        ],
      });
    const ledger = await householdContributionLedger(ctx.db, {
      asOf: "2026-11-30",
    });
    const imported = await importReceipt("initial", donorVendor.shortcode);
    const donorCode = imported.committed.items[0]?.purchaseId;
    if (!donorCode) throw new Error("Synthetic receipt did not book");
    const dead = parseEntityId(
      "purchase",
      await resolveLiveShortcode(ctx.db, donorCode, "purchase"),
    );
    await leaveReceiptAccountUnassigned(dead);
    const survivorDoc = await attachDocumentRow(survivor, "survivor-invoice");
    const deadDoc = await attachDocumentRow(dead, "folded-invoice");

    const preview = await previewVendorMerge(ctx.db, {
      keepId: await vendorCode(keeper),
      mergeIds: [await vendorCode(loser)],
    });
    expect(preview.folds).toMatchObject([
      {
        retiredExpenses: [
          {
            expenseId: lump.output.id,
            carriedTo: expect.arrayContaining([
              expect.objectContaining({
                fields: expect.arrayContaining(["projectId", "funders"]),
              }),
            ]),
          },
        ],
      },
    ]);
    const moneyBefore = await liveExpenseTotal();
    const keeperCode = await vendorCode(keeper);
    const loserCode = await vendorCode(loser);

    const { vendor: merged, mergeSummary } = await mergeVendors(
      ctx.db,
      {
        keepId: keeperCode,
        mergeIds: [loserCode],
        orderChoices: sameOrders(preview),
      },
      ctx.actor,
    );

    expect(merged.purchaseCount).toBe(1);
    expect(merged.spend).toBe(40);
    expect((await chargeRow(survivor))?.vendorAccountId).toBeNull();

    expect(mergeSummary).toEqual({
      keepId: keeperCode,
      deletedIds: [loserCode],
      merged: 1,
      purchasesRepointed: 0,
      purchasesFolded: 1,
      vendorAccountsMoved: 1,
      vendorAccountsFolded: 0,
      carriedFields: ["website"],
    });

    const lines = await getPurchaseExpenses(ctx.db, survivor);
    expect(lines.map((l) => l.name).sort()).toEqual([
      "first item",
      "second item",
    ]);

    expect(lines.find((line) => line.lineKind === "principal")?.projectId).toBe(
      project.id,
    );
    expect(
      Object.fromEntries(lines.map((line) => [line.name, line.funders])),
    ).toEqual({
      "first item": [{ partyId: funder.shortcode, weight: 1500 }],
      "second item": [{ partyId: funder.shortcode, weight: 2500 }],
    });
    const afterLedger = await householdContributionLedger(ctx.db, {
      asOf: "2026-11-30",
    });
    expect(ledger.parties).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          party: expect.objectContaining({ id: funder.shortcode }),
          initiallyOutlaid: 40,
        }),
      ]),
    );
    expect(afterLedger.parties).toEqual(ledger.parties);
    const survivorDocs = await getDb(ctx.db)
      .select()
      .from(entityAttachment)
      .where(
        and(
          eq(entityAttachment.entityId, survivor),
          notDeleted(entityAttachment),
        ),
      );
    expect(survivorDocs.map((d) => d.imageId).sort()).toEqual(
      [survivorDoc.imageId, deadDoc.imageId].sort(),
    );
    const [oldJoin] = await getDb(ctx.db)
      .select({ deletedAt: entityAttachment.deletedAt })
      .from(entityAttachment)
      .where(eq(entityAttachment.id, deadDoc.joinId));
    expect(oldJoin?.deletedAt).toBeInstanceOf(Date);

    expect((await chargeRow(dead))?.deletedAt).toBeInstanceOf(Date);
    await expect(readPurchaseById(ctx.db, dead)).rejects.toMatchObject({
      reason: "PURCHASE_NOT_FOUND",
    });

    const [retired] = await getDb(ctx.db)
      .select({ deletedAt: expense.deletedAt })
      .from(expense)
      .where(eq(expense.id, lump.entityId));
    expect(retired?.deletedAt).toBeInstanceOf(Date);
    expect(await liveExpenseTotal()).toBe(moneyBefore - 4000);
    const accepted = acceptedOrdersBoundTo((id) => eq(id, survivor));
    expect(
      await getDb(ctx.db).select({ emailId: accepted.emailId }).from(accepted),
    ).toEqual([{ emailId: mail.emailId }]);
    const [allocation] = await getDb(ctx.db)
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.transactionId, payment.id),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(allocation).toMatchObject({
      purchaseId: survivor,
      amountMinor: 4000n,
    });
    const replay = await importReceipt("replay", keeperCode);
    expect(replay.committed.items[0]?.purchaseId).toBe(
      (await readPurchaseById(ctx.db, survivor)).id,
    );
    expect(await liveExpenseTotal()).toBe(moneyBefore - 4000);
  });

  async function importFoldOrder(
    key: string,
    vendorId: VendorShortcode,
    source: MemberImportOrder["source"],
    amounts = [15, 25],
  ) {
    const imported = await memberImport(ctx.db, ctx.actor, {
      key,
      defaultTrade: "other",
      orders: [
        {
          stableOrderId:
            source.kind === "vendor_export"
              ? "synthetic-history"
              : "synthetic-email",
          source,
          vendorId,
          extraction: {
            status: "ready",
            candidate: {
              orderId: "SYN-FOLD-IMPORT",
              orderedAt: "2024-01-15T12:00:00Z",
              merchant: "Synthetic service merchant",
              currency: "USD",
              printedGrandTotal: 40,
              lines: amounts.map((amount, index) => ({
                title: `synthetic item ${index + 1}`,
                amount,
                quantity: 1,
                lineKind: "principal",
              })),
              payments: [],
              allShipmentsDelivered: true,
            },
          },
        },
      ],
    });
    const code = imported.committed.items[0]?.purchaseId;
    if (!code) throw new Error("Synthetic order did not book");
    return {
      code,
      id: parseEntityId(
        "purchase",
        await resolveLiveShortcode(ctx.db, code, "purchase"),
      ),
    };
  }

  it("preserves the project cost and trade inherited by moving itemization", async () => {
    const keeper = await findOrCreateVendor(
      ctx.db,
      "Synthetic attribution keeper",
    );
    const { vendor: donor, party } = await memberImportWorld(ctx.db, ctx.actor);
    const survivor = await charge(keeper, "SYN-FOLD-IMPORT", 40);
    await addLine("order total", 40, survivor, { trade: "electrical" });
    const mail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      messageId: "synthetic-default-receipt",
      checksum: "b".repeat(64),
    });
    const imported = await importFoldOrder(
      "default",
      donor.shortcode,
      mailSource(mail),
    );
    await leaveReceiptAccountUnassigned(imported.id);
    const { entityId, output: project } = await createRepoEntity(
      ctx,
      "project",
      {
        name: "Synthetic attributed project",
      },
    );
    await updatePurchaseEventWhere(
      ctx.db,
      "purchase",
      { defaultProjectId: entityId, defaultTrade: "electrical" },
      eq(purchase.id, imported.id),
      ctx.actor,
    );
    await updatePurchaseEventWhere(
      ctx.db,
      "expense",
      { trade: null },
      eq(expense.purchaseId, imported.id),
      ctx.actor,
    );
    const projectCost = async (id: PurchaseId) =>
      (await getPurchaseExpenses(ctx.db, id))
        .filter(
          (line) =>
            line.projectId === project.id && line.trade === "electrical",
        )
        .reduce((sum, line) => sum + (line.cost ?? 0), 0);
    const before = await projectCost(imported.id);
    expect(before).toBe(40);
    const input = {
      keepId: await vendorCode(keeper),
      mergeIds: [donor.shortcode],
    };
    const preview = await previewVendorMerge(ctx.db, input);
    expect(preview.blockers).toEqual([
      expect.stringContaining("Choose whether"),
    ]);
    expect(preview.folds).toMatchObject([
      {
        rule: "b",
        preservedInheritance: [
          { projectId: entityId },
          { projectId: entityId },
        ],
      },
    ]);
    await mergeVendors(
      ctx.db,
      { ...input, orderChoices: sameOrders(preview) },
      ctx.actor,
    );
    expect(await projectCost(survivor)).toBe(before);
  });

  async function importedFoldPair(reviewedPurchaser = true) {
    const keeper = await findOrCreateVendor(ctx.db, "Synthetic history Vendor");
    const { vendor: donor, party } = await memberImportWorld(ctx.db, ctx.actor);
    const historySource = {
      kind: "vendor_export" as const,
      externalKey: "history:synthetic-order",
      checksum: "c".repeat(64),
    };
    const mail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      messageId: "synthetic-import-fold",
      checksum: "d".repeat(64),
    });
    const input = {
      keepId: await vendorCode(keeper),
      mergeIds: [donor.shortcode],
    };
    const history = await importFoldOrder(
      "history",
      input.keepId,
      historySource,
    );
    // The export has reviewed purchaser attribution while the Email proves its
    // purchaser through the retained mailbox.
    if (reviewedPurchaser)
      await updatePurchaseEventWhere(
        ctx.db,
        "purchase",
        { purchaserOverrideId: party.id },
        eq(purchase.id, history.id),
        ctx.actor,
      );
    const receipt = await importFoldOrder(
      "email",
      donor.shortcode,
      mailSource(mail),
    );
    await leaveReceiptAccountUnassigned(receipt.id, party.id);
    return { input, history, receipt, historySource, mail };
  }

  it("converges two accepted imports across Vendors and both sources replay without booking again", async () => {
    const { input, history, receipt, historySource, mail } =
      await importedFoldPair();
    expect(receipt.id).not.toBe(history.id);
    const before = await liveExpenseTotal();
    const preview = await previewVendorMerge(ctx.db, input);
    expect(preview.blockers).toEqual([
      expect.stringContaining("Choose whether"),
    ]);
    expect(preview.folds).toMatchObject([
      {
        rule: "b",
        mechanism: "source_convergence",
        after: { purchaseId: history.code, lineCount: 2, signedSum: 40 },
        acceptedSourceMoves: [{ lines: [{ lineIndex: 0 }, { lineIndex: 1 }] }],
      },
    ]);
    await mergeVendors(
      ctx.db,
      { ...input, orderChoices: sameOrders(preview) },
      ctx.actor,
    );
    expect(await liveExpenseTotal()).toBe(before - 4000);
    expect((await chargeRow(history.id))?.vendorAccountId).toBeNull();
    const accepted = acceptedOrdersBoundTo((id) => eq(id, history.id));
    expect(
      await getDb(ctx.db).select({ emailId: accepted.emailId }).from(accepted),
    ).toEqual(
      expect.arrayContaining([{ emailId: null }, { emailId: mail.emailId }]),
    );
    expect(
      (await importFoldOrder("history-replay", input.keepId, historySource))
        .code,
    ).toBe(history.code);
    expect(
      (await importFoldOrder("email-replay", input.keepId, mailSource(mail)))
        .code,
    ).toBe(history.code);
    expect(await liveExpenseTotal()).toBe(before - 4000);
    expect((await readPurchaseById(ctx.db, history.id)).expenseCount).toBe(2);
  });

  it("keeps a source-claimed statement lump and receipt intact when the claim cannot move", async () => {
    const keeper = await findOrCreateVendor(
      ctx.db,
      "Synthetic statement Vendor",
    );
    const { vendor: donor, party } = await memberImportWorld(ctx.db, ctx.actor);
    const survivor = await charge(keeper, "SYN-FOLD-IMPORT", 40);
    const lump = await addLine("statement booking", 40, survivor);
    const source = "synthetic-statement-feed";
    await getDb(ctx.db)
      .insert(externalSource)
      .values({ slug: source, label: "Synthetic statement" });
    await getDb(ctx.db)
      .insert(ledgerSourceClaim)
      .values({
        expenseId: lump.entityId,
        source,
        sourceKey: "synthetic-statement-booking",
        sourceKeyVersion: 1,
        normalizedEvidence: {
          amount: 40,
          occurredOn: null,
          description: null,
          context: null,
          disambiguator: null,
        },
        targetAmountMinor: 4000n,
        reconciliationDecision: "amounts_match",
      });
    const mail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      messageId: "synthetic-statement-receipt",
      checksum: "e".repeat(64),
    });
    const receipt = await importFoldOrder(
      "statement-receipt",
      donor.shortcode,
      mailSource(mail),
    );
    await leaveReceiptAccountUnassigned(receipt.id);
    const input = {
      keepId: await vendorCode(keeper),
      mergeIds: [donor.shortcode],
    };
    const before = await liveExpenseTotal();
    await expectRefused(
      { input, survivor, absorbed: receipt.id },
      /ledger source claim/,
    );
    expect(await liveExpenseTotal()).toBe(before);
    expect(
      await getDb(ctx.db)
        .select({
          expenseId: ledgerSourceClaim.expenseId,
          deletedAt: ledgerSourceClaim.deletedAt,
        })
        .from(ledgerSourceClaim),
    ).toEqual([{ expenseId: lump.entityId, deletedAt: null }]);
  });

  it("blocks accepted source convergence when the imports disagree on party attribution", async () => {
    const { input, history, receipt } = await importedFoldPair(false);
    const before = await liveExpenseTotal();
    await expectRefused(
      { input, survivor: history.id, absorbed: receipt.id },
      /disagree on effective party attribution/,
    );
    expect(await liveExpenseTotal()).toBe(before);
  });

  async function duplicatePair(
    statedTotal: number,
    absorbedTotal = statedTotal,
    absorbedDate?: string,
  ) {
    const keeper = await findOrCreateVendor(ctx.db, "Synthetic keeper");
    const loser = await findOrCreateVendor(ctx.db, "Synthetic donor");
    return {
      input: {
        keepId: await vendorCode(keeper),
        mergeIds: [await vendorCode(loser)],
      },
      survivor: await charge(keeper, "SYN-PAIR", statedTotal),
      absorbed: await charge(loser, "SYN-PAIR", absorbedTotal, absorbedDate),
    };
  }

  async function settle(purchaseId: PurchaseId, amount: number) {
    const account = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Synthetic payment account",
      identity: { kind: "credit_card", network: "visa" },
    });
    return insertSettlementTransaction(ctx.db, {
      accountId: account.id,
      purchaseId,
      amount,
      kind: "purchase",
      status: "posted",
      postedDate: "2024-01-15",
      transactionDate: "2024-01-15",
    });
  }

  async function expectRefused(
    pair: Awaited<ReturnType<typeof duplicatePair>>,
    reason: RegExp,
  ) {
    const preview = await previewVendorMerge(ctx.db, pair.input);
    const survivorId = (await readPurchaseById(ctx.db, pair.survivor)).id;
    const absorbedId = (await readPurchaseById(ctx.db, pair.absorbed)).id;
    expect(preview.folds).toMatchObject([
      {
        rule: "c",
        after: null,
        survivor: { purchaseId: survivorId },
        absorbed: { purchaseId: absorbedId },
      },
    ]);
    expect(preview.spendAfter).toEqual(preview.spendBefore);
    await expect(
      mergeVendors(
        ctx.db,
        { ...pair.input, orderChoices: sameOrders(preview) },
        ctx.actor,
      ),
    ).rejects.toThrow(reason);
    expect((await readPurchaseById(ctx.db, pair.survivor)).id).toBe(survivorId);
    expect((await readPurchaseById(ctx.db, pair.absorbed)).id).toBe(absorbedId);
    return preview.blockers.join("\n");
  }

  async function addVendorAccount(
    purchaseId: PurchaseId,
    ledgerPartyId: LedgerPartyId,
  ) {
    const charge = await chargeRow(purchaseId);
    if (!charge) throw new Error("Synthetic Purchase was missing");
    return insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: charge.vendorId,
      ledgerPartyId,
    });
  }

  async function assignVendorAccount(
    purchaseId: PurchaseId,
    ledgerPartyId: LedgerPartyId,
  ) {
    const account = await addVendorAccount(purchaseId, ledgerPartyId);
    await updatePurchaseEventWhere(
      ctx.db,
      "purchase",
      { vendorAccountId: account.id },
      eq(purchase.id, purchaseId),
      ctx.actor,
    );
    return account;
  }

  it("reports an unmatched refund and refuses to fold either Purchase", async () => {
    const pair = await duplicatePair(40);
    await addLine("purchase", 40, pair.survivor);
    await addLine("purchase", 40, pair.absorbed);
    await addLine("refund", -40, pair.absorbed);
    expect(await expectRefused(pair, /equivalent amounts and refunds/)).toMatch(
      /equivalent amounts and refunds/,
    );
    await expect(mergeVendors(ctx.db, pair.input, ctx.actor)).rejects.toThrow(
      "Review the shared orders",
    );
    const before = await liveExpenseTotal();
    const preview = await previewVendorMerge(ctx.db, pair.input);
    const merged = await mergeVendors(
      ctx.db,
      {
        ...pair.input,
        orderChoices: sameOrders(preview).map((row) => ({
          ...row,
          choice: "distinct",
        })),
      },
      ctx.actor,
    );
    expect(merged.mergeSummary).toMatchObject({
      purchasesRepointed: 1,
      purchasesFolded: 0,
    });
    expect(merged.vendor.purchaseCount).toBe(2);
    expect(await liveExpenseTotal()).toBe(before);
  });

  it("refuses different stated totals including a zero stored-value total", async () => {
    const pair = await duplicatePair(40, 0);
    await addLine("purchase", 40, pair.survivor);
    await addLine("purchase", 40, pair.absorbed);
    expect(await expectRefused(pair, /different stated totals/)).toMatch(
      /different stated totals/,
    );
  });

  it("refuses two different bank transactions even when the bookings agree", async () => {
    const pair = await duplicatePair(40);
    await addLine("purchase", 40, pair.survivor);
    await addLine("purchase", 40, pair.absorbed);
    await settle(pair.survivor, 40);
    await settle(pair.absorbed, 40);
    expect(await expectRefused(pair, /different bank transactions/)).toMatch(
      /different bank transactions/,
    );
  });

  it("leaves a confirmed unallocated order unassigned even when its Vendor has a sole account", async () => {
    const pair = await duplicatePair(40);
    await addLine("purchase", 40, pair.survivor);
    await addLine("purchase", 40, pair.absorbed);
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic account holder",
      kind: "member",
    });
    await addVendorAccount(pair.survivor, party.id);

    const preview = await previewVendorMerge(ctx.db, pair.input);
    expect(preview.folds).toMatchObject([
      { rule: "b", after: { signedSum: 40, statedTotal: 40, allocations: [] } },
    ]);
    const merged = await mergeVendors(
      ctx.db,
      { ...pair.input, orderChoices: sameOrders(preview) },
      ctx.actor,
    );
    expect(merged.mergeSummary.purchasesFolded).toBe(1);
    expect(await chargeRow(pair.survivor)).toMatchObject({
      vendorAccountId: null,
      statedTotal: 4000n,
      deletedAt: null,
    });
    expect(await liveExpenseTotal()).toBe(4000);
    expect(
      await getDb(ctx.db).select().from(financialTransactionAllocation),
    ).toEqual([]);
  });

  it("blocks loss of the donor's explicit account on an unallocated order", async () => {
    const pair = await duplicatePair(40);
    await addLine("purchase", 40, pair.survivor);
    await addLine("purchase", 40, pair.absorbed);
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic donor account holder",
      kind: "member",
    });
    const account = await assignVendorAccount(pair.absorbed, party.id);

    const preview = await previewVendorMerge(ctx.db, pair.input);
    await expect(
      mergeVendors(
        ctx.db,
        { ...pair.input, orderChoices: sameOrders(preview) },
        ctx.actor,
      ),
    ).rejects.toThrow(/recorded Vendor Account/);
    expect(preview.folds).toMatchObject([{ rule: "c", after: null }]);
    expect(preview.blockers.join("\n")).toMatch(/recorded Vendor Account/);
    expect(await liveExpenseTotal()).toBe(8000);
    expect(await chargeRow(pair.survivor)).toMatchObject({
      vendorAccountId: null,
      statedTotal: 4000n,
      deletedAt: null,
    });
    expect(await chargeRow(pair.absorbed)).toMatchObject({
      vendorAccountId: account.id,
      statedTotal: 4000n,
      deletedAt: null,
    });

    const merged = await mergeVendors(
      ctx.db,
      {
        ...pair.input,
        orderChoices: sameOrders(preview).map((row) => ({
          ...row,
          choice: "distinct",
        })),
      },
      ctx.actor,
    );
    expect(merged.mergeSummary).toMatchObject({
      purchasesFolded: 0,
      purchasesRepointed: 1,
      vendorAccountsMoved: 1,
    });
    expect(await liveExpenseTotal()).toBe(8000);
    expect(await chargeRow(pair.survivor)).toMatchObject({
      vendorAccountId: null,
    });
    expect(await chargeRow(pair.absorbed)).toMatchObject({
      vendorId: (await chargeRow(pair.survivor))!.vendorId,
      vendorAccountId: account.id,
      statedTotal: 4000n,
      deletedAt: null,
    });
  });

  it("folds an unallocated order with explicit accounts for the same party", async () => {
    const pair = await duplicatePair(40);
    await addLine("purchase", 40, pair.survivor);
    await addLine("purchase", 40, pair.absorbed);
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic account holder",
      kind: "member",
    });
    const account = await assignVendorAccount(pair.survivor, party.id);
    await assignVendorAccount(pair.absorbed, party.id);

    const preview = await previewVendorMerge(ctx.db, pair.input);
    const merged = await mergeVendors(
      ctx.db,
      { ...pair.input, orderChoices: sameOrders(preview) },
      ctx.actor,
    );
    expect(merged.mergeSummary).toMatchObject({
      purchasesFolded: 1,
      vendorAccountsFolded: 1,
    });
    expect(await chargeRow(pair.survivor)).toMatchObject({
      vendorAccountId: account.id,
      statedTotal: 4000n,
      deletedAt: null,
    });
    expect(await liveExpenseTotal()).toBe(4000);
  });

  it("blocks an unallocated order fold when the explicit accounts have different parties", async () => {
    const pair = await duplicatePair(40);
    await addLine("purchase", 40, pair.survivor);
    await addLine("purchase", 40, pair.absorbed);
    const keeperParty = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic keeper account holder",
      kind: "member",
    });
    const donorParty = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic donor account holder",
      kind: "member",
    });
    await assignVendorAccount(pair.survivor, keeperParty.id);
    await assignVendorAccount(pair.absorbed, donorParty.id);

    await expectRefused(pair, /recorded Vendor Account/);
    expect(await liveExpenseTotal()).toBe(8000);
  });

  it("reports distinct-pair and system Brand blockers in previewVendorMerge to match mergeVendors", async () => {
    const keep = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Distinct Keep",
    });
    const donor = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Distinct Donor",
    });
    await decideVendorIdentity(
      ctx.db,
      [keep.output.id, donor.output.id],
      ctx.actor,
      "distinct",
    );

    const distinctPreview = await previewVendorMerge(ctx.db, {
      keepId: keep.output.id,
      mergeIds: [donor.output.id],
    });
    expect(distinctPreview.blockers).toContain(
      "These Vendors were marked distinct. A member must answer Same Vendor before merging.",
    );
    expect(distinctPreview.spendAfter).toEqual(distinctPreview.spendBefore);
    await expect(
      mergeVendors(
        ctx.db,
        { keepId: keep.output.id, mergeIds: [donor.output.id] },
        ctx.actor,
      ),
    ).rejects.toThrow(/marked distinct/);

    const systemBrand = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Generic System Brand",
      systemKey: "generic_unbranded",
    });
    const systemBrandCode = await vendorCode(systemBrand.id);
    const systemPreview = await previewVendorMerge(ctx.db, {
      keepId: keep.output.id,
      mergeIds: [systemBrandCode],
    });
    expect(systemPreview.blockers).toContain(
      "System Generic / Unbranded Brand cannot be merged.",
    );
    expect(systemPreview.spendAfter).toEqual(systemPreview.spendBefore);
    await expect(
      mergeVendors(
        ctx.db,
        {
          keepId: keep.output.id,
          mergeIds: [systemBrandCode],
        },
        ctx.actor,
      ),
    ).rejects.toThrow(/System Generic \/ Unbranded Brand/);

    // System Brand as keepId (survivor) is also blocked.
    await expect(
      mergeVendors(
        ctx.db,
        {
          keepId: systemBrandCode,
          mergeIds: [keep.output.id],
        },
        ctx.actor,
      ),
    ).rejects.toThrow(/System Generic \/ Unbranded Brand/);

    // When both distinct-pair and system-brand blockers apply, distinct-pair
    // remains the first blocker (matching previewVendorMerge.blockers[0]).
    await decideVendorIdentity(
      ctx.db,
      [keep.output.id, systemBrandCode],
      ctx.actor,
      "distinct",
    );
    const combinedPreview = await previewVendorMerge(ctx.db, {
      keepId: keep.output.id,
      mergeIds: [systemBrandCode],
    });
    expect(combinedPreview.blockers).toEqual([
      "These Vendors were marked distinct. A member must answer Same Vendor before merging.",
      "System Generic / Unbranded Brand cannot be merged.",
    ]);
    await expect(
      mergeVendors(
        ctx.db,
        {
          keepId: keep.output.id,
          mergeIds: [systemBrandCode],
        },
        ctx.actor,
      ),
    ).rejects.toThrow(/marked distinct/);
  });

  it("previews the committed fold and collapses the same bank transaction to one allocation", async () => {
    const pair = await duplicatePair(40);
    await addLine("purchase", 40, pair.survivor);
    await addLine("purchase", 40, pair.absorbed);
    const bank = await settle(pair.survivor, 40);
    await updatePurchaseEventWhere(
      ctx.db,
      "FinancialTransactionAllocation",
      { amountMinor: 1500n },
      eq(financialTransactionAllocation.transactionId, bank.id),
      ctx.actor,
      // The 25.00 slice below completes the split.
      { skipConservationCheck: true },
    );
    await createPurchaseEventRecord(ctx.db, "FinancialTransactionAllocation", {
      purchaseId: pair.absorbed,
      transactionId: bank.id,
      amountMinor: 2500n,
    });
    const kernel = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, {
        auth: { userId: ctx.actor.userId },
      }),
    );
    const result = await callMcpTool(
      createMcpServer(),
      "entity_read",
      {
        action: "preview",
        input: {
          operation: { action: "merge", entity: "vendor", data: pair.input },
        },
      },
      kernelRequestContext(kernel),
      { entityKernel: kernel },
    );
    expect(result.isError).toBeFalsy();
    const preview = vendorMergePreviewOut.parse(result.structuredContent);
    expect(preview.folds).toMatchObject([
      {
        rule: "b",
        survivor: {
          lineCount: 1,
          signedSum: 40,
          statedTotal: 40,
          allocations: [{ amount: 15 }],
        },
        absorbed: {
          lineCount: 1,
          signedSum: 40,
          statedTotal: 40,
          allocations: [{ amount: 25 }],
        },
        after: {
          lineCount: 1,
          signedSum: 40,
          statedTotal: 40,
          allocations: [{ amount: 40 }],
        },
      },
    ]);
    expect(preview.spendBefore.map(({ spend }) => spend)).toEqual([40, 40]);
    expect(await readPurchaseById(ctx.db, pair.absorbed)).toMatchObject({
      expenseTotal: 40,
    });
    const approved = { ...pair.input, orderChoices: sameOrders(preview) };
    const approvedPreview = await previewVendorMerge(ctx.db, approved);
    const merged = await mergeVendors(ctx.db, approved, ctx.actor);
    expect(approvedPreview.spendAfter).toEqual([
      { vendorId: merged.vendor.id, spend: merged.vendor.spend },
    ]);
    expect(await readPurchaseById(ctx.db, pair.survivor)).toMatchObject({
      expenseCount: 1,
      expenseTotal: 40,
      statedTotal: 40,
    });
    const after = await getDb(ctx.db)
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.transactionId, bank.id),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(after).toMatchObject([
      { purchaseId: pair.survivor, amountMinor: 4000n },
    ]);
  });

  // Failure mode: repointing two populated issuers onto one survivor gives it
  // two namespaces for one catalog, which once failed every identity scan.
  it("refuses to merge two Vendors when the losing issuer still holds live Product identifiers", async () => {
    const keeper = await findOrCreateVendor(ctx.db, "Synthetic issuer keeper");
    const loser = await findOrCreateVendor(ctx.db, "Synthetic issuer loser");
    const prod = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic issuer product",
    });
    await getDb(ctx.db)
      .insert(externalSource)
      .values([
        {
          slug: "synthetic-keeper-catalog",
          label: "Keeper",
          vendorId: keeper,
          issuer: true,
        },
        {
          slug: "synthetic-loser-catalog",
          label: "Loser",
          vendorId: loser,
          issuer: true,
        },
      ]);
    await getDb(ctx.db).insert(entityExternalId).values({
      entityKind: "product",
      entityId: prod.id,
      source: "synthetic-loser-catalog",
      kind: "retailer_sku",
      externalId: "SYN-SKU-1",
      isPrimary: true,
    });
    const loserCode = await vendorCode(loser);
    await expect(
      mergeVendors(
        ctx.db,
        { keepId: await vendorCode(keeper), mergeIds: [loserCode] },
        ctx.actor,
      ),
    ).rejects.toThrow(`${loserCode}: synthetic-loser-catalog`);
  });

  it("clears an empty losing issuer source automatically during Vendor merge", async () => {
    const keeper = await findOrCreateVendor(
      ctx.db,
      "Synthetic empty-issuer keeper",
    );
    const loser = await findOrCreateVendor(
      ctx.db,
      "Synthetic empty-issuer loser",
    );
    await getDb(ctx.db)
      .insert(externalSource)
      .values([
        {
          slug: "synthetic-keeper-active",
          label: "Keeper Active",
          vendorId: keeper,
          issuer: true,
        },
        {
          slug: "synthetic-loser-empty",
          label: "Loser Empty",
          vendorId: loser,
          issuer: true,
        },
      ]);
    await mergeVendors(
      ctx.db,
      { keepId: await vendorCode(keeper), mergeIds: [await vendorCode(loser)] },
      ctx.actor,
    );
    const sources = await getDb(ctx.db)
      .select({
        slug: externalSource.slug,
        vendorId: externalSource.vendorId,
        issuer: externalSource.issuer,
      })
      .from(externalSource)
      .where(eq(externalSource.vendorId, keeper))
      .orderBy(externalSource.slug);
    expect(sources).toEqual([
      { slug: "synthetic-keeper-active", vendorId: keeper, issuer: true },
      { slug: "synthetic-loser-empty", vendorId: keeper, issuer: false },
    ]);
  });

  it("settles carried basis fields against the pre-update keeper and queues field_fill", async () => {
    const keeper = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic settle keeper",
      website: null,
      notes: null,
    });
    const donor = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic settle donor",
      website: "https://synthetic-carried.example",
      notes: "Synthetic carried note",
    });
    const realHoldFieldsValues = fieldDecisions.holdFieldsValues;
    const settledBefores: Array<Readonly<Record<string, unknown>> | undefined> =
      [];
    const spy = vi
      .spyOn(fieldDecisions, "holdFieldsValues")
      .mockImplementation((entity, written, mode) => {
        const handle = realHoldFieldsValues(entity, written, mode);
        if (entity !== "vendor") return handle;
        return {
          ...handle,
          async settle(db, actor, row, before, changes) {
            settledBefores.push(before);
            return handle.settle(db, actor, row, before, changes);
          },
        };
      });
    const messages: Array<{
      kind: string;
      entity?: string;
      recordId?: string;
    }> = [];
    try {
      await withCfEnv(
        fromPartial<Env>({
          BACKGROUND_QUEUE: {
            sendBatch: async (
              batch: Iterable<{
                body: { kind: string; entity?: string; recordId?: string };
              }>,
            ) => {
              for (const { body } of batch) messages.push(body);
            },
          },
        }),
        () =>
          mergeVendors(
            ctx.db,
            { keepId: keeper.output.id, mergeIds: [donor.output.id] },
            ctx.actor,
          ),
      );
    } finally {
      spy.mockRestore();
    }
    expect(settledBefores).toHaveLength(1);
    expect(settledBefores[0]).toMatchObject({
      website: null,
      notes: null,
    });
    expect(messages).toContainEqual({
      version: 4,
      kind: "field_fill",
      entity: "vendor",
      recordId: keeper.entityId,
    });
    expect(await readVendorById(ctx.db, keeper.entityId)).toMatchObject({
      website: "https://synthetic-carried.example",
      notes: "Synthetic carried note",
    });
  });

  async function captureMerge(input: Parameters<typeof mergeVendors>[1]) {
    const queue = captureBackgroundQueue();
    const fills = () =>
      queue.messages.filter((m) => m.version === 4 && m.kind === "field_fill");
    try {
      await expect(
        withTransactionDatabase(ctx.db, async (tx) => {
          await mergeVendors(tx, input, ctx.actor);
          expect(fills()).toEqual([]);
          throw new Error("Rollback vendor merge");
        }),
      ).rejects.toThrow("Rollback vendor merge");
      expect(fills()).toEqual([]);
      await mergeVendors(ctx.db, input, ctx.actor);
      return fills();
    } finally {
      queue.restore();
    }
  }

  it("refreshes repointed purchase, expense, exact repeat peer and surviving vendor predictions after commit only", async () => {
    const category = await insertWithShortcode(ctx.db, "spendingCategory", {
      name: "Synthetic merge grocery",
    });
    const otherCategory = await insertWithShortcode(
      ctx.db,
      "spendingCategory",
      {
        name: "Synthetic merge supplies",
      },
    );
    const keeper = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic refresh keeper",
      website: null,
      notes: null,
    });
    const loser = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic refresh donor",
      website: null,
      notes: null,
    });
    const unrelated = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic unrelated merchant",
      website: null,
      notes: null,
    });
    const sharedProduct = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic shared hand soap",
    });

    const keeperPurchase = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: keeper.entityId,
      date: "2026-09-01",
    });
    const keeperPeerExpense = await insertWithShortcode(ctx.db, "expense", {
      purchaseId: keeperPurchase.id,
      name: "Synthetic organic oat milk",
      cost: 650n,
      date: "2026-09-01",
      costType: "materials",
      trade: "other",
      lineKind: "principal",
    });
    await insertWithShortcode(ctx.db, "expense", {
      purchaseId: keeperPurchase.id,
      name: "Synthetic paper towels",
      cost: 1200n,
      date: "2026-09-01",
      costType: "materials",
      trade: "other",
      lineKind: "principal",
    });

    const loserPurchase = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: loser.entityId,
      date: "2026-09-02",
    });
    const loserOverrideExpense = await insertWithShortcode(ctx.db, "expense", {
      purchaseId: loserPurchase.id,
      name: "Synthetic organic oat milk",
      cost: 650n,
      date: "2026-09-02",
      costType: "materials",
      trade: "other",
      lineKind: "principal",
      spendingCategoryId: category.id,
    });
    const loserPlainExpense = await insertWithShortcode(ctx.db, "expense", {
      purchaseId: loserPurchase.id,
      name: "Synthetic fresh pears",
      cost: 425n,
      date: "2026-09-02",
      costType: "materials",
      trade: "other",
      lineKind: "principal",
    });
    const loserLinkedOverrideExpense = await insertWithShortcode(
      ctx.db,
      "expense",
      {
        purchaseId: loserPurchase.id,
        productId: sharedProduct.id,
        name: "Synthetic shared hand soap",
        cost: 800n,
        date: "2026-09-02",
        costType: "materials",
        trade: "other",
        lineKind: "principal",
        spendingCategoryId: otherCategory.id,
      },
    );

    const unrelatedPurchase = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: unrelated.entityId,
      date: "2026-09-03",
    });
    await insertWithShortcode(ctx.db, "expense", {
      purchaseId: unrelatedPurchase.id,
      name: "Synthetic organic oat milk",
      cost: 650n,
      date: "2026-09-03",
      costType: "materials",
      trade: "other",
      lineKind: "principal",
    });
    await insertWithShortcode(ctx.db, "expense", {
      purchaseId: unrelatedPurchase.id,
      productId: sharedProduct.id,
      name: "Synthetic shared hand soap",
      cost: 800n,
      date: "2026-09-03",
      costType: "materials",
      trade: "other",
      lineKind: "principal",
    });

    const classificationDecisionsBefore = await getDb(ctx.db)
      .select({ id: decision.id })
      .from(decision)
      .where(
        and(
          eq(decision.channel, "assignment"),
          sql`${decision.field} IN ('spendingCategoryId', 'spendingProfile', 'defaultSpendingCategoryId')`,
        ),
      );

    const messages = await captureMerge({
      keepId: keeper.output.id,
      mergeIds: [loser.output.id],
    });

    const expected = [
      {
        version: 4,
        kind: "field_fill",
        entity: "purchase",
        recordId: loserPurchase.id,
        fields: ["spendingCategoryId"],
      },
      {
        version: 4,
        kind: "field_fill",
        entity: "expense",
        recordId: loserOverrideExpense.id,
        fields: ["spendingCategoryId"],
      },
      {
        version: 4,
        kind: "field_fill",
        entity: "expense",
        recordId: loserPlainExpense.id,
        fields: ["spendingCategoryId"],
      },
      {
        version: 4,
        kind: "field_fill",
        entity: "expense",
        recordId: loserLinkedOverrideExpense.id,
        fields: ["spendingCategoryId"],
      },
      {
        version: 4,
        kind: "field_fill",
        entity: "expense",
        recordId: keeperPeerExpense.id,
        fields: ["spendingCategoryId"],
      },
      {
        version: 4,
        kind: "field_fill",
        entity: "vendor",
        recordId: keeper.entityId,
        fields: ["spendingProfile", "defaultSpendingCategoryId"],
      },
    ];
    expect(messages).toHaveLength(expected.length);
    for (const item of expected) expect(messages).toContainEqual(item);

    // Review-only refresh: no real assignments or classification authority decisions written.
    const classificationDecisionsAfter = await getDb(ctx.db)
      .select({ id: decision.id })
      .from(decision)
      .where(
        and(
          eq(decision.channel, "assignment"),
          sql`${decision.field} IN ('spendingCategoryId', 'spendingProfile', 'defaultSpendingCategoryId')`,
        ),
      );
    expect(classificationDecisionsAfter).toHaveLength(
      classificationDecisionsBefore.length,
    );
    const [keeperRow] = await getDb(ctx.db)
      .select({
        spendingProfile: vendor.spendingProfile,
        defaultSpendingCategoryId: vendor.defaultSpendingCategoryId,
      })
      .from(vendor)
      .where(eq(vendor.id, keeper.entityId));
    expect(keeperRow).toEqual({
      spendingProfile: "unspecified",
      defaultSpendingCategoryId: null,
    });
    const [repointedPurchaseRow] = await getDb(ctx.db)
      .select({ spendingCategoryId: purchase.spendingCategoryId })
      .from(purchase)
      .where(eq(purchase.id, loserPurchase.id));
    expect(repointedPurchaseRow?.spendingCategoryId).toBeNull();
    const expenseCategories = await getDb(ctx.db)
      .select({
        id: expense.id,
        spendingCategoryId: expense.spendingCategoryId,
      })
      .from(expense)
      .where(
        sql`${expense.id} IN (${keeperPeerExpense.id}, ${loserOverrideExpense.id}, ${loserPlainExpense.id})`,
      );
    expect(
      new Map(expenseCategories.map((row) => [row.id, row.spendingCategoryId])),
    ).toEqual(
      new Map([
        [keeperPeerExpense.id, null],
        [loserOverrideExpense.id, category.id],
        [loserPlainExpense.id, null],
      ]),
    );
  });

  it("avoids duplicate field_fill dispatch when merging carries basis fields or folds shared orders", async () => {
    const category = await insertWithShortcode(ctx.db, "spendingCategory", {
      name: "Synthetic dedupe category",
    });

    // Case 1: carried website (no notes) + repointed purchase -> single vendor field_fill.
    const keeperSite = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic site keeper",
      website: null,
      notes: null,
    });
    const donorSite = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic site donor",
      website: "https://synthetic-site-only.example",
      notes: null,
    });
    const donorSitePurchase = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: donorSite.entityId,
      date: "2026-09-05",
    });
    const donorSiteExpense = await insertWithShortcode(ctx.db, "expense", {
      purchaseId: donorSitePurchase.id,
      name: "Synthetic site soap",
      cost: 500n,
      date: "2026-09-05",
      costType: "materials",
      trade: "other",
      lineKind: "principal",
    });

    // Case 2: same-order fold (Rule A: unitemized keeper shell + itemized donor)
    // with unlinked override moved onto keeper survivor + exact repeat peer.
    const keeperFold = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic fold keeper",
      website: null,
      notes: null,
    });
    const donorFold = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic fold donor",
      website: null,
      notes: null,
    });
    const keeperFoldSurvivor = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: keeperFold.entityId,
      orderId: "SYN-FOLD-PEER-1",
      statedTotal: 1800n,
      date: "2026-09-06",
    });
    const donorFoldAbsorbed = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: donorFold.entityId,
      orderId: "SYN-FOLD-PEER-1",
      statedTotal: 1800n,
      date: "2026-09-06",
    });
    const donorFoldOverride = await insertWithShortcode(ctx.db, "expense", {
      purchaseId: donorFoldAbsorbed.id,
      name: "Synthetic espresso beans",
      cost: 1800n,
      date: "2026-09-06",
      costType: "materials",
      trade: "other",
      lineKind: "principal",
      spendingCategoryId: category.id,
    });
    const keeperFoldPeerPurchase = await insertWithShortcode(
      ctx.db,
      "purchase",
      {
        vendorId: keeperFold.entityId,
        date: "2026-09-07",
      },
    );
    const keeperFoldPeerExpense = await insertWithShortcode(ctx.db, "expense", {
      purchaseId: keeperFoldPeerPurchase.id,
      name: "Synthetic espresso beans",
      cost: 1800n,
      date: "2026-09-07",
      costType: "materials",
      trade: "other",
      lineKind: "principal",
    });

    const siteMessages = await captureMerge({
      keepId: keeperSite.output.id,
      mergeIds: [donorSite.output.id],
    });
    expect(
      siteMessages.filter(
        (m) => m.entity === "vendor" && m.recordId === keeperSite.entityId,
      ),
    ).toEqual([
      {
        version: 4,
        kind: "field_fill",
        entity: "vendor",
        recordId: keeperSite.entityId,
      },
    ]);
    expect(siteMessages).toHaveLength(3);
    expect(siteMessages).toContainEqual({
      version: 4,
      kind: "field_fill",
      entity: "purchase",
      recordId: donorSitePurchase.id,
      fields: ["spendingCategoryId"],
    });
    expect(siteMessages).toContainEqual({
      version: 4,
      kind: "field_fill",
      entity: "expense",
      recordId: donorSiteExpense.id,
      fields: ["spendingCategoryId"],
    });

    const foldMessages = await captureMerge({
      keepId: keeperFold.output.id,
      mergeIds: [donorFold.output.id],
      orderChoices: [
        {
          survivor: keeperFoldSurvivor.shortcode,
          absorbed: donorFoldAbsorbed.shortcode,
          choice: "same",
        },
      ],
    });
    const expectedFold = [
      {
        version: 4,
        kind: "field_fill",
        entity: "purchase",
        recordId: keeperFoldSurvivor.id,
        fields: ["spendingCategoryId"],
      },
      {
        version: 4,
        kind: "field_fill",
        entity: "expense",
        recordId: donorFoldOverride.id,
        fields: ["spendingCategoryId"],
      },
      {
        version: 4,
        kind: "field_fill",
        entity: "expense",
        recordId: keeperFoldPeerExpense.id,
        fields: ["spendingCategoryId"],
      },
      {
        version: 4,
        kind: "field_fill",
        entity: "vendor",
        recordId: keeperFold.entityId,
        fields: ["spendingProfile", "defaultSpendingCategoryId"],
      },
    ];
    expect(foldMessages).toHaveLength(expectedFold.length);
    for (const item of expectedFold) expect(foldMessages).toContainEqual(item);
  });

  it("refreshes repointed brand products and keeper products with prior category answers when brand precedents change", async () => {
    const productCat = await insertWithShortcode(ctx.db, "productCategory", {
      name: "Synthetic outerwear",
    });
    const keeper = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Alpine Keep",
      website: null,
      notes: null,
    });
    const loserWithPrecedent = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Alpine Precedent Donor",
      website: null,
      notes: null,
    });
    const loserNoPrecedent = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Alpine Plain Donor",
      website: null,
      notes: null,
    });
    const unrelatedBrand = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Unrelated Brand",
      website: null,
      notes: null,
    });
    const seller = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Gear Seller",
      website: null,
      notes: null,
    });

    const keeperWithPrior = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic alpine vest",
      brandId: keeper.entityId,
    });
    await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic alpine cap",
      brandId: keeper.entityId,
    });
    const unrelatedWithPrior = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic unrelated vest",
      brandId: unrelatedBrand.entityId,
    });
    for (const target of [keeperWithPrior, unrelatedWithPrior])
      await runFieldFillJob(
        ctx.db,
        { entity: "product", recordId: target.id, fields: ["categoryId"] },
        { produce: async () => ({ proposal: null, outcome: "none" }) },
      );

    // Keeper product's own purchase/expense should NOT refresh when only precedents change.
    const keeperProductPurchase = await insertWithShortcode(
      ctx.db,
      "purchase",
      {
        vendorId: seller.entityId,
        date: "2026-09-09",
      },
    );
    await insertWithShortcode(ctx.db, "expense", {
      purchaseId: keeperProductPurchase.id,
      productId: keeperWithPrior.id,
      name: "Synthetic alpine vest line",
      cost: 7500n,
      date: "2026-09-09",
      costType: "materials",
      trade: "other",
      lineKind: "principal",
    });

    // Loser product WITH NO person-held category precedent.
    const plainMovedProduct = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic alpine gloves",
      brandId: loserNoPrecedent.entityId,
    });

    // Loser product WITH a person-held category precedent + linked purchase/expense.
    const precedentMovedProduct = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic alpine jacket",
      brandId: loserWithPrecedent.entityId,
    });
    await updateProduct(
      ctx.db,
      precedentMovedProduct.id,
      { categoryId: productCat.id },
      ctx.actor,
    );
    const movedProductPurchase = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: seller.entityId,
      date: "2026-09-10",
    });
    const movedProductExpense = await insertWithShortcode(ctx.db, "expense", {
      purchaseId: movedProductPurchase.id,
      productId: precedentMovedProduct.id,
      name: "Synthetic alpine jacket line",
      cost: 15000n,
      date: "2026-09-10",
      costType: "materials",
      trade: "other",
      lineKind: "principal",
    });

    // Merging a donor whose moved product has NO category precedent refreshes only the moved product.
    const plainMessages = await captureMerge({
      keepId: keeper.output.id,
      mergeIds: [loserNoPrecedent.output.id],
    });
    expect(plainMessages).toEqual([
      {
        version: 4,
        kind: "field_fill",
        entity: "product",
        recordId: plainMovedProduct.id,
        fields: ["categoryId"],
      },
    ]);

    const decisionsBefore = await getDb(ctx.db)
      .select({ id: decision.id })
      .from(decision)
      .where(
        and(
          eq(decision.channel, "assignment"),
          eq(decision.slot, "categoryId"),
        ),
      );

    // Merging a donor with a person-held category precedent refreshes:
    // - the moved product and its linked purchase/expense (brandName changed)
    // - keeper products that already had a prior category answer (brand precedents changed)
    // while excluding keeper products without prior answers, keeper products' expenses,
    // unrelated brands, and the seller's vendor profile.
    const precedentMessages = await captureMerge({
      keepId: keeper.output.id,
      mergeIds: [loserWithPrecedent.output.id],
    });
    const expected = [
      {
        version: 4,
        kind: "field_fill",
        entity: "product",
        recordId: precedentMovedProduct.id,
        fields: ["categoryId"],
      },
      {
        version: 4,
        kind: "field_fill",
        entity: "product",
        recordId: keeperWithPrior.id,
        fields: ["categoryId"],
      },
      {
        version: 4,
        kind: "field_fill",
        entity: "expense",
        recordId: movedProductExpense.id,
        fields: ["spendingCategoryId"],
      },
      {
        version: 4,
        kind: "field_fill",
        entity: "purchase",
        recordId: movedProductPurchase.id,
        fields: ["spendingCategoryId"],
      },
    ];
    expect(precedentMessages).toHaveLength(expected.length);
    for (const item of expected) expect(precedentMessages).toContainEqual(item);

    // Review-only: keeper product's categoryId and categoryId assignment decisions stay untouched.
    const [keeperProductRow] = await getDb(ctx.db)
      .select({ categoryId: product.categoryId })
      .from(product)
      .where(eq(product.id, keeperWithPrior.id));
    expect(keeperProductRow?.categoryId).toBeNull();
    const decisionsAfter = await getDb(ctx.db)
      .select({ id: decision.id })
      .from(decision)
      .where(
        and(
          eq(decision.channel, "assignment"),
          eq(decision.slot, "categoryId"),
        ),
      );
    expect(decisionsAfter).toHaveLength(decisionsBefore.length);
  });
});
