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
} from "~/server/db/schema";
import { insertWithShortcode as insert } from "~/server/generic/shortcode/repo/shortcode-utils";

import { dismissStaleDuplicatePurchaseQuestions } from "./finance-duplicate-convergence";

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
