import { eq } from "drizzle-orm";
import { createRepoIdentity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { convergeFinanceDuplicatesPage } from "~/domains/financial-transaction/server/operations/converge-finance-duplicates";
import { identityPairKey } from "~/domains/financial-transaction/server/policy/finance-duplicate-convergence";
import { upsertNeedsYouQuestion } from "~/domains/needs-you/server/repo/needs-you";
import { readNeedsYouQuestions } from "~/domains/needs-you/server/repo/read-needs-you";
import { getDb } from "~/server/db/helpers/core";
import {
  financialTransactionAllocation,
  needsYouQuestion,
  purchase,
} from "~/server/db/schema";
import { insertWithShortcode as insert } from "~/server/generic/shortcode/repo/shortcode-utils";

import { dismissStaleDuplicatePurchaseQuestions } from "./finance-duplicate-convergence";

describe("dismissStaleDuplicatePurchaseQuestions", () => {
  const ctx = withTestDb();

  it("retires all open legacy purchaseDuplicate questions while leaving answered and unrelated questions alone and preserving prior auto-merge blocks", async () => {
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
      orderId: "SYNTH-LEGACY-BLOCK",
      statedTotal: 150_000n,
      purchaserOverrideId: null,
    });
    await insert(ctx.db, "expense", {
      purchaseId: settledA.id,
      name: "Synthetic Property Co",
      cost: 150_000n,
      date: "2026-06-02",
      costType: "materials",
      trade: "other",
      economicRole: "vendor",
      lineBasis: "allocation",
      lineKind: "principal",
      future: false,
    });
    await insert(ctx.db, "expense", {
      purchaseId: unpaidUnpinned.id,
      name: "Synthetic Property Co item",
      cost: 150_000n,
      date: "2026-06-01",
      costType: "materials",
      trade: "other",
      economicRole: "vendor",
      lineBasis: "item_line",
      lineKind: "principal",
      future: false,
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

    // Before sweep: retired purchaseDuplicate rows are already hidden from NeedsYou reads.
    const visibleBeforeSweep = await readNeedsYouQuestions(ctx.db, {
      memberPartyId: memberA.id,
      directMember: true,
    });
    expect(
      visibleBeforeSweep.items.some(
        (item) => item.clusterKey === "purchaseDuplicate",
      ),
    ).toBe(false);
    expect(
      visibleBeforeSweep.items.some(
        (item) => item.clusterKey === "unrelatedCluster",
      ),
    ).toBe(true);

    // First sweep dismisses all open legacy purchaseDuplicate rows.
    expect(await dismissStaleDuplicatePurchaseQuestions(ctx.db)).toBe(2);
    // Repeated sweep is idempotent.
    expect(await dismissStaleDuplicatePurchaseQuestions(ctx.db)).toBe(0);

    // Convergence does not reopen legacy cards AND still respects the prior
    // duplicate:purchase: record so the previously blocked pair does not auto-merge.
    const pass = await convergeFinanceDuplicatesPage(ctx.db);
    expect(pass.questionsOpened).toBe(0);
    expect(pass.merged).toBe(0);

    const [unpaidAfter] = await getDb(ctx.db)
      .select({ deletedAt: purchase.deletedAt })
      .from(purchase)
      .where(eq(purchase.id, unpaidUnpinned.id));
    expect(unpaidAfter?.deletedAt).toBeNull();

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
    ).toBe("dismissed");
    expect(
      byKey.get(`duplicate:purchase:answered:${settledA.id}:${unpaidB.id}`),
    ).toBe("answered");
    expect(byKey.get(`unrelated:${settledA.id}:${unpaidB.id}`)).toBe("open");
  });
});
