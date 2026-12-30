import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { testUserId } from "@cubby/schemas/testing";
import { fromPartial } from "@total-typescript/shoehorn";
import { asc, eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, expect, it } from "vite-plus/test";

import {
  memberImportWorld,
  retainedMailFixture,
} from "~/domains/purchase-import/server/operations/order-import.fixtures";
import { readEmailMailKeys } from "~/domains/purchase-import/server/repo/mail-rule-evidence";
import { deletePurchases } from "~/domains/purchase/server/repo/purchase";
import { recordShipmentEvidence } from "~/domains/shipment/server/repo/evidence";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { setCfEnv, withCfEnv } from "~/server/cf-env";
import { entityIdentity } from "~/server/db/entity-identity-schema";
import { getDb } from "~/server/db/helpers/core";
import {
  auditLog,
  user,
  expense,
  purchase,
  shipment,
  shopOrder,
  shipmentObservation,
  shipmentSourceCapture,
  shipmentSourcePackage,
  run,
} from "~/server/db/schema";
import type { DirectPageClaim } from "~/server/workflows/background-tasks/direct-page";
import { discoverPurchases } from "~/server/workflows/catch-up";

import { mapShopOrder } from "../policy/order";
import { shopOrderFixture } from "../policy/order.fixtures";
import { shopShipmentCaptures } from "../policy/shipments";
import { countLinkedShopPurchases, intakeShopOrder } from "./order-intake";
import { runDirectShopDiscovery, startShopSync } from "./sync";

const ctx = withTestDb();
afterEach(() => setCfEnv(undefined));

const syntheticEvent = {
  type: "in_transit",
  tracking_number: "SYNTHETIC-TRACK-42",
  carrier: "Synthetic Parcel",
  occurred_at: "2026-09-03T10:00:00Z",
  description: "Scan /details?key=synthetic-secret",
};

it("refuses foreign Shop orders, other Run purposes and inactive Shop Runs", async () => {
  const { party } = await memberImportWorld(ctx.db, ctx.actor);
  const foreign = await insertFieldsFixture(ctx.db, "ledgerParty", {
    name: "Synthetic other",
    kind: "member",
  });
  const id = await startShopSync(ctx.db, ctx.actor, party.id, "incremental");
  const submit = async (owner: typeof party.id) =>
    intakeShopOrder(
      ctx.db,
      ctx.actor,
      owner,
      id,
      await mapShopOrder({ id: "synthetic-package", ...syntheticEvent }, true),
    );
  await expect(submit(foreign.id)).rejects.toThrow(/does not own/);
  const q = getDb(ctx.db);
  await q.update(run).set({ purpose: "mail_discovery" }).where(eq(run.id, id));
  await expect(submit(party.id)).rejects.toThrow(/does not own/);
  await q
    .update(run)
    .set({ purpose: "shop_sync", status: "completed" })
    .where(eq(run.id, id));
  await expect(submit(party.id)).rejects.toThrow(/no longer running/);
  expect(await q.select().from(shipmentSourceCapture)).toEqual([]);
  expect(await q.select().from(shopOrder)).toEqual([]);
});

