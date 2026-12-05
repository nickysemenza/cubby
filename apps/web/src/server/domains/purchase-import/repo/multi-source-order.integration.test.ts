import type { ExtractedOrderCandidate } from "@cubby/schemas/purchase-import";
import { withTestDb } from "tooling/test-setup";
import { expect, it } from "vitest";

import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  entityExternalId,
  expense,
  purchase,
  sourceOrderObservation,
} from "~/server/db/schema";

import {
  mailSource,
  retainedMailFixture,
  memberImport,
  memberImportWorld,
} from "../operations/order-import.fixtures";

const ctx = withTestDb();
it.each([true, false])(
  "books the precise breakdown and one Purchase through a shared status token (detailed first: %s)",
  async (detailedFirst) => {
    const { vendor, party } = await memberImportWorld(ctx.db, ctx.actor);
    const mail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      messageId: "synthetic-details",
      checksum: "d".repeat(64),
    });
    for (const detailed of [detailedFirst, !detailedFirst]) {
      const key = detailed ? "synthetic-details" : "synthetic-summary";
      const candidate: ExtractedOrderCandidate = {
        orderId: detailed ? "SYNTHETIC-42" : null,
        orderAliases: [
          {
            source: "synthetic-store",
            kind: "order_status_token",
            value: detailed
              ? "sample-token"
              : "https://shop.example/123456/orders/sample-token/authenticate?key=synthetic-secret",
          },
        ],
        orderedAt: "2026-09-01",
        merchant: vendor.name,
        currency: "USD",
        printedGrandTotal: 15,
        lines: [
          {
            title: "Synthetic service",
            amount: 12,
            lineKind: "principal",
            costType: "services",
          },
          ...(detailed
            ? [
                { title: "Delivery", amount: 2, lineKind: "shipping" as const },
                { title: "Tax", amount: 1, lineKind: "tax" as const },
              ]
            : [
                {
                  title: "Other adjustment",
                  amount: 3,
                  lineKind: "other_adjustment" as const,
                },
              ]),
        ],
        payments: detailed
          ? [
              { amount: 10, tender: "card" },
              { amount: 5, tender: "stored_value" },
            ]
          : [{ amount: 15, tender: "unknown" }],
      };
      const { committed } = await memberImport(ctx.db, ctx.actor, {
        key,
        orders: [
          {
            stableOrderId: key,
            vendorId: vendor.shortcode,
            source: detailed
              ? mailSource(mail)
              : {
                  kind: "vendor_export",
                  externalKey: key,
                  checksum: "b".repeat(64),
                },
            extraction: { status: "ready", candidate },
          },
        ],
      });
      expect(committed.items).toMatchObject([
        { outcome: expect.stringMatching(/^(created|updated|replayed)$/u) },
      ]);
    }
    const db = getDb(ctx.db);
    const orders = await db.select().from(purchase).where(notDeleted(purchase));
    expect(orders).toMatchObject([
      { orderId: "SYNTHETIC-42", statedTotal: 1500n },
    ]);
    expect(
      await db
        .select({
          kind: entityExternalId.kind,
          value: entityExternalId.externalId,
          owner: entityExternalId.entityId,
        })
        .from(entityExternalId),
    ).toEqual([
      {
        kind: "order_status_token",
        value: "sample-token",
        owner: orders[0]!.id,
      },
    ]);
    const lines = await db
      .select({ kind: expense.lineKind, cost: expense.cost })
      .from(expense)
      .where(notDeleted(expense));
    expect(lines.sort((a, b) => a.kind.localeCompare(b.kind))).toEqual([
      { kind: "principal", cost: 1200n },
      { kind: "shipping", cost: 200n },
      { kind: "tax", cost: 100n },
    ]);
    const observations = await db.select().from(sourceOrderObservation);
    expect(observations).toHaveLength(2);
    expect(new Set(observations.map((row) => row.orderScopeKey)).size).toBe(1);
    expect(JSON.stringify(observations)).not.toContain("synthetic-secret");
  },
);
