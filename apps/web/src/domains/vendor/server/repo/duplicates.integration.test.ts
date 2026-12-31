import type { VendorId } from "@cubby/schemas/identifiers";
import { sql } from "drizzle-orm";
import { createRepoIdentity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import {
  buildVendorCandidatePairsSql,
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

  it("finds name, sender, domain, and cross-purchase pairs, enforces exclusivity and vetoes, returns no pair twice, and pages completely", async () => {
    // 1. Same normalized name -> strong (likely).
    const normA = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Northstar Supply, Inc.",
    });
    const normB = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Northstar Supply",
    });

    // 2. Containment -> weak (possible).
    const containA = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Example Store",
    });
    const containB = await insertFieldsFixture(ctx.db, "vendor", {
      name: "SYNTHETIC EXAMPLE STORE ONLINE",
    });

    // 3. Small spelling difference -> weak (possible).
    const spellA = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Harbor Goods",
    });
    const spellB = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic HarborGoods",
    });

    // 4. Exclusive shared email sender (2 stores -> strong) vs 3-store sender (nothing).
    const senderExclA = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Sender Alpha",
      orderEmailSenders: ["orders@exclusive-syn.example"],
    });
    const senderExclB = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Sender Beta",
      orderEmailSenders: ["orders@exclusive-syn.example"],
    });
    const sharedSender1 = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Relay One",
      orderEmailSenders: ["receipts@shared-relay.example"],
    });
    const sharedSender2 = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Relay Two",
      orderEmailSenders: ["receipts@shared-relay.example"],
    });
    const sharedSender3 = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Relay Three",
      orderEmailSenders: ["receipts@shared-relay.example"],
    });

    // 5. Exclusive shared site domain (2 stores -> strong) vs 3-store domain (nothing).
    const domainExclA = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Domain Alpha",
      website: "https://www.unique-maker.example/shop",
    });
    const domainExclB = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Domain Beta",
      browserDomains: ["checkout.unique-maker.example"],
    });
    const sharedDom1 = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Mall One",
      website: "https://one.shared-mall.example",
    });
    const sharedDom2 = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Mall Two",
      website: "https://two.shared-mall.example",
    });
    const sharedDom3 = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Mall Three",
      website: "https://three.shared-mall.example",
    });

    // 6. Cross-store likely Purchase pairs: 2 pairs between unrelated names -> strong!
    const crossA = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Orchard Roasters",
    });
    const crossB = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Quartz Espresso",
    });
    const account = await createRepoIdentity(ctx, "financialAccount", {
      name: "Synthetic Card",
      identity: { kind: "cash" },
    });
    for (const [date, amountMinor] of [
      ["2026-04-01", 3_300n],
      ["2026-04-15", 4_400n],
    ] as const) {
      await insertFieldsFixture(ctx.db, "purchase", {
        vendorId: crossA.id,
        date,
        orderId: `ROAST-${date}`,
        statedTotal: amountMinor,
      });
      const bankPur = await insertFieldsFixture(ctx.db, "purchase", {
        vendorId: crossB.id,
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
        merchant: "Synthetic Quartz",
      });
      await getDb(ctx.db).insert(financialTransactionAllocation).values({
        transactionId: tx.id,
        purchaseId: bankPur.id,
        amountMinor,
        confirmsMerchant: true,
      });
    }

    // 7. Marked distinct pair -> vetoed.
    const distinctA = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Twin Books LLC",
    });
    const distinctB = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Twin Books",
    });
    await decideVendorIdentity(
      ctx.db,
      [distinctA.shortcode, distinctB.shortcode],
      ctx.actor,
    );

    // 8. Two system stores with matching names -> vetoed.
    const sysA = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Generic System",
      systemKey: "synthetic_sys_a",
    });
    const sysB = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Generic System Inc",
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
      byKey.get(canonicalPairKey("vendor", normA.id, normB.id)),
    ).toMatchObject({
      rank: "likely",
    });
    expect(
      byKey.get(canonicalPairKey("vendor", containA.id, containB.id)),
    ).toMatchObject({ rank: "possible" });
    expect(
      byKey.get(canonicalPairKey("vendor", spellA.id, spellB.id)),
    ).toMatchObject({
      rank: "possible",
    });
    expect(
      byKey.get(canonicalPairKey("vendor", senderExclA.id, senderExclB.id)),
    ).toMatchObject({ rank: "likely" });
    expect(
      byKey.has(canonicalPairKey("vendor", sharedSender1.id, sharedSender2.id)),
    ).toBe(false);
    expect(
      byKey.has(canonicalPairKey("vendor", sharedSender1.id, sharedSender3.id)),
    ).toBe(false);
    expect(
      byKey.get(canonicalPairKey("vendor", domainExclA.id, domainExclB.id)),
    ).toMatchObject({ rank: "likely" });
    expect(
      byKey.has(canonicalPairKey("vendor", sharedDom1.id, sharedDom2.id)),
    ).toBe(false);
    expect(
      byKey.has(canonicalPairKey("vendor", sharedDom2.id, sharedDom3.id)),
    ).toBe(false);
    expect(
      byKey.get(canonicalPairKey("vendor", crossA.id, crossB.id)),
    ).toMatchObject({ rank: "likely" });
    expect(
      byKey.has(canonicalPairKey("vendor", distinctA.id, distinctB.id)),
    ).toBe(false);
    expect(byKey.has(canonicalPairKey("vendor", sysA.id, sysB.id))).toBe(false);

    // Targeted `ids` scope finds pairs touching requested ids and stays bounded.
    const targeted = await vendorDuplicateDetector.detect(ctx.db, {
      kind: "ids",
      ids: [crossB.id],
    });
    expect(targeted.nextCursor).toBeNull();
    expect(targeted.results.map((item) => item.key)).toContain(
      canonicalPairKey("vendor", crossA.id, crossB.id),
    );

    // Oversized sweep limit stays bounded and candidate SQL executes cleanly.
    const bounded = await vendorDuplicateDetector.candidates(ctx.db, {
      kind: "sweep",
      limit: MAX_SWEEP_PAGE_LIMIT + 10_000,
    });
    expect(bounded.nextCursor).toBeNull();

    const orderedNormLeft = normA.id < normB.id ? normA.id : normB.id;
    const vendorQuery = buildVendorCandidatePairsSql([orderedNormLeft], true);
    const rows = await getDb(ctx.db).execute<{
      left_id: string;
      right_id: string;
    }>(vendorQuery);
    expect(rows.rows.length).toBeGreaterThanOrEqual(1);

    const vendorExplain = await getDb(ctx.db).execute<{ "QUERY PLAN": string }>(
      sql`EXPLAIN ${vendorQuery}`,
    );
    expect(vendorExplain.rows.length).toBeGreaterThan(0);
  });
});
