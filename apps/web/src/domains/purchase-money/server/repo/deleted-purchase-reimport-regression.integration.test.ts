import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { expect, it } from "vite-plus/test";

import { orderEventKey } from "~/domains/purchase-money/server/policy/payment-keys";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { decision, purchase, sourceOrderObservation } from "~/server/db/schema";

import { prepareDeletedPurchaseReimport } from "./deleted-purchase-reimport";

const ctx = withTestDb();

it.each(["none", "release", "set"] as const)(
  "a current %s line decision supersedes the historical detached-Expense assignment",
  async (kind) => {
    const db = getDb(ctx.db);
    const vendor = await insert(ctx.db, "vendor", {
      name: "Synthetic reimport store",
    });
    const date = "2026-01-15";
    const prior = await insert(ctx.db, "purchase", {
      vendorId: vendor.id,
      date,
    });
    const line = await insert(ctx.db, "expense", {
      name: "Synthetic item",
      date,
      cost: 1000n,
      costType: "materials",
    });
    await db
      .update(purchase)
      .set({ deletedAt: new Date() })
      .where(eq(purchase.id, prior.id));
    const [observation] = await db
      .insert(sourceOrderObservation)
      .values({
        vendorId: vendor.id,
        orderKey: "SYN-REIMPORT",
        purchaseId: prior.id,
        sourceKind: "vendor_export",
        sourceExternalKey: "synthetic:released-line",
        checksum: "0".repeat(64),
        contentFingerprint: "0".repeat(64),
        productBindings: [],
        extraction: {
          status: "ready",
          candidate: {
            orderId: "SYN-REIMPORT",
            orderedAt: date,
            currency: "USD",
            merchant: vendor.name,
            sourceEvent: "confirmation",
            printedGrandTotal: 10,
            lines: [{ title: line.name, lineKind: "principal", amount: 10 }],
            payments: [],
          },
        },
      })
      .returning();
    const field = "line-record:0";
    const slot = {
      subject: `purchaseEvent:${orderEventKey(observation!)}`,
      channel: "assignment" as const,
      field,
      slot: field,
      actorKind: "member" as const,
      actorId: ctx.actor.userId,
    };
    await db.insert(decision).values({
      ...slot,
      kind: "set",
      value: line.id,
      at: new Date("2026-01-15T01:00:00Z"),
    });
    const original = await prepareDeletedPurchaseReimport(ctx.db, [
      observation!,
    ]);
    expect(original.proofs[0]?.expenses.map(({ id }) => id)).toEqual([line.id]);

    await db.insert(decision).values({
      ...slot,
      kind,
      value: kind === "set" ? { obsolete: true } : null,
      at: new Date("2026-01-15T02:00:00Z"),
    });
    expect(
      await prepareDeletedPurchaseReimport(ctx.db, [observation!]),
    ).toMatchObject({
      decisions: [{ field: "reimport" }],
      proofs: [],
    });
  },
);