it.each([false, true])(
  "refreshes a Shop email lead without returning a deleted purchase to the sync (priced upgrade %s)",
  async (upgrade) => {
    const { party, vendor: seller } = await memberImportWorld(
      ctx.db,
      ctx.actor,
    );
    const runId = await startShopSync(
      ctx.db,
      ctx.actor,
      party.id,
      "incremental",
    );
    const raw = {
      ...shopOrderFixture(),
      id: "synthetic-email",
      source: "email",
      shopify_order_id: null,
      totals: [],
      permalink_url: null,
    };
    const ingest = async () =>
      intakeShopOrder(
        ctx.db,
        ctx.actor,
        party.id,
        runId,
        await mapShopOrder(raw),
      );
    await ingest();
    const old = await insertFieldsFixture(ctx.db, "purchase", {
      date: "2026-09-03",
      vendorId: seller.id,
      purchaserOverrideId: party.id,
    });
    const q = getDb(ctx.db);
    await q
      .update(shopOrder)
      .set({ linkedPurchaseId: old.id })
      .where(eq(shopOrder.shopOrderId, raw.id));
    const linkedCount = () =>
      countLinkedShopPurchases(ctx.db, party.id, [raw.id, raw.id]);
    expect(await linkedCount()).toBe(1);
    expect(
      await countLinkedShopPurchases(ctx.db, party.id, ["another-window"]),
    ).toBe(0);
    await deletePurchases(
      ctx.db,
      [parseShortcodeFor("purchase", old.shortcode)],
      ctx.actor,
    );
    expect(await linkedCount()).toBe(0);
    const next = await mapShopOrder(
      upgrade ? { ...shopOrderFixture(), id: raw.id } : raw,
    );
    expect(Boolean(next.row.financialChecksum)).toBe(upgrade);
    expect(
      await intakeShopOrder(ctx.db, ctx.actor, party.id, runId, next),
    ).toMatchObject({ purchaseId: null, refusal: null });
    expect(await q.select().from(shopOrder)).toMatchObject([
      {
        source: next.row.source,
        linkedPurchaseId: old.id,
        financialChecksum: null,
      },
    ]);
    await q.update(run).set({ status: "completed" }).where(eq(run.id, runId));
    await expect(ingest()).rejects.toThrow(/no longer running/);
    await q
      .update(entityIdentity)
      .set({ deletedAt: null })
      .where(eq(entityIdentity.id, old.id));
    await q
      .update(purchase)
      .set({ deletedAt: null })
      .where(eq(purchase.id, old.id));
    const nextRun = await startShopSync(
      ctx.db,
      ctx.actor,
      party.id,
      "incremental",
    );
    const restored = await intakeShopOrder(
      ctx.db,
      ctx.actor,
      party.id,
      nextRun,
      next,
    );
    expect(restored.purchaseId).toBe(old.id);
    const lines = await q
      .select({ cost: expense.cost })
      .from(expense)
      .where(eq(expense.purchaseId, old.id));
    expect(lines.reduce((sum, line) => sum + (line.cost ?? 0n), 0n)).toBe(
      next.row.total ?? 0n,
    );
    expect(await q.select().from(purchase)).toHaveLength(1);
  },
);

it("keeps Shop tracking current after its purchase is deleted", async () => {
  const { party, vendor: seller } = await memberImportWorld(ctx.db, ctx.actor);
  const runId = await startShopSync(ctx.db, ctx.actor, party.id, "incremental");
  const old = await insertFieldsFixture(ctx.db, "purchase", {
    vendorId: seller.id,
    date: "2026-09-03",
    purchaserOverrideId: party.id,
  });
  const q = getDb(ctx.db);
  const ingest = async (event: typeof syntheticEvent) =>
    intakeShopOrder(
      ctx.db,
      ctx.actor,
      party.id,
      runId,
      await mapShopOrder(
        { id: "detached", fulfillment: { events: [event] } },
        true,
      ),
    );
  await ingest(syntheticEvent);
  const [parcel] = await q.select().from(shipment);
  await q
    .update(shopOrder)
    .set({ linkedPurchaseId: old.id })
    .where(eq(shopOrder.shopOrderId, "detached"));
  await q
    .update(shipment)
    .set({ purchaseId: old.id })
    .where(eq(shipment.id, parcel!.id));
  await deletePurchases(
    ctx.db,
    [parseShortcodeFor("purchase", old.shortcode)],
    ctx.actor,
  );
  expect(
    await ingest({
      ...syntheticEvent,
      type: "delivered",
      occurred_at: "2026-09-04T10:00:00Z",
    }),
  ).toMatchObject({ purchaseId: null, refusal: null });
  expect(await q.select().from(shipment)).toMatchObject([
    { id: parcel!.id, purchaseId: null },
  ]);
  expect(
    await q
      .select()
      .from(shipmentObservation)
      .where(eq(shipmentObservation.shipmentId, parcel!.id)),
  ).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        event: expect.objectContaining({ kind: "delivered" }),
      }),
    ]),
  );
  expect(await q.select().from(shopOrder)).toMatchObject([
    { linkedPurchaseId: old.id },
  ]);
});

