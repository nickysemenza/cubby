import {
  parseEntityId,
  parseShortcodeFor,
  type LedgerPartyId,
  type PurchaseId,
  type ShipmentId,
  type ShopOrderId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import { asc, eq, sql } from "drizzle-orm";
import { appendDecisionFixtures } from "tooling/test/decision-fixtures";
import { expectStatementBudget } from "tooling/test/statement-budget";
import { withTestDb } from "tooling/test/test-setup";
import { beforeEach, expect, it } from "vite-plus/test";

import { publishEmailLinkDecision } from "~/domains/email/server/repo/email-link-write";
import { syntheticRetainedMail } from "~/domains/purchase-import/server/service/gmail/retained-mail.fixtures";
import {
  findPurchaseForShopOrderViaShipment,
  readShopOrderBridgeCandidates,
} from "~/domains/purchase-money/server/repo/fulfillment-graph";
import { retainOrderAliases } from "~/domains/purchase-money/server/repo/order-aliases";
import { updateShipmentRowWithIdentity } from "~/domains/shipment/server/repo/shipment-identity-writer";
import { shopOrderOperatorReport } from "~/domains/shop/server/repo/report-shop-order-operator";
import { findPurchaseForShopOrderViaEmails } from "~/domains/shop/server/repo/shop-order-emails";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { recordScopeKey } from "~/server/ai/fields/repo/provenance-keys";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import {
  email,
  emailTrackingRef,
  entityExternalId,
  expense,
  orderMailEvent,
  purchase,
  shipment,
  shipmentObservation,
  shipmentObservationCapture,
  shipmentSourceCapture,
  shipmentSourcePackage,
  shopOrder,
} from "~/server/db/schema";
import { ensureExternalSources } from "~/server/generic/entity-links/repo/entity-external-ids";

import {
  legacyMailPurchase,
  relinkUnlinkedShopOrder,
  relinkUnlinkedShopOrdersPage,
} from "./order-relink";

const ctx = withTestDb();
const at = new Date("2026-09-01T12:00:00Z");
const TRACKING = "1Z999AA10123456784";

let next = 0;
let owner: LedgerPartyId;
let other: LedgerPartyId;
let seller: VendorId;
let storefront: VendorId;

beforeEach(async () => {
  next = 0;
  owner = (
    await insert(ctx.db, "ledgerParty", {
      name: "Synthetic owner",
      kind: "member",
      userId: ctx.actor.userId,
    })
  ).id;
  other = (
    await insert(ctx.db, "ledgerParty", {
      name: "Synthetic other member",
      kind: "member",
    })
  ).id;
  seller = (await insert(ctx.db, "vendor", { name: "Synthetic seller" })).id;
  storefront = (
    await insert(ctx.db, "vendor", { name: "Synthetic storefront" })
  ).id;
});

/** IDs ascend in creation order, so page order is the order of these calls. */
async function addOrder(
  values: { party?: LedgerPartyId; vendorId?: VendorId | null } = {},
) {
  next += 1;
  return insert(ctx.db, "shopOrder", {
    id: parseEntityId(
      "shopOrder",
      `5e000000-0000-4000-8000-${String(next).padStart(12, "0")}`,
    ),
    ledgerPartyId: values.party ?? owner,
    vendorId: values.vendorId === undefined ? seller : values.vendorId,
    shopOrderId: `synthetic-order-${next}`,
    source: "shipment",
    displayName: "Synthetic item",
    rawPayload: {},
  });
}
type Order = Awaited<ReturnType<typeof addOrder>>;

const addPurchase = async (party: LedgerPartyId | null = owner) => {
  next += 1;
  return (
    await insert(ctx.db, "purchase", {
      vendorId: seller,
      orderId: `SYN-${next}`,
      purchaserOverrideId: party,
    })
  ).id;
};

async function addParcel(purchaseId: PurchaseId | null) {
  const parcel = await insert(ctx.db, "shipment", {
    name: "Synthetic parcel",
    purpose: "incoming",
    purchaseId,
  });
  return parcel.id;
}

/** Record one Shop order's capture, and its own observation of the parcel. */
async function attach(
  order: Order,
  shipmentId: ShipmentId,
  {
    observedBy,
    day = "2026-09-01",
  }: { observedBy?: string; day?: string } = {},
) {
  const q = getDb(ctx.db);
  next += 1;
  const sourceKey = `shop_order:synthetic-${next}`;
  const [capture] = await q
    .insert(shipmentSourceCapture)
    .values({
      sourceKey,
      checksum: "e".repeat(64),
      shopOrderId: order.id,
      actorUserId: ctx.actor.userId,
      source: {
        kind: "shop_order",
        shopOrderId: parseShortcodeFor("shopOrder", order.shortcode),
        capturedAt: at.toISOString(),
        trackingNumber: TRACKING,
        carrierName: null,
        content: "{}",
      },
    })
    .returning();
  if (observedBy) {
    await q.insert(shipmentObservationCapture).values({
      observationId: observedBy,
      captureId: capture!.id,
      firstSeenAt: at,
      lastSeenAt: at,
    });
    return observedBy;
  }
  const [pkg] = await q
    .insert(shipmentSourcePackage)
    .values({ sourceKey, packageKey: "pkg-1", shipmentId })
    .returning();
  const [observation] = await q
    .insert(shipmentObservation)
    .values({
      shipmentId,
      sourceCaptureId: capture!.id,
      sourceKey,
      sourcePackageId: pkg!.id,
      occurrenceKey: `occ-${next}`,
      fingerprint: `fp-${next}`,
      event: {
        sourceEventKey: null,
        kind: "in_transit",
        time: { kind: "date", value: day },
        timeBasis: "stated_event",
        rawStatus: "In transit",
        location: null,
        carrierId: null,
        carrierName: null,
        trackingNumber: null,
      },
      firstSeenAt: at,
      lastSeenAt: at,
    })
    .returning();
  return observation!.id;
}

/** An Email of `owner` that is linked to the Purchase and prints the number. */
async function confirmByEmail(purchaseId: PurchaseId, trackingNumber: string) {
  const q = getDb(ctx.db);
  const checksum = "d".repeat(64);
  const original = await syntheticRetainedMail(ctx.db, {
    ledgerPartyId: owner,
    vendorId: seller,
    mailboxId: "synthetic-mailbox",
    messageId: "synthetic-message",
    threadId: "synthetic-thread",
    sender: "orders@example.test",
    subject: "Synthetic parcel",
    receivedAt: at,
    rawChecksum: checksum,
    content: { bodyText: "Synthetic parcel", bodyHtml: null, snippet: null },
  });
  const [event] = await q
    .insert(orderMailEvent)
    .values({
      orderMailId: original.id,
      event: "shipped",
      orderId: "SYN-MAIL",
      sourceKey: "synthetic-event",
    })
    .returning();
  const [mail] = await q
    .update(email)
    .set({ trackingKeys: [{ number: trackingNumber, carrier: null }] })
    .where(eq(email.orderMailId, original.id))
    .returning();
  await q.insert(emailTrackingRef).values({
    emailId: mail!.id,
    normalizedNumber: trackingNumber,
    carrier: null,
  });
  await publishEmailLinkDecision(
    ctx.db,
    {
      eventId: event!.id,
      purchaseId,
      decision: "linked",
      evidenceChecksum: checksum,
      decidedByUserId: ctx.actor.userId,
      proposedBy: "agent",
      emailId: mail!.id,
    },
    "automatic",
  );
}

it("holds an email match when its token belongs to another member's Purchase", async () => {
  const tokenOwner = await addPurchase(other);
  const emailMatch = await addPurchase(owner);
  await retainOrderAliases(ctx.db, tokenOwner, [
    {
      source: "shopify",
      kind: "order_status_token",
      value: "other-member-token",
    },
  ]);
  await confirmByEmail(emailMatch, TRACKING);
  const rawPayload = {
    fulfillment: { events: [{ tracking_number: TRACKING }] },
  };
  const order = await addOrder();
  await getDb(ctx.db)
    .update(shopOrder)
    .set({
      source: "email",
      orderStatusToken: "other-member-token",
      rawPayload,
    })
    .where(eq(shopOrder.id, order.id));
  expect(
    await findPurchaseForShopOrderViaEmails(ctx.db, {
      ledgerPartyId: owner,
      vendorId: seller,
      source: "email",
      displayName: order.displayName,
      sellerName: null,
      sellerDomain: null,
      placedAt: null,
      rawPayload,
    }),
  ).toBe(emailMatch);
  expect(await relinkUnlinkedShopOrder(ctx.db, order.id)).toBeNull();
  const [saved] = await getDb(ctx.db)
    .select()
    .from(shopOrder)
    .where(eq(shopOrder.id, order.id));
  expect(saved?.linkedPurchaseId).toBeNull();
});

const links = async () =>
  new Map(
    (
      await getDb(ctx.db)
        .select({ id: shopOrder.id, linked: shopOrder.linkedPurchaseId })
        .from(shopOrder)
        .orderBy(asc(shopOrder.id))
    ).map((row) => [row.id, row.linked]),
  );

it("shows a shipment on a Shop order that reobserved an existing parcel", async () => {
  const original = await addOrder();
  const repeated = await addOrder();
  const parcel = await addParcel(await addPurchase());
  const observation = await attach(original, parcel);
  await attach(repeated, parcel, { observedBy: observation });
  await updateShipmentRowWithIdentity(ctx.db, parcel, {
    trackingNumber: TRACKING,
  });
  await getDb(ctx.db)
    .update(shopOrder)
    .set({
      rawPayload: {
        fulfillment: {
          events: [
            {
              tracking_number: TRACKING,
              line_items: [
                { id: "synthetic-line", title: "Synthetic item", quantity: 1 },
              ],
            },
          ],
        },
      },
    })
    .where(eq(shopOrder.id, repeated.id));

  const report = await shopOrderOperatorReport(ctx.db, repeated.shortcode);
  const rows = report.blocks.flatMap((block) =>
    block.kind === "records" && block.key === "operator:parcels"
      ? block.rows
      : [],
  );
  expect(rows).toEqual([
    expect.objectContaining({
      entity: "shipment",
      id: expect.any(String),
      title: TRACKING,
    }),
  ]);
});

/** A deadline that expires after `checks` reads, whatever the clock says. */
function deadlineAfter(checks: number) {
  let reads = 0;
  const deadline = new Date();
  deadline.getTime = () => (reads++ < checks ? Infinity : 0);
  return { deadline };
}

it("keeps each order's own evidence, owner and ambiguity in a mixed page", async () => {
  const expected: Array<[string, ShopOrderId, PurchaseId | null]> = [];
  const expectLink = (name: string, order: Order, to: PurchaseId | null) =>
    expected.push([name, order.id, to]);

  // Both members' orders observed one parcel whose Purchase has one owner.
  const shared = await addPurchase();
  const sharedParcel = await addParcel(shared);
  const mine = await addOrder();
  const observation = await attach(mine, sharedParcel);
  expectLink("own Purchase", mine, shared);
  const theirs = await addOrder({ party: other });
  await attach(theirs, sharedParcel, { observedBy: observation });
  expectLink("another member's Purchase", theirs, null);
  const reobserved = await addOrder({ vendorId: null });
  await attach(reobserved, sharedParcel, { observedBy: observation });
  expectLink("repeat observation, unknown seller", reobserved, shared);

  const unowned = await addPurchase(null);
  const unownedOrder = await addOrder({ party: other });
  await attach(unownedOrder, await addParcel(unowned));
  expectLink("unowned Purchase", unownedOrder, unowned);

  const ambiguous = await addOrder();
  await attach(ambiguous, await addParcel(await addPurchase()));
  await attach(ambiguous, await addParcel(await addPurchase()));
  expectLink("two Purchases", ambiguous, null);

  const split = await addPurchase();
  const splitOrder = await addOrder();
  await attach(splitOrder, await addParcel(split));
  await attach(splitOrder, await addParcel(split));
  expectLink("two parcels of one Purchase", splitOrder, split);

  // Parcels that reuse one number stay attached to their own orders. The
  // owner's Email confirms only the Purchase it names, and only for its owner.
  const confirmed = await addPurchase(null);
  const unconfirmed = await addPurchase(null);
  const confirmedParcel = await addParcel(confirmed);
  const unconfirmedParcel = await addParcel(unconfirmed);
  await confirmByEmail(confirmed, TRACKING);
  const viaEmail = await addOrder({ vendorId: storefront });
  await attach(viaEmail, confirmedParcel);
  expectLink("other seller, Email confirms", viaEmail, confirmed);
  const wrongMember = await addOrder({ party: other, vendorId: storefront });
  await attach(wrongMember, confirmedParcel);
  expectLink("other seller, another member's Email", wrongMember, null);
  const reused = await addOrder({ vendorId: storefront });
  await attach(reused, unconfirmedParcel, { day: "2026-03-01" });
  expectLink("other seller, reused number", reused, null);
  const sameSeller = await addOrder();
  await attach(sameSeller, unconfirmedParcel, { day: "2026-03-01" });
  expectLink("same seller, reused number", sameSeller, unconfirmed);
  for (const parcel of [confirmedParcel, unconfirmedParcel])
    await updateShipmentRowWithIdentity(ctx.db, parcel, {
      trackingNumber: TRACKING,
    });

  const q = getDb(ctx.db);
  const gone = await addPurchase();
  const goneOrder = await addOrder();
  await attach(goneOrder, await addParcel(gone));
  await q.update(purchase).set({ deletedAt: at }).where(eq(purchase.id, gone));
  expectLink("deleted Purchase", goneOrder, null);
  const lostParcel = await addParcel(await addPurchase());
  const lostOrder = await addOrder();
  await attach(lostOrder, lostParcel);
  await q
    .update(shipment)
    .set({ deletedAt: at })
    .where(eq(shipment.id, lostParcel));
  expectLink("deleted parcel", lostOrder, null);
  expectLink("no evidence", await addOrder(), null);

  expect(await relinkUnlinkedShopOrdersPage(ctx.db, null)).toBeNull();
  const linked = await links();
  expect(expected.map(([name, id]) => [name, linked.get(id)])).toEqual(
    expected.map(([name, , to]) => [name, to]),
  );
});

it("finishes every order when each page starts past its deadline", async () => {
  const orders: Order[] = [];
  for (let i = 0; i < 3; i++) {
    const order = await addOrder();
    await attach(order, await addParcel(await addPurchase()));
    orders.push(order);
  }
  const [first, second] = orders;

  const cursors: Array<ShopOrderId | null> = [];
  let after: ShopOrderId | null = null;
  do {
    after = await relinkUnlinkedShopOrdersPage(ctx.db, after, {
      deadline: new Date(0),
    });
    cursors.push(after);
  } while (after && cursors.length < 10);

  // A null cursor means done, so it may only follow the last order.
  expect(cursors).toEqual([first!.id, second!.id, null]);
  expect([...(await links()).values()].every(Boolean)).toBe(true);
});

it("resumes after the last order a page finished before its deadline", async () => {
  const orders = [];
  for (let i = 0; i < 4; i++) orders.push(await addOrder());

  expect(
    await relinkUnlinkedShopOrdersPage(ctx.db, null, deadlineAfter(1)),
  ).toBe(orders[1]!.id);
  expect(
    await relinkUnlinkedShopOrdersPage(ctx.db, orders[1]!.id, deadlineAfter(9)),
  ).toBeNull();
});

it("binds batch candidates to the requested party even for the same order id", async () => {
  const order = await addOrder();
  const target = await addPurchase();
  await attach(order, await addParcel(target));
  const otherParty = { ...order, ledgerPartyId: other };
  const batch = await readShopOrderBridgeCandidates(ctx.db, [
    order,
    otherParty,
  ]);

  expect(await findPurchaseForShopOrderViaShipment(ctx.db, order, batch)).toBe(
    target,
  );
  expect(
    await findPurchaseForShopOrderViaShipment(ctx.db, otherParty, batch),
  ).toBeNull();
});

it.each([
  { timing: "with time to refresh", expires: false },
  { timing: "at the deadline", expires: true },
])(
  "checks current evidence before linking and picks up late evidence $timing",
  async ({ expires }) => {
    const q = getDb(ctx.db);
    const lead = await addOrder();
    const leadPurchase = await addPurchase();
    await attach(lead, await addParcel(leadPurchase));
    const deleted = await addOrder();
    const deletedPurchase = await addPurchase();
    await attach(deleted, await addParcel(deletedPurchase));
    const late = await addOrder();
    const previousPurchase = await addPurchase();
    await q
      .update(shopOrder)
      .set({ linkedPurchaseId: previousPurchase })
      .where(eq(shopOrder.id, late.id));
    await q
      .update(purchase)
      .set({ deletedAt: at })
      .where(eq(purchase.id, previousPurchase));
    const latePurchase = await addPurchase();
    const lateParcel = await addParcel(null);
    await attach(late, lateParcel);
    const ambiguous = await addOrder();
    const remainingPurchase = await addPurchase();
    const withdrawnPurchase = await addPurchase();
    await attach(ambiguous, await addParcel(remainingPurchase));
    await attach(ambiguous, await addParcel(withdrawnPurchase));

    // Change the later orders' evidence while the page links its first order.
    await q.execute(
      sql.raw(`CREATE FUNCTION change_synthetic_evidence() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN
        UPDATE "Purchase" SET "deletedAt" = now() WHERE id IN ('${deletedPurchase}', '${withdrawnPurchase}');
        UPDATE "Shipment" SET "purchaseId" = '${latePurchase}' WHERE id = '${lateParcel}';
        RETURN NEW;
      END $$`),
    );
    let after: ShopOrderId | null;
    try {
      await q.execute(
        sql.raw(`CREATE TRIGGER change_synthetic_evidence
        AFTER UPDATE OF "linkedPurchaseId" ON "ShopOrder" FOR EACH ROW
        WHEN (NEW.id = '${lead.id}')
        EXECUTE FUNCTION change_synthetic_evidence()`),
      );
      after = await relinkUnlinkedShopOrdersPage(
        ctx.db,
        null,
        expires ? deadlineAfter(3) : undefined,
      );
    } finally {
      await q.execute(
        sql.raw(`DROP FUNCTION change_synthetic_evidence() CASCADE`),
      );
    }
    const firstPass = await links();
    expect(firstPass.get(lead.id)).toBe(leadPurchase);
    expect(firstPass.get(deleted.id)).toBeNull();
    expect(after).toBe(expires ? deleted.id : null);
    expect(firstPass.get(late.id)).toBe(
      expires ? previousPurchase : latePurchase,
    );
    expect(firstPass.get(ambiguous.id)).toBe(
      expires ? null : remainingPurchase,
    );

    expect(await relinkUnlinkedShopOrdersPage(ctx.db, after)).toBeNull();
    const secondPass = await links();
    expect(secondPass.get(deleted.id)).toBeNull();
    expect(secondPass.get(late.id)).toBe(latePurchase);
    expect(secondPass.get(ambiguous.id)).toBe(remainingPurchase);
  },
);

it.each([
  {
    evidence: "ambiguity",
    vendorMismatch: false,
    statements: 3,
    parameters: 3,
  },
  {
    evidence: "a vendor mismatch",
    vendorMismatch: true,
    statements: 4,
    parameters: 14,
  },
])(
  "bounds shipment reads for a full page with $evidence",
  async ({ vendorMismatch, statements, parameters }) => {
    const before = await addOrder();
    const orders: Order[] = [];
    for (let i = 0; i < 25; i++) {
      orders.push(
        await addOrder({
          vendorId: vendorMismatch && i === 1 ? storefront : seller,
        }),
      );
    }
    await attach(orders[0]!, await addParcel(await addPurchase()));
    await attach(orders[0]!, await addParcel(await addPurchase()));
    if (vendorMismatch) {
      // One Email capture query with no tracking number. The refresh skips it.
      await attach(orders[1]!, await addParcel(await addPurchase()));
    }

    expect(
      await expectStatementBudget(
        () => relinkUnlinkedShopOrdersPage(ctx.db, before.id),
        { statements, parameters },
      ),
    ).toBe(orders.at(-1)!.id);
  },
);

it("holds split order aliases and continues relinking subsequent orders", async () => {
  const first = await addPurchase();
  const second = await addPurchase();
  const disputed = await addOrder();
  const good = await addOrder();
  const goodPurchase = await addPurchase();
  const q = getDb(ctx.db);
  await q
    .update(shopOrder)
    .set({
      source: "shopify",
      shopifyOrderId: "split-platform",
      orderStatusToken: "split-token",
    })
    .where(eq(shopOrder.id, disputed.id));
  await ensureExternalSources(ctx.db, ["shopify"]);
  await retainOrderAliases(ctx.db, first, [
    { source: "shopify", kind: "platform_order_id", value: "split-platform" },
  ]);
  await retainOrderAliases(ctx.db, second, [
    { source: "shopify", kind: "order_status_token", value: "split-token" },
  ]);
  await attach(good, await addParcel(goodPurchase));

  expect(await relinkUnlinkedShopOrdersPage(ctx.db, null)).toBeNull();
  const rows = await q
    .select({ id: shopOrder.id, linkedPurchaseId: shopOrder.linkedPurchaseId })
    .from(shopOrder);
  expect(rows).toEqual(
    expect.arrayContaining([
      { id: disputed.id, linkedPurchaseId: null },
      { id: good.id, linkedPurchaseId: goodPurchase },
    ]),
  );
});

it.each(["owner", "vendor", "matching"] as const)(
  "checks live native alias targets with %s evidence",
  async (scenario) => {
    const target = await addPurchase(scenario === "owner" ? other : owner);
    const order = await addOrder();
    const q = getDb(ctx.db);
    await q
      .update(shopOrder)
      .set({
        source: "shopify",
        shopifyOrderId: "synthetic-platform-id",
      })
      .where(eq(shopOrder.id, order.id));
    if (scenario === "vendor")
      await q
        .update(purchase)
        .set({ vendorId: storefront })
        .where(eq(purchase.id, target));
    await ensureExternalSources(ctx.db, ["shopify"]);
    await q.insert(entityExternalId).values({
      entityKind: "purchase",
      entityId: target,
      source: "shopify",
      kind: "platform_order_id",
      externalId: "synthetic-platform-id",
    });
    const expected = scenario === "matching" ? target : null;
    expect(await relinkUnlinkedShopOrder(ctx.db, order.id)).toBe(expected);
    const [stored] = await q
      .select()
      .from(shopOrder)
      .where(eq(shopOrder.id, order.id));
    expect(stored?.linkedPurchaseId).toBe(expected);
  },
);

it("does not substitute a different printed order on date and total alone", async () => {
  const target = await addPurchase();
  const order = await addOrder();
  const q = getDb(ctx.db);
  await q
    .update(purchase)
    .set({ date: "2026-09-01", statedTotal: 1200n })
    .where(eq(purchase.id, target));
  await q
    .update(shopOrder)
    .set({
      source: "shopify",
      rawPayload: { order_number: "SYN-1234" },
      total: 1200n,
      placedAt: at,
      currency: "USD",
    })
    .where(eq(shopOrder.id, order.id));
  expect(await relinkUnlinkedShopOrder(ctx.db, order.id)).toBeNull();
  const exact = await addPurchase();
  const duplicate = await addPurchase();
  await withTransactionDatabase(ctx.db, async (tx) => {
    await appendDecisionFixtures(tx, ctx.actor, [
      {
        channel: "identity",
        kind: "distinct",
        subject: recordScopeKey("purchase", exact),
        field: recordScopeKey("purchase", duplicate),
      },
    ]);
    for (const id of [exact, duplicate]) {
      await getDb(tx)
        .update(purchase)
        .set({ orderId: "SYN-1234", date: "2026-08-15" })
        .where(eq(purchase.id, id));
    }
  });
  expect(await relinkUnlinkedShopOrder(ctx.db, order.id)).toBeNull();
  await q
    .update(purchase)
    .set({ deletedAt: at })
    .where(eq(purchase.id, duplicate));
  expect(await relinkUnlinkedShopOrder(ctx.db, order.id)).toBe(exact);
});

it("counts numbered Purchases by effective total in legacyMailPurchase and adopts only a unique statedTotal match (A5)", async () => {
  const q = getDb(ctx.db);
  const row = {
    placedAt: at,
    total: 1_500n,
    currency: "USD",
    rawPayload: {},
  };

  // 1. Single numbered Purchase with statedTotal === null and vendor lines summing to 1500 -> returns null.
  const nullStated = await addPurchase(owner);
  await q
    .update(purchase)
    .set({ date: "2026-09-01", statedTotal: null })
    .where(eq(purchase.id, nullStated));
  await insert(ctx.db, "expense", {
    name: "Synthetic discounted item",
    purchaseId: nullStated,
    cost: 1_500n,
    date: "2026-09-01",
    lineKind: "principal",
    lineBasis: "item_line",
    economicRole: "vendor",
    costType: "materials",
    trade: "other",
  });
  expect(await legacyMailPurchase(ctx.db, row, seller, owner)).toBeNull();

  // 2. Adding a second numbered Purchase with statedTotal === 1500 still returns null because nullStated is an effective-total rival.
  const withStated = await addPurchase(owner);
  await q
    .update(purchase)
    .set({ date: "2026-09-01", statedTotal: 1_500n })
    .where(eq(purchase.id, withStated));
  expect(await legacyMailPurchase(ctx.db, row, seller, owner)).toBeNull();

  // 3. Soft-deleting nullStated leaves only withStated -> adopts withStated.
  await q
    .update(purchase)
    .set({ deletedAt: at })
    .where(eq(purchase.id, nullStated));
  const adopted = await legacyMailPurchase(ctx.db, row, seller, owner);
  expect(adopted?.id).toBe(withStated);

  // 4. A reimbursement-only line does not count as an effective-total rival.
  const reimbursementOnly = await addPurchase(owner);
  await q
    .update(purchase)
    .set({ date: "2026-09-01", statedTotal: null })
    .where(eq(purchase.id, reimbursementOnly));
  await insert(ctx.db, "expense", {
    name: "Synthetic reimbursement",
    purchaseId: reimbursementOnly,
    cost: 1_500n,
    date: "2026-09-01",
    lineKind: "principal",
    lineBasis: "item_line",
    economicRole: "reimbursement",
    costType: "materials",
    trade: "other",
  });
  expect((await legacyMailPurchase(ctx.db, row, seller, owner))?.id).toBe(
    withStated,
  );
  expect(expense).toBeDefined();
});
