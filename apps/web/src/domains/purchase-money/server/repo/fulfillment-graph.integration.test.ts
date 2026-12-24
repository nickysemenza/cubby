import { emailProvider } from "@cubby/schemas/email-fields";
import { entitySchema } from "@cubby/schemas/entity";
import { parseShortcodeFor, type ShipmentId } from "@cubby/schemas/identifiers";
import { emailStatus } from "@cubby/schemas/mailbox-research";
import {
  SHIPMENT_IDENTITY_PERIOD_DAYS,
  shipmentTrackingIdentityNumber,
} from "@cubby/schemas/shipment-fields";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { publishEmailLinkDecision } from "~/domains/email/server/repo/email-link-write";
import { readEmailMailKeys } from "~/domains/purchase-import/server/repo/mail-rule-evidence";
import { syntheticRetainedMail } from "~/domains/purchase-import/server/service/gmail/retained-mail.fixtures";
import { isNotificationSenderSql } from "~/domains/shipment/server/policy/carrier-notification";
import { shipmentIdentityWindowSql } from "~/domains/shipment/server/repo/shipment-identity-sql";
import { updateShipmentRowWithIdentity } from "~/domains/shipment/server/repo/shipment-identity-writer";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  email,
  emailTrackingRef,
  orderMailEvent,
  shipment,
  shipmentObservation,
  shipmentSourceCapture,
  shipmentSourcePackage,
} from "~/server/db/schema";

import {
  carrierOnlyEmailTrackingRefBranchSql,
  emailTrackingRefCandidatesSql,
  findPurchaseForShopOrderViaShipment,
  resolveShipmentPurchaseFromSources,
} from "./fulfillment-graph";

const ctx = withTestDb();

const USPS = "9400109206094434000015";
const ROUTED = `42094110${USPS}`;

