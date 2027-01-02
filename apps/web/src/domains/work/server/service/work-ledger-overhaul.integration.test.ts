import type { WorkLedgerRow } from "@cubby/schemas/work-ledger";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { auditLog, dataExceptionRecord } from "~/server/db/schema";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";
import { evaluateRow } from "~/server/generic/data-quality/repo/presentation";
import { evaluateLiveQuality } from "~/server/generic/data-quality/repo/stored";
import { publishQualityFixtures } from "~/server/testing/quality.fixtures";
import {
  createProductFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

import { readWorkLedgerWith } from "./work-ledger";
import { workQueueComposition } from "./work-queue-composition";

describe("Work ledger overhaul: stock place grouping and no-next-step gaps", () => {
  const ctx = withTestDb();

  it("ranks inventory_verified below normal completeness work and groups unverified stock by place", async () => {
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Synthetic Stock Member",
      userId: ctx.actor.userId,
    });
    const store = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic grocery market",
      itemizationExpectation: "required",
    });
    const account = await insertFieldsFixture(ctx.db, "vendorAccount", {
      vendorId: store.id,
      ledgerPartyId: member.id,
    });
    const purchase = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: store.id,
      vendorAccountId: account.id,
      date: "2026-12-30",
      displayLabel: "Synthetic recent purchase",
    });
    const pantry = await insertFieldsFixture(ctx.db, "location", {
      name: "Synthetic Kitchen Pantry",
      type: "room",
    });
    const garage = await insertFieldsFixture(ctx.db, "location", {
      name: "Synthetic Garage Shelf",
      type: "room",
    });
    const oats = await createProductFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic rolled oats",
        kind: "consumable",
        stockTracked: true,
      }),
      ctx.actor,
    );
    const rice = await createProductFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic jasmine rice",
        kind: "consumable",
        stockTracked: true,
      }),
      ctx.actor,
    );
    const soap = await createProductFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic dish soap",
        kind: "consumable",
        stockTracked: true,
      }),
      ctx.actor,
    );

    const invOats = await insertFieldsFixture(ctx.db, "inventory", {
      productId: oats.entityId,
      locationId: pantry.id,
      placement: "stock",
      amountValue: 1,
      amountUnit: "each",
      verifiedAt: null,
      createdAt: new Date("2024-01-01T00:00:00Z"),
    });
    const invRice = await insertFieldsFixture(ctx.db, "inventory", {
      productId: rice.entityId,
      locationId: pantry.id,
      placement: "stock",
      amountValue: 2,
      amountUnit: "each",
      verifiedAt: null,
      createdAt: new Date("2024-01-01T00:00:00Z"),
    });
    const invSoap = await insertFieldsFixture(ctx.db, "inventory", {
      productId: soap.entityId,
      locationId: garage.id,
      placement: "stock",
      amountValue: 1,
      amountUnit: "each",
      verifiedAt: null,
      createdAt: new Date("2024-01-01T00:00:00Z"),
    });

    await publishQualityFixtures(ctx.db, "purchase");
    await publishQualityFixtures(ctx.db, "product");
    await publishQualityFixtures(ctx.db, "inventory");

    const composition = workQueueComposition();
    const now = new Date("2026-12-31T19:00:00Z");
    const allItems: WorkLedgerRow[] = [];
    let cursor: string | undefined;
    for (let pageIndex = 0; pageIndex < 5; pageIndex += 1) {
      const page = await readWorkLedgerWith(
        ctx.db,
        composition,
        member.id,
        cursor ? { cursor } : {},
        now,
      );
      allItems.push(...page.items);
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }

    const purchaseIdx = allItems.findIndex(
      (row) =>
        row.id === purchase.shortcode && row.check === "purchase_itemization",
    );
    const verifiedRows = allItems.filter(
      (row) => row.check === "inventory_verified",
    );
    expect(purchaseIdx).toBeGreaterThanOrEqual(0);
    // 3 unverified stock entries collapse into 2 grouped place rows.
    expect(verifiedRows).toHaveLength(2);
    expect(
      verifiedRows
        .map((row) => row.id)
        .sort((a, b) => (a ?? "").localeCompare(b ?? "")),
    ).toEqual(
      [pantry.shortcode, garage.shortcode].sort((a, b) => a.localeCompare(b)),
    );

    // Every inventory_verified row is in tier 3, strictly below normal tier-0 work.
    for (const row of verifiedRows) {
      const idx = allItems.indexOf(row);
      expect(row.rank?.tier).toBe(3);
      expect(idx).toBeGreaterThan(purchaseIdx);
      expect(row.resource).toBe("Stock audit");
    }

    const pantryRow = verifiedRows.find((row) => row.id === pantry.shortcode);
    expect(pantryRow?.placeGroup?.location).toEqual({
      id: pantry.shortcode,
      name: "Synthetic Kitchen Pantry",
    });
    expect(pantryRow?.placeGroup?.itemCount).toBe(2);
    expect(
      pantryRow?.placeGroup?.items
        .map((item) => item.id)
        .sort((a, b) => a.localeCompare(b)),
    ).toEqual(
      [invOats.shortcode, invRice.shortcode].sort((a, b) => a.localeCompare(b)),
    );

    const garageRow = verifiedRows.find((row) => row.id === garage.shortcode);
    expect(garageRow?.placeGroup?.itemCount).toBe(1);
    expect(garageRow?.placeGroup?.items.map((item) => item.id)).toEqual([
      invSoap.shortcode,
    ]);

    // Single-record lookup on an individual inventory item still surfaces its inventory_verified check.
    const singleInv = await readWorkLedgerWith(
      ctx.db,
      composition,
      member.id,
      { id: invOats.shortcode },
      now,
    );
    expect(
      singleInv.items.some(
        (row) =>
          row.id === invOats.shortcode && row.check === "inventory_verified",
      ),
    ).toBe(true);
  });

  it("removes parked gaps with no next step from Work queue while keeping score below 100, and returns them on new evidence", async () => {
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Synthetic Research Member",
      userId: ctx.actor.userId,
    });
    const product = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic unmarked ceramic mug",
      kind: "durable",
    });
    await publishQualityFixtures(ctx.db, "product");
    const composition = workQueueComposition();

    // 1. Open gap appears in Work queue.
    const before = await readWorkLedgerWith(
      ctx.db,
      composition,
      member.id,
      { id: product.shortcode },
      new Date("2026-12-31T19:00:00Z"),
    );
    expect(
      before.items.some(
        (row) => row.id === product.shortcode && row.check === "product_brand",
      ),
    ).toBe(true);

    // 2. Park with research_unresolvable (no next step).
    const parkedAt = new Date("2026-12-31T12:00:00Z");
    const [parkedException] = await getDb(ctx.db)
      .insert(dataExceptionRecord)
      .values({
        entityId: product.id,
        entityKind: "product",
        check: "product_brand",
        reason: "research_unresolvable",
        note: "Synthetic catalog search found no manufacturer mark.",
        createdAt: parkedAt,
        updatedAt: parkedAt,
      })
      .returning();
    await publishQualityFixtures(ctx.db, "product");

    // Stays on the record checklist and keeps the score strictly below 100.
    const [liveAfterPark] = await evaluateLiveQuality(
      ctx.db,
      storedEntryFor("product"),
      [product.id],
    );
    const qualityAfterPark = evaluateRow("product", liveAfterPark!);
    expect(
      qualityAfterPark.gaps.some((gap) => gap.check === "product_brand"),
    ).toBe(true);
    expect(qualityAfterPark.score).not.toBeNull();
    expect(qualityAfterPark.score!).toBeLessThan(100);

    // Leaves the Work queue (both record-scoped and full queue).
    const whileParked = await readWorkLedgerWith(
      ctx.db,
      composition,
      member.id,
      { id: product.shortcode },
      new Date("2026-12-31T19:00:00Z"),
    );
    expect(
      whileParked.items.some(
        (row) => row.id === product.shortcode && row.check === "product_brand",
      ),
    ).toBe(false);

    // 3. New evidence arrives (a new edit to `model` after `parkedAt`), making the wait stale.
    await getDb(ctx.db)
      .insert(auditLog)
      .values({
        entityKind: "product",
        entityId: product.id,
        action: "update",
        changes: {
          model: { from: null, to: "MUG-42" },
        },
        userId: ctx.actor.userId,
        channel: "web",
        createdAt: new Date("2026-12-31T15:00:00Z"),
      });
    await publishQualityFixtures(ctx.db, "product");

    // Returns to the Work queue!
    const afterEvidence = await readWorkLedgerWith(
      ctx.db,
      composition,
      member.id,
      { id: product.shortcode },
      new Date("2026-12-31T19:00:00Z"),
    );
    expect(
      afterEvidence.items.some(
        (row) => row.id === product.shortcode && row.check === "product_brand",
      ),
    ).toBe(true);

    if (parkedException) {
      await getDb(ctx.db)
        .delete(dataExceptionRecord)
        .where(eq(dataExceptionRecord.id, parkedException.id));
    }
  });
});
