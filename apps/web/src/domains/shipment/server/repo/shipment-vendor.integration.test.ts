import type {
  EmailId,
  LedgerPartyId,
  PurchaseId,
  ShipmentId,
  VendorId,
} from "@cubby/schemas/identifiers";
import { and, eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { storedDerived } from "~/server/db/derived-declarations";
import {
  DERIVED_BROAD_ENTITY_ID,
  derivedDirtyTarget,
  derivedWriteOpSchema,
  sweepMarker,
} from "~/server/db/derived-write-schema";
import { getDb } from "~/server/db/helpers/core";
import { entityIdentity } from "~/server/db/retained-tables";
import {
  decision,
  purchase,
  shipment,
  shipmentObservation,
  shipmentObservationCapture,
  shipmentSourceCapture,
  shipmentSourcePackage,
  sourceOrderObservation,
  vendor,
} from "~/server/db/schema";
import {
  groupCapturedWrites,
  readCapturedWrites,
} from "~/server/generic/derived/repo/write-capture";
import { resolveReach } from "~/server/generic/derived/service/refresh";

import {
  refreshShipmentSellers,
  shipmentSellerComputedSql,
  shipmentSellerIdSql,
  shipmentSellerSink,
} from "./shipment-vendor";

const seenAt = new Date("2026-06-10T10:00:00Z");

describe("batch-scoped Shipment sellers", () => {
  const ctx = withTestDb();

  async function insertShipment(
    tracking: string | null,
    opts?: {
      vendorId?: VendorId;
      purchaseId?: PurchaseId;
      carrierId?: VendorId;
      orderId?: string;
      deletedAt?: Date;
      purpose?: "incoming" | "outgoing" | "return" | "unknown";
    },
  ) {
    const pur =
      opts?.purchaseId ??
      (opts?.vendorId
        ? (
            await insertFieldsFixture(ctx.db, "purchase", {
              vendorId: opts.vendorId,
              date: "2026-06-01",
            })
          ).id
        : undefined);
    const row = await insertFieldsFixture(ctx.db, "shipment", {
      name: `Synthetic ${tracking ?? "untracked"}`,
      purpose: opts?.purpose ?? "incoming",
      ...(pur ? { purchaseId: pur } : {}),
      ...(opts?.carrierId ? { carrierId: opts.carrierId } : {}),
    });
    await getDb(ctx.db)
      .update(shipment)
      .set({
        trackingNumber: tracking,
        ...(opts?.orderId ? { orderId: opts.orderId } : {}),
        ...(opts?.deletedAt ? { deletedAt: opts.deletedAt } : {}),
      })
      .where(eq(shipment.id, row.id));
    return row.id;
  }

  async function insertSms(
    tracking: string,
    opts?: { sender?: string; text?: string; sourceKey?: string },
  ) {
    const sender = opts?.sender ?? "10001";
    const text = opts?.text ?? `ACME GOODS delivered ${tracking}`;
    const [row] = await getDb(ctx.db)
      .insert(shipmentSourceCapture)
      .values({
        sourceKey:
          opts?.sourceKey ??
          `syn:sms:${sender}:${tracking}:${crypto.randomUUID()}`,
        source: {
          kind: "sms_message",
          externalKey: `msg-${tracking}-${crypto.randomUUID()}`,
          sender,
          sentAt: { kind: "date", value: "2026-06-10" },
          capturedAt: "2026-06-10T10:00:00.000Z",
          content: text,
        },
        checksum: `chk-${crypto.randomUUID()}`,
        actorUserId: ctx.actor.userId,
        searchText: text.replaceAll(/\s+/gu, "").toUpperCase(),
      })
      .returning({
        id: shipmentSourceCapture.id,
        sourceKey: shipmentSourceCapture.sourceKey,
      });
    return row!;
  }

  async function insertEmailWithCapture(opts: {
    ledgerPartyId: LedgerPartyId;
    sender: string;
    subject: string;
    bodyText: string;
    checksum?: string;
    orderKeys?: string[];
    emailDeletedAt?: Date;
  }) {
    const checksum = opts.checksum ?? `echk-${crypto.randomUUID()}`;
    const emailRow = await insertFieldsFixture(ctx.db, "email", {
      ledgerPartyId: opts.ledgerPartyId,
      mailboxId: "INBOX",
      messageId: `msg-${crypto.randomUUID()}`,
      status: "completed",
      sender: opts.sender,
      subject: opts.subject,
      checksum,
      ...(opts.orderKeys
        ? { orderKeys: opts.orderKeys, mailKeysChecksum: checksum }
        : {}),
      ...(opts.emailDeletedAt ? { deletedAt: opts.emailDeletedAt } : {}),
    });
    const [capture] = await getDb(ctx.db)
      .insert(shipmentSourceCapture)
      .values({
        sourceKey: `syn:email:${emailRow.id}`,
        source: {
          kind: "email",
          emailId: emailRow.shortcode,
          checksum,
        },
        checksum,
        emailId: emailRow.id,
        actorUserId: ctx.actor.userId,
        searchText: opts.bodyText.replaceAll(/\s+/gu, "").toUpperCase(),
      })
      .returning({
        id: shipmentSourceCapture.id,
        sourceKey: shipmentSourceCapture.sourceKey,
      });
    return { email: emailRow, capture: capture! };
  }

  async function observe(
    capture: { id: string; sourceKey: string },
    shipmentId: ShipmentId,
    tracking: string | null,
    opts?: { supersededById?: string },
  ) {
    const q = getDb(ctx.db);
    const key = `${capture.sourceKey}:${tracking ?? "none"}:${crypto.randomUUID()}`;
    const [pkg] = await q
      .insert(shipmentSourcePackage)
      .values({ sourceKey: capture.sourceKey, packageKey: key, shipmentId })
      .returning({ id: shipmentSourcePackage.id });
    const [observation] = await q
      .insert(shipmentObservation)
      .values({
        shipmentId,
        sourceCaptureId: capture.id,
        sourceKey: capture.sourceKey,
        sourcePackageId: pkg!.id,
        occurrenceKey: key,
        fingerprint: key,
        supersededById: opts?.supersededById ?? null,
        event: {
          sourceEventKey: null,
          kind: "delivered",
          time: { kind: "date", value: "2026-06-10" },
          timeBasis: "stated_event",
          rawStatus: "Delivered",
          location: null,
          carrierId: null,
          carrierName: null,
          trackingNumber: tracking,
        },
        firstSeenAt: seenAt,
        lastSeenAt: seenAt,
      })
      .returning({ id: shipmentObservation.id });
    await q.insert(shipmentObservationCapture).values({
      observationId: observation!.id,
      captureId: capture.id,
      firstSeenAt: seenAt,
      lastSeenAt: seenAt,
    });
    return observation!.id;
  }

  async function insertAcceptedObservation(opts: {
    emailId: EmailId;
    ledgerPartyId: LedgerPartyId;
    purchaseId: PurchaseId;
    vendorId: VendorId;
    checksum: string;
    orderKey?: string;
  }) {
    const [obs] = await getDb(ctx.db)
      .insert(sourceOrderObservation)
      .values({
        orderKey: opts.orderKey ?? `SYN-ORD-${crypto.randomUUID()}`,
        ledgerPartyId: opts.ledgerPartyId,
        emailId: opts.emailId,
        sourceKind: "mail",
        sourceExternalKey: `ext-${opts.emailId}`,
        purchaseId: opts.purchaseId,
        vendorId: opts.vendorId,
        checksum: opts.checksum,
        extraction: { status: "ready", candidate: {} } as never,
        productBindings: [],
        contentFingerprint: `fp-${crypto.randomUUID()}`,
      })
      .returning({ id: sourceOrderObservation.id });
    return obs!.id;
  }

  const sellerOf = async (id: ShipmentId, batch?: readonly ShipmentId[]) => {
    const { rows } = await getDb(ctx.db).execute<{ seller: string | null }>(
      sql`SELECT seller_id AS seller FROM (${shipmentSellerComputedSql(batch)}) computed WHERE id = ${id}`,
    );
    return rows[0]?.seller;
  };

  /**
   * Asserts exact equivalence between:
   * - live reference SQL (`liveShipmentSellerIdSql` via dirty `shipmentSellerIdSql`)
   * - unscoped `shipmentSellerComputedSql()`
   * - multi-row batch `shipmentSellerComputedSql(ids)`
   * - single-row batch `shipmentSellerComputedSql([id])`
   * - materialized `refreshShipmentSellers(db, [id])`
   */
  async function collectEquivalence(
    expected: ReadonlyMap<ShipmentId, VendorId | null>,
  ) {
    const q = getDb(ctx.db);
    await q
      .insert(derivedDirtyTarget)
      .values({
        compute: sweepMarker("shipment.seller"),
        entityId: DERIVED_BROAD_ENTITY_ID,
        op: derivedWriteOpSchema.enum.sweep,
      })
      .onConflictDoNothing();
    const ids = [...expected.keys()];
    const liveRows = await q
      .select({ id: shipment.id, seller: shipmentSellerIdSql })
      .from(shipment)
      .where(sql`${shipment.deletedAt} IS NULL`);
    const liveById = new Map(
      liveRows.map((r) => [r.id, (r.seller as VendorId | null) ?? null]),
    );

    const unscopedRows = (
      await q.execute<{ id: ShipmentId; seller_id: VendorId | null }>(
        shipmentSellerComputedSql(),
      )
    ).rows;
    const unscopedById = new Map(
      unscopedRows.map((r) => [r.id, r.seller_id ?? null]),
    );

    const batchRows = (
      await q.execute<{ id: ShipmentId; seller_id: VendorId | null }>(
        shipmentSellerComputedSql(ids),
      )
    ).rows;
    const batchById = new Map(
      batchRows.map((r) => [r.id, r.seller_id ?? null]),
    );

    const actual: Record<
      string,
      {
        live: VendorId | null;
        unscoped: VendorId | null;
        batch: VendorId | null;
        single: VendorId | null;
        stored: VendorId | null;
      }
    > = {};
    const wantMap: typeof actual = {};
    for (const [id, want] of expected) {
      await refreshShipmentSellers(ctx.db, [id]);
      const [stored] = await q
        .select({ seller: shipment.resolvedSellerVendorId })
        .from(shipment)
        .where(eq(shipment.id, id));
      actual[id] = {
        live: liveById.get(id) ?? null,
        unscoped: unscopedById.get(id) ?? null,
        batch: batchById.get(id) ?? null,
        single: ((await sellerOf(id, [id])) as VendorId | null) ?? null,
        stored: stored?.seller ?? null,
      };
      wantMap[id] = {
        live: want,
        unscoped: want,
        batch: want,
        single: want,
        stored: want,
      };
    }
    return { actual, want: wantMap };
  }

  it("learns from Shipments outside the batch and counts every tracking number a batch capture reaches", async () => {
    const seller = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Acme Goods",
    });
    for (const tracking of ["100000000001", "100000000002"])
      await observe(
        await insertSms(tracking),
        await insertShipment(tracking, { vendorId: seller.id }),
        tracking,
      );
    const single = await insertShipment("100000000003");
    await observe(await insertSms("100000000003"), single, "100000000003");
    const shared = await insertShipment("100000000004");
    const outside = await insertShipment("100000000005");
    const sharedCapture = await insertSms("100000000004");
    await observe(sharedCapture, shared, "100000000004");

    // Alone on its capture, the Shipment resolves through the learned rule.
    const beforeShared = await collectEquivalence(
      new Map([
        [single, seller.id],
        [shared, seller.id],
      ]),
    );
    expect(beforeShared.actual).toEqual(beforeShared.want);

    // An out-of-batch Shipment with another tracking number disqualifies it.
    await observe(sharedCapture, outside, "100000000005");
    const afterShared = await collectEquivalence(
      new Map([
        [single, seller.id],
        [shared, null],
      ]),
    );
    expect(afterShared.actual).toEqual(afterShared.want);
  });

  it("matches live seller resolution for learned SMS longest-match, ambiguity, null tracking, and deleted multi-tracking", async () => {
    const shortVendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Nova",
    });
    const longVendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Nova Crafts",
    });
    const rivalVendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Shared Brand",
    });
    const otherVendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Other Brand",
    });

    // Train shortVendor ("NOVA") and longVendor ("NOVACRAFTS") on sender 20001.
    for (const trk of ["200000000001", "200000000002"]) {
      await observe(
        await insertSms(trk, { sender: "20001", text: `NOVA shipped ${trk}` }),
        await insertShipment(trk, { vendorId: shortVendor.id }),
        trk,
      );
    }
    for (const trk of ["200000000003", "200000000004"]) {
      await observe(
        await insertSms(trk, {
          sender: "20001",
          text: `NOVACRAFTS shipped ${trk}`,
        }),
        await insertShipment(trk, { vendorId: longVendor.id }),
        trk,
      );
    }

    // Train ambiguous token ("SHAREDBRAND") across two different sellers on sender 20002.
    for (const trk of ["200000000005", "200000000006"]) {
      await observe(
        await insertSms(trk, {
          sender: "20002",
          text: `SHAREDBRAND shipped ${trk}`,
        }),
        await insertShipment(trk, { vendorId: rivalVendor.id }),
        trk,
      );
    }
    await observe(
      await insertSms("200000000007", {
        sender: "20002",
        text: "SHAREDBRAND delivered 200000000007",
      }),
      await insertShipment("200000000007", { vendorId: otherVendor.id }),
      "200000000007",
    );

    // 1. Longest match wins: text mentions NOVACRAFTS (contains both NOVA and NOVACRAFTS).
    // Note: NOVA also appeared in NOVACRAFTS training rows for longVendor, so NOVA is disqualified
    // while NOVACRAFTS uniquely identifies longVendor!
    const longestTarget = await insertShipment("200000000010");
    await observe(
      await insertSms("200000000010", {
        sender: "20001",
        text: "NOVACRAFTS out for delivery 200000000010",
      }),
      longestTarget,
      "200000000010",
    );

    // 2. Ambiguous token on sender 20002 resolves to null.
    const ambiguousTarget = await insertShipment("200000000011");
    await observe(
      await insertSms("200000000011", {
        sender: "20002",
        text: "SHAREDBRAND out for delivery 200000000011",
      }),
      ambiguousTarget,
      "200000000011",
    );

    // 3. Single-tracking capture shared with a NULL-tracking shipment still counts as 1 tracking number.
    const nullSiblingTarget = await insertShipment("200000000012");
    const nullSibling = await insertShipment(null);
    const nullCap = await insertSms("200000000012", {
      sender: "20001",
      text: "NOVACRAFTS delivered 200000000012",
    });
    await observe(nullCap, nullSiblingTarget, "200000000012");
    await observe(nullCap, nullSibling, null);

    // 4. Single-tracking capture shared with a soft-deleted shipment carrying a SECOND tracking number
    // is still disqualified (matches count(DISTINCT trackingNumber) across all live observations).
    const deletedMultiTarget = await insertShipment("200000000013");
    const deletedSibling = await insertShipment("200000000014", {
      deletedAt: new Date("2026-06-11T00:00:00Z"),
    });
    const deletedMultiCap = await insertSms("200000000013", {
      sender: "20001",
      text: "NOVACRAFTS delivered 200000000013",
    });
    await observe(deletedMultiCap, deletedMultiTarget, "200000000013");
    await observe(deletedMultiCap, deletedSibling, "200000000014");

    const smsRes = await collectEquivalence(
      new Map([
        [longestTarget, longVendor.id],
        [ambiguousTarget, null],
        [nullSiblingTarget, longVendor.id],
        [deletedMultiTarget, null],
      ]),
    );
    expect(smsRes.actual).toEqual(smsRes.want);
  });

  it("matches live seller resolution for learned relay emails and carrier-token blocking", async () => {
    const party = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Member Relay",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const relaySeller = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Cobalt Roasters",
    });
    const shortRelaySeller = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Swift",
    });
    const carrier = await insertFieldsFixture(ctx.db, "vendor", {
      name: "SwiftPost Express",
    });
    // Establish `carrier` as a real carrier on a live Shipment so carrier_tokens includes SWIFTPOSTEXPRESS.
    await insertShipment("300000000099", { carrierId: carrier.id });

    const relaySender = "alerts@relay-hub.example";
    // Train relaySeller ("COBALTROASTERS") via 2 purchased Shipments (subject mentions token).
    for (const trk of ["300000000001", "300000000002"]) {
      const { capture } = await insertEmailWithCapture({
        ledgerPartyId: party.id,
        sender: `Relay Hub <${relaySender}>`,
        subject: "Update from Cobalt Roasters",
        bodyText: `Your parcel ${trk} is arriving soon`,
      });
      await observe(
        capture,
        await insertShipment(trk, { vendorId: relaySeller.id }),
        trk,
      );
    }

    // Train shortRelaySeller ("SWIFT") on the same relay sender (without carrier token in training text).
    for (const trk of ["300000000003", "300000000004"]) {
      const { capture } = await insertEmailWithCapture({
        ledgerPartyId: party.id,
        sender: relaySender,
        subject: "Package from Swift",
        bodyText: `Tracking ${trk} in transit`,
      });
      await observe(
        capture,
        await insertShipment(trk, { vendorId: shortRelaySeller.id }),
        trk,
      );
    }

    // 1. Target matching learned relaySeller via subject haystack.
    const relayTarget = await insertShipment("300000000010");
    const { capture: targetCap } = await insertEmailWithCapture({
      ledgerPartyId: party.id,
      sender: `Relay <${relaySender}>`,
      subject: "Cobalt Roasters shipment",
      bodyText: "Parcel 300000000010 delivered",
    });
    await observe(targetCap, relayTarget, "300000000010");

    // 2. Target mentioning "SwiftPost Express" (carrier token) blocks shorter "SWIFT" relay token!
    const carrierBlockedTarget = await insertShipment("300000000011");
    const { capture: blockedCap } = await insertEmailWithCapture({
      ledgerPartyId: party.id,
      sender: relaySender,
      subject: "SwiftPost Express notice",
      bodyText: "Parcel 300000000011 delivered",
    });
    await observe(blockedCap, carrierBlockedTarget, "300000000011");

    // 3. Excluded subject ("Return label") does NOT resolve via relay rule.
    const excludedSubjectTarget = await insertShipment("300000000012");
    const { capture: excludedCap } = await insertEmailWithCapture({
      ledgerPartyId: party.id,
      sender: relaySender,
      subject: "Your return label for Cobalt Roasters",
      bodyText: "Parcel 300000000012 created",
    });
    await observe(excludedCap, excludedSubjectTarget, "300000000012");

    const relayRes = await collectEquivalence(
      new Map([
        [relayTarget, relaySeller.id],
        [carrierBlockedTarget, null],
        [excludedSubjectTarget, null],
      ]),
    );
    expect(relayRes.actual).toEqual(relayRes.want);
  });

  it("matches live seller resolution for merged Purchases, reimport Decisions, merged/deleted Vendors, deleted rows, and empty batches", async () => {
    const q = getDb(ctx.db);
    const party = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Member Merges",
      kind: "member",
      userId: ctx.actor.userId,
    });

    // 1. Learned order sender backed by a MERGED Purchase (`Entity.mergedIntoId` -> survivor Purchase).
    const mergedSeller = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Harbor Supply",
    });
    await q
      .update(vendor)
      .set({
        orderEmailSenders: ["orders@harbor-supply.example"],
        orderEmailSenderPolicies: {
          "orders@harbor-supply.example": "learned",
        },
      })
      .where(eq(vendor.id, mergedSeller.id));

    const absorbedPurchase = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: mergedSeller.id,
      date: "2026-06-01",
    });
    const survivorPurchase = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: mergedSeller.id,
      date: "2026-06-01",
    });
    // Mark absorbedPurchase deleted and merged into survivorPurchase.
    const mergedAt = new Date("2026-06-02T00:00:00Z");
    await q
      .update(purchase)
      .set({ deletedAt: mergedAt })
      .where(eq(purchase.id, absorbedPurchase.id));
    await q
      .update(entityIdentity)
      .set({ mergedIntoId: survivorPurchase.id, deletedAt: mergedAt })
      .where(eq(entityIdentity.id, absorbedPurchase.id));

    const mergedProofChecksum = "a".repeat(64);
    const proofEmail = await insertFieldsFixture(ctx.db, "email", {
      ledgerPartyId: party.id,
      mailboxId: "INBOX",
      messageId: `msg-proof-merged-${crypto.randomUUID()}`,
      status: "completed",
      sender: "Harbor Supply <orders@harbor-supply.example>",
      subject: "Order confirmed",
      checksum: mergedProofChecksum,
    });
    await insertAcceptedObservation({
      emailId: proofEmail.id,
      ledgerPartyId: party.id,
      purchaseId: absorbedPurchase.id,
      vendorId: mergedSeller.id,
      checksum: mergedProofChecksum,
    });

    const mergedProofTarget = await insertShipment("400000000001");
    const { capture: mergedTargetCap } = await insertEmailWithCapture({
      ledgerPartyId: party.id,
      sender: "orders@harbor-supply.example",
      subject: "Shipped",
      bodyText: "Tracking 400000000001 on the way",
    });
    await observe(mergedTargetCap, mergedProofTarget, "400000000001");

    // 2. Learned order sender backed by a `reimport-purchase` Decision after original Purchase deletion.
    const reimportSeller = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Quarry Tools",
    });
    await q
      .update(vendor)
      .set({
        orderEmailSenders: ["orders@quarry-tools.example"],
        orderEmailSenderPolicies: {
          "orders@quarry-tools.example": "learned",
        },
      })
      .where(eq(vendor.id, reimportSeller.id));

    const deletedOrigPurchase = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: reimportSeller.id,
      date: "2026-06-01",
    });
    const replacementPurchase = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: reimportSeller.id,
      date: "2026-06-01",
    });
    await q
      .update(purchase)
      .set({ deletedAt: new Date("2026-06-02T00:00:00Z") })
      .where(eq(purchase.id, deletedOrigPurchase.id));

    const reimportProofChecksum = "b".repeat(64);
    const reimportProofEmail = await insertFieldsFixture(ctx.db, "email", {
      ledgerPartyId: party.id,
      mailboxId: "INBOX",
      messageId: `msg-proof-reimport-${crypto.randomUUID()}`,
      status: "completed",
      sender: "orders@quarry-tools.example",
      subject: "Order confirmed",
      checksum: reimportProofChecksum,
    });
    const reimportObsId = await insertAcceptedObservation({
      emailId: reimportProofEmail.id,
      ledgerPartyId: party.id,
      purchaseId: deletedOrigPurchase.id,
      vendorId: reimportSeller.id,
      checksum: reimportProofChecksum,
    });
    await q.insert(decision).values({
      subject: `purchase:${replacementPurchase.id}`,
      channel: "assignment",
      slot: `reimport-purchase:${deletedOrigPurchase.id}`,
      field: "reimport-purchase",
      kind: "set",
      value: {
        observationId: reimportObsId,
        purchaseId: replacementPurchase.id,
      },
      actorKind: "system",
      actorId: ctx.actor.userId,
      at: seenAt,
    });

    const reimportTarget = await insertShipment("400000000002");
    const { capture: reimportTargetCap } = await insertEmailWithCapture({
      ledgerPartyId: party.id,
      sender: "orders@quarry-tools.example",
      subject: "Shipped",
      bodyText: "Tracking 400000000002 on the way",
    });
    await observe(reimportTargetCap, reimportTarget, "400000000002");

    // 3. Merged / soft-deleted Vendor sharing an orderEmailSender must NOT block the live surviving Vendor.
    const absorbedVendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Cedar Old",
    });
    const survivingVendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Cedar New",
    });
    const vendorMergedAt = new Date("2026-06-03T00:00:00Z");
    await q
      .update(vendor)
      .set({
        orderEmailSenders: ["orders@cedar.example"],
        deletedAt: vendorMergedAt,
      })
      .where(eq(vendor.id, absorbedVendor.id));
    await q
      .update(entityIdentity)
      .set({ mergedIntoId: survivingVendor.id, deletedAt: vendorMergedAt })
      .where(eq(entityIdentity.id, absorbedVendor.id));
    await q
      .update(vendor)
      .set({ orderEmailSenders: ["orders@cedar.example"] })
      .where(eq(vendor.id, survivingVendor.id));

    const mergedVendorTarget = await insertShipment("400000000003");
    const { capture: mergedVendorCap } = await insertEmailWithCapture({
      ledgerPartyId: party.id,
      sender: "orders@cedar.example",
      subject: "Shipped",
      bodyText: "Tracking 400000000003 dispatched",
    });
    await observe(mergedVendorCap, mergedVendorTarget, "400000000003");

    // 4. Direct linked Shipment whose Purchase was soft-deleted resolves to null.
    const deletedLinkedShipment = await insertShipment("400000000004", {
      purchaseId: deletedOrigPurchase.id,
    });

    // 5. Soft-deleted Shipment is excluded from computed rows entirely.
    const deletedShipment = await insertShipment("400000000005", {
      purchaseId: survivorPurchase.id,
      deletedAt: new Date("2026-06-05T00:00:00Z"),
    });

    const mergeRes = await collectEquivalence(
      new Map([
        [mergedProofTarget, mergedSeller.id],
        [reimportTarget, reimportSeller.id],
        [mergedVendorTarget, survivingVendor.id],
        [deletedLinkedShipment, null],
      ]),
    );
    expect(mergeRes.actual).toEqual(mergeRes.want);

    // Deleted Shipment is omitted from scoped and unscoped outputs.
    expect(await sellerOf(deletedShipment, [deletedShipment])).toBeUndefined();
    expect(await sellerOf(deletedShipment)).toBeUndefined();

    // Empty batch returns 0 rows and updates 0 rows cleanly.
    const emptyRows = (
      await q.execute<{ id: string; seller_id: string | null }>(
        shipmentSellerComputedSql([]),
      )
    ).rows;
    expect(emptyRows).toHaveLength(0);
    expect(await refreshShipmentSellers(ctx.db, [])).toBe(0);
  });

  /** Refresh just what the captured writes reach, as the drain does. */
  async function drainSellers() {
    const q = getDb(ctx.db);
    const { ids } = await resolveReach(
      ctx.db,
      { "shipment.seller": shipmentSellerSink },
      storedDerived("shipment", "seller")!,
      { writes: groupCapturedWrites(await readCapturedWrites(ctx.db, 1000)) },
      5000,
    );
    await refreshShipmentSellers(ctx.db, ids as ShipmentId[]);
    await q.delete(derivedDirtyTarget);
    const stored = await q
      .select({ id: shipment.id, seller: shipment.resolvedSellerVendorId })
      .from(shipment)
      .where(sql`${shipment.deletedAt} IS NULL`);
    const { rows: full } = await q.execute<{
      id: ShipmentId;
      seller_id: VendorId | null;
    }>(shipmentSellerComputedSql());
    const byId = (rows: [ShipmentId, VendorId | null][]) =>
      Object.fromEntries(rows.toSorted(([a], [b]) => (a < b ? -1 : 1)));
    expect(byId(stored.map((row) => [row.id, row.seller]))).toEqual(
      byId(full.map((row) => [row.id, row.seller_id])),
    );
    return {
      reached: new Set(ids),
      seller: byId(stored.map((row) => [row.id, row.seller])),
    };
  }

  it.each(["sms", "mail"] as const)(
    "refreshes only the Shipments %s evidence can change, to what a full recompute gives",
    async (channel) => {
      const q = getDb(ctx.db);
      const party = await insertFieldsFixture(ctx.db, "ledgerParty", {
        name: "Synthetic Member Peers",
        kind: "member",
        userId: ctx.actor.userId,
      });
      const acme = await insertFieldsFixture(ctx.db, "vendor", {
        name: "Acme Goods",
      });
      const notice = async (tracking: string, from = "1") =>
        channel === "sms"
          ? insertSms(tracking, { sender: `5000${from}` })
          : (
              await insertEmailWithCapture({
                ledgerPartyId: party.id,
                sender: `Relay <alerts@relay-${from}.example>`,
                subject: "Your parcel",
                bodyText: `ACME GOODS delivered ${tracking}`,
              })
            ).capture;
      const proofPurchase = await insertFieldsFixture(ctx.db, "purchase", {
        vendorId: acme.id,
        date: "2026-06-01",
      });
      const firstProof = await insertShipment("500000000001", {
        vendorId: acme.id,
      });
      await observe(await notice("500000000001"), firstProof, "500000000001");
      const proof = await insertShipment("500000000002", {
        purchaseId: proofPurchase.id,
      });
      const peer = await insertShipment("500000000003");
      const peerCapture = await notice("500000000003");
      await observe(peerCapture, peer, "500000000003");
      const other = await insertShipment("500000000004");
      const stranger = await insertShipment("500000000005");
      await observe(
        await notice("500000000005", "2"),
        stranger,
        "500000000005",
      );
      expect((await drainSellers()).seller[peer]).toBeNull();

      /** The peer's seller after `write`, which must not reach the stranger. */
      const after = async (write: () => Promise<unknown>) => {
        await write();
        const { reached, seller } = await drainSellers();
        expect(reached).toContain(peer);
        expect(reached).not.toContain(stranger);
        return seller[peer];
      };
      const patch = (
        id: string,
        values: Partial<typeof shipmentObservation.$inferInsert>,
      ) =>
        q
          .update(shipmentObservation)
          .set(values)
          .where(eq(shipmentObservation.id, id));

      // Insert: a second purchase teaches the sender's seller to its peers.
      const proofCapture = await notice("500000000002");
      let proofObservation = "";
      const observeProof = async () => {
        proofObservation = await observe(proofCapture, proof, "500000000002");
      };
      expect(await after(observeProof)).toBe(acme.id);

      // Supersede, then restore.
      const [replacement] = await q
        .select({ id: shipmentObservation.id })
        .from(shipmentObservation)
        .where(eq(shipmentObservation.shipmentId, firstProof));
      const superseded = { supersededById: replacement!.id };
      const live = { supersededById: null };
      expect(await after(() => patch(proofObservation, superseded))).toBeNull();
      expect(await after(() => patch(proofObservation, live))).toBe(acme.id);

      // Move off the purchase-linked Shipment and back.
      expect(
        await after(() => patch(proofObservation, { shipmentId: other })),
      ).toBeNull();
      expect(
        await after(() => patch(proofObservation, { shipmentId: proof })),
      ).toBe(acme.id);

      // Another Shipment on the peer's own capture disqualifies the capture.
      let sharing = "";
      expect(
        await after(async () => {
          sharing = await observe(peerCapture, other, "500000000004");
        }),
      ).toBeNull();
      expect(await after(() => patch(sharing, superseded))).toBe(acme.id);

      // The proof Shipment's and its Purchase's own edits reach peers too.
      const link = (purchaseId: PurchaseId | null) =>
        q.update(shipment).set({ purchaseId }).where(eq(shipment.id, proof));
      expect(await after(() => link(null))).toBeNull();
      expect(await after(() => link(proofPurchase.id))).toBe(acme.id);
      const remove = (deletedAt: Date | null) =>
        q
          .update(purchase)
          .set({ deletedAt })
          .where(eq(purchase.id, proofPurchase.id));
      expect(await after(() => remove(seenAt))).toBeNull();
      expect(await after(() => remove(null))).toBe(acme.id);

      // Capture keeps no old `observationId`, so a removed bridge reaches every
      // unlinked Shipment, the one it left included.
      await q
        .delete(shipmentObservationCapture)
        .where(
          and(
            eq(shipmentObservationCapture.observationId, proofObservation),
            eq(shipmentObservationCapture.captureId, proofCapture.id),
          ),
        );
      await q
        .delete(shipmentObservation)
        .where(eq(shipmentObservation.id, proofObservation));
      const deleted = await drainSellers();
      expect(deleted.reached).toContain(stranger);
      expect(deleted.seller[peer]).toBeNull();
    },
  );
});