it.each([
  { shipment: USPS, email: "9400-1092-0609-4434-0000-15", matches: true },
  { shipment: ROUTED, email: ROUTED, matches: true },
  { shipment: ROUTED, email: USPS, matches: true },
  { shipment: USPS, email: `420 94110 ${USPS}`, matches: true },
  { shipment: USPS, email: "9400109206094434000022", matches: false },
])(
  "confirms Shipment $shipment by Email number $email: $matches",
  async (pair) => {
    const q = getDb(ctx.db);
    const receivedAt = new Date();
    const checksum = "e".repeat(64);
    const party = await insert(ctx.db, "ledgerParty", {
      name: "Synthetic parcel owner",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const [seller, storefront] = await Promise.all([
      insert(ctx.db, "vendor", { name: "Synthetic seller" }),
      insert(ctx.db, "vendor", { name: "Synthetic storefront" }),
    ]);
    const purchase = await insert(ctx.db, "purchase", {
      vendorId: seller.id,
      orderId: "SYN-1001",
      purchaserOverrideId: party.id,
    });
    const original = await syntheticRetainedMail(ctx.db, {
      ledgerPartyId: party.id,
      vendorId: seller.id,
      mailboxId: "synthetic-mailbox",
      messageId: "synthetic-parcel-message",
      threadId: "synthetic-parcel-thread",
      sender: "orders@example.test",
      subject: "Synthetic parcel",
      receivedAt,
      rawChecksum: checksum,
      content: { bodyText: "Synthetic parcel", bodyHtml: null, snippet: null },
    });
    const [event] = await q
      .insert(orderMailEvent)
      .values({
        orderMailId: original.id,
        event: "shipped",
        orderId: "SYN-1001",
        sourceKey: "synthetic-parcel-event",
      })
      .returning();
    const [mail] = await q
      .update(email)
      .set({ trackingKeys: [{ number: pair.email, carrier: null }] })
      .where(eq(email.orderMailId, original.id))
      .returning();
    await q.insert(emailTrackingRef).values({
      emailId: mail!.id,
      normalizedNumber: pair.email
        .replaceAll(/[^A-Za-z0-9]/gu, "")
        .toUpperCase(),
      carrier: null,
    });
    await publishEmailLinkDecision(
      ctx.db,
      {
        eventId: event!.id,
        purchaseId: purchase.id,
        decision: "linked",
        evidenceChecksum: checksum,
        decidedByUserId: ctx.actor.userId,
        proposedBy: "agent",
        emailId: mail!.id,
      },
      "automatic",
    );

    // A Shipment known only from one Shop order.
    const order = await insert(ctx.db, "shopOrder", {
      ledgerPartyId: party.id,
      shopOrderId: "synthetic-shop-order",
      source: "email",
      displayName: "Synthetic item",
      rawPayload: {},
    });
    const parcel = await insert(ctx.db, "shipment", {
      name: "Synthetic parcel",
      purpose: "incoming",
    });
    const sourceKey = "shop_order:synthetic-shop-order";
    const [capture] = await q
      .insert(shipmentSourceCapture)
      .values({
        sourceKey,
        checksum,
        shopOrderId: order.id,
        actorUserId: ctx.actor.userId,
        source: {
          kind: "shop_order",
          shopOrderId: parseShortcodeFor("shopOrder", order.shortcode),
          capturedAt: receivedAt.toISOString(),
          trackingNumber: pair.shipment,
          carrierName: null,
          content: "{}",
        },
      })
      .returning();
    const [pkg] = await q
      .insert(shipmentSourcePackage)
      .values({ sourceKey, packageKey: "pkg-1", shipmentId: parcel.id })
      .returning();
    await q.insert(shipmentObservation).values({
      shipmentId: parcel.id,
      sourceCaptureId: capture!.id,
      sourceKey,
      sourcePackageId: pkg!.id,
      occurrenceKey: "occ-1",
      fingerprint: "fp-syn-parcel",
      event: {
        sourceEventKey: null,
        kind: "in_transit",
        time: { kind: "date", value: receivedAt.toISOString().slice(0, 10) },
        timeBasis: "stated_event",
        rawStatus: "In transit",
        location: null,
        carrierId: null,
        carrierName: null,
        trackingNumber: pair.shipment,
      },
      firstSeenAt: receivedAt,
      lastSeenAt: receivedAt,
    });
    await updateShipmentRowWithIdentity(ctx.db, parcel.id, {
      trackingNumber: pair.shipment,
    });

    // The Shipment has no Purchase yet, so its number finds the Email's.
    expect(await resolveShipmentPurchaseFromSources(ctx.db, parcel.id)).toEqual(
      pair.matches ? { purchaseId: purchase.id, orderId: null } : null,
    );

    // The Shop order names another seller, so only the Email can confirm it.
    await q
      .update(shipment)
      .set({ purchaseId: purchase.id })
      .where(eq(shipment.id, parcel.id));
    expect(
      await findPurchaseForShopOrderViaShipment(ctx.db, {
        id: order.id,
        ledgerPartyId: party.id,
        vendorId: storefront.id,
      }),
    ).toBe(pair.matches ? purchase.id : null);
  },
);

describe("resolveCarrierOnlyPurchase EmailTrackingRef + resolvedTracking prefilter parity", () => {
  const UPS_TRACKING = "1Z999AA10123456789";

  async function legacyCandidates(
    shipmentId: ShipmentId,
    trackingNumber: string,
  ): Promise<string[]> {
    const number = shipmentTrackingIdentityNumber(trackingNumber);
    const rows = await getDb(ctx.db).execute<{ id: string }>(sql`
      SELECT "Email".id
      FROM ${shipmentIdentityWindowSql(sql`${shipmentId}::uuid`)} w
      JOIN "Email"
        ON "Email"."receivedAt" >= ((w.last_day - ${SHIPMENT_IDENTITY_PERIOD_DAYS}::int)::timestamp
          AT TIME ZONE 'America/Los_Angeles' AT TIME ZONE 'UTC')
        AND "Email"."receivedAt" < ((w.first_day + ${SHIPMENT_IDENTITY_PERIOD_DAYS + 1}::int)::timestamp
          AT TIME ZONE 'America/Los_Angeles' AT TIME ZONE 'UTC')
      WHERE ${notDeleted("Email")}
        AND "Email"."mailKeysChecksum" = "Email".checksum
        AND "Email"."structuredSignals"->>'carrierFeed' IS NULL
        AND NOT ${isNotificationSenderSql(sql`"Email"`)}
        AND ("Email"."trackingKeys" @> jsonb_build_array(jsonb_build_object('number', ${number}::text))
          OR "Email"."structuredSignals"->'resolvedTracking' @> jsonb_build_array(jsonb_build_object('number', ${number}::text)))
      ORDER BY "Email".id
    `);
    return rows.rows.map((r) => r.id);
  }

  async function prefilteredCandidates(
    shipmentId: ShipmentId,
    trackingNumber: string,
  ): Promise<string[]> {
    const number = shipmentTrackingIdentityNumber(trackingNumber);
    const branch = carrierOnlyEmailTrackingRefBranchSql(number);
    expect(branch).not.toBeNull();
    const rows = await getDb(ctx.db).execute<{ id: string }>(sql`
      WITH shipment_window AS MATERIALIZED (
        SELECT
          first_day,
          last_day,
          ((last_day - ${SHIPMENT_IDENTITY_PERIOD_DAYS}::int)::timestamp
            AT TIME ZONE 'America/Los_Angeles' AT TIME ZONE 'UTC') AS received_from,
          ((first_day + ${SHIPMENT_IDENTITY_PERIOD_DAYS + 1}::int)::timestamp
            AT TIME ZONE 'America/Los_Angeles' AT TIME ZONE 'UTC') AS received_to
        FROM ${shipmentIdentityWindowSql(sql`${shipmentId}::uuid`)} w
      ),
      candidate_ids AS MATERIALIZED (
        ${branch!}
        UNION
        SELECT e.id
        FROM shipment_window w
        JOIN "Email" e
          ON e."receivedAt" >= w.received_from
          AND e."receivedAt" < w.received_to
        WHERE ${notDeleted("e")}
          AND e."mailKeysChecksum" = e.checksum
          AND e."structuredSignals" IS NOT NULL
          AND e."structuredSignals" ? 'resolvedTracking'
          AND e."structuredSignals"->'resolvedTracking' @> jsonb_build_array(jsonb_build_object('number', ${number}::text))
      )
      SELECT "Email".id
      FROM candidate_ids c
      CROSS JOIN shipment_window w
      JOIN "Email" ON "Email".id = c.id
      WHERE "Email"."receivedAt" >= w.received_from
        AND "Email"."receivedAt" < w.received_to
        AND ${notDeleted("Email")}
        AND "Email"."mailKeysChecksum" = "Email".checksum
        AND "Email"."structuredSignals"->>'carrierFeed' IS NULL
        AND NOT ${isNotificationSenderSql(sql`"Email"`)}
        AND ("Email"."trackingKeys" @> jsonb_build_array(jsonb_build_object('number', ${number}::text))
          OR "Email"."structuredSignals"->'resolvedTracking' @> jsonb_build_array(jsonb_build_object('number', ${number}::text)))
      ORDER BY "Email".id
    `);
    return rows.rows.map((r) => r.id);
  }

  async function createCarrierOnlyShipment(input: {
    trackingNumber: string;
    carrierName: string;
    observedAt: Date;
    suffix: string;
  }) {
    const q = getDb(ctx.db);
    const carrier = await insert(ctx.db, "vendor", {
      name: input.carrierName,
    });
    const parcel = await insert(ctx.db, "shipment", {
      name: `Synthetic carrier parcel ${input.suffix}`,
      purpose: "incoming",
      carrierId: carrier.id,
    });
    const sourceKey = `sms_message:synthetic-carrier-${input.suffix}`;
    const [capture] = await q
      .insert(shipmentSourceCapture)
      .values({
        sourceKey,
        checksum: "c".repeat(64),
        actorUserId: ctx.actor.userId,
        source: {
          kind: "sms_message",
          externalKey: `synthetic-sms-${input.suffix}`,
          sender: input.carrierName,
          sentAt: {
            kind: "date",
            value: input.observedAt.toISOString().slice(0, 10),
          },
          capturedAt: input.observedAt.toISOString(),
          content: `Tracking number: ${input.trackingNumber}`,
        },
      })
      .returning();
    const [pkg] = await q
      .insert(shipmentSourcePackage)
      .values({ sourceKey, packageKey: "pkg-1", shipmentId: parcel.id })
      .returning();
    await q.insert(shipmentObservation).values({
      shipmentId: parcel.id,
      sourceCaptureId: capture!.id,
      sourceKey,
      sourcePackageId: pkg!.id,
      occurrenceKey: "occ-1",
      fingerprint: `fp-carrier-${input.suffix}`,
      event: {
        sourceEventKey: null,
        kind: "in_transit",
        time: {
          kind: "date",
          value: input.observedAt.toISOString().slice(0, 10),
        },
        timeBasis: "stated_event",
        rawStatus: "In transit",
        location: null,
        carrierId: parseShortcodeFor("vendor", carrier.shortcode),
        carrierName: input.carrierName,
        trackingNumber: input.trackingNumber,
      },
      firstSeenAt: input.observedAt,
      lastSeenAt: input.observedAt,
    });
    await updateShipmentRowWithIdentity(ctx.db, parcel.id, {
      trackingNumber: input.trackingNumber,
    });
    return parcel;
  }

  async function createLinkedMerchantEmail(input: {
    partyId: ReturnType<typeof insert<"ledgerParty">> extends Promise<infer T>
      ? T extends { id: infer Id }
        ? Id
        : never
      : never;
    sellerId: ReturnType<typeof insert<"vendor">> extends Promise<infer T>
      ? T extends { id: infer Id }
        ? Id
        : never
      : never;
    orderId: string;
    messageSuffix: string;
    receivedAt: Date;
    bodyText: string;
    linkToPurchase?: boolean;
  }) {
    const q = getDb(ctx.db);
    const checksum = "a".repeat(63) + input.messageSuffix.slice(-1);
    const purchase = await insert(ctx.db, "purchase", {
      vendorId: input.sellerId,
      orderId: input.orderId,
      purchaserOverrideId: input.partyId,
    });
    const original = await syntheticRetainedMail(ctx.db, {
      ledgerPartyId: input.partyId,
      vendorId: input.sellerId,
      mailboxId: "synthetic-mailbox",
      messageId: `synthetic-msg-${input.messageSuffix}`,
      threadId: `synthetic-thread-${input.messageSuffix}`,
      sender: "orders@merchant.example",
      subject: `Order ${input.orderId} shipped`,
      receivedAt: input.receivedAt,
      rawChecksum: checksum,
      content: { bodyText: input.bodyText, bodyHtml: null, snippet: null },
    });
    await readEmailMailKeys(ctx.db, original);
    const [mail] = await q
      .select()
      .from(email)
      .where(eq(email.orderMailId, original.id));
    if (input.linkToPurchase !== false) {
      const [event] = await q
        .insert(orderMailEvent)
        .values({
          orderMailId: original.id,
          event: "shipped",
          orderId: input.orderId,
          sourceKey: `evt-${input.messageSuffix}`,
        })
        .returning();
      await publishEmailLinkDecision(
        ctx.db,
        {
          eventId: event!.id,
          purchaseId: purchase.id,
          decision: "linked",
          evidenceChecksum: checksum,
          decidedByUserId: ctx.actor.userId,
          proposedBy: "agent",
          emailId: mail!.id,
        },
        "automatic",
      );
    }
    return { purchase, mail: mail!, original };
  }

  it("matches trackingKeys-only Emails via EmailTrackingRef with exact parity", async () => {
    const observedAt = new Date("2026-06-10T15:00:00Z");
    const party = await insert(ctx.db, "ledgerParty", {
      name: "Synthetic buyer",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const seller = await insert(ctx.db, "vendor", {
      name: "Synthetic merchant",
    });
    const { purchase, mail } = await createLinkedMerchantEmail({
      partyId: party.id,
      sellerId: seller.id,
      orderId: "SYN-TK-1",
      messageSuffix: "1",
      receivedAt: new Date("2026-06-09T15:00:00Z"),
      bodyText: `Order SYN-TK-1 shipped via UPS. Tracking: ${UPS_TRACKING}.`,
    });
    const refs = await getDb(ctx.db)
      .select()
      .from(emailTrackingRef)
      .where(eq(emailTrackingRef.emailId, mail.id));
    expect(refs.map((r) => r.normalizedNumber)).toEqual([UPS_TRACKING]);

    const parcel = await createCarrierOnlyShipment({
      trackingNumber: UPS_TRACKING,
      carrierName: "UPS",
      observedAt,
      suffix: "tk-only",
    });

    const oldIds = await legacyCandidates(parcel.id, UPS_TRACKING);
    const newIds = await prefilteredCandidates(parcel.id, UPS_TRACKING);
    expect(newIds).toEqual(oldIds);
    expect(newIds).toEqual([mail.id]);
    expect(await resolveShipmentPurchaseFromSources(ctx.db, parcel.id)).toEqual(
      {
        purchaseId: purchase.id,
        orderId: null,
      },
    );
  });

  it("matches resolvedTracking-only Emails with zero EmailTrackingRef rows", async () => {
    const observedAt = new Date("2026-06-10T15:00:00Z");
    const party = await insert(ctx.db, "ledgerParty", {
      name: "Synthetic buyer",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const seller = await insert(ctx.db, "vendor", {
      name: "Synthetic merchant",
    });
    const { purchase, mail } = await createLinkedMerchantEmail({
      partyId: party.id,
      sellerId: seller.id,
      orderId: "SYN-RES-1",
      messageSuffix: "2",
      receivedAt: new Date("2026-06-09T15:00:00Z"),
      bodyText: "Order SYN-RES-1 shipped. Track via merchant portal.",
    });
    // Populate resolvedTracking directly (mirroring storeResolvedTracking / Narvar)
    // and assert zero EmailTrackingRef rows exist for this Email.
    await getDb(ctx.db)
      .update(email)
      .set({
        trackingKeys: [],
        structuredSignals: {
          ...mail.structuredSignals!,
          resolvedTracking: [
            { number: UPS_TRACKING, carrier: "UPS", order: "SYN-RES-1" },
          ],
        },
      })
      .where(eq(email.id, mail.id));
    const refs = await getDb(ctx.db)
      .select()
      .from(emailTrackingRef)
      .where(eq(emailTrackingRef.emailId, mail.id));
    expect(refs).toEqual([]);

    const parcel = await createCarrierOnlyShipment({
      trackingNumber: UPS_TRACKING,
      carrierName: "UPS",
      observedAt,
      suffix: "resolved-only",
    });

    const oldIds = await legacyCandidates(parcel.id, UPS_TRACKING);
    const newIds = await prefilteredCandidates(parcel.id, UPS_TRACKING);
    expect(newIds).toEqual(oldIds);
    expect(newIds).toEqual([mail.id]);
    expect(await resolveShipmentPurchaseFromSources(ctx.db, parcel.id)).toEqual(
      {
        purchaseId: purchase.id,
        orderId: null,
      },
    );
  });

  it("handles legacy 420-prefixed USPS tracking numbers with exact parity", async () => {
    const q = getDb(ctx.db);
    const observedAt = new Date("2026-06-10T15:00:00Z");
    const party = await insert(ctx.db, "ledgerParty", {
      name: "Synthetic postal buyer",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const seller = await insert(ctx.db, "vendor", {
      name: "Synthetic postal merchant",
    });

    // Subcase A: Shipment has 420-prefixed USPS number; Email has canonical USPS number.
    const { purchase: purchaseA, mail: mailA } =
      await createLinkedMerchantEmail({
        partyId: party.id,
        sellerId: seller.id,
        orderId: "SYN-USPS-A",
        messageSuffix: "3",
        receivedAt: new Date("2026-06-09T15:00:00Z"),
        bodyText: `Order SYN-USPS-A shipped via USPS. Tracking: ${USPS}.`,
      });
    // Also rewrite EmailTrackingRef to a legacy 420-prefixed normalizedNumber to prove
    // the 420 range scan recovers pre-strip index entries.
    await q
      .delete(emailTrackingRef)
      .where(eq(emailTrackingRef.emailId, mailA.id));
    await q.insert(emailTrackingRef).values({
      emailId: mailA.id,
      normalizedNumber: ROUTED,
      carrier: "USPS",
    });

    const parcelA = await createCarrierOnlyShipment({
      trackingNumber: ROUTED,
      carrierName: "USPS",
      observedAt,
      suffix: "usps-420-a",
    });
    expect(await prefilteredCandidates(parcelA.id, ROUTED)).toEqual(
      await legacyCandidates(parcelA.id, ROUTED),
    );
    expect(
      await resolveShipmentPurchaseFromSources(ctx.db, parcelA.id),
    ).toEqual({
      purchaseId: purchaseA.id,
      orderId: null,
    });

    // Subcase B: Email trackingKeys itself still has an unstripped 420-prefixed number;
    // final exact JSONB re-check must preserve exact legacy behavior (returns null).
    await q
      .update(email)
      .set({ trackingKeys: [{ number: ROUTED, carrier: "USPS" }] })
      .where(eq(email.id, mailA.id));
    const oldUnstripped = await legacyCandidates(parcelA.id, ROUTED);
    const newUnstripped = await prefilteredCandidates(parcelA.id, ROUTED);
    expect(newUnstripped).toEqual(oldUnstripped);
    expect(newUnstripped).toEqual([]);
    expect(
      await resolveShipmentPurchaseFromSources(ctx.db, parcelA.id),
    ).toBeNull();
  });

  it("rejects carrier conflicts and resolvedTracking-only rival owners (zero false positives)", async () => {
    const q = getDb(ctx.db);
    const observedAt = new Date("2026-06-10T15:00:00Z");
    const partyA = await insert(ctx.db, "ledgerParty", {
      name: "Synthetic buyer A",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const partyB = await insert(ctx.db, "ledgerParty", {
      name: "Synthetic rival B",
      kind: "member",
    });
    const seller = await insert(ctx.db, "vendor", {
      name: "Synthetic merchant",
    });

    // Subcase A: Carrier conflict even when EmailTrackingRef collapses carrier to min(carrier).
    const { mail: mailConflict } = await createLinkedMerchantEmail({
      partyId: partyA.id,
      sellerId: seller.id,
      orderId: "SYN-CONF-1",
      messageSuffix: "4",
      receivedAt: new Date("2026-06-09T15:00:00Z"),
      bodyText: `Order SYN-CONF-1 shipped. Tracking: ${UPS_TRACKING}.`,
    });
    await q
      .update(email)
      .set({
        trackingKeys: [
          { number: UPS_TRACKING, carrier: "FedEx" },
          { number: UPS_TRACKING, carrier: "UPS" },
        ],
      })
      .where(eq(email.id, mailConflict.id));
    await q
      .update(emailTrackingRef)
      .set({ carrier: "FedEx" })
      .where(eq(emailTrackingRef.emailId, mailConflict.id));

    const fedexParcel = await createCarrierOnlyShipment({
      trackingNumber: UPS_TRACKING,
      carrierName: "FedEx",
      observedAt,
      suffix: "carrier-conflict",
    });
    expect(await prefilteredCandidates(fedexParcel.id, UPS_TRACKING)).toEqual(
      await legacyCandidates(fedexParcel.id, UPS_TRACKING),
    );
    expect(
      await resolveShipmentPurchaseFromSources(ctx.db, fedexParcel.id),
    ).toBeNull();

    // Subcase B: Member A has a linked trackingKeys Email (in EmailTrackingRef),
    // while Member B has an UNLINKED resolvedTracking-only Email (NO EmailTrackingRef row).
    // A naive EmailTrackingRef-only prefilter would miss Member B and falsely link to Member A.
    const rivalTracking = "1Z999AA10123456790";
    const { mail: mailA } = await createLinkedMerchantEmail({
      partyId: partyA.id,
      sellerId: seller.id,
      orderId: "SYN-RIVAL-A",
      messageSuffix: "5",
      receivedAt: new Date("2026-06-09T15:00:00Z"),
      bodyText: `Order SYN-RIVAL-A shipped via UPS. Tracking: ${rivalTracking}.`,
    });
    const { mail: mailB } = await createLinkedMerchantEmail({
      partyId: partyB.id,
      sellerId: seller.id,
      orderId: "SYN-RIVAL-B",
      messageSuffix: "6",
      receivedAt: new Date("2026-06-09T16:00:00Z"),
      bodyText: "Order SYN-RIVAL-B shipped. Track via merchant portal.",
      linkToPurchase: false,
    });
    await q
      .update(email)
      .set({
        trackingKeys: [],
        structuredSignals: {
          ...mailB.structuredSignals!,
          resolvedTracking: [
            { number: rivalTracking, carrier: "UPS", order: "SYN-RIVAL-B" },
          ],
        },
      })
      .where(eq(email.id, mailB.id));
    const rivalRefs = await q
      .select()
      .from(emailTrackingRef)
      .where(eq(emailTrackingRef.emailId, mailB.id));
    expect(rivalRefs).toEqual([]);

    const rivalParcel = await createCarrierOnlyShipment({
      trackingNumber: rivalTracking,
      carrierName: "UPS",
      observedAt,
      suffix: "rival-resolved",
    });
    const oldRivalIds = await legacyCandidates(rivalParcel.id, rivalTracking);
    const newRivalIds = await prefilteredCandidates(
      rivalParcel.id,
      rivalTracking,
    );
    expect(newRivalIds).toEqual(oldRivalIds);
    expect(newRivalIds).toEqual([mailA.id, mailB.id].sort());
    expect(
      await resolveShipmentPurchaseFromSources(ctx.db, rivalParcel.id),
    ).toBeNull();
  });
});

describe("findTrackingLinkedPurchases EmailTrackingRef prefilter parity and buffer reduction", () => {
  type PlanNode = {
    "Shared Hit Blocks"?: number;
    "Shared Read Blocks"?: number;
    Plans?: PlanNode[];
  };
  const totalBuffers = (node: PlanNode): number =>
    (node["Shared Hit Blocks"] ?? 0) + (node["Shared Read Blocks"] ?? 0);

  it("cuts shared buffers by >10x vs full-window Email scan while returning identical rows", async () => {
    const q = getDb(ctx.db);
    const receivedAt = new Date("2026-07-15T12:00:00Z");
    const checksum = "f".repeat(64);
    const tracking = "1Z999AA10123456799";

    const party = await insert(ctx.db, "ledgerParty", {
      name: "Synthetic mailbox owner",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const seller = await insert(ctx.db, "vendor", {
      name: "Synthetic tracking merchant",
    });
    const purchase = await insert(ctx.db, "purchase", {
      vendorId: seller.id,
      orderId: "SYN-TRK-99",
      purchaserOverrideId: party.id,
    });

    // Target Email with matching tracking number and active link decision
    const original = await syntheticRetainedMail(ctx.db, {
      ledgerPartyId: party.id,
      vendorId: seller.id,
      mailboxId: "synthetic-mailbox",
      messageId: "synthetic-tracking-target",
      threadId: "synthetic-tracking-thread",
      sender: "orders@merchant.example",
      subject: "Synthetic shipment",
      receivedAt,
      rawChecksum: checksum,
      content: {
        bodyText: `Tracking ${tracking}`,
        bodyHtml: null,
        snippet: null,
      },
    });
    const [event] = await q
      .insert(orderMailEvent)
      .values({
        orderMailId: original.id,
        event: "shipped",
        orderId: "SYN-TRK-99",
        sourceKey: "synthetic-tracking-event",
      })
      .returning();
    const [mail] = await q
      .update(email)
      .set({ trackingKeys: [{ number: tracking, carrier: "UPS" }] })
      .where(eq(email.orderMailId, original.id))
      .returning();
    await q.insert(emailTrackingRef).values({
      emailId: mail!.id,
      normalizedNumber: tracking,
      carrier: "UPS",
    });
    await publishEmailLinkDecision(
      ctx.db,
      {
        eventId: event!.id,
        purchaseId: purchase.id,
        decision: "linked",
        evidenceChecksum: checksum,
        decidedByUserId: ctx.actor.userId,
        proposedBy: "agent",
        emailId: mail!.id,
      },
      "automatic",
    );

    // Populate 2500 unrelated Emails for the same party inside the 180-day window
    const noiseSubject = "Synthetic order update ".repeat(12);
    await q.execute(sql`
      WITH series AS (
        SELECT g, gen_random_uuid() AS id,
          'EML-SYN' || lpad(g::text, 5, '0') AS shortcode
        FROM generate_series(1, 2500) g
      ),
      ins_entity AS (
        INSERT INTO "Entity" (id, kind, shortcode)
        SELECT id, ${entitySchema.enum.email}, shortcode FROM series
      )
      INSERT INTO "Email" (
        id, shortcode, "ledgerPartyId", provider, "mailboxId", "messageId",
        checksum, status, sender, subject, "receivedAt", "trackingKeys"
      )
      SELECT
        id,
        shortcode,
        ${party.id}::uuid,
        ${emailProvider.enum.gmail},
        'synthetic-mailbox',
        'synthetic-noise-' || g,
        ${checksum},
        ${emailStatus.enum.unsettled},
        'news@noise.example',
        ${noiseSubject} || g,
        ${receivedAt.toISOString()}::timestamp - ((g % 60) || ' days')::interval,
        jsonb_build_array(jsonb_build_object('number', '1Z999NOISE' || lpad(g::text, 8, '0'), 'carrier', 'UPS'))
      FROM series
    `);
    await q.execute(sql`
      INSERT INTO "EmailTrackingRef" ("emailId", "normalizedNumber", carrier)
      SELECT id, ("trackingKeys"->0->>'number'), 'UPS'
      FROM "Email"
      WHERE "ledgerPartyId" = ${party.id}::uuid
        AND "messageId" LIKE 'synthetic-noise-%'
    `);
    await q.execute(sql`ANALYZE "Email", "EmailTrackingRef"`);

    const trackingRefBranch = emailTrackingRefCandidatesSql([tracking])!;
    const windowStart = receivedAt.toISOString();
    const windowEnd = receivedAt.toISOString();

    const legacyQuery = sql`
      SELECT "Email".id
      FROM "Email"
      WHERE ${notDeleted("Email")}
        AND "Email"."ledgerPartyId" = ANY(ARRAY[${party.id}]::uuid[])
        AND "Email"."receivedAt" BETWEEN
          ${windowStart}::timestamp - make_interval(days => ${SHIPMENT_IDENTITY_PERIOD_DAYS})
          AND ${windowEnd}::timestamp + make_interval(days => ${SHIPMENT_IDENTITY_PERIOD_DAYS})
        AND jsonb_typeof("Email"."trackingKeys") = 'array'
        AND EXISTS (
          SELECT 1 FROM jsonb_array_elements("Email"."trackingKeys") tk(entry)
          WHERE upper(regexp_replace(tk.entry->>'number', '[^A-Za-z0-9]', '', 'g')) = ${tracking}
        )
    `;
    const newQuery = sql`
      WITH candidate_emails AS MATERIALIZED (
        ${trackingRefBranch}
      )
      SELECT "Email".id
      FROM candidate_emails c
      JOIN "Email" ON "Email".id = c.id
      WHERE ${notDeleted("Email")}
        AND "Email"."ledgerPartyId" = ANY(ARRAY[${party.id}]::uuid[])
        AND "Email"."receivedAt" BETWEEN
          ${windowStart}::timestamp - make_interval(days => ${SHIPMENT_IDENTITY_PERIOD_DAYS})
          AND ${windowEnd}::timestamp + make_interval(days => ${SHIPMENT_IDENTITY_PERIOD_DAYS})
        AND jsonb_typeof("Email"."trackingKeys") = 'array'
        AND EXISTS (
          SELECT 1 FROM jsonb_array_elements("Email"."trackingKeys") tk(entry)
          WHERE upper(regexp_replace(tk.entry->>'number', '[^A-Za-z0-9]', '', 'g')) = ${tracking}
        )
    `;

    const [legacyRes, newRes, legacyExplain, newExplain] = await Promise.all([
      q.execute<{ id: string }>(legacyQuery),
      q.execute<{ id: string }>(newQuery),
      q.execute<{ "QUERY PLAN": [{ Plan: PlanNode }] }>(
        sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${legacyQuery}`,
      ),
      q.execute<{ "QUERY PLAN": [{ Plan: PlanNode }] }>(
        sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${newQuery}`,
      ),
    ]);

    expect(newRes.rows).toEqual(legacyRes.rows);
    expect(newRes.rows).toEqual([{ id: mail!.id }]);

    const legacyBuffers = totalBuffers(
      legacyExplain.rows[0]!["QUERY PLAN"][0].Plan,
    );
    const newBuffers = totalBuffers(newExplain.rows[0]!["QUERY PLAN"][0].Plan);
    expect(legacyBuffers / newBuffers).toBeGreaterThanOrEqual(10);
  });
});
