import type { VendorId } from "@cubby/schemas/identifiers";
import { sql } from "drizzle-orm";
import { createRepoIdentity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import {
  buildVendorCrossPurchaseCandidatePairsSql,
  vendorDuplicateDetector,
} from "~/domains/vendor/server/repo/duplicates";
import { decideVendorIdentity } from "~/domains/vendor/server/repo/vendor";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { financialTransactionAllocation } from "~/server/db/schema";
import {
  canonicalPairKey,
  MAX_SWEEP_PAGE_LIMIT,
  type DetectedDuplicate,
} from "~/server/generic/duplicates/core";
import { insertWithShortcode as insert } from "~/server/generic/shortcode/repo/shortcode-utils";

describe("Store (Vendor) duplicate detector (Postgres integration)", () => {
  const ctx = withTestDb();

  it("finds normalized-name, extends, shared-alias, and related cross-purchase pairs, enforces live-Purchase gating and vetoes, returns no pair twice, and pages completely", async () => {
    const account = await createRepoIdentity(ctx, "financialAccount", {
      name: "Synthetic Card",
      identity: { kind: "cash" },
    });

    async function addLivePurchase(vendorId: VendorId, date: string) {
      return insertFieldsFixture(ctx.db, "purchase", {
        vendorId,
        date,
        statedTotal: 1_500n,
      });
    }

    async function addCrossPurchasePair(
      orderVendorId: VendorId,
      bankVendorId: VendorId,
      date: string,
      amountMinor: bigint,
      orderId: string,
    ) {
      await insertFieldsFixture(ctx.db, "purchase", {
        vendorId: orderVendorId,
        date,
        orderId,
        statedTotal: amountMinor,
      });
      const bankPur = await insertFieldsFixture(ctx.db, "purchase", {
        vendorId: bankVendorId,
        date,
        orderId: null,
        statedTotal: null,
      });
      const tx = await insert(ctx.db, "financialTransaction", {
        accountId: account.entityId,
        kind: "purchase",
        status: "posted",
        postedDate: date,
        amount: amountMinor,
        merchant: "Synthetic Bank Merchant",
      });
      await getDb(ctx.db).insert(financialTransactionAllocation).values({
        transactionId: tx.id,
        purchaseId: bankPur.id,
        amountMinor,
        confirmsMerchant: true,
      });
    }

    // 1. Same normalized name (accents, leading "the", legal suffix, .com) -> strong (likely), even without Purchases.
    const accentA = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Café Lumo",
    });
    const accentB = await insertFieldsFixture(ctx.db, "vendor", {
      name: "The Cafe Lumo, Inc.",
    });
    const dotComA = await insertFieldsFixture(ctx.db, "vendor", {
      name: "lumobyfern.com",
    });
    const dotComB = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Lumo by Fern",
    });

    // Meaningful word ("Market") stays distinct.
    const pearlA = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Pearl",
    });
    const pearlB = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Pearl Market",
    });

    // 2. store_name_extends: weak when both have live Purchases, none when one has no Purchases.
    const extLiveA = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Fern Builders",
    });
    const extLiveB = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Fern Builders Supply",
    });
    await addLivePurchase(extLiveA.id, "2026-01-10");
    await addLivePurchase(extLiveB.id, "2026-01-11");

    const extNoPurA = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Cedar Lumber",
    });
    const extNoPurB = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Cedar Lumber Yard",
    });
    await addLivePurchase(extNoPurA.id, "2026-01-12");

    // 3. store_shared_alias: weak when both have live Purchases, none when one has no Purchases.
    const aliasLiveA = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Alpha Holdings",
      aliases: ["Harbor Roasters"],
    });
    const aliasLiveB = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Harbor Roasters LLC",
    });
    await addLivePurchase(aliasLiveA.id, "2026-02-10");
    await addLivePurchase(aliasLiveB.id, "2026-02-11");

    const aliasNoPurA = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Beta Holdings",
      aliases: ["Willow Crafts"],
    });
    const aliasNoPurB = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Willow Crafts",
    });
    await addLivePurchase(aliasNoPurA.id, "2026-02-12");

    // 4. Cross-store likely Purchase pair: related names -> strong; unrelated names -> none.
    const crossRelatedA = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Orchard Roasters",
    });
    const crossRelatedB = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Orchard Coffee",
    });
    await addCrossPurchasePair(
      crossRelatedA.id,
      crossRelatedB.id,
      "2026-04-01",
      3_300n,
      "ORCH-1",
    );

    const crossUnrelatedA = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Quartz Marketplace",
    });
    const crossUnrelatedB = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Cobalt Maker",
    });
    await addCrossPurchasePair(
      crossUnrelatedA.id,
      crossUnrelatedB.id,
      "2026-04-15",
      4_400n,
      "QUARTZ-1",
    );

    // 5. Marked distinct pair -> vetoed.
    const distinctA = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Twin Books LLC",
    });
    const distinctB = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Twin Books",
    });
    await decideVendorIdentity(
      ctx.db,
      [distinctA.shortcode, distinctB.shortcode],
      ctx.actor,
    );

    // 6. Two system stores with matching names -> vetoed.
    const sysA = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Generic System",
      systemKey: "synthetic_sys_a",
    });
    const sysB = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Generic System Inc",
      systemKey: "synthetic_sys_b",
    });

    // Sweep completely with tiny page size (limit = 2), checking no pair is ever emitted twice.
    const collected: DetectedDuplicate<
      Parameters<typeof vendorDuplicateDetector.evidence>[0],
      ReturnType<typeof vendorDuplicateDetector.evidence>[number],
      VendorId
    >[] = [];
    const seenKeys = new Set<string>();
    let afterId: VendorId | null = null;
    let pages = 0;
    do {
      const page = await vendorDuplicateDetector.detect(ctx.db, {
        kind: "sweep",
        afterId,
        limit: 2,
      });
      pages += 1;
      expect(pages).toBeLessThan(30);
      for (const item of page.results) {
        expect(seenKeys.has(item.key), `duplicate emitted: ${item.key}`).toBe(
          false,
        );
        seenKeys.add(item.key);
        collected.push(item);
      }
      afterId = page.nextCursor?.afterId ?? null;
    } while (afterId !== null);

    expect(pages).toBeGreaterThan(5);
    const byKey = new Map(collected.map((item) => [item.key, item]));

    expect(
      byKey.get(canonicalPairKey("vendor", accentA.id, accentB.id)),
    ).toMatchObject({ rank: "likely" });
    expect(
      byKey.get(canonicalPairKey("vendor", dotComA.id, dotComB.id)),
    ).toMatchObject({ rank: "likely" });
    expect(byKey.has(canonicalPairKey("vendor", pearlA.id, pearlB.id))).toBe(
      false,
    );

    expect(
      byKey.get(canonicalPairKey("vendor", extLiveA.id, extLiveB.id)),
    ).toMatchObject({ rank: "possible" });
    expect(
      byKey.has(canonicalPairKey("vendor", extNoPurA.id, extNoPurB.id)),
    ).toBe(false);

    expect(
      byKey.get(canonicalPairKey("vendor", aliasLiveA.id, aliasLiveB.id)),
    ).toMatchObject({ rank: "possible" });
    expect(
      byKey.has(canonicalPairKey("vendor", aliasNoPurA.id, aliasNoPurB.id)),
    ).toBe(false);

    expect(
      byKey.get(canonicalPairKey("vendor", crossRelatedA.id, crossRelatedB.id)),
    ).toMatchObject({ rank: "likely" });
    expect(
      byKey.has(
        canonicalPairKey("vendor", crossUnrelatedA.id, crossUnrelatedB.id),
      ),
    ).toBe(false);

    expect(
      byKey.has(canonicalPairKey("vendor", distinctA.id, distinctB.id)),
    ).toBe(false);
    expect(byKey.has(canonicalPairKey("vendor", sysA.id, sysB.id))).toBe(false);

    // Targeted `ids` scope finds pairs touching requested ids and stays bounded.
    const targeted = await vendorDuplicateDetector.detect(ctx.db, {
      kind: "ids",
      ids: [crossRelatedB.id],
    });
    expect(targeted.nextCursor).toBeNull();
    expect(targeted.results.map((item) => item.key)).toContain(
      canonicalPairKey("vendor", crossRelatedA.id, crossRelatedB.id),
    );

    // Oversized sweep limit stays bounded and cross-purchase SQL executes cleanly.
    const bounded = await vendorDuplicateDetector.candidates(ctx.db, {
      kind: "sweep",
      limit: MAX_SWEEP_PAGE_LIMIT + 10_000,
    });
    expect(bounded.nextCursor).toBeNull();

    const orderedCrossLeft =
      crossRelatedA.id < crossRelatedB.id ? crossRelatedA.id : crossRelatedB.id;
    const crossQuery = buildVendorCrossPurchaseCandidatePairsSql(
      [orderedCrossLeft],
      true,
    );
    const rows = await getDb(ctx.db).execute<{
      left_id: string;
      right_id: string;
    }>(crossQuery);
    expect(rows.rows.length).toBeGreaterThanOrEqual(1);

    const explain = await getDb(ctx.db).execute<{ "QUERY PLAN": string }>(
      sql`EXPLAIN ${crossQuery}`,
    );
    expect(explain.rows.length).toBeGreaterThan(0);
  });
});