it("requires retained Shop evidence even for a running sync owned by the member", async () => {
  const { party } = await memberImportWorld(ctx.db, ctx.actor);
  const id = await startShopSync(ctx.db, ctx.actor, party.id, "incremental");
  const mapped = await mapShopOrder(
    { id: "synthetic-standalone", ...syntheticEvent },
    true,
  );
  await intakeShopOrder(ctx.db, ctx.actor, party.id, id, mapped);
  const q = getDb(ctx.db);
  const [row] = await q.select().from(shopOrder);
  const [packet] = shopShipmentCaptures(
    mapped.row.rawPayload,
    row!.lastSyncedAt,
    parseShortcodeFor("shopOrder", row!.shortcode),
  );
  const input = { ...packet!, purchaseId: null };
  await expect(
    recordShipmentEvidence(ctx.db, input, ctx.actor),
  ).rejects.toThrow(/active Shop sync/);
  const actor = { ...ctx.actor, runId: id };
  expect(await recordShipmentEvidence(ctx.db, input, actor)).toMatchObject({
    repeatedObservations: 1,
  });
  const receipts = await q
    .select()
    .from(auditLog)
    .where(eq(auditLog.runId, id));
  expect(
    receipts.filter((entry) => entry.changes?.observationEvidence),
  ).toMatchObject([
    {
      userId: ctx.actor.userId,
      runId: id,
      entityKind: "shipment",
      changes: {
        observationEvidence: {
          from: null,
          to: [expect.stringMatching(/^[a-f0-9]{64}$/u)],
        },
      },
    },
  ]);
  const injected = {
    ...input,
    source: {
      ...input.source,
      content: "/orders/example?key=synthetic-secret",
    },
  };
  await expect(recordShipmentEvidence(ctx.db, injected, actor)).rejects.toThrow(
    /must match/,
  );
  expect(await q.select().from(shipmentSourceCapture)).toHaveLength(1);
});

async function trackedBeforeCheckout() {
  const buyer = await memberImportWorld(ctx.db, ctx.actor);
  const userId = testUserId("synthetic-observer");
  const db = getDb(ctx.db);
  await db.insert(user).values({
    id: userId,
    name: "Synthetic observer",
    email: "observer@example.test",
    emailVerified: true,
  });
  const observer = { ...ctx.actor, userId };
  const { party } = await memberImportWorld(ctx.db, observer, {
    vendor: { name: "Other merchant", website: "https://other.example" },
  });
  const fulfillment = {
    events: [
      {
        ...syntheticEvent,
        tracking_number: "1Z999AA10123456789",
        carrier: "UPS",
      },
    ],
  };
  const trackingRun = await startShopSync(
    ctx.db,
    observer,
    party.id,
    "incremental",
  );
  await intakeShopOrder(
    ctx.db,
    observer,
    party.id,
    trackingRun,
    await mapShopOrder({ id: "mirror", fulfillment }, true),
  );
  const orderRun = await startShopSync(
    ctx.db,
    ctx.actor,
    buyer.party.id,
    "incremental",
  );
  const order = await mapShopOrder({ ...shopOrderFixture(), fulfillment });
  return {
    party,
    db,
    checkout: () =>
      intakeShopOrder(ctx.db, ctx.actor, buyer.party.id, orderRun, order),
  };
}

it("keeps the native checkout buyer when another member tracked the parcel first", async () => {
  const { db, checkout } = await trackedBeforeCheckout();
  await checkout();
  const orders = await db.select().from(shopOrder);
  const purchaseId = orders.find(
    (row) => row.source === "shopify",
  )?.linkedPurchaseId;
  expect(purchaseId).toEqual(expect.any(String));
  expect(
    orders.find((row) => row.source === "shipment")?.linkedPurchaseId,
  ).toBeNull();
  expect(
    await db.select({ purchaseId: shipment.purchaseId }).from(shipment),
  ).toEqual([{ purchaseId }]);
});

it("does not override a different member's direct merchant email with a checkout", async () => {
  const { party, db, checkout } = await trackedBeforeCheckout();
  await readEmailMailKeys(
    ctx.db,
    await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      messageId: "other-buyer",
      sender: "orders@other.example",
      subject: "Your order has shipped",
      bodyText: "Tracking number: 1Z999AA10123456789",
      checksum: "b".repeat(64),
      receivedAt: new Date("2026-09-03T10:00:00Z"),
    }),
  );
  await expect(checkout()).rejects.toThrow(/different members/);
  expect(
    await db.select({ purchaseId: shipment.purchaseId }).from(shipment),
  ).toEqual([{ purchaseId: null }]);
});

