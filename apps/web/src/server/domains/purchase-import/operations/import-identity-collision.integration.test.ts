import { parseShortcodeFor, type ProductId } from "@cubby/schemas/identifiers";
import { commitPurchaseImportInput } from "@cubby/schemas/purchase-import";
import type { ExtractedOrderCandidate } from "@cubby/schemas/purchase-import";
import { and, eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test-setup";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import {
  entityExternalId,
  externalSource,
  expense,
  inventoryEntry,
  product,
  purchase,
  sourceOrderObservation,
  vendor as vendorTable,
} from "~/server/db/schema";
import * as identifierParents from "~/server/domains/product/repo/identifier-locks";
import { listProductMatchRows } from "~/server/domains/product/repo/match/product-match-candidate";
import { syncProductExternalIds } from "~/server/domains/product/repo/update-helpers";
import { acceptedOrders } from "~/server/domains/purchase-import/repo/accepted-order-read";
import { findOrCreateVendor } from "~/server/domains/vendor/repo/vendor";
import {
  decideVendorIdentity,
  mergeVendors,
  vendorIdentityMatches,
} from "~/server/domains/vendor/repo/vendor";
import { findDuplicateVendors } from "~/server/generic/problems/repo/detectors-label-variants";
import {
  createProductFixture,
  createProductIdentityFixture,
  makeProductInput,
  dollarExpenseColumns,
} from "~/server/testing/repo.fixtures";

import { lockPartySettlement } from "../repo/settlement-lock";
import { startImportRunFixture } from "../service/import-run.fixtures";
import { commitPurchaseImport, preparePurchaseImport } from "./import-orders";
import {
  memberImport,
  prepareMemberImport,
  type MemberImportOrder,
  memberImportWorld,
} from "./order-import.fixtures";

const checksum = (digit: string) => digit.repeat(64);

