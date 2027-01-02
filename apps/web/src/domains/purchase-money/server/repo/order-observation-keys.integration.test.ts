import { randomUUID } from "node:crypto";

import { and, inArray, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { orderObservationFactKeys } from "~/domains/purchase-money/server/policy/payment-keys";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { sourceOrderObservation } from "~/server/db/schema";

import { currentOrderObservationSql } from "./order-observation-keys";

describe("currentOrderObservationSql", () => {
  const ctx = withTestDb();

  it("supersedes older NULL-party observations while isolating different vendors sharing an orderKey", async () => {
    const db = getDb(ctx.db);
    const member = await insert(ctx.db, "ledgerParty", {
      name: "Synthetic Observation Member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const vendorA = await insert(ctx.db, "vendor", {
      name: "Synthetic Vendor Alpha",
    });
    const vendorB = await insert(ctx.db, "vendor", {
      name: "Synthetic Vendor Beta",
    });

    const olderNullId = randomUUID();
    const newerNullId = randomUUID();
    const vendorAObsId = randomUUID();
    const vendorBObsId = randomUUID();

    const makeRow = (input: {
      id: string;
      vendorId: typeof vendorA.id;
      orderKey: string;
      ledgerPartyId: typeof member.id | null;
      sourceExternalKey: string;
      createdAt: Date;
    }) => ({
      id: input.id,
      vendorId: input.vendorId,
      orderKey: input.orderKey,
      sourceKind: "vendor_export" as const,
      sourceExternalKey: input.sourceExternalKey,
      sourceClaimId: null,
      ledgerPartyId: input.ledgerPartyId,
      checksum: "a".repeat(64),
      contentFingerprint: "b".repeat(64),
      extraction: {
        status: "ready" as const,
        candidate: {
          orderId: input.orderKey,
          merchant: "Synthetic Merchant",
          orderedAt: "2026-05-01",
          currency: "USD",
          printedGrandTotal: 10,
          sourceEvent: "confirmation" as const,
          lines: [],
          payments: [],
        },
      },
      productBindings: [],
      factKeys: [
        `row:SourceOrderObservation:${input.id}`,
        ...orderObservationFactKeys({
          vendorId: input.vendorId,
          orderKey: input.orderKey,
          sourceKind: "vendor_export",
          sourceExternalKey: input.sourceExternalKey,
          sourceClaimId: null,
          ledgerPartyId: input.ledgerPartyId,
          extraction: {
            status: "ready" as const,
            candidate: {
              orderId: input.orderKey,
              merchant: "Synthetic Merchant",
              orderedAt: "2026-05-01",
              currency: "USD",
              printedGrandTotal: 10,
              sourceEvent: "confirmation" as const,
              lines: [],
              payments: [],
            },
          },
        }),
      ],
      createdAt: input.createdAt,
    });

    await db.insert(sourceOrderObservation).values([
      makeRow({
        id: olderNullId,
        vendorId: vendorA.id,
        orderKey: "SYN-NULL-PARTY-1",
        ledgerPartyId: null,
        sourceExternalKey: "synthetic:null:1",
        createdAt: new Date("2026-05-01T10:00:00.000Z"),
      }),
      makeRow({
        id: newerNullId,
        vendorId: vendorA.id,
        orderKey: "SYN-NULL-PARTY-1",
        ledgerPartyId: null,
        sourceExternalKey: "synthetic:null:2",
        createdAt: new Date("2026-05-01T11:00:00.000Z"),
      }),
      makeRow({
        id: vendorAObsId,
        vendorId: vendorA.id,
        orderKey: "SYN-SHARED-BARE-9",
        ledgerPartyId: member.id,
        sourceExternalKey: "synthetic:vendor-a:9",
        createdAt: new Date("2026-05-01T10:00:00.000Z"),
      }),
      makeRow({
        id: vendorBObsId,
        vendorId: vendorB.id,
        orderKey: "SYN-SHARED-BARE-9",
        ledgerPartyId: member.id,
        sourceExternalKey: "synthetic:vendor-b:9",
        createdAt: new Date("2026-05-01T11:00:00.000Z"),
      }),
    ]);

    const current = await db
      .select({ id: sourceOrderObservation.id })
      .from(sourceOrderObservation)
      .where(
        and(
          inArray(sourceOrderObservation.id, [
            olderNullId,
            newerNullId,
            vendorAObsId,
            vendorBObsId,
          ]),
          currentOrderObservationSql(
            sql`('purchaseEvent:order:vendor:' || ${sourceOrderObservation.vendorId} || ':' || ${sourceOrderObservation.orderKey})`,
          ),
        ),
      );

    const currentIds = new Set(current.map((row) => row.id));
    expect(currentIds.has(olderNullId)).toBe(false);
    expect(currentIds.has(newerNullId)).toBe(true);
    expect(currentIds.has(vendorAObsId)).toBe(true);
    expect(currentIds.has(vendorBObsId)).toBe(true);
  });
});