it("leaves later unlinked ShopOrder pages to the daily sweep, also after shipment-only activity", async () => {
  const { party } = await memberImportWorld(ctx.db, ctx.actor);
  const runId = await startShopSync(ctx.db, ctx.actor, party.id, "incremental");
  for (let index = 0; index < 26; index++) {
    await intakeShopOrder(
      ctx.db,
      ctx.actor,
      party.id,
      runId,
      await mapShopOrder(
        {
          ...shopOrderFixture(),
          id: `synthetic-unlinked-${index}`,
          source: "email",
          shopify_order_id: null,
          totals: [],
          permalink_url: null,
        },
        false,
      ),
    );
  }
  const queued: unknown[] = [];
  const env = fromPartial<Env>({
    BACKGROUND_QUEUE: {
      send: async (body: unknown) => {
        queued.push(body);
      },
      sendBatch: async (batch: Iterable<{ body: unknown }>) => {
        for (const item of batch) queued.push(item.body);
      },
    },
  });
  await withCfEnv(env, async () => {
    await runDirectShopDiscovery(ctx.db);
  });
  expect(queued).toEqual([]);

  // A Shipment names the last order. The sweep reaches it though no row changed
  // since the last one: some of what links an order never touches `updatedAt`.
  const db = getDb(ctx.db);
  const orders = await db
    .select({ id: shopOrder.id, shortcode: shopOrder.shortcode })
    .from(shopOrder)
    .orderBy(asc(shopOrder.id));
  const last = orders.at(-1)!;
  const seller = await insertFieldsFixture(ctx.db, "vendor", {
    name: "Synthetic parcel seller",
  });
  await db
    .update(shopOrder)
    .set({ vendorId: seller.id })
    .where(eq(shopOrder.id, last.id));
  const bought = await insertFieldsFixture(ctx.db, "purchase", {
    vendorId: seller.id,
    date: "2026-09-03",
  });
  const parcel = await insertFieldsFixture(ctx.db, "shipment", {
    name: "Synthetic parcel",
    purpose: "incoming",
    purchaseId: bought.id,
  });
  for (const table of ["ShopOrder", "Purchase", "Email", "Shipment"])
    await db.execute(
      sql`UPDATE ${sql.identifier(table)} SET "updatedAt" = now() - interval '30 days'`,
    );
  await db.execute(
    sql`UPDATE "ShipmentSourceCapture" SET "createdAt" = now() - interval '30 days'`,
  );
  const watermarkAt = new Date(Date.now() - 86_400_000).toISOString();
  const sweep = {
    phase: "shop_orders",
    sweepStartedAt: new Date().toISOString(),
    watermarkAt,
  };
  const claim: DirectPageClaim = {
    deadline: new Date(Date.now() + 25_000),
    signal: new AbortController().signal,
    fence: async () => {},
    renew: async () => true,
    fenced: async (work) => work(ctx.db),
  };
  const sourceKey = "shop_order:synthetic-last";
  const [capture] = await db
    .insert(shipmentSourceCapture)
    .values({
      sourceKey,
      checksum: "c".repeat(64),
      shopOrderId: last.id,
      actorUserId: ctx.actor.userId,
      source: {
        kind: "shop_order",
        shopOrderId: parseShortcodeFor("shopOrder", last.shortcode),
        capturedAt: "2026-09-03T10:00:00.000Z",
        trackingNumber: "SYNTHETIC-TRACK-43",
        carrierName: null,
        content: "{}",
      },
    })
    .returning();
  const [pkg] = await db
    .insert(shipmentSourcePackage)
    .values({ sourceKey, packageKey: "pkg-1", shipmentId: parcel.id })
    .returning();
  await db.insert(shipmentObservation).values({
    shipmentId: parcel.id,
    sourceCaptureId: capture!.id,
    sourceKey,
    sourcePackageId: pkg!.id,
    occurrenceKey: "occ-1",
    fingerprint: "fp-synthetic-last",
    event: {
      sourceEventKey: null,
      kind: "in_transit",
      time: { kind: "date", value: "2026-09-03" },
      timeBasis: "stated_event",
      rawStatus: "In transit",
      location: null,
      carrierId: null,
      carrierName: null,
      trackingNumber: "SYNTHETIC-TRACK-43",
    },
    firstSeenAt: new Date("2026-09-03T10:00:00Z"),
    lastSeenAt: new Date("2026-09-03T10:00:00Z"),
  });
  const first = await discoverPurchases(ctx.db, sweep, claim);
  expect(first).toMatchObject({
    done: false,
    cursor: { phase: "shop_orders", after: orders[24]!.id },
  });
  await discoverPurchases(ctx.db, first.cursor, claim);
  const [linked] = await db
    .select({ purchaseId: shopOrder.linkedPurchaseId })
    .from(shopOrder)
    .where(eq(shopOrder.id, last.id));
  expect(linked?.purchaseId).toBe(bought.id);
});