describe("purchase import identifier collisions", () => {
  const ctx = withTestDb();

  async function shortcodeOf(productId: ProductId) {
    const [row] = await getDb(ctx.db)
      .select({ shortcode: product.shortcode })
      .from(product)
      .where(eq(product.id, productId));
    if (!row) throw new Error("Product fixture was not created");
    return row.shortcode;
  }

  it("keeps the reviewed Product, leaves the identifier with its owner, and proposes the pair for review", async () => {
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor, {
      vendor: {
        name: "Collision import Amazon fixture",
        website: "https://www.amazon.com/orders",
        browserDomains: ["amazon.com", "www.amazon.com"],
      },
    });
    const account = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: vendor.id,
      ledgerPartyId: party.id,
    });
    const owner = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "ForgeWear trail shirt, blue, medium" }),
      ctx.actor,
    );
    const reviewed = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "ForgeWear trail shirt, blue, large" }),
      ctx.actor,
    );
    await withTransaction(ctx.db, async (tx) => {
      await tx.insert(externalSource).values({
        slug: "amazon",
        label: "Example registered catalog",
        vendorId: vendor.id,
        issuer: true,
      });
      await tx.insert(entityExternalId).values({
        entityId: owner.entityId,
        entityKind: "product" as const,
        source: "amazon",
        kind: "asin",
        externalId: "B0COLLIDE1",
        isPrimary: true,
      });
    });
    const reviewedShortcode = await shortcodeOf(reviewed.entityId);
    const run = await startImportRunFixture(ctx.db, {
      ledgerPartyId: party.id,
      vendorAccountId: account.id,
      trigger: "manual",
    });

    const prepareInput = {
      _runExecution: {
        runId: run.id,
        operationId: "prepare:collision-order",
        itemOperationIds: ["prepare-item:collision-order"],
      },
      orders: [
        {
          stableOrderId: "collision-order",
          itemOperationId: "prepare-item:collision-order",
          source: {
            kind: "vendor_export" as const,
            externalKey: "amazon:order:111-0000000-4444444",
            checksum: checksum("c"),
          },
          evidenceChecksum: checksum("d"),
          extractionRevision: "amazon@fixture-1",
          extraction: {
            status: "ready" as const,
            candidate: {
              orderId: "111-0000000-4444444",
              orderedAt: "2026-09-20T12:00:00.000Z",
              merchant: "Amazon",
              currency: "USD",
              printedGrandTotal: 24.5,
              lines: [
                {
                  title: "ForgeWear trail shirt, blue, large",
                  amount: 24.5,
                  lineKind: "principal" as const,
                  sku: "FW-TRAIL-BLU-L",
                  productUrl: "https://www.amazon.com/dp/B0COLLIDE1",
                },
              ],
              payments: [],
              allShipmentsDelivered: false,
            },
          },
          lineIds: ["collision-order:line-1"],
          primaryDocumentImageId: null,
          screenshotImageId: null,
        },
      ],
    };
    await preparePurchaseImport(ctx.db, prepareInput, ctx.actor);

    const commitInput = commitPurchaseImportInput.parse({
      _runExecution: { runId: run.id, operationId: "commit:collision-order" },
      prepareOperationId: prepareInput._runExecution.operationId,
      defaultTrade: "other",
      resolutions: [
        {
          stableOrderId: "collision-order",
          stableLineId: "collision-order:line-1",
          resolution: {
            kind: "existing" as const,
            productId: reviewedShortcode,
          },
        },
      ],
    });
    const first = await commitPurchaseImport(ctx.db, commitInput, ctx.actor);
    expect(await commitPurchaseImport(ctx.db, commitInput, ctx.actor)).toEqual(
      first,
    );

    const [written] = await getDb(ctx.db)
      .select({ id: purchase.id })
      .from(purchase)
      .where(eq(purchase.orderId, "111-0000000-4444444"));
    expect(written).toBeDefined();
    expect(
      await getDb(ctx.db)
        .select({ productId: expense.productId })
        .from(expense)
        .where(eq(expense.purchaseId, written!.id)),
    ).toEqual([{ productId: reviewed.entityId }]);

    // The colliding ASIN is never reassigned; the line's own SKU is learned.
    const identifiers = await getDb(ctx.db)
      .select({
        entityId: entityExternalId.entityId,
        kind: entityExternalId.kind,
        externalId: entityExternalId.externalId,
      })
      .from(entityExternalId);
    expect(identifiers).toEqual(
      expect.arrayContaining([
        { entityId: owner.entityId, kind: "asin", externalId: "B0COLLIDE1" },
        {
          entityId: reviewed.entityId,
          kind: "retailer_sku",
          externalId: "FW-TRAIL-BLU-L",
        },
      ]),
    );
    expect(
      identifiers.filter((row) => row.externalId === "B0COLLIDE1"),
    ).toHaveLength(1);

    const proposals = (await listProductMatchRows(ctx.db, owner.entityId))
      .filter(
        (row) =>
          row.productAId === reviewed.entityId ||
          row.productBId === reviewed.entityId,
      )
      .map((row) => ({ state: row.state, evidence: row.evidence }));
    expect(proposals).toEqual([
      { state: "open", evidence: expect.stringContaining("B0COLLIDE1") },
    ]);
  });

  // Concurrent imports must neither duplicate spend nor deadlock: a canonical
  // identifier written while an import waits must survive it, and two sources
  // naming the same Products in opposite order must serialize and converge after re-preparation.
  async function reuseScope() {
    const { party, vendor: seller } = await memberImportWorld(
      ctx.db,
      ctx.actor,
      {
        vendor: {
          name: "Synthetic instrument seller",
        },
      },
    );
    const copper = await createProductFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic copper instrument",
        brandId: await findOrCreateVendor(ctx.db, "Synthetic Instruments"),
        model: "COPPER-XL",
        externalIds: [
          {
            source: "amazon",
            kind: "asin",
            externalId: "B0SYNTHXL1",
            url: null,
          },
        ],
      }),
      ctx.actor,
    );
    const blue = await createProductFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic blue instrument",
        model: "BLUE-SMALL",
      }),
      ctx.actor,
    );
    const order = async (
      sourceKey: string,
      orderId: string,
      item: typeof copper,
    ): Promise<MemberImportOrder> => {
      const [row] = await getDb(ctx.db)
        .select({ shortcode: product.shortcode, name: product.name })
        .from(product)
        .where(eq(product.id, item.entityId));
      if (!row) throw new Error("Product fixture was not created");
      const candidate: ExtractedOrderCandidate = {
        orderId,
        orderedAt: "2026-09-01T12:00:00Z",
        merchant: seller.name,
        currency: "USD",
        printedGrandTotal: 24,
        lines: [
          { title: row.name, amount: 24, quantity: 1, lineKind: "principal" },
        ],
        payments: [],
        allShipmentsDelivered: false,
      };
      return {
        stableOrderId: orderId.toLowerCase(),
        vendorId: seller.shortcode,
        source: {
          kind: "receipt_photo",
          externalKey: `synthetic:${sourceKey}`,
          checksum: checksum(sourceKey === "first" ? "a" : "b"),
        },
        extraction: { status: "ready", candidate },
        resolutions: [
          {
            kind: "existing",
            productId: parseShortcodeFor("product", row.shortcode),
          },
        ],
      };
    };
    return { party, copper, blue, order };
  }

  const waiting = async (query: ReturnType<typeof sql>) => {
    const result = await getDb(ctx.db).execute(query, "objects");
    return z.object({ count: z.number() }).parse(result[0]).count;
  };

  it("serializes a concurrent canonical identifier insertion", async () => {
    const f = await reuseScope();
    const firstOrder = await f.order("first", "SYNTHETIC-REUSE", f.copper);
    const firstLine = firstOrder.extraction.candidate?.lines[0];
    if (!firstLine)
      throw new Error("Synthetic identifier-bearing line missing");
    firstLine.productUrl = "https://www.amazon.com/dp/B0SYNTHXL1";
    await memberImport(ctx.db, ctx.actor, {
      key: "first-original",
      orders: [firstOrder],
      defaultTrade: "other",
    });
    const secondOrder = await f.order("second", "SYNTHETIC-REUSE", f.copper);
    const line = secondOrder.extraction.candidate?.lines[0];
    if (!line) throw new Error("Synthetic identifier-bearing line missing");
    line.productUrl = "https://www.amazon.com/dp/B0SYNTHXL1";
    const second = await prepareMemberImport(ctx.db, ctx.actor, {
      key: "second-original",
      orders: [secondOrder],
      defaultTrade: "plumbing",
    });
    const [existing] = await getDb(ctx.db).select().from(purchase);
    if (!existing) throw new Error("Imported Purchase missing.");
    const beforeExpenses = await getDb(ctx.db)
      .select(dollarExpenseColumns())
      .from(expense);
    let imported: ReturnType<typeof second.commit> | undefined;
    let changed: Promise<void> | undefined;
    let changeSettled = false;
    let importOwnsIdentity = false;
    const releaseImport = Promise.withResolvers<void>();
    const lockParents = identifierParents.lockProductIdentifierParents;
    const lock = vi
      .spyOn(identifierParents, "lockProductIdentifierParents")
      .mockImplementation(async (...args) => {
        await lockParents(...args);
        if (!importOwnsIdentity) {
          importOwnsIdentity = true;
          await releaseImport.promise;
        }
      });
    try {
      imported = second.commit();
      imported.catch(() => undefined);
      // Pause after the actual identity lock, independent of incidental header writes.
      await expect
        .poll(() => importOwnsIdentity, { timeout: 5_000, interval: 20 })
        .toBe(true);
      changed = withTransaction(ctx.db, (mutation) =>
        syncProductExternalIds(mutation, f.copper.entityId, [
          {
            source: "amazon",
            kind: "asin",
            externalId: "B0SYNTHXL1",
            url: null,
            isPrimary: true,
          },
          {
            source: "amazon",
            kind: "asin",
            externalId: "B0SYNTHNEW",
            url: null,
            isPrimary: false,
          },
        ]),
      ).finally(() => {
        changeSettled = true;
      });
      changed.catch(() => undefined);
      await expect
        .poll(
          () =>
            waiting(sql`SELECT count(*)::int AS count FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'
            AND query LIKE '%"Product"%'`),
          { timeout: 5_000, interval: 20 },
        )
        .toBe(1);
      expect(changeSettled).toBe(false);
    } finally {
      releaseImport.resolve();
      try {
        if (imported) await imported;
        if (changed) await changed;
      } finally {
        lock.mockRestore();
      }
    }
    expect(
      await getDb(ctx.db).select(dollarExpenseColumns()).from(expense),
    ).toEqual(beforeExpenses);
    expect(await getDb(ctx.db).select().from(purchase)).toHaveLength(1);
    expect(await getDb(ctx.db).select().from(acceptedOrders)).toHaveLength(2);
    expect(
      await getDb(ctx.db)
        .select({ externalId: entityExternalId.externalId })
        .from(entityExternalId)
        .where(
          and(
            eq(entityExternalId.entityId, f.copper.entityId),
            eq(entityExternalId.kind, "asin"),
          ),
        ),
    ).toContainEqual({ externalId: "B0SYNTHNEW" });
    expect(await getDb(ctx.db).select().from(inventoryEntry)).toEqual([]);
  });

  it("serializes same-member two-source imports with opposite Product order without a database deadlock", async () => {
    const f = await reuseScope();
    const first = await prepareMemberImport(ctx.db, ctx.actor, {
      key: "copper-first",
      orders: [
        await f.order("first", "SYNTHETIC-REUSE-A", f.copper),
        await f.order("first", "SYNTHETIC-REUSE-B", f.blue),
      ],
      defaultTrade: "other",
    });
    const second = await prepareMemberImport(ctx.db, ctx.actor, {
      key: "blue-first",
      orders: [
        await f.order("second", "SYNTHETIC-REUSE-B", f.blue),
        await f.order("second", "SYNTHETIC-REUSE-A", f.copper),
      ],
      defaultTrade: "other",
    });
    let commits:
      | Promise<
          PromiseSettledResult<Awaited<ReturnType<typeof first.commit>>>[]
        >
      | undefined;
    let results: Awaited<NonNullable<typeof commits>> = [];
    try {
      await withTransaction(ctx.db, async (tx) => {
        await lockPartySettlement(tx, f.party.id);
        commits = Promise.allSettled([first.commit(), second.commit()]);
        const key = sql`hashtextextended('cubby:household-write', 0)`;
        await expect
          .poll(
            () =>
              waiting(sql`SELECT count(*)::int AS count FROM pg_locks
                WHERE locktype = 'advisory' AND NOT granted
                  AND classid::bigint = ((${key} >> 32) & 4294967295)
                  AND objid::bigint = (${key} & 4294967295)`),
            { timeout: 5_000, interval: 20 },
          )
          .toBe(2);
      });
    } finally {
      if (commits) results = await commits;
    }
    expect(results.map((result) => result.status).sort()).toEqual([
      "fulfilled",
      "rejected",
    ]);
    expect(
      results.find((result) => result.status === "rejected"),
    ).toMatchObject({
      reason: { message: "Prepared target or evidence changed before commit" },
    });
    // The winner created the reviewed target: the other source must prepare
    // against that accepted Purchase before it can add its evidence.
    const sourceKey = results[0]?.status === "rejected" ? "first" : "second";
    await memberImport(ctx.db, ctx.actor, {
      key: "reprepare-concurrent-source",
      orders: [
        await f.order(sourceKey, "SYNTHETIC-REUSE-A", f.copper),
        await f.order(sourceKey, "SYNTHETIC-REUSE-B", f.blue),
      ],
      defaultTrade: "other",
    });
    expect(await getDb(ctx.db).select().from(purchase)).toHaveLength(2);
    expect(
      await getDb(ctx.db).select(dollarExpenseColumns()).from(expense),
    ).toHaveLength(2);
    const sources = await getDb(ctx.db)
      .select({ purchaseId: acceptedOrders.purchaseId })
      .from(acceptedOrders);
    expect(sources).toHaveLength(4);
    const ownerCounts = new Map<string, number>();
    for (const source of sources) {
      if (!source.purchaseId)
        throw new Error("Accepted source lost its Purchase binding");
      ownerCounts.set(
        source.purchaseId,
        (ownerCounts.get(source.purchaseId) ?? 0) + 1,
      );
    }
    // Both originals bind each of the two Purchases; live Expense Product
    // decisions below retain the two exact catalog identities.
    expect([...ownerCounts.values()].sort()).toEqual([2, 2]);
    expect(
      await getDb(ctx.db).select().from(sourceOrderObservation),
    ).toHaveLength(4);
    const lines = await getDb(ctx.db)
      .select(dollarExpenseColumns())
      .from(expense);
    expect(lines.map((row) => row.productId).sort()).toEqual(
      [f.copper.entityId, f.blue.entityId].sort(),
    );
    expect(lines.reduce((total, row) => total + Number(row.cost), 0)).toBe(48);
    expect(await getDb(ctx.db).select().from(inventoryEntry)).toEqual([]);
  });

  // Failure: a shared website domain or spelling reuses a separately operated
  // seller, a reviewed exclusion is dropped by the locked recheck, or a Vendor
  // a preparation created books an order after it became a duplicate.
  it("surfaces a same-website Vendor as a candidate, keeps a reviewed exclusion and refuses a created Vendor that became a duplicate", async () => {
    await memberImportWorld(ctx.db, ctx.actor);
    const receipt = (
      key: string,
      digit: string,
      vendor: MemberImportOrder["vendor"],
    ) =>
      ({
        stableOrderId: key,
        vendor,
        source: {
          kind: "receipt_photo" as const,
          externalKey: `receipt:${key}`,
          checksum: checksum(digit),
        },
        extraction: {
          status: "ready" as const,
          candidate: {
            orderId: null,
            orderedAt: "2026-09-20T12:00:00.000Z",
            merchant: vendor?.name ?? "Acme Co",
            currency: "USD",
            printedGrandTotal: 12,
            lines: [
              {
                title: "Synthetic widget",
                amount: 12,
                lineKind: "principal" as const,
              },
            ],
            payments: [],
            allShipmentsDelivered: false,
          },
        },
      }) satisfies MemberImportOrder;
    const globex = await insertWithShortcode(ctx.db, "vendor", {
      name: "Globex Corporation",
      website: "https://globex.test",
    });
    const seller = {
      name: "Globex Corp",
      website: "https://www.globex.test/about",
    };
    await expect(
      memberImport(ctx.db, ctx.actor, {
        key: "globex",
        orders: [receipt("globex", "1", seller)],
        defaultTrade: "other",
      }),
    ).rejects.toMatchObject({
      message: expect.stringContaining(globex.shortcode),
    });
    await memberImport(ctx.db, ctx.actor, {
      key: "globex-distinct",
      orders: [
        receipt("globex-distinct", "1", {
          ...seller,
          distinctFrom: [
            {
              vendorId: parseShortcodeFor("vendor", globex.shortcode),
              url: "https://www.globex.test/about",
              quote: "Globex Corp is an independent storefront.",
            },
          ],
        }),
      ],
      defaultTrade: "other",
    });
    const [learned] = await getDb(ctx.db)
      .select({ aliases: vendorTable.aliases })
      .from(vendorTable)
      .where(eq(vendorTable.id, globex.id));
    expect(learned?.aliases).toEqual([]);
    const [booked] = await getDb(ctx.db)
      .select({ vendorId: purchase.vendorId })
      .from(purchase);
    expect(booked?.vendorId).not.toBe(globex.id);

    const acme = await insertWithShortcode(ctx.db, "vendor", {
      name: "ACME Company",
    });
    const preparation = await prepareMemberImport(ctx.db, ctx.actor, {
      key: "acme",
      orders: [
        receipt("acme", "2", { name: "Acme Co", website: "https://acme.test" }),
      ],
      defaultTrade: "other",
    });
    // The older Vendor's website is recorded before the commit.
    await getDb(ctx.db)
      .update(vendorTable)
      .set({ website: "https://www.acme.test/" })
      .where(eq(vendorTable.id, acme.id));
    await expect(preparation.commit()).rejects.toMatchObject({
      reason: "VENDOR_IDENTITY_CHANGED",
      message: expect.stringContaining(acme.shortcode),
    });
    expect(await getDb(ctx.db).select().from(purchase)).toHaveLength(1);
    await memberImport(ctx.db, ctx.actor, {
      key: "acme-again",
      orders: [
        {
          ...receipt("acme-again", "2", undefined),
          vendorId: parseShortcodeFor("vendor", acme.shortcode),
        },
      ],
      defaultTrade: "other",
    });
    // The orphan the preparation created surfaces in duplicate review.
    expect(await findDuplicateVendors(ctx.db)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          value: "Acme Co",
          canonicalSampleId: acme.shortcode,
        }),
      ]),
    );
    const [other] = await vendorIdentityMatches(ctx.db, {
      names: ["Acme Co"],
      website: null,
    });
    if (!other) throw new Error("Prepared Vendor was missing");
    await decideVendorIdentity(
      ctx.db,
      [
        parseShortcodeFor("vendor", acme.shortcode),
        parseShortcodeFor("vendor", other.shortcode),
      ],
      ctx.actor,
    );
    await expect(
      mergeVendors(
        ctx.db,
        {
          keepId: parseShortcodeFor("vendor", acme.shortcode),
          mergeIds: [parseShortcodeFor("vendor", other.shortcode)],
        },
        ctx.actor,
      ),
    ).rejects.toThrow("marked distinct");
    expect(await findDuplicateVendors(ctx.db)).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ canonicalSampleId: acme.shortcode }),
      ]),
    );
    expect(
      await vendorIdentityMatches(ctx.db, {
        names: ["Acme Co"],
        website: "https://acme.test",
        excludeIds: [other.id],
      }),
    ).toEqual([]);
  });
});
