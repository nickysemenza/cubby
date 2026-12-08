/** Synthetic shipment-packet work publications: the recheck retires only the
 * ones whose question no longer stands. */
import { parseEntityId } from "@cubby/schemas/identifiers";
import type { KernelGap } from "@cubby/schemas/kernel/stage";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vitest";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  scopeState,
  shipment,
  shipmentSourceCapture,
  shipmentSourcePackage,
} from "~/server/db/schema";
import { retainedMailFixture } from "~/server/domains/purchase-import/operations/order-import.fixtures";
import { decide } from "~/server/kernel/api";
import { publishWorkGap } from "~/server/kernel/work-publication";

import {
  LEGACY_CARRIER_CONFLICT_INPUTS,
  retireObsoleteShipmentPacketGaps,
  SHIPMENT_CAPTURE_AMBIGUITY_CAUSE,
  SHIPMENT_CARRIER_CONFLICT_CAUSE,
  SHIPMENT_PACKET_SCOPE,
  SOURCE_BINDING_AMBIGUITY_INPUT,
} from "./packet-gaps";

const MEMBER = "00000000-0000-4000-8000-00000000a001";
const HANDOFF = LEGACY_CARRIER_CONFLICT_INPUTS[2];

describe("retireObsoleteShipmentPacketGaps", () => {
  const ctx = withTestDb();

  const packetGap = async (
    name: string,
    ref: string,
    input: string,
    cause = SHIPMENT_CAPTURE_AMBIGUITY_CAUSE,
  ) => {
    const key = `work:shipment-packet:synthetic-${name}:${MEMBER}:${ref}`;
    const gap: KernelGap = {
      kind: "decision",
      input,
      actor: "agent",
      workClass: "agent_work",
      holdKind: null,
      cause,
      roster: "stable",
      since: "2026-11-01T00:00:00.000Z",
      until: null,
      inputHash: null,
      actions: [],
    };
    await publishWorkGap(ctx.db, { kind: SHIPMENT_PACKET_SCOPE, key }, gap);
    return key;
  };
  // Trackingless: a tracked Shipment needs dated source events.
  const newShipment = async (name: string) =>
    (
      await insertWithShortcode(ctx.db, "shipment", {
        name: `Synthetic package ${name}`,
      })
    ).id;
  const bind = (shipmentId: string, sourceKey: string, packageKey: string) =>
    getDb(ctx.db)
      .insert(shipmentSourcePackage)
      .values({
        shipmentId: parseEntityId("shipment", shipmentId),
        sourceKey,
        packageKey,
      });
  const remaining = async () =>
    (
      await getDb(ctx.db)
        .select({ key: scopeState.scopeKey })
        .from(scopeState)
        .where(eq(scopeState.scopeKind, SHIPMENT_PACKET_SCOPE))
    )
      .map(({ key }) => key)
      .sort();

  it("retires settled packet questions and keeps live ambiguities", async () => {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic shipment member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const mailFor = async (messageId: string) => {
      const mail = await retainedMailFixture(ctx.db, {
        ledgerPartyId: party.id,
        messageId,
        checksum: messageId.padEnd(64, "0"),
      });
      if (!mail) throw new Error("Synthetic mail fixture missing");
      return mail.emailId;
    };
    const capture = (emailId: string, sourceKey: string) =>
      getDb(ctx.db)
        .insert(shipmentSourceCapture)
        .values({
          sourceKey,
          checksum: `${sourceKey}-checksum`,
          actorUserId: ctx.actor.userId,
          emailId: parseEntityId("email", emailId),
          source: {
            kind: "tracking_page",
            url: "https://tracking.example/synthetic",
            externalKey: sourceKey,
            capturedAt: "2026-11-01T00:00:00.000Z",
            content: "Synthetic shipment evidence",
          },
        });
    const carrier = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Parcel Carrier",
    });

    // One source, two respelled package keys, one Shipment: no collision.
    const single = await newShipment("SYNTH-SINGLE-1");
    await bind(single, "source-single", "SYNTH-SINGLE-1");
    await bind(single, "source-single", "synth single 1");
    const singleGap = await packetGap(
      "single",
      `shipment:${single}`,
      SOURCE_BINDING_AMBIGUITY_INPUT,
    );
    // One source naming two distinct packages, one Shipment each.
    const first = await newShipment("SYNTH-PAIR-1");
    const second = await newShipment("SYNTH-PAIR-2");
    await bind(first, "source-pair", "SYNTH-PAIR-1");
    await bind(second, "source-pair", "SYNTH-PAIR-2");
    const pairGap = await packetGap(
      "pair",
      `shipment:${first}`,
      `${SOURCE_BINDING_AMBIGUITY_INPUT} Synthetic advisory.`,
    );
    // Two Shipments one source binds under respellings of one package key.
    const collided = await newShipment("SYNTH-SHARED-1");
    const twin = await newShipment("SYNTH-SHARED-2");
    await bind(collided, "source-shared", "PKG-SHARED");
    await bind(twin, "source-shared", "pkg shared");
    const collisionGap = await packetGap(
      "shared",
      `shipment:${collided}`,
      SOURCE_BINDING_AMBIGUITY_INPUT,
    );
    // A removed Shipment.
    const removed = await newShipment("SYNTH-REMOVED-1");
    await getDb(ctx.db)
      .update(shipment)
      .set({ deletedAt: new Date() })
      .where(eq(shipment.id, removed));
    const removedGap = await packetGap(
      "removed",
      `shipment:${removed}`,
      SOURCE_BINDING_AMBIGUITY_INPUT,
    );
    // An unruled carrier conflict on a live Shipment.
    const unruled = await newShipment("SYNTH-UNRULED-1");
    const unruledGap = await packetGap(
      "unruled",
      `shipment:${unruled}`,
      "Carrier claims disagree; review.",
      SHIPMENT_CARRIER_CONFLICT_CAUSE,
    );
    // A legacy carrier conflict on an Email with no retained capture.
    const orphanGap = await packetGap(
      "orphan",
      `email:${await mailFor("synthetic-orphan")}`,
      HANDOFF,
    );
    // A legacy carrier conflict on an Email whose capture binds no Shipment:
    // intake still raises that question before association.
    const unboundEmail = await mailFor("synthetic-unbound");
    await capture(unboundEmail, "source-unbound");
    const unboundGap = await packetGap(
      "unbound",
      `email:${unboundEmail}`,
      HANDOFF,
    );
    // A legacy carrier conflict whose bound Shipment's carrier is ruled.
    const ruledEmail = await mailFor("synthetic-ruled");
    const ruled = await newShipment("SYNTH-RULED-1");
    await capture(ruledEmail, "source-ruled");
    await bind(ruled, "source-ruled", "SYNTH-RULED-1");
    await decide(ctx.db, ctx.actor, [
      {
        channel: "assignment",
        kind: "set",
        subject: `shipment:${ruled}`,
        field: "carrierId",
        value: carrier.id,
      },
    ]);
    const ruledGap = await packetGap("ruled", `email:${ruledEmail}`, HANDOFF);

    expect(await retireObsoleteShipmentPacketGaps(ctx.db, { limit: 50 })).toBe(
      5,
    );
    expect(await remaining()).toEqual(
      [collisionGap, unruledGap, unboundGap].sort(),
    );
    for (const retired of [singleGap, pairGap, removedGap, orphanGap, ruledGap])
      expect(await remaining()).not.toContain(retired);
    expect(await retireObsoleteShipmentPacketGaps(ctx.db, { limit: 50 })).toBe(
      0,
    );
  });
});
