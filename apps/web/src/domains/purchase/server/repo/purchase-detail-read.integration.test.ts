import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { loadPurchaseSpendingCategorySummaries } from "~/domains/expense/server/repo/expense-category-summary";
import { loadPurchaseFinancialAggregates } from "~/domains/purchase/server/repo/purchase-financial-aggregates";
import {
  loadProductsByPurchaseIds,
  loadShipmentsByPurchaseIds,
} from "~/domains/purchase/server/repo/purchase-product-pills";
import { loadPurchasePurchasers } from "~/domains/purchase/server/repo/purchase-purchaser";
import { loadPurchaseEffectiveDeliveryStatuses } from "~/domains/shipment/server/repo/delivery-state";
import { recordShipmentEvidence } from "~/domains/shipment/server/repo/evidence";
import { loadEmailsByPurchaseIds } from "~/domains/shop/server/repo/shop-order-emails";
import {
  findOrCreateVendor,
  readVendorById,
} from "~/domains/vendor/server/repo/vendor";
import { purchaseRepositoryReadSchema } from "~/entity/generated/entity-schema-bindings.purchase.gen";
import { withDatabaseOperationMetrics } from "~/server/db/db-observability";
import { withOperationReadBudget } from "~/server/db/interactive-read-budget";
import { entityCommandSchema } from "~/server/entity-kernel/contracts";
import { executeEntity, executeEntityAs } from "~/server/entity-kernel/execute";
import { selectedListProjection } from "~/server/generic/list/repo/list-projection";
import { requireActor } from "~/server/http/request-context";
import {
  createProductFixture,
  makeExpenseInput,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

import { purchaseScaffold, readPurchase } from "./purchase";

describe("purchaseScaffold coalesced detail hydration", () => {
  const ctx = withTestDb();

  it("matches individual domain loaders with reduced SQL statements on entity.detail('purchase')", async () => {
    const req = requireActor(
      createTestRequestContext(ctx.db, {
        auth: { userId: ctx.actor.userId },
      }),
    );
    const vendorInternalId = await findOrCreateVendor(
      ctx.db,
      "Profile Purchase Vendor",
    );
    const vendor = await readVendorById(ctx.db, vendorInternalId);
    const carrierInternalId = await findOrCreateVendor(ctx.db, "Parcel Post");
    const carrier = await readVendorById(ctx.db, carrierInternalId);
    const { output: project } = await createRepoEntity(ctx, "project", {
      name: "Profile Project",
    });
    const categoryResult = await executeEntity(
      req,
      entityCommandSchema.parse({
        action: "create",
        entity: "spendingCategory",
        data: { name: "Profile Category" },
      }),
    );
    if (categoryResult.action !== "create")
      throw new Error("Expected create result");
    const categoryId = parseShortcodeFor(
      "spendingCategory",
      categoryResult.item.id,
    );
    const p1 = await createProductFixture(
      ctx.db,
      makeProductInput({ name: "Profile Widget 1" }),
      req.actorContext,
    );
    const p2 = await createProductFixture(
      ctx.db,
      makeProductInput({ name: "Profile Widget 2" }),
      req.actorContext,
    );
    const { entityId: purchaseInternalId, output: purchase } =
      await createRepoEntity(ctx, "purchase", {
        vendorId: vendor.id,
        defaultProjectId: project.id,
        spendingCategoryId: categoryId,
        date: "2026-02-10",
        orderId: "PROF-001",
        statedTotal: 55,
      });
    await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Profile Widget 1 line",
        date: "2026-02-10",
        cost: 25,
        purchaseId: purchase.id,
        projectId: project.id,
        productId: p1.id,
      }),
    );
    await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Profile Widget 2 line",
        date: "2026-02-10",
        cost: 30,
        purchaseId: purchase.id,
        projectId: project.id,
        productId: p2.id,
      }),
    );
    const { item: member } = await executeEntityAs(req, "create", {
      entity: "ledgerParty",
      data: { name: "Profile Member", kind: "member", notes: null },
    });
    const accountResult = await executeEntity(
      req,
      entityCommandSchema.parse({
        action: "create",
        entity: "financialAccount",
        data: {
          name: "Profile Card",
          ledgerPartyId: member.id,
          identity: { kind: "bank_account", accountType: "checking" },
        },
      }),
    );
    if (accountResult.action !== "create")
      throw new Error("Expected create result");
    await executeEntity(
      req,
      entityCommandSchema.parse({
        action: "create",
        entity: "financialTransaction",
        data: {
          accountId: accountResult.item.id,
          purchaseId: purchase.id,
          amount: 55,
          merchant: "Profile Purchase Vendor",
          transactionDate: "2026-02-10",
          postedDate: "2026-02-11",
          status: "posted",
          kind: "purchase",
        },
      }),
    );
    await recordShipmentEvidence(
      ctx.db,
      {
        source: {
          kind: "tracking_page",
          url: "https://tracking.example/profile-1",
          externalKey: "profile-parcel-1",
          capturedAt: new Date().toISOString(),
          content: "Delivered to front door.",
        },
        purchaseId: parseShortcodeFor("purchase", purchase.id),
        shipments: [
          {
            shipmentId: null,
            sourceShipmentKey: "profile-ship-1",
            distinctPackageEvidence: null,
            carrierId: parseShortcodeFor("vendor", carrier.id),
            carrierName: "Parcel Post",
            trackingNumber: "PROF-TRACK-001",
            extraTrackingNumbers: [],
            purpose: "incoming",
            observations: [
              {
                sourceEventKey: "delivered",
                kind: "delivered",
                timeBasis: "stated_event",
                time: { kind: "date", value: "2026-02-12" },
                rawStatus: "Delivered",
                location: "Front door",
                carrierId: parseShortcodeFor("vendor", carrier.id),
                carrierName: "Parcel Post",
                trackingNumber: "PROF-TRACK-001",
              },
            ],
          },
        ],
      },
      req.actorContext,
    );

    // Warm lazy loaders before measuring SQL counts.
    await executeEntityAs(req, "get", {
      entity: "purchase",
      id: purchase.id,
      missing: "null",
    });

    const { result, metrics } = await withDatabaseOperationMetrics(
      async (m) => {
        const r = await executeEntityAs(req, "get", {
          entity: "purchase",
          id: purchase.id,
          missing: "null",
        });
        return { result: r.item, metrics: m };
      },
    );
    const interactiveMetrics = await withOperationReadBudget(true, 10_000, () =>
      withDatabaseOperationMetrics(async (m) => {
        await executeEntityAs(req, "get", {
          entity: "purchase",
          id: purchase.id,
          missing: "null",
        });
        return m;
      }),
    );

    // Compare coalesced read directly against individual domain loaders.
    const raw = await readPurchase(ctx.db, purchase.id);
    const id = parseEntityId("purchase", purchaseInternalId);
    const [
      expectedCategories,
      expectedProducts,
      expectedShipments,
      expectedEmails,
      expectedDelivery,
      expectedPurchasers,
      expectedFinancial,
    ] = await Promise.all([
      loadPurchaseSpendingCategorySummaries(ctx.db, [id]),
      loadProductsByPurchaseIds(ctx.db, [id]),
      loadShipmentsByPurchaseIds(ctx.db, [id]),
      loadEmailsByPurchaseIds(ctx.db, [id]),
      loadPurchaseEffectiveDeliveryStatuses(ctx.db, [id]),
      loadPurchasePurchasers(ctx.db, [id]),
      loadPurchaseFinancialAggregates(ctx.db, [id]),
    ]);

    expect(result?.id).toBe(purchase.id);
    expect(raw?.spendingCategorySummary).toEqual(expectedCategories.get(id));
    expect(raw?.products).toEqual(expectedProducts.get(id) ?? []);
    expect(raw?.shipments).toEqual(expectedShipments.get(id) ?? []);
    expect(raw?.emails).toEqual(expectedEmails.get(id) ?? []);
    expect(raw?.effectiveDeliveryStatus).toBe(expectedDelivery.get(id) ?? null);
    expect(raw?.purchaserId).toBe(expectedPurchasers.get(id) ?? null);
    expect(raw?.financialReconciliation.postedTotal).toBe(
      expectedFinancial.get(id)?.postedTotal,
    );
    expect(raw?.financialReconciliation.status).toBe("match");
    expect(raw?.reconciliation).toBe("match");

    // Coalescing purchaseScaffold cuts 11+ standalone queries vs baseline (33 non-interactive / 71 interactive).
    expect(metrics.queryCount).toBeLessThanOrEqual(24);
    expect(interactiveMetrics.queryCount).toBeLessThanOrEqual(42);

    // Narrow single-group projections remain minimal and accurate.
    const { data: narrowRows, metrics: narrowMetrics } =
      await withDatabaseOperationMetrics(async (m) => {
        const res = await purchaseScaffold.getByIds(
          ctx.db,
          [id],
          selectedListProjection(purchaseRepositoryReadSchema, [
            "reconciliation",
            "financialReconciliation",
          ]),
        );
        return { data: res.data, metrics: m };
      });
    expect(narrowRows).toHaveLength(1);
    expect(narrowRows[0]?.reconciliation).toBe("match");
    expect(narrowMetrics.queryCount).toBeLessThanOrEqual(4);
  });
});
