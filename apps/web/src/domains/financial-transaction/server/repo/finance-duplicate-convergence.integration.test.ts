import { eq } from "drizzle-orm";
import { createRepoIdentity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { convergeFinanceDuplicatesPage } from "~/domains/financial-transaction/server/operations/converge-finance-duplicates";
import { identityPairKey } from "~/domains/financial-transaction/server/policy/finance-duplicate-convergence";
import { upsertNeedsYouQuestion } from "~/domains/needs-you/server/repo/needs-you";
import { getDb } from "~/server/db/helpers/core";
import {
  financialTransactionAllocation,
  needsYouQuestion,
  purchase,
  shopOrder,
} from "~/server/db/schema";
import { insertWithShortcode as insert } from "~/server/generic/shortcode/repo/shortcode-utils";

import {
  dismissStaleDuplicatePurchaseQuestions,
  loadDuplicatePurchaseCandidates,
} from "./finance-duplicate-convergence";

describe("dismissStaleDuplicatePurchaseQuestions", () => {
  const ctx = withTestDb();

  it("dismisses open purchaseDuplicate questions with conflicting purchaser overrides while leaving compatible, answered, and unrelated questions alone", async () => {
    const memberA = await insert(ctx.db, "ledgerParty", {
      name: "Synthetic Alex",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const memberB = await insert(ctx.db, "ledgerParty", {
      name: "Synthetic Morgan",
      kind: "member",
    });
    const vendor = await insert(ctx.db, "vendor", {
      name: "Synthetic Property Co",
    });
    const account = await createRepoIdentity(ctx, "financialAccount", {
      name: "Synthetic Checking",
      identity: { kind: "cash" },
    });

    const settledA = await insert(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-06-02",
      statedTotal: 150_000n,
      purchaserOverrideId: memberA.id,
    });
    const unpaidB = await insert(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-06-01",
      statedTotal: 150_000n,
      purchaserOverrideId: memberB.id,
    });
    const unpaidUnpinned = await insert(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-06-01",
      statedTotal: 150_000n,
      purchaserOverrideId: null,
    });

    const tx = await insert(ctx.db, "financialTransaction", {
      accountId: account.entityId,
      kind: "purchase",
      status: "posted",
      amount: 150_000n,
      postedDate: "2026-06-02",
      transactionDate: "2026-06-02",
      merchant: "Synthetic Property Co",
      proofTier: "proven",
    });
    await getDb(ctx.db).insert(financialTransactionAllocation).values({
      transactionId: tx.id,
      purchaseId: settledA.id,
      amountMinor: 150_000n,
    });

    const actions = [
      {
        id: "distinct",
        kind: "keep_distinct" as const,
        label: "Separate orders",
        payload: {},
      },
    ];

    // 1. Open conflicting-override duplicate question -> should be dismissed.
    await upsertNeedsYouQuestion(ctx.db, {
      dedupeKey: `duplicate:purchase:${identityPairKey("purchase", settledA.id, unpaidB.id)}`,
      kind: "duplicate_or_conflict",
      urgency: "alert",
      clusterKey: "purchaseDuplicate",
      prompt: "Synthetic conflicting override question?",
      primaryEntity: "purchase",
      primaryEntityId: settledA.id,
      primaryShortcode: settledA.shortcode,
      secondaryEntity: "purchase",
      secondaryEntityId: unpaidB.id,
      secondaryShortcode: unpaidB.shortcode,
      actions,
      metadata: { duplicate: "purchase" },
    });

    // 2. Open compatible-override (one null) question -> must stay open.
    await upsertNeedsYouQuestion(ctx.db, {
      dedupeKey: `duplicate:purchase:${identityPairKey("purchase", settledA.id, unpaidUnpinned.id)}`,
      kind: "duplicate_or_conflict",
      urgency: "alert",
      clusterKey: "purchaseDuplicate",
      prompt: "Synthetic compatible question?",
      primaryEntity: "purchase",
      primaryEntityId: settledA.id,
      primaryShortcode: settledA.shortcode,
      secondaryEntity: "purchase",
      secondaryEntityId: unpaidUnpinned.id,
      secondaryShortcode: unpaidUnpinned.shortcode,
      actions,
      metadata: { duplicate: "purchase" },
    });

    // 3. Already-answered conflicting question -> must stay answered.
    await upsertNeedsYouQuestion(ctx.db, {
      dedupeKey: `duplicate:purchase:answered:${settledA.id}:${unpaidB.id}`,
      kind: "duplicate_or_conflict",
      urgency: "alert",
      clusterKey: "purchaseDuplicate",
      prompt: "Synthetic already answered?",
      primaryEntity: "purchase",
      primaryEntityId: settledA.id,
      primaryShortcode: settledA.shortcode,
      secondaryEntity: "purchase",
      secondaryEntityId: unpaidB.id,
      secondaryShortcode: unpaidB.shortcode,
      actions,
      metadata: { duplicate: "purchase" },
    });
    await getDb(ctx.db)
      .update(needsYouQuestion)
      .set({ status: "answered" })
      .where(
        eq(
          needsYouQuestion.dedupeKey,
          `duplicate:purchase:answered:${settledA.id}:${unpaidB.id}`,
        ),
      );

    // 4. Unrelated cluster with same conflicting pair -> must stay open.
    await upsertNeedsYouQuestion(ctx.db, {
      dedupeKey: `unrelated:${settledA.id}:${unpaidB.id}`,
      kind: "duplicate_or_conflict",
      urgency: "alert",
      clusterKey: "unrelatedCluster",
      prompt: "Synthetic unrelated question?",
      primaryEntity: "purchase",
      primaryEntityId: settledA.id,
      primaryShortcode: settledA.shortcode,
      secondaryEntity: "purchase",
      secondaryEntityId: unpaidB.id,
      secondaryShortcode: unpaidB.shortcode,
      actions,
      metadata: {},
    });

    // First sweep dismisses only the open conflicting purchaseDuplicate row.
    expect(await dismissStaleDuplicatePurchaseQuestions(ctx.db)).toBe(1);
    // Repeated sweep is idempotent.
    expect(await dismissStaleDuplicatePurchaseQuestions(ctx.db)).toBe(0);

    // Convergence does not reopen the conflicting pair.
    const pass = await convergeFinanceDuplicatesPage(ctx.db);
    expect(pass.questionsOpened).toBe(0);

    const rows = await getDb(ctx.db)
      .select({
        dedupeKey: needsYouQuestion.dedupeKey,
        status: needsYouQuestion.status,
      })
      .from(needsYouQuestion);
    const byKey = new Map(rows.map((row) => [row.dedupeKey, row.status]));

    expect(
      byKey.get(
        `duplicate:purchase:${identityPairKey("purchase", settledA.id, unpaidB.id)}`,
      ),
    ).toBe("dismissed");
    expect(
      byKey.get(
        `duplicate:purchase:${identityPairKey("purchase", settledA.id, unpaidUnpinned.id)}`,
      ),
    ).toBe("open");
    expect(
      byKey.get(`duplicate:purchase:answered:${settledA.id}:${unpaidB.id}`),
    ).toBe("answered");
    expect(byKey.get(`unrelated:${settledA.id}:${unpaidB.id}`)).toBe("open");
  });
});

