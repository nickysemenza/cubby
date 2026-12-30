import {
  parseShortcodeFor,
  type FinancialAccountId,
  type LedgerPartyId,
  type PurchaseId,
  type ShipmentId,
  type ShopOrderId,
  type VendorAccountId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import { eq } from "drizzle-orm";
import { appendDecisionFixtures } from "tooling/test/decision-fixtures";
import { expectStatementBudget } from "tooling/test/statement-budget";
import { withTestDb } from "tooling/test/test-setup";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { entityIdentity } from "~/server/db/entity-identity-schema";
import { getDb } from "~/server/db/helpers/core";
import {
  entityExternalId,
  financialTransactionAllocation,
  purchase,
  shipmentObservation,
  shipmentSourceCapture,
  shipmentSourcePackage,
} from "~/server/db/schema";
import { ensureExternalSources } from "~/server/generic/entity-links/repo/entity-external-ids";
import { insertWithShortcode as insert } from "~/server/generic/shortcode/repo/shortcode-utils";

import { findShopOrderTwins } from "./shop-order-twin";

const ctx = withTestDb();

let seq = 0;
let memberA: LedgerPartyId;
let memberB: LedgerPartyId;
let vendorA: VendorId;
let vendorB: VendorId;
let cardA: FinancialAccountId;
const vendorAccounts = new Map<string, VendorAccountId>();

async function accountFor(vendorId: VendorId, ownerId: LedgerPartyId) {
  const key = `${vendorId}:${ownerId}`;
  const existing = vendorAccounts.get(key);
  if (existing) return existing;
  const created = await insert(ctx.db, "vendorAccount", {
    vendorId,
    ledgerPartyId: ownerId,
  });
  vendorAccounts.set(key, created.id);
  return created.id;
}

beforeEach(async () => {
  seq = 0;
  vendorAccounts.clear();
  memberA = (
    await insert(ctx.db, "ledgerParty", {
      name: "Synthetic Alex",
      kind: "member",
      userId: ctx.actor.userId,
    })
  ).id;
  memberB = (
    await insert(ctx.db, "ledgerParty", {
      name: "Synthetic Morgan",
      kind: "member",
    })
  ).id;
  vendorA = (await insert(ctx.db, "vendor", { name: "Synthetic Goods Co" })).id;
  vendorB = (await insert(ctx.db, "vendor", { name: "Synthetic Other Co" })).id;
  cardA = (
    await insert(ctx.db, "financialAccount", {
      name: "Synthetic Card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: memberA,
    })
  ).id;
});

async function seedPaidPurchase(
  opts: {
    orderId?: string | null;
    date?: string;
    statedTotal?: bigint | null;
    vendorCosts?: bigint[];
    nonVendorCosts?: bigint[];
    vendorId?: VendorId;
    ownerId?: LedgerPartyId | null;
    viaAccount?: boolean;
    settled?: boolean;
    sourceCurrency?: string | null;
    lifecycleDisposition?: "active" | "cancelled" | "refunded";
  } = {},
) {
  seq += 1;
  const date = opts.date ?? "2026-09-05";
  const vendorId = opts.vendorId ?? vendorA;
  const ownerId = opts.ownerId === undefined ? memberA : opts.ownerId;
  let vendorAccountId: VendorAccountId | null = null;
  let purchaserOverrideId: LedgerPartyId | null = ownerId;
  if (opts.viaAccount && ownerId) {
    vendorAccountId = await accountFor(vendorId, ownerId);
    purchaserOverrideId = null;
  }
  const created = await insert(ctx.db, "purchase", {
    vendorId,
    orderId: opts.orderId === undefined ? `SYN-ORD-${seq}` : opts.orderId,
    date,
    statedTotal: opts.statedTotal === undefined ? null : opts.statedTotal,
    purchaserOverrideId,
    ...(vendorAccountId ? { vendorAccountId } : {}),
    ...(opts.sourceCurrency !== undefined
      ? { sourceCurrency: opts.sourceCurrency }
      : {}),
    ...(opts.lifecycleDisposition
      ? { lifecycleDisposition: opts.lifecycleDisposition }
      : {}),
  });
  const costs =
    opts.vendorCosts ?? (opts.statedTotal === undefined ? [2500n] : []);
  for (const [idx, cost] of costs.entries()) {
    await insert(ctx.db, "expense", {
      name: `Synthetic line ${seq}-${idx}`,
      purchaseId: created.id,
      cost,
      date,
      lineKind: "principal",
      lineBasis: "item_line",
      economicRole: "vendor",
      costType: "materials",
      trade: "other",
    });
  }
  for (const [idx, cost] of (opts.nonVendorCosts ?? []).entries()) {
    await insert(ctx.db, "expense", {
      name: `Synthetic non-vendor ${seq}-${idx}`,
      purchaseId: created.id,
      cost,
      date,
      lineKind: "principal",
      lineBasis: "item_line",
      economicRole: "reimbursement",
      costType: "materials",
      trade: "other",
    });
  }
  let transactionId: string | null = null;
  if (opts.settled ?? true) {
    const total =
      opts.statedTotal ?? costs.reduce((sum, c) => sum + c, 0n) ?? 2500n;
    const tx = await insert(ctx.db, "financialTransaction", {
      accountId: cardA,
      kind: "purchase",
      status: "posted",
      amount: total > 0n ? total : 100n,
      postedDate: date,
      transactionDate: date,
      merchant: "Synthetic Goods Co",
      proofTier: "proven",
    });
    await getDb(ctx.db)
      .insert(financialTransactionAllocation)
      .values({
        transactionId: tx.id,
        purchaseId: created.id,
        amountMinor: total > 0n ? total : 100n,
      });
    transactionId = tx.id;
  }
  return { purchase: created, transactionId };
}

async function seedShopCopy(
  opts: {
    date?: string;
    statedTotal?: bigint | null;
    vendorCosts?: bigint[];
    vendorId?: VendorId;
    ownerId?: LedgerPartyId | null;
    viaAccount?: boolean;
    shopPartyId?: LedgerPartyId;
    shopSource?: "shopify" | "email" | "shipment";
    shopCurrency?: string | null;
    purchaseCurrency?: string | null;
    shopifyOrderId?: string | null;
    settled?: boolean;
  } = {},
) {
  seq += 1;
  const date = opts.date ?? "2026-09-05";
  const vendorId = opts.vendorId ?? vendorA;
  const ownerId = opts.ownerId === undefined ? memberA : opts.ownerId;
  const shopPartyId = opts.shopPartyId ?? memberA;
  const statedTotal = opts.statedTotal === undefined ? 2500n : opts.statedTotal;
  let vendorAccountId: VendorAccountId | null = null;
  let purchaserOverrideId: LedgerPartyId | null = ownerId;
  if (opts.viaAccount && ownerId) {
    vendorAccountId = await accountFor(vendorId, ownerId);
    purchaserOverrideId = null;
  }
  const copy = await insert(ctx.db, "purchase", {
    vendorId,
    orderId: null,
    date,
    statedTotal,
    purchaserOverrideId,
    ...(vendorAccountId ? { vendorAccountId } : {}),
    ...(opts.purchaseCurrency !== undefined
      ? { sourceCurrency: opts.purchaseCurrency }
      : {}),
  });
  for (const [idx, cost] of (opts.vendorCosts ?? []).entries()) {
    await insert(ctx.db, "expense", {
      name: `Synthetic shop line ${seq}-${idx}`,
      purchaseId: copy.id,
      cost,
      date,
      lineKind: "principal",
      lineBasis: "item_line",
      economicRole: "vendor",
      costType: "materials",
      trade: "other",
    });
  }
  if (opts.settled) {
    const tx = await insert(ctx.db, "financialTransaction", {
      accountId: cardA,
      kind: "purchase",
      status: "posted",
      amount: 2500n,
      postedDate: date,
      transactionDate: date,
      merchant: "Synthetic Goods Co",
      proofTier: "proven",
    });
    await getDb(ctx.db).insert(financialTransactionAllocation).values({
      transactionId: tx.id,
      purchaseId: copy.id,
      amountMinor: 2500n,
    });
  }
  const order = await insert(ctx.db, "shopOrder", {
    ledgerPartyId: shopPartyId,
    vendorId,
    linkedPurchaseId: copy.id,
    shopOrderId: `synthetic-shop-${seq}`,
    source: opts.shopSource ?? "shopify",
    displayName: `Synthetic Shop Order ${seq}`,
    currency: opts.shopCurrency === undefined ? "USD" : opts.shopCurrency,
    shopifyOrderId:
      opts.shopifyOrderId === undefined ? `9000${seq}` : opts.shopifyOrderId,
    rawPayload: {},
  });
  return { copy, shopOrder: order };
}

async function seedParcel(purchaseId: PurchaseId | null) {
  seq += 1;
  return insert(ctx.db, "shipment", {
    name: `Synthetic parcel ${seq}`,
    purpose: "incoming",
    purchaseId,
  });
}

async function observeParcelFromShopOrder(
  order: { id: ShopOrderId; shortcode: string },
  shipmentId: ShipmentId,
) {
  const q = getDb(ctx.db);
  seq += 1;
  const at = new Date("2026-09-05T12:00:00Z");
  const sourceKey = `shop_order:synthetic-twin-${seq}`;
  const [capture] = await q
    .insert(shipmentSourceCapture)
    .values({
      sourceKey,
      checksum: String(seq).padStart(64, "a"),
      shopOrderId: order.id,
      actorUserId: ctx.actor.userId,
      source: {
        kind: "shop_order",
        shopOrderId: parseShortcodeFor("shopOrder", order.shortcode),
        capturedAt: at.toISOString(),
        trackingNumber: `1Z999AA1012345${String(seq).padStart(4, "0")}`,
        carrierName: null,
        content: "{}",
      },
    })
    .returning();
  const [pkg] = await q
    .insert(shipmentSourcePackage)
    .values({ sourceKey, packageKey: `pkg-${seq}`, shipmentId })
    .returning();
  await q.insert(shipmentObservation).values({
    shipmentId,
    sourceCaptureId: capture!.id,
    sourceKey,
    sourcePackageId: pkg!.id,
    occurrenceKey: `occ-${seq}`,
    fingerprint: `fp-${seq}`,
    event: {
      sourceEventKey: null,
      kind: "in_transit",
      time: { kind: "date", value: "2026-09-05" },
      timeBasis: "stated_event",
      rawStatus: "In transit",
      location: null,
      carrierId: null,
      carrierName: null,
      trackingNumber: null,
    },
    firstSeenAt: at,
    lastSeenAt: at,
  });
}

describe("findShopOrderTwins", () => {
  it("proves a unique pair using effective total when paid Purchase has null statedTotal and owner via VendorAccount", async () => {
    const { purchase: paid } = await seedPaidPurchase({
      statedTotal: null,
      vendorCosts: [1400n, 0n, 1100n],
      nonVendorCosts: [500n],
      viaAccount: true,
    });
    const { copy } = await seedShopCopy({
      statedTotal: 2500n,
      viaAccount: true,
    });

    const twins = await findShopOrderTwins(ctx.db, [copy.id]);
    expect(twins.get(copy.id)).toBe(paid.id);
  });

  it("proves a pair even under $50 and within the 2-day window, and rejects >2 days even with a shared parcel (A2)", async () => {
    const { purchase: nearPaid } = await seedPaidPurchase({
      date: "2026-09-03",
      statedTotal: null,
      vendorCosts: [1200n],
    });
    const { copy: nearCopy } = await seedShopCopy({
      date: "2026-09-05",
      statedTotal: 1200n,
    });

    const { purchase: farPaid } = await seedPaidPurchase({
      date: "2026-09-10",
      statedTotal: null,
      vendorCosts: [1800n],
    });
    const { copy: farCopy, shopOrder: farOrder } = await seedShopCopy({
      date: "2026-09-13",
      statedTotal: 1800n,
    });
    const sharedFarParcel = await seedParcel(farPaid.id);
    await observeParcelFromShopOrder(farOrder, sharedFarParcel.id);

    const twins = await findShopOrderTwins(ctx.db, [nearCopy.id, farCopy.id]);
    expect(twins.get(nearCopy.id)).toBe(nearPaid.id);
    expect(twins.has(farCopy.id)).toBe(false);
  });

  it("requires a live settlement allocation on the twin, while counting unallocated numbered Purchases as rivals (A1)", async () => {
    // Only an unallocated numbered Purchase exists -> not proven.
    await seedPaidPurchase({
      date: "2026-09-01",
      statedTotal: null,
      vendorCosts: [3100n],
      settled: false,
    });
    const { copy: copyOnlyUnsettled } = await seedShopCopy({
      date: "2026-09-01",
      statedTotal: 3100n,
    });

    // One settled + one unsettled numbered rival -> not proven without parcel.
    await seedPaidPurchase({
      date: "2026-09-15",
      statedTotal: null,
      vendorCosts: [3200n],
      settled: true,
    });
    await seedPaidPurchase({
      date: "2026-09-15",
      statedTotal: null,
      vendorCosts: [3200n],
      settled: false,
    });
    const { copy: copyWithUnsettledRival } = await seedShopCopy({
      date: "2026-09-15",
      statedTotal: 3200n,
    });

    const twins = await findShopOrderTwins(ctx.db, [
      copyOnlyUnsettled.id,
      copyWithUnsettledRival.id,
    ]);
    expect(twins.size).toBe(0);
  });

  it("rejects two candidates without a shared parcel, and picks the shared-parcel candidate when one shares a parcel", async () => {
    const { purchase: paid1 } = await seedPaidPurchase({
      date: "2026-09-03",
      statedTotal: null,
      vendorCosts: [4100n],
    });
    await seedPaidPurchase({
      date: "2026-09-05",
      statedTotal: null,
      vendorCosts: [4100n],
    });
    const { copy, shopOrder: order } = await seedShopCopy({
      date: "2026-09-05",
      statedTotal: 4100n,
    });

    // Without shared parcel -> ambiguous (two candidates).
    expect((await findShopOrderTwins(ctx.db, [copy.id])).size).toBe(0);

    // Attach parcel to paid1 and observe from ShopOrder -> proves paid1.
    const parcel = await seedParcel(paid1.id);
    await observeParcelFromShopOrder(order, parcel.id);
    expect((await findShopOrderTwins(ctx.db, [copy.id])).get(copy.id)).toBe(
      paid1.id,
    );
  });

  it("rejects reverse rivals computed around the paid Purchase's own date, including copies 4 days apart (A2)", async () => {
    const { purchase: paid } = await seedPaidPurchase({
      date: "2026-09-10",
      statedTotal: null,
      vendorCosts: [4200n],
    });
    const { copy: copyEarly } = await seedShopCopy({
      date: "2026-09-08",
      statedTotal: 4200n,
    });
    const { copy: copyLate } = await seedShopCopy({
      date: "2026-09-12",
      statedTotal: 4200n,
    });

    // Query ONLY copyEarly (not copyLate): copyLate is still a reverse rival of paid.
    const single = await findShopOrderTwins(ctx.db, [copyEarly.id]);
    expect(single.has(copyEarly.id)).toBe(false);

    // Querying both also returns neither.
    const both = await findShopOrderTwins(ctx.db, [copyEarly.id, copyLate.id]);
    expect(both.size).toBe(0);

    // Sanity: if copyLate is >2 days from paid (not a rival), copyEarly proves paid.
    const { purchase: paid2 } = await seedPaidPurchase({
      date: "2026-09-20",
      statedTotal: null,
      vendorCosts: [4300n],
    });
    const { copy: copyValid } = await seedShopCopy({
      date: "2026-09-18",
      statedTotal: 4300n,
    });
    await seedShopCopy({
      date: "2026-09-23",
      statedTotal: 4300n,
    });
    expect(
      (await findShopOrderTwins(ctx.db, [copyValid.id])).get(copyValid.id),
    ).toBe(paid2.id);
    expect(paid.id).toBeTruthy();
  });

  it("rejects different member, unknown owner, non-USD currency, and non-shopify source", async () => {
    // Different member
    await seedPaidPurchase({
      date: "2026-09-01",
      statedTotal: null,
      vendorCosts: [5100n],
      ownerId: memberB,
    });
    const { copy: diffMember } = await seedShopCopy({
      date: "2026-09-01",
      statedTotal: 5100n,
      ownerId: memberA,
      shopPartyId: memberA,
    });

    // Unknown (null) owner on paid side
    await seedPaidPurchase({
      date: "2026-09-05",
      statedTotal: null,
      vendorCosts: [5200n],
      ownerId: null,
    });
    const { copy: nullOwnerPaid } = await seedShopCopy({
      date: "2026-09-05",
      statedTotal: 5200n,
    });

    // Non-USD on paid side
    await seedPaidPurchase({
      date: "2026-09-10",
      statedTotal: null,
      vendorCosts: [5300n],
      sourceCurrency: "EUR",
    });
    const { copy: eurPaid } = await seedShopCopy({
      date: "2026-09-10",
      statedTotal: 5300n,
    });

    // Non-USD on ShopOrder
    await seedPaidPurchase({
      date: "2026-09-15",
      statedTotal: null,
      vendorCosts: [5400n],
    });
    const { copy: eurShop } = await seedShopCopy({
      date: "2026-09-15",
      statedTotal: 5400n,
      shopCurrency: "EUR",
    });

    // Email source instead of shopify
    await seedPaidPurchase({
      date: "2026-09-20",
      statedTotal: null,
      vendorCosts: [5500n],
    });
    const { copy: emailSource } = await seedShopCopy({
      date: "2026-09-20",
      statedTotal: 5500n,
      shopSource: "email",
    });

    const twins = await findShopOrderTwins(ctx.db, [
      diffMember.id,
      nullOwnerPaid.id,
      eurPaid.id,
      eurShop.id,
      emailSource.id,
    ]);
    expect(twins.size).toBe(0);
  });

  it("excludes candidates carrying a DIFFERENT live shopify platform_order_id alias", async () => {
    await ensureExternalSources(ctx.db, ["shopify"]);
    const { purchase: paid } = await seedPaidPurchase({
      statedTotal: null,
      vendorCosts: [6100n],
    });
    await getDb(ctx.db).insert(entityExternalId).values({
      entityId: paid.id,
      entityKind: "purchase",
      source: "shopify",
      kind: "platform_order_id",
      externalId: "different-shopify-id",
    });
    const { copy } = await seedShopCopy({
      statedTotal: 6100n,
      shopifyOrderId: "our-shopify-id",
    });

    expect((await findShopOrderTwins(ctx.db, [copy.id])).size).toBe(0);

    // A rival carrying a DIFFERENT platform_order_id does not block a valid paid twin.
    const { purchase: validPaid } = await seedPaidPurchase({
      date: "2026-09-12",
      statedTotal: null,
      vendorCosts: [6200n],
    });
    const { purchase: otherShopifyPaid } = await seedPaidPurchase({
      date: "2026-09-12",
      statedTotal: null,
      vendorCosts: [6200n],
    });
    await getDb(ctx.db).insert(entityExternalId).values({
      entityId: otherShopifyPaid.id,
      entityKind: "purchase",
      source: "shopify",
      kind: "platform_order_id",
      externalId: "other-shopify-order-id",
    });
    const { copy: unblockedCopy } = await seedShopCopy({
      date: "2026-09-12",
      statedTotal: 6200n,
      shopifyOrderId: "target-shopify-order-id",
    });
    expect(
      (await findShopOrderTwins(ctx.db, [unblockedCopy.id])).get(
        unblockedCopy.id,
      ),
    ).toBe(validPaid.id);
  });

  it("enforces parcel rules and vetoes before choosing a winner (A3)", async () => {
    // 1. Copy's own parcel is fine when paid has no parcel -> proven.
    const { purchase: paidNoParcel } = await seedPaidPurchase({
      date: "2026-09-01",
      statedTotal: null,
      vendorCosts: [7100n],
    });
    const { copy: copyOwnParcel, shopOrder: orderOwnParcel } =
      await seedShopCopy({
        date: "2026-09-01",
        statedTotal: 7100n,
      });
    const ownParcel = await seedParcel(copyOwnParcel.id);
    await observeParcelFromShopOrder(orderOwnParcel, ownParcel.id);

    // 2. Both sides have parcels (copy's own parcel + paid's different parcel) -> not proven.
    const { purchase: paidDiffParcel } = await seedPaidPurchase({
      date: "2026-09-05",
      statedTotal: null,
      vendorCosts: [7200n],
    });
    await seedParcel(paidDiffParcel.id);
    const { copy: copyDiffParcel, shopOrder: orderDiffParcel } =
      await seedShopCopy({
        date: "2026-09-05",
        statedTotal: 7200n,
      });
    const copyParcel2 = await seedParcel(copyDiffParcel.id);
    await observeParcelFromShopOrder(orderDiffParcel, copyParcel2.id);

    // 3. Unattached parcel on ShopOrder + parcel on paid -> both sides have parcels, none shared -> not proven.
    const { purchase: paidWithUnattached } = await seedPaidPurchase({
      date: "2026-09-10",
      statedTotal: null,
      vendorCosts: [7300n],
    });
    await seedParcel(paidWithUnattached.id);
    const { copy: copyUnattached, shopOrder: orderUnattached } =
      await seedShopCopy({
        date: "2026-09-10",
        statedTotal: 7300n,
      });
    const unattachedParcel = await seedParcel(null);
    await observeParcelFromShopOrder(orderUnattached, unattachedParcel.id);

    // 4. Parcel attached to a THIRD Purchase vetoes even when another parcel is shared with paid!
    const { purchase: paidVetoThird } = await seedPaidPurchase({
      date: "2026-09-15",
      statedTotal: null,
      vendorCosts: [7400n],
    });
    const { purchase: thirdPurchase } = await seedPaidPurchase({
      date: "2026-09-15",
      vendorId: vendorB,
      statedTotal: 9999n,
    });
    const { copy: copyVetoThird, shopOrder: orderVetoThird } =
      await seedShopCopy({
        date: "2026-09-15",
        statedTotal: 7400n,
      });
    const sharedParcel = await seedParcel(paidVetoThird.id);
    const thirdParcel = await seedParcel(thirdPurchase.id);
    await observeParcelFromShopOrder(orderVetoThird, sharedParcel.id);
    await observeParcelFromShopOrder(orderVetoThird, thirdParcel.id);

    // 5. Parcel attached to another member's Purchase vetoes before winner chosen!
    const { purchase: paidVetoMember } = await seedPaidPurchase({
      date: "2026-09-20",
      statedTotal: null,
      vendorCosts: [7500n],
    });
    const { purchase: otherMemberPurchase } = await seedPaidPurchase({
      date: "2026-09-20",
      statedTotal: 7500n,
      ownerId: memberB,
    });
    const { copy: copyVetoMember, shopOrder: orderVetoMember } =
      await seedShopCopy({
        date: "2026-09-20",
        statedTotal: 7500n,
      });
    const otherMemberParcel = await seedParcel(otherMemberPurchase.id);
    await observeParcelFromShopOrder(orderVetoMember, otherMemberParcel.id);
    expect(paidVetoMember.id).toBeTruthy();

    const twins = await findShopOrderTwins(ctx.db, [
      copyOwnParcel.id,
      copyDiffParcel.id,
      copyUnattached.id,
      copyVetoThird.id,
      copyVetoMember.id,
    ]);
    expect(twins.get(copyOwnParcel.id)).toBe(paidNoParcel.id);
    expect(twins.has(copyDiffParcel.id)).toBe(false);
    expect(twins.has(copyUnattached.id)).toBe(false);
    expect(twins.has(copyVetoThird.id)).toBe(false);
    expect(twins.has(copyVetoMember.id)).toBe(false);
  });

  it("respects direct, transaction-holder, and redirected distinct decisions via loadDistinctFinancePairs (A4)", async () => {
    // 1. Direct purchase:paid <-> purchase:copy distinct decision.
    const { purchase: paidDirect } = await seedPaidPurchase({
      date: "2026-09-01",
      statedTotal: null,
      vendorCosts: [8100n],
    });
    const { copy: copyDirect } = await seedShopCopy({
      date: "2026-09-01",
      statedTotal: 8100n,
    });
    await appendDecisionFixtures(ctx.db, ctx.actor, [
      {
        subject: `purchase:${paidDirect.id}`,
        channel: "identity",
        field: `purchase:${copyDirect.id}`,
        kind: "distinct",
      },
    ]);

    // 2. Transaction-holder distinct: financialTransaction(holding paid) distinct from purchase:copy.
    const { purchase: paidTxDistinct, transactionId: txId } =
      await seedPaidPurchase({
        date: "2026-09-08",
        statedTotal: null,
        vendorCosts: [8200n],
      });
    const { copy: copyTxDistinct } = await seedShopCopy({
      date: "2026-09-08",
      statedTotal: 8200n,
    });
    await appendDecisionFixtures(ctx.db, ctx.actor, [
      {
        subject: `financialTransaction:${txId!}`,
        channel: "identity",
        field: `purchase:${copyTxDistinct.id}`,
        kind: "distinct",
      },
    ]);
    expect(paidTxDistinct.id).toBeTruthy();

    // 3. Redirected distinct: an absorbed Purchase was distinct from copy and merged into paidRedirect.
    const { purchase: paidRedirect } = await seedPaidPurchase({
      date: "2026-09-15",
      statedTotal: null,
      vendorCosts: [8300n],
    });
    const { purchase: absorbed } = await seedPaidPurchase({
      date: "2026-09-15",
      statedTotal: 8300n,
      settled: false,
    });
    const { copy: copyRedirect } = await seedShopCopy({
      date: "2026-09-15",
      statedTotal: 8300n,
    });
    await appendDecisionFixtures(ctx.db, ctx.actor, [
      {
        subject: `purchase:${absorbed.id}`,
        channel: "identity",
        field: `purchase:${copyRedirect.id}`,
        kind: "distinct",
      },
    ]);
    await getDb(ctx.db)
      .update(purchase)
      .set({ deletedAt: new Date() })
      .where(eq(purchase.id, absorbed.id));
    await getDb(ctx.db)
      .update(entityIdentity)
      .set({ mergedIntoId: paidRedirect.id, deletedAt: new Date() })
      .where(eq(entityIdentity.id, absorbed.id));

    const twins = await findShopOrderTwins(ctx.db, [
      copyDirect.id,
      copyTxDistinct.id,
      copyRedirect.id,
    ]);
    expect(twins.size).toBe(0);
  });

  it("stays set-based with constant SQL statements across a batch of copies", async () => {
    const pairs: Array<{ copyId: PurchaseId; paidId: PurchaseId }> = [];
    for (let i = 1; i <= 4; i++) {
      const { purchase: paid } = await seedPaidPurchase({
        date: `2026-09-0${i}`,
        statedTotal: null,
        vendorCosts: [BigInt(9000 + i * 100)],
      });
      const { copy } = await seedShopCopy({
        date: `2026-09-0${i}`,
        statedTotal: BigInt(9000 + i * 100),
      });
      pairs.push({ copyId: copy.id, paidId: paid.id });
    }

    const twins = await expectStatementBudget(
      () =>
        findShopOrderTwins(
          ctx.db,
          pairs.map((p) => p.copyId),
        ),
      { statements: 12, parameters: 20 },
    );
    for (const { copyId, paidId } of pairs) {
      expect(twins.get(copyId)).toBe(paidId);
    }
  });
});