describe("shop_order duplicate convergence", () => {
  const ctx = withTestDb();

  async function seedShopTwinPair(
    opts: {
      paidTotalMinor?: bigint;
      paidCosts?: bigint[];
      copyCosts?: bigint[];
      orderId?: string;
    } = {},
  ) {
    const paidTotalMinor = opts.paidTotalMinor ?? 1_500n;
    const paidCosts = opts.paidCosts ?? [1_400n, 100n];
    const copyCosts = opts.copyCosts ?? [1_200n, 300n];
    const member = await insert(ctx.db, "ledgerParty", {
      name: "Synthetic Alex",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const seller = await insert(ctx.db, "vendor", {
      name: "Synthetic Goods Co",
    });
    const account = await insert(ctx.db, "financialAccount", {
      name: "Synthetic Card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: member.id,
    });
    const paid = await insert(ctx.db, "purchase", {
      vendorId: seller.id,
      orderId: opts.orderId ?? "SYN-4401",
      date: "2026-09-01",
      statedTotal: null,
      purchaserOverrideId: member.id,
    });
    for (const [idx, cost] of paidCosts.entries()) {
      await insert(ctx.db, "expense", {
        name: `Synthetic paid line ${idx}`,
        purchaseId: paid.id,
        cost,
        date: "2026-09-01",
        lineKind: "principal",
        lineBasis: "item_line",
        economicRole: "vendor",
        costType: "materials",
        trade: "other",
      });
    }
    const tx = await insert(ctx.db, "financialTransaction", {
      accountId: account.id,
      kind: "purchase",
      status: "posted",
      amount: paidTotalMinor,
      postedDate: "2026-09-01",
      transactionDate: "2026-09-01",
      merchant: "Synthetic Goods Co",
      proofTier: "proven",
    });
    await getDb(ctx.db).insert(financialTransactionAllocation).values({
      transactionId: tx.id,
      purchaseId: paid.id,
      amountMinor: paidTotalMinor,
    });

    const copy = await insert(ctx.db, "purchase", {
      vendorId: seller.id,
      orderId: null,
      date: "2026-09-01",
      statedTotal: paidTotalMinor,
      purchaserOverrideId: member.id,
    });
    for (const [idx, cost] of copyCosts.entries()) {
      await insert(ctx.db, "expense", {
        name: `Synthetic shop line ${idx}`,
        purchaseId: copy.id,
        cost,
        date: "2026-09-01",
        lineKind:
          idx === copyCosts.length - 1 ? "other_adjustment" : "principal",
        lineBasis: "item_line",
        economicRole: "vendor",
        costType: "materials",
        trade: "other",
      });
    }
    const order = await insert(ctx.db, "shopOrder", {
      ledgerPartyId: member.id,
      vendorId: seller.id,
      linkedPurchaseId: copy.id,
      shopOrderId: "synthetic-shop-conv-1",
      source: "shopify",
      displayName: "Synthetic Shop Order",
      currency: "USD",
      shopifyOrderId: "55001",
      financialChecksum: "b".repeat(64),
      rawPayload: {},
    });
    return { member, seller, paid, copy, shopOrder: order };
  }

  it("populates shopTwinId in loadDuplicatePurchaseCandidates", async () => {
    const { paid, copy } = await seedShopTwinPair();
    const candidates = await loadDuplicatePurchaseCandidates(ctx.db);
    const loadedCopy = candidates.find((c) => c.id === copy.id);
    const loadedPaid = candidates.find((c) => c.id === paid.id);
    expect(loadedCopy?.shopTwinId).toBe(paid.id);
    expect(loadedPaid?.shopTwinId).toBeNull();
  });

  it("asks even under $50 on fold refusal, skips immediate re-runs, retries weekly with refreshed updatedAt, and never retries answered cards (A6)", async () => {
    // Three paid lines vs two Shop lines with mismatched ratios: unpairable even after slice B.
    const { paid, copy } = await seedShopTwinPair({
      paidTotalMinor: 1_500n,
      paidCosts: [500n, 500n, 500n],
      copyCosts: [1_200n, 300n],
    });
    const dedupeKey = `duplicate:purchase:${identityPairKey("purchase", paid.id, copy.id)}`;

    // Pass 1: attempts auto-merge under $50, fold refuses, opens NeedsYou card.
    const pass1 = await convergeFinanceDuplicatesPage(ctx.db);
    expect(pass1.skipped).toBe(1);
    expect(pass1.questionsOpened).toBe(1);

    const [cardAfterPass1] = await getDb(ctx.db)
      .select()
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.dedupeKey, dedupeKey));
    expect(cardAfterPass1?.status).toBe("open");

    // Pass 2 immediately after Pass 1: card was touched within 7 days -> skips retry.
    const pass2 = await convergeFinanceDuplicatesPage(ctx.db);
    expect(pass2.skipped).toBe(0);
    expect(pass2.questionsOpened).toBe(0);

    // Move card updatedAt back 8 days -> weekly retry fires, refuses again, and refreshes updatedAt.
    const eightDaysAgo = new Date(Date.now() - 8 * 86_400_000);
    await getDb(ctx.db)
      .update(needsYouQuestion)
      .set({ updatedAt: eightDaysAgo })
      .where(eq(needsYouQuestion.dedupeKey, dedupeKey));

    const pass3 = await convergeFinanceDuplicatesPage(ctx.db);
    expect(pass3.skipped).toBe(1);
    expect(pass3.questionsOpened).toBe(0);

    const [cardAfterPass3] = await getDb(ctx.db)
      .select()
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.dedupeKey, dedupeKey));
    expect(cardAfterPass3?.status).toBe("open");
    expect(cardAfterPass3!.updatedAt.getTime()).toBeGreaterThan(
      eightDaysAgo.getTime(),
    );

    // Pass 4 immediately after Pass 3: refreshed updatedAt prevents immediate re-retry.
    const pass4 = await convergeFinanceDuplicatesPage(ctx.db);
    expect(pass4.skipped).toBe(0);
    expect(pass4.questionsOpened).toBe(0);

    // Answered card never retries even after 8 days.
    await getDb(ctx.db)
      .update(needsYouQuestion)
      .set({ status: "answered", updatedAt: eightDaysAgo })
      .where(eq(needsYouQuestion.dedupeKey, dedupeKey));

    const pass5 = await convergeFinanceDuplicatesPage(ctx.db);
    expect(pass5.skipped).toBe(0);
    expect(pass5.questionsOpened).toBe(0);
  });

  // Needs slice B: foldPurchasePair shop-restatement merges paid (discounted) + Shop copy (list + adjustment).
  it.fails("auto-merges a proven Shop copy under $50 into its paid Purchase (needs slice B)", async () => {
    const {
      paid,
      copy,
      shopOrder: order,
    } = await seedShopTwinPair({
      paidTotalMinor: 1_500n,
      paidCosts: [1_500n],
      copyCosts: [1_200n, 300n],
    });

    const pass = await convergeFinanceDuplicatesPage(ctx.db);
    expect(pass.merged).toBe(1);
    expect(pass.questionsOpened).toBe(0);

    const [paidRow] = await getDb(ctx.db)
      .select()
      .from(purchase)
      .where(eq(purchase.id, paid.id));
    const [copyRow] = await getDb(ctx.db)
      .select()
      .from(purchase)
      .where(eq(purchase.id, copy.id));
    const [orderRow] = await getDb(ctx.db)
      .select()
      .from(shopOrder)
      .where(eq(shopOrder.id, order.id));
    expect(paidRow?.deletedAt).toBeNull();
    expect(copyRow?.deletedAt).not.toBeNull();
    expect(orderRow?.linkedPurchaseId).toBe(paid.id);
  });
});
