import type { PurchaseId } from "@cubby/schemas/identifiers";
import { eq, sql } from "drizzle-orm";
import { createRepoIdentity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { commitSettlementAllocations } from "~/domains/financial-transaction/server/repo/financial-transaction-allocations";
import { effectivePurchaseTotalMinor } from "~/domains/purchase/server/policy/duplicates";
import {
  buildPurchaseCandidatePairsSql,
  buildPurchaseSplitChargeGroupsSql,
  countLikelyCrossStorePurchasePairs,
  effectivePurchaseTotalSql,
  firstBankRefundDateSql,
  loadPurchaseDuplicateDisplay,
  purchaseDuplicateDetector,
  purchaseDuplicateType,
} from "~/domains/purchase/server/repo/duplicates";
import { buildVendorCrossPurchaseCandidatePairsSql } from "~/domains/vendor/server/repo/duplicates";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { uuidArrayParam } from "~/server/db/helpers/query";
import {
  decision,
  emailPurchaseLink,
  emailTrackingRef,
  financialTransactionAllocation,
  purchase,
  purchasePaymentEvidence,
  shipment,
} from "~/server/db/schema";
import { needsYouQuestion } from "~/server/db/tables/needs-you";
import {
  canonicalCandidateKey,
  canonicalPairKey,
  MAX_SWEEP_PAGE_LIMIT,
  type DetectedDuplicate,
} from "~/server/generic/duplicates/core";
import { sweepDuplicateTypePage } from "~/server/generic/duplicates/runner";
import { likelyDuplicateDedupeKey } from "~/server/generic/duplicates/storage";
import { insertWithShortcode as insert } from "~/server/generic/shortcode/repo/shortcode-utils";

describe("Purchase duplicate detector (Postgres integration)", () => {
  const ctx = withTestDb();

  async function makeBankAccount() {
    return createRepoIdentity(ctx, "financialAccount", {
      name: "Synthetic Checking",
      identity: { kind: "cash" },
    });
  }

  async function makeBankOnlyPurchase(input: {
    accountId: Awaited<ReturnType<typeof makeBankAccount>>["entityId"];
    vendorId: Awaited<ReturnType<typeof insertFieldsFixture<"vendor">>>["id"];
    date: string;
    amountMinor: bigint;
  }) {
    const pur = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: input.vendorId,
      date: input.date,
      orderId: null,
      statedTotal: null,
    });
    const tx = await insert(ctx.db, "financialTransaction", {
      accountId: input.accountId,
      kind: "purchase",
      status: "posted",
      postedDate: input.date,
      amount: input.amountMinor,
      merchant: "Synthetic Bank",
    });
    await getDb(ctx.db).insert(financialTransactionAllocation).values({
      transactionId: tx.id,
      purchaseId: pur.id,
      amountMinor: input.amountMinor,
      confirmsMerchant: true,
    });
    await insertFieldsFixture(ctx.db, "expense", {
      purchaseId: pur.id,
      name: "Synthetic Bank Charge",
      cost: input.amountMinor,
      date: input.date,
      costType: "materials",
      lineBasis: "allocation",
      lineKind: "principal",
      economicRole: "vendor",
    });
    return pur;
  }

  it("finds all pair and split-group types, propagates store cause, suppresses distinct pairs, pages completely with no duplicates, and stays bounded", async () => {
    const account = await makeBankAccount();
    const party = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Member",
      kind: "member",
    });

    const storeA = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Example Store",
    });
    const storeAOnline = await insertFieldsFixture(ctx.db, "vendor", {
      name: "SYNTHETIC EXAMPLE STORE ONLINE",
    });
    const storeCafe = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Corner Cafe",
    });
    const storeSplit = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Split Merchant",
    });
    const storeGift = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Gift Merchant",
    });

    // 1. Proof: same normalized order number at same store (not both itemized).
    const sameOrderLeft = await insert(ctx.db, "purchase", {
      vendorId: storeA.id,
      date: "2026-03-01",
      orderId: "Order #SYN-100",
      statedTotal: 4_500n,
    });
    const sameOrderRight = await insert(ctx.db, "purchase", {
      vendorId: storeA.id,
      date: "2026-03-01",
      orderId: null,
      statedTotal: 4_500n,
    });
    await getDb(ctx.db)
      .update(purchase)
      .set({ orderId: "syn-100" })
      .where(eq(purchase.id, sameOrderRight.id));

    // 2. Proof: own order number appears in other's linked email (other has no own number).
    const mailProofOrder = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeA.id,
      date: "2026-04-01",
      orderId: "MAIL-777",
      statedTotal: 3_100n,
    });
    const mailProofPeer = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeCafe.id,
      date: "2026-04-01",
      orderId: null,
      statedTotal: 3_100n,
    });
    const linkedMail = await insert(ctx.db, "email", {
      ledgerPartyId: party.id,
      mailboxId: "synthetic@example.test",
      messageId: "msg-syn-mail-777",
      checksum: "a".repeat(64),
      status: "completed",
      orderKeys: ["MAIL-777"],
    });
    await getDb(ctx.db).insert(emailPurchaseLink).values({
      emailId: linkedMail.id,
      purchaseId: mailProofPeer.id,
      kind: "linked",
    });

    // 3. Cross-store exact total close date with store pair cause (Example 4 in #6325).
    const crossOrder = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeA.id,
      date: "2026-05-10",
      orderId: "CROSS-44",
      statedTotal: 6_400n,
    });
    const crossBank = await makeBankOnlyPurchase({
      accountId: account.entityId,
      vendorId: storeAOnline.id,
      date: "2026-05-11",
      amountMinor: 6_400n,
    });

    // 4. Same-store 2 split charges summing to order within a cent (-3..+14d) -> ONE group.
    // Place both donors inside -1..+4d so standalone pairs WOULD rank `possible`
    // without the core's group-member pair subsumption.
    const splitOrder = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeSplit.id,
      date: "2026-06-10",
      orderId: "SPLIT-1",
      statedTotal: 10_000n,
    });
    const splitDonor1 = await makeBankOnlyPurchase({
      accountId: account.entityId,
      vendorId: storeSplit.id,
      date: "2026-06-11",
      amountMinor: 4_000n,
    });
    const splitDonor2 = await makeBankOnlyPurchase({
      accountId: account.entityId,
      vendorId: storeSplit.id,
      date: "2026-06-13",
      amountMinor: 5_999n,
    });

    // 5. Same-store gift-card-explained gap -> strong.
    const giftOrder = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeGift.id,
      date: "2026-07-10",
      orderId: "GIFT-1",
      statedTotal: 10_000n,
    });
    await getDb(ctx.db).insert(purchasePaymentEvidence).values({
      purchaseId: giftOrder.id,
      amountMinor: 2_500n,
      tender: "stored_value",
      evidenceIndex: 0,
    });
    const giftBank = await makeBankOnlyPurchase({
      accountId: account.entityId,
      vendorId: storeGift.id,
      date: "2026-07-12",
      amountMinor: 7_500n,
    });

    // 6. Coffee case (#6325 Example 6): $25 across stores, 18 days apart -> must NOT match.
    const coffeeOrder = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeA.id,
      date: "2026-08-01",
      statedTotal: 2_500n,
    });
    const cafeCharge = await makeBankOnlyPurchase({
      accountId: account.entityId,
      vendorId: storeCafe.id,
      date: "2026-08-19",
      amountMinor: 2_500n,
    });

    // 7. Marked distinct pair -> must be vetoed.
    const distinctA = await insert(ctx.db, "purchase", {
      vendorId: storeGift.id,
      date: "2026-09-01",
      orderId: "DIST-1",
      statedTotal: 5_500n,
    });
    const distinctB = await insert(ctx.db, "purchase", {
      vendorId: storeGift.id,
      date: "2026-09-01",
      orderId: null,
      statedTotal: 5_500n,
    });
    await getDb(ctx.db)
      .update(purchase)
      .set({ orderId: "DIST-1" })
      .where(eq(purchase.id, distinctB.id));
    const [dSub, dSlot] =
      distinctA.id < distinctB.id
        ? [`purchase:${distinctA.id}`, `purchase:${distinctB.id}`]
        : [`purchase:${distinctB.id}`, `purchase:${distinctA.id}`];
    await getDb(ctx.db).insert(decision).values({
      channel: "identity",
      kind: "distinct",
      subject: dSub,
      slot: dSlot,
      field: dSlot,
      actorKind: "member",
      actorId: ctx.actor.userId,
    });

    // Full keyset-paged sweep with tiny page size (limit = 2) to prove complete paging and zero duplicates.
    const collected: DetectedDuplicate<
      Parameters<typeof purchaseDuplicateDetector.evidence>[0],
      ReturnType<typeof purchaseDuplicateDetector.evidence>[number],
      PurchaseId
    >[] = [];
    const seenKeys = new Set<string>();
    let afterId: PurchaseId | null = null;
    let pages = 0;
    do {
      const page = await purchaseDuplicateDetector.detect(ctx.db, {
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

    expect(pages).toBeGreaterThan(3);

    const byKey = new Map(collected.map((item) => [item.key, item]));

    // 1. Same order number -> proof.
    expect(
      byKey.get(
        canonicalPairKey("purchase", sameOrderLeft.id, sameOrderRight.id),
      ),
    ).toMatchObject({ rank: "proof" });

    // 2. Own order number in other's linked email -> proof.
    expect(
      byKey.get(
        canonicalPairKey("purchase", mailProofOrder.id, mailProofPeer.id),
      ),
    ).toMatchObject({ rank: "proof" });

    // 3. Cross-store exact total close date -> likely, with vendor pair cause.
    expect(
      byKey.get(canonicalPairKey("purchase", crossOrder.id, crossBank.id)),
    ).toMatchObject({
      rank: "likely",
      cause: {
        entity: "vendor",
        pairKey: canonicalPairKey("vendor", storeA.id, storeAOnline.id),
      },
    });

    // 4. Split charges represented as ONE donor group, not two standalone pairs.
    const splitGroupKey = canonicalCandidateKey("purchase", {
      kind: "group",
      targetId: splitOrder.id,
      donorIds: [splitDonor1.id, splitDonor2.id],
    });
    expect(byKey.get(splitGroupKey)).toMatchObject({
      rank: "likely",
      candidate: {
        kind: "group",
        targetId: splitOrder.id,
      },
    });
    expect(
      byKey.has(canonicalPairKey("purchase", splitOrder.id, splitDonor1.id)),
    ).toBe(false);
    expect(
      byKey.has(canonicalPairKey("purchase", splitOrder.id, splitDonor2.id)),
    ).toBe(false);

    // 5. Gift-card-explained gap -> likely.
    expect(
      byKey.get(canonicalPairKey("purchase", giftOrder.id, giftBank.id)),
    ).toMatchObject({ rank: "likely" });

    // 6. Coffee case -> absent.
    expect(
      byKey.has(canonicalPairKey("purchase", coffeeOrder.id, cafeCharge.id)),
    ).toBe(false);

    // 7. Marked distinct -> absent.
    expect(
      byKey.has(canonicalPairKey("purchase", distinctA.id, distinctB.id)),
    ).toBe(false);

    // Targeted `ids` scope returns the same split group when queried by a donor id,
    // drops the standalone lower-ranked donor pair, and stays bounded.
    const targeted = await purchaseDuplicateDetector.detect(ctx.db, {
      kind: "ids",
      ids: [splitDonor1.id],
    });
    expect(targeted.nextCursor).toBeNull();
    expect(targeted.results.map((item) => item.key)).toContain(splitGroupKey);
    expect(targeted.results.map((item) => item.key)).not.toContain(
      canonicalPairKey("purchase", splitOrder.id, splitDonor1.id),
    );

    // Oversized limit stays bounded and EXPLAIN succeeds cleanly.
    const bounded = await purchaseDuplicateDetector.candidates(ctx.db, {
      kind: "sweep",
      limit: MAX_SWEEP_PAGE_LIMIT + 10_000,
    });
    expect(bounded.nextCursor).toBeNull();

    const orderedLeftId =
      sameOrderLeft.id < sameOrderRight.id
        ? sameOrderLeft.id
        : sameOrderRight.id;
    const pairsQuery = buildPurchaseCandidatePairsSql([orderedLeftId], true);
    const splitQuery = buildPurchaseSplitChargeGroupsSql(
      [splitOrder.id],
      false,
    );
    const pairRows = await getDb(ctx.db).execute<{
      left_id: string;
      right_id: string;
    }>(pairsQuery);
    expect(pairRows.rows.length).toBeGreaterThanOrEqual(1);

    const pairsExplain = await getDb(ctx.db).execute<{ "QUERY PLAN": string }>(
      sql`EXPLAIN ${pairsQuery}`,
    );
    const splitExplain = await getDb(ctx.db).execute<{ "QUERY PLAN": string }>(
      sql`EXPLAIN ${splitQuery}`,
    );
    expect(pairsExplain.rows.length).toBeGreaterThan(0);
    expect(splitExplain.rows.length).toBeGreaterThan(0);
  });

  it("demotes a proof match to likely when either side has another competing match on a different page", async () => {
    const store = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Contested Store",
    });
    const account = await makeBankAccount();
    const orderA = await insert(ctx.db, "purchase", {
      vendorId: store.id,
      date: "2026-10-10",
      orderId: "CONTEST-1",
      statedTotal: 7_200n,
    });
    const orderB = await insert(ctx.db, "purchase", {
      vendorId: store.id,
      date: "2026-10-10",
      orderId: null,
      statedTotal: 7_200n,
    });
    await getDb(ctx.db)
      .update(purchase)
      .set({ orderId: "CONTEST-1" })
      .where(eq(purchase.id, orderB.id));
    await makeBankOnlyPurchase({
      accountId: account.entityId,
      vendorId: store.id,
      date: "2026-10-11",
      amountMinor: 7_200n,
    });

    const proofKey = canonicalPairKey("purchase", orderA.id, orderB.id);
    const seen: DetectedDuplicate<
      Parameters<typeof purchaseDuplicateDetector.evidence>[0],
      ReturnType<typeof purchaseDuplicateDetector.evidence>[number],
      PurchaseId
    >[] = [];
    let afterId: PurchaseId | null = null;
    do {
      const page = await purchaseDuplicateDetector.detect(ctx.db, {
        kind: "sweep",
        afterId,
        limit: 1,
      });
      seen.push(...page.results);
      afterId = page.nextCursor?.afterId ?? null;
    } while (afterId !== null);

    const contestedPair = seen.find((item) => item.key === proofKey);
    expect(contestedPair).toBeDefined();
    expect(contestedPair?.rank).toBe("likely");
  });

  it("handles foreign FX tolerance, support-email bank-only records, store credit suppression/splits, shared multi-order emails, cross-store order numbers, and paid itemized matches", async () => {
    const account = await makeBankAccount();
    const party = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Member Two",
      kind: "member",
    });

    const storeFxA = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Foreign Shop",
    });
    const storeFxB = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Foreign Gateway",
    });
    const storeSupport = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Support Merchant",
    });
    const storeCredit = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Credit Merchant",
    });
    const storeSharedMail = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic MultiOrder Merchant",
    });
    const storeCrossA = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Cross A",
    });
    const storeCrossB = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Cross B",
    });

    // 1. Foreign-priced order ($100 EUR->USD estimate) vs bank charge ($100.80, <=1%) at same store (likely) and cross-store (possible).
    const fxSameOrder = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeFxA.id,
      date: "2026-01-10",
      orderId: "FX-1",
      sourceCurrency: "EUR",
      statedTotal: 10_000n,
    });
    const fxSameBank = await makeBankOnlyPurchase({
      accountId: account.entityId,
      vendorId: storeFxA.id,
      date: "2026-01-11",
      amountMinor: 10_080n,
    });
    const fxCrossOrder = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeFxA.id,
      date: "2026-02-10",
      orderId: "FX-2",
      sourceCurrency: "EUR",
      statedTotal: 20_000n,
    });
    const fxCrossBank = await makeBankOnlyPurchase({
      accountId: account.entityId,
      vendorId: storeFxB.id,
      date: "2026-02-11",
      amountMinor: 20_150n,
    });

    // 2. Bank-only Purchase with a linked support email (no orderKeys) still counts as bank-only.
    const supportOrder = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeSupport.id,
      date: "2026-03-10",
      orderId: "SUP-1",
      statedTotal: 4_200n,
    });
    const supportBank = await makeBankOnlyPurchase({
      accountId: account.entityId,
      vendorId: storeSupport.id,
      date: "2026-03-11",
      amountMinor: 4_200n,
    });
    const chatEmail = await insert(ctx.db, "email", {
      ledgerPartyId: party.id,
      mailboxId: "synthetic@example.test",
      messageId: "msg-syn-support-chat",
      checksum: "b".repeat(64),
      status: "completed",
      orderKeys: [],
    });
    await getDb(ctx.db).insert(emailPurchaseLink).values({
      emailId: chatEmail.id,
      purchaseId: supportBank.id,
      kind: "linked",
    });

    // 3a. Full store credit suppresses bank-charge match and split group.
    const fullCreditOrder = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeCredit.id,
      date: "2026-04-10",
      orderId: "CRED-FULL",
      statedTotal: 8_000n,
    });
    await getDb(ctx.db).insert(purchasePaymentEvidence).values({
      purchaseId: fullCreditOrder.id,
      amountMinor: 8_000n,
      tender: "stored_value",
      evidenceIndex: 0,
    });
    const fullCreditBank = await makeBankOnlyPurchase({
      accountId: account.entityId,
      vendorId: storeCredit.id,
      date: "2026-04-10",
      amountMinor: 8_000n,
    });

    // 3b. Partial store credit ($25 on $100) split-charge group summing to $75 -> ONE likely group.
    const partCreditOrder = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeCredit.id,
      date: "2026-05-10",
      orderId: "CRED-PART",
      statedTotal: 10_000n,
    });
    await getDb(ctx.db).insert(purchasePaymentEvidence).values({
      purchaseId: partCreditOrder.id,
      amountMinor: 2_500n,
      tender: "stored_value",
      evidenceIndex: 0,
    });
    const partDonor1 = await makeBankOnlyPurchase({
      accountId: account.entityId,
      vendorId: storeCredit.id,
      date: "2026-05-11",
      amountMinor: 3_500n,
    });
    const partDonor2 = await makeBankOnlyPurchase({
      accountId: account.entityId,
      vendorId: storeCredit.id,
      date: "2026-05-12",
      amountMinor: 4_000n,
    });

    // 4. Two Purchases with different own order numbers linked to separate emails mentioning each other -> no match.
    const multiA = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeSharedMail.id,
      date: "2026-06-01",
      orderId: "DIFF-1",
      statedTotal: 3_100n,
    });
    const multiB = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeCrossA.id,
      date: "2026-06-01",
      orderId: "DIFF-2",
      statedTotal: 4_100n,
    });
    const separateEmail = await insert(ctx.db, "email", {
      ledgerPartyId: party.id,
      mailboxId: "synthetic@example.test",
      messageId: "msg-syn-separate-order",
      checksum: "c".repeat(64),
      status: "completed",
      orderKeys: ["DIFF-1"],
    });
    await getDb(ctx.db).insert(emailPurchaseLink).values({
      emailId: separateEmail.id,
      purchaseId: multiB.id,
      kind: "linked",
    });

    // 5. Same own order number across two stores with equal totals -> likely.
    const sameOrderCrossA = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeCrossA.id,
      date: "2026-07-01",
      orderId: "SAME-CROSS-9",
      statedTotal: 5_200n,
    });
    const sameOrderCrossB = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeCrossB.id,
      date: "2026-07-01",
      orderId: "SAME-CROSS-9",
      statedTotal: 5_200n,
    });

    // 6a. Unpaid order vs already paid itemized Purchase across stores within 1 day (not both numbered) -> possible.
    const unpaidCross = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeCrossA.id,
      date: "2026-08-10",
      orderId: "ITEM-CROSS-1",
      statedTotal: 6_300n,
    });
    const paidItemizedCross = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeCrossB.id,
      date: "2026-08-11",
      orderId: null,
      statedTotal: 6_300n,
    });
    const paidTx = await insert(ctx.db, "financialTransaction", {
      accountId: account.entityId,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-08-11",
      amount: 6_300n,
      merchant: "Synthetic Cross B",
    });
    await getDb(ctx.db).insert(financialTransactionAllocation).values({
      transactionId: paidTx.id,
      purchaseId: paidItemizedCross.id,
      amountMinor: 6_300n,
      confirmsMerchant: true,
    });
    await insertFieldsFixture(ctx.db, "expense", {
      purchaseId: paidItemizedCross.id,
      name: "Synthetic Item Line",
      cost: 6_300n,
      date: "2026-08-11",
      costType: "materials",
      lineBasis: "item_line",
      lineKind: "principal",
      economicRole: "vendor",
    });

    // 6b. Foreign-priced unpaid order vs paid itemized Purchase at same store, same day, 0.2% apart -> possible.
    const unpaidFxItemized = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeFxA.id,
      date: "2026-09-10",
      orderId: "FX-ITEM-1",
      sourceCurrency: "EUR",
      statedTotal: 10_000n,
    });
    const paidFxItemized = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeFxA.id,
      date: "2026-09-10",
      orderId: null,
      statedTotal: 10_020n,
    });
    const paidFxTx = await insert(ctx.db, "financialTransaction", {
      accountId: account.entityId,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-09-10",
      amount: 10_020n,
      merchant: "Synthetic Foreign Shop",
    });
    await getDb(ctx.db).insert(financialTransactionAllocation).values({
      transactionId: paidFxTx.id,
      purchaseId: paidFxItemized.id,
      amountMinor: 10_020n,
      confirmsMerchant: true,
    });
    await insertFieldsFixture(ctx.db, "expense", {
      purchaseId: paidFxItemized.id,
      name: "Synthetic Typed Line",
      cost: 10_020n,
      date: "2026-09-10",
      costType: "materials",
      lineBasis: "item_line",
      lineKind: "principal",
      economicRole: "vendor",
    });

    const detected = await purchaseDuplicateDetector.detect(ctx.db, {
      kind: "sweep",
      limit: 100,
    });
    const byKey = new Map(detected.results.map((item) => [item.key, item]));

    expect(
      byKey.get(canonicalPairKey("purchase", fxSameOrder.id, fxSameBank.id)),
    ).toMatchObject({ rank: "likely" });
    expect(
      byKey.get(canonicalPairKey("purchase", fxCrossOrder.id, fxCrossBank.id)),
    ).toMatchObject({ rank: "possible" });
    expect(
      byKey.get(canonicalPairKey("purchase", supportOrder.id, supportBank.id)),
    ).toMatchObject({ rank: "likely" });
    expect(
      byKey.has(
        canonicalPairKey("purchase", fullCreditOrder.id, fullCreditBank.id),
      ),
    ).toBe(false);

    const partCreditGroupKey = canonicalCandidateKey("purchase", {
      kind: "group",
      targetId: partCreditOrder.id,
      donorIds: [partDonor1.id, partDonor2.id],
    });
    expect(byKey.get(partCreditGroupKey)).toMatchObject({ rank: "likely" });
    expect(
      byKey.has(
        canonicalPairKey("purchase", partCreditOrder.id, partDonor1.id),
      ),
    ).toBe(false);
    expect(
      byKey.has(
        canonicalPairKey("purchase", partCreditOrder.id, partDonor2.id),
      ),
    ).toBe(false);

    expect(byKey.has(canonicalPairKey("purchase", multiA.id, multiB.id))).toBe(
      false,
    );
    expect(
      byKey.get(
        canonicalPairKey("purchase", sameOrderCrossA.id, sameOrderCrossB.id),
      ),
    ).toMatchObject({ rank: "likely" });
    expect(
      byKey.get(
        canonicalPairKey("purchase", unpaidCross.id, paidItemizedCross.id),
      ),
    ).toMatchObject({ rank: "possible" });
    expect(
      byKey.get(
        canonicalPairKey("purchase", unpaidFxItemized.id, paidFxItemized.id),
      ),
    ).toMatchObject({ rank: "possible" });
  });

  it("replays refunded bank-only charges in TS and SQL through commitSettlementAllocations and full sweep", async () => {
    const account = await makeBankAccount();
    const storeMain = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Refund Store",
    });
    const storePeer = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Refund Peer",
    });
    const storeSplit = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Refund Split Store",
    });

    async function allocateViaWriter(
      purchaseId: PurchaseId,
      txs: readonly {
        kind: "purchase" | "refund" | "income";
        amountMinor: bigint;
        transactionDate?: string | null;
        postedDate?: string | null;
        status?: "posted" | "void";
      }[],
    ) {
      for (const spec of txs) {
        const tx = await insert(ctx.db, "financialTransaction", {
          accountId: account.entityId,
          kind: spec.kind,
          status: spec.status ?? "posted",
          transactionDate: spec.transactionDate ?? null,
          postedDate: spec.postedDate ?? null,
          amount: spec.amountMinor,
          merchant: "Synthetic Refund Bank",
        });
        if (spec.status === "void") {
          await getDb(ctx.db).insert(financialTransactionAllocation).values({
            transactionId: tx.id,
            purchaseId,
            amountMinor: spec.amountMinor,
            confirmsMerchant: true,
          });
        } else {
          await commitSettlementAllocations(
            ctx.db,
            [
              {
                transactionId: tx.id,
                next: [
                  {
                    purchaseId,
                    amountMinor: spec.amountMinor,
                    confirmsMerchant: true,
                  },
                ],
              },
            ],
            ctx.actor,
            { merchantConfirmation: "explicit" },
          );
        }
      }
    }

    async function makeRefundedBankPurchase(input: {
      vendorId: typeof storeMain.id;
      date: string;
      txs: readonly {
        kind: "purchase" | "refund" | "income";
        amountMinor: bigint;
        transactionDate?: string | null;
        postedDate?: string | null;
        status?: "posted" | "void";
      }[];
      expenseMinor?: bigint;
      statedTotal?: bigint | null;
    }) {
      const pur = await insertFieldsFixture(ctx.db, "purchase", {
        vendorId: input.vendorId,
        date: input.date,
        orderId: null,
        statedTotal: input.statedTotal ?? null,
      });
      await allocateViaWriter(pur.id, input.txs);
      if (input.expenseMinor !== undefined) {
        await insertFieldsFixture(ctx.db, "expense", {
          purchaseId: pur.id,
          name: "Synthetic Bank Allocation",
          cost: input.expenseMinor,
          date: input.date,
          costType: "materials",
          lineBasis: "allocation",
          lineKind: "principal",
          economicRole: "vendor",
        });
      }
      return pur;
    }

    // 1. Partial refund: $50 charge on 03-11, -$20 refund with transactionDate 03-13 (posted 03-15).
    const partialRefundBank = await makeRefundedBankPurchase({
      vendorId: storeMain.id,
      date: "2026-03-11",
      expenseMinor: 5_000n,
      txs: [
        { kind: "purchase", amountMinor: 5_000n, postedDate: "2026-03-11" },
        {
          kind: "refund",
          amountMinor: -2_000n,
          transactionDate: "2026-03-13",
          postedDate: "2026-03-15",
        },
      ],
    });

    // 2. Full refund with several refunds: $70 charge on 04-10, -$30 posted 04-14 (no txDate),
    //    and -$40 with transactionDate 04-12 (posted 04-15) -> earliest refund date is 04-12.
    const multiRefundBank = await makeRefundedBankPurchase({
      vendorId: storeMain.id,
      date: "2026-04-10",
      expenseMinor: 7_000n,
      txs: [
        { kind: "purchase", amountMinor: 7_000n, postedDate: "2026-04-10" },
        { kind: "refund", amountMinor: -3_000n, postedDate: "2026-04-14" },
        {
          kind: "refund",
          amountMinor: -4_000n,
          transactionDate: "2026-04-12",
          postedDate: "2026-04-15",
        },
      ],
    });

    // 3. Credit-only bank purchase (-$50 refund, no positive charge, even with $50 expense retained).
    const creditOnlyBank = await makeRefundedBankPurchase({
      vendorId: storeMain.id,
      date: "2026-05-10",
      expenseMinor: 5_000n,
      txs: [{ kind: "refund", amountMinor: -5_000n, postedDate: "2026-05-10" }],
    });

    // 4. Void refund transaction must be ignored for firstRefundDate.
    const voidRefundBank = await makeRefundedBankPurchase({
      vendorId: storeMain.id,
      date: "2026-06-10",
      expenseMinor: 6_200n,
      txs: [
        { kind: "purchase", amountMinor: 6_200n, postedDate: "2026-06-10" },
        {
          kind: "refund",
          amountMinor: -6_200n,
          postedDate: "2026-06-10",
          status: "void",
        },
      ],
    });

    // Orders against partialRefundBank ($50 original charge, firstRefundDate 03-13):
    // before (03-12), same day (03-13), after (03-14), plus $30 leftover order on all three days.
    const sameStoreBefore = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeMain.id,
      date: "2026-03-12",
      orderId: "REF-SS-BEFORE",
      statedTotal: 5_000n,
    });
    const sameStoreSameDay = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeMain.id,
      date: "2026-03-13",
      orderId: "REF-SS-SAME",
      statedTotal: 5_000n,
    });
    const sameStoreAfter = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeMain.id,
      date: "2026-03-14",
      orderId: "REF-SS-AFTER",
      statedTotal: 5_000n,
    });
    const leftoverOrder30Before = await insertFieldsFixture(
      ctx.db,
      "purchase",
      {
        vendorId: storeMain.id,
        date: "2026-03-12",
        orderId: "REF-30-BEFORE",
        statedTotal: 3_000n,
      },
    );
    const leftoverOrder30After = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeMain.id,
      date: "2026-03-14",
      orderId: "REF-30-AFTER",
      statedTotal: 3_000n,
    });

    // Cross-store orders against partialRefundBank ($50 on 03-11, firstRefundDate 03-13):
    // 03-12 (1d apart, before refund -> likely), 03-13 (2d apart, same day -> possible),
    // and against multiRefundBank ($70 on 04-10, firstRefundDate 04-12):
    // 04-11 (1d apart, before -> likely), 04-12 (2d apart, same day -> possible), 04-13 (after -> none).
    const crossBefore50 = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storePeer.id,
      date: "2026-03-12",
      orderId: "REF-CS-BEFORE-50",
      statedTotal: 5_000n,
    });
    const crossAfter50 = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storePeer.id,
      date: "2026-03-14",
      orderId: "REF-CS-AFTER-50",
      statedTotal: 5_000n,
    });
    // Cross-store close date (<=1d) on same day as refund: bank 04-20, refund 04-21, order 04-21 -> possible.
    const crossSameDayBank = await makeRefundedBankPurchase({
      vendorId: storeMain.id,
      date: "2026-04-20",
      expenseMinor: 8_800n,
      txs: [
        { kind: "purchase", amountMinor: 8_800n, postedDate: "2026-04-20" },
        { kind: "refund", amountMinor: -8_800n, postedDate: "2026-04-21" },
      ],
    });
    const crossSameDayOrder = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storePeer.id,
      date: "2026-04-21",
      orderId: "REF-CS-SAME-88",
      statedTotal: 8_800n,
    });

    // Full multi-refund orders: 04-11 (before -> likely), 04-12 (same day -> possible), 04-13 (after -> none).
    const multiBefore = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeMain.id,
      date: "2026-04-11",
      orderId: "REF-MULTI-BEFORE",
      statedTotal: 7_000n,
    });
    const multiSameDay = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeMain.id,
      date: "2026-04-12",
      orderId: "REF-MULTI-SAME",
      statedTotal: 7_000n,
    });
    const multiAfter = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeMain.id,
      date: "2026-04-13",
      orderId: "REF-MULTI-AFTER",
      statedTotal: 7_000n,
    });

    // Credit-only comparison order ($50 on 05-10) -> must NOT match creditOnlyBank.
    const creditOnlyOrder = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeMain.id,
      date: "2026-05-10",
      orderId: "REF-CREDIT-50",
      statedTotal: 5_000n,
    });

    // Void-refund comparison order ($62 on 06-11) -> still matches voidRefundBank as likely.
    const voidRefundOrder = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeMain.id,
      date: "2026-06-11",
      orderId: "REF-VOID-62",
      statedTotal: 6_200n,
    });

    // Split payments with a refunded donor: $40 (refunded 07-12) + $60 = $100.
    // Order before (07-11) -> likely group; order same day (07-12) -> possible group; order after (07-13) -> none.
    const splitDonorRefunded = await makeRefundedBankPurchase({
      vendorId: storeSplit.id,
      date: "2026-07-11",
      expenseMinor: 4_000n,
      txs: [
        { kind: "purchase", amountMinor: 4_000n, postedDate: "2026-07-11" },
        { kind: "refund", amountMinor: -2_000n, postedDate: "2026-07-12" },
      ],
    });
    const splitDonorPlain = await makeRefundedBankPurchase({
      vendorId: storeSplit.id,
      date: "2026-07-11",
      expenseMinor: 6_000n,
      txs: [
        { kind: "purchase", amountMinor: 6_000n, postedDate: "2026-07-11" },
      ],
    });
    const splitOrderBefore = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeSplit.id,
      date: "2026-07-11",
      orderId: "REF-SPLIT-BEFORE",
      statedTotal: 10_000n,
    });
    const splitOrderSameDay = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeSplit.id,
      date: "2026-07-12",
      orderId: "REF-SPLIT-SAME",
      statedTotal: 10_000n,
    });
    const splitOrderAfter = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeSplit.id,
      date: "2026-07-13",
      orderId: "REF-SPLIT-AFTER",
      statedTotal: 10_000n,
    });

    // Order number match AFTER a refund still keeps proof strength, and tracking after refund keeps possible.
    const numberedRefunded = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeMain.id,
      date: "2026-08-10",
      orderId: "ORD-AFTER-REF",
      statedTotal: 9_100n,
    });
    await allocateViaWriter(numberedRefunded.id, [
      { kind: "purchase", amountMinor: 9_100n, postedDate: "2026-08-10" },
      { kind: "refund", amountMinor: -9_100n, postedDate: "2026-08-11" },
    ]);
    const numberedOrderLater = await insert(ctx.db, "purchase", {
      vendorId: storeMain.id,
      date: "2026-08-20",
      orderId: null,
      statedTotal: 9_100n,
    });
    await getDb(ctx.db)
      .update(purchase)
      .set({ orderId: "ORD-AFTER-REF" })
      .where(eq(purchase.id, numberedOrderLater.id));

    const trackedBankRefunded = await makeRefundedBankPurchase({
      vendorId: storeMain.id,
      date: "2026-12-10",
      expenseMinor: 4_300n,
      txs: [
        { kind: "purchase", amountMinor: 4_300n, postedDate: "2026-12-10" },
        { kind: "refund", amountMinor: -4_300n, postedDate: "2026-12-11" },
      ],
    });
    const trackedOrderAfter = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeMain.id,
      date: "2026-12-15",
      orderId: "TRK-AFTER-REF",
      statedTotal: 4_300n,
    });
    const trackingParty = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Refund Tracking Member",
      kind: "member",
    });
    const trackingEmail = await insert(ctx.db, "email", {
      ledgerPartyId: trackingParty.id,
      mailboxId: "synthetic@example.test",
      messageId: "msg-syn-refund-tracking",
      checksum: "d".repeat(64),
      status: "completed",
      orderKeys: [],
    });
    await getDb(ctx.db).insert(emailPurchaseLink).values({
      emailId: trackingEmail.id,
      purchaseId: trackedBankRefunded.id,
      kind: "linked",
    });
    await getDb(ctx.db).insert(emailTrackingRef).values({
      emailId: trackingEmail.id,
      normalizedNumber: "1Z999AA10199999999",
    });
    const trackingEmailOrder = await insert(ctx.db, "email", {
      ledgerPartyId: trackingParty.id,
      mailboxId: "synthetic@example.test",
      messageId: "msg-syn-refund-tracking-order",
      checksum: "e".repeat(64),
      status: "completed",
      orderKeys: [],
    });
    await getDb(ctx.db).insert(emailPurchaseLink).values({
      emailId: trackingEmailOrder.id,
      purchaseId: trackedOrderAfter.id,
      kind: "linked",
    });
    await getDb(ctx.db).insert(emailTrackingRef).values({
      emailId: trackingEmailOrder.id,
      normalizedNumber: "1Z999AA10199999999",
    });

    // Direct SQL parity check on effectivePurchaseTotalSql and firstBankRefundDateSql.
    const sqlIds = [
      partialRefundBank.id,
      multiRefundBank.id,
      creditOnlyBank.id,
      voidRefundBank.id,
      sameStoreBefore.id,
      numberedRefunded.id,
    ];
    const sqlRows = await getDb(ctx.db).execute<{
      id: string;
      eff_total: string | null;
      first_refund_date: string | null;
    }>(sql`
      SELECT
        p.id::text AS id,
        ${effectivePurchaseTotalSql("p")}::text AS eff_total,
        ${firstBankRefundDateSql("p")}::text AS first_refund_date
      FROM "Purchase" p
      WHERE p.id = ANY(${uuidArrayParam(sqlIds)})
    `);
    const sqlById = new Map(
      sqlRows.rows.map((r) => [
        r.id,
        {
          total: r.eff_total === null ? null : BigInt(r.eff_total),
          firstRefundDate: r.first_refund_date,
        },
      ]),
    );
    expect(sqlById.get(partialRefundBank.id)).toEqual({
      total: 5_000n,
      firstRefundDate: "2026-03-13",
    });
    expect(sqlById.get(multiRefundBank.id)).toEqual({
      total: 7_000n,
      firstRefundDate: "2026-04-12",
    });
    expect(sqlById.get(creditOnlyBank.id)).toEqual({
      total: null,
      firstRefundDate: "2026-05-10",
    });
    expect(sqlById.get(voidRefundBank.id)).toEqual({
      total: 6_200n,
      firstRefundDate: null,
    });
    expect(sqlById.get(sameStoreBefore.id)).toEqual({
      total: 5_000n,
      firstRefundDate: null,
    });
    expect(sqlById.get(numberedRefunded.id)).toEqual({
      total: 9_100n,
      firstRefundDate: null,
    });

    // Cross-store SQL excludes after-refund pairs and includes before/same-day pairs.
    const crossBeforeSql = await getDb(ctx.db).execute<{
      left_id: string;
      right_id: string;
    }>(buildPurchaseCandidatePairsSql([crossBefore50.id], false));
    expect(
      crossBeforeSql.rows.map((r) =>
        canonicalPairKey("purchase", r.left_id, r.right_id),
      ),
    ).toContain(
      canonicalPairKey("purchase", crossBefore50.id, partialRefundBank.id),
    );

    const crossAfterSql = await getDb(ctx.db).execute<{
      left_id: string;
      right_id: string;
    }>(buildPurchaseCandidatePairsSql([crossAfter50.id], false));
    expect(
      crossAfterSql.rows.map((r) =>
        canonicalPairKey("purchase", r.left_id, r.right_id),
      ),
    ).not.toContain(
      canonicalPairKey("purchase", crossAfter50.id, partialRefundBank.id),
    );

    // Split-charge SQL includes before and same-day targets, excludes after-refund target.
    const splitSqlRows = await getDb(ctx.db).execute<{
      target_id: string;
      donor_a_id: string;
      donor_b_id: string;
    }>(
      buildPurchaseSplitChargeGroupsSql(
        [splitOrderBefore.id, splitOrderSameDay.id, splitOrderAfter.id],
        false,
      ),
    );
    const splitTargetIds = new Set(splitSqlRows.rows.map((r) => r.target_id));
    expect(splitTargetIds.has(splitOrderBefore.id)).toBe(true);
    expect(splitTargetIds.has(splitOrderSameDay.id)).toBe(true);
    expect(splitTargetIds.has(splitOrderAfter.id)).toBe(false);

    // Verify hydrated TS matches SQL parity on every inspected purchase.
    const hydrated = await purchaseDuplicateDetector.candidates(ctx.db, {
      kind: "ids",
      ids: [
        sameStoreBefore.id,
        multiBefore.id,
        creditOnlyOrder.id,
        voidRefundOrder.id,
        numberedOrderLater.id,
      ],
    });
    const hydratedById = new Map<
      PurchaseId,
      Parameters<typeof effectivePurchaseTotalMinor>[0]
    >();
    for (const c of hydrated.candidates) {
      if (c.kind === "pair") {
        hydratedById.set(c.left.id, c.left);
        hydratedById.set(c.right.id, c.right);
      }
    }
    for (const id of sqlIds) {
      const rec = hydratedById.get(id);
      expect(rec, `expected hydrated record for ${id}`).toBeDefined();
      expect(effectivePurchaseTotalMinor(rec!)).toBe(sqlById.get(id)!.total);
      expect(rec!.firstRefundDate).toBe(sqlById.get(id)!.firstRefundDate);
    }

    // Full sweep detection results.
    const detected = await purchaseDuplicateDetector.detect(ctx.db, {
      kind: "sweep",
      limit: 200,
    });
    const byKey = new Map(detected.results.map((item) => [item.key, item]));

    // Partial refund ($50 charge, -$20 on 03-13):
    expect(
      byKey.get(
        canonicalPairKey("purchase", sameStoreBefore.id, partialRefundBank.id),
      ),
    ).toMatchObject({ rank: "likely" });
    expect(
      byKey.get(
        canonicalPairKey("purchase", sameStoreSameDay.id, partialRefundBank.id),
      ),
    ).toMatchObject({ rank: "possible" });
    expect(
      byKey.has(
        canonicalPairKey("purchase", sameStoreAfter.id, partialRefundBank.id),
      ),
    ).toBe(false);
    expect(
      byKey.has(
        canonicalPairKey(
          "purchase",
          leftoverOrder30Before.id,
          partialRefundBank.id,
        ),
      ),
    ).toBe(false);
    expect(
      byKey.has(
        canonicalPairKey(
          "purchase",
          leftoverOrder30After.id,
          partialRefundBank.id,
        ),
      ),
    ).toBe(false);

    // Cross-store partial/full refund:
    expect(
      byKey.get(
        canonicalPairKey("purchase", crossBefore50.id, partialRefundBank.id),
      ),
    ).toMatchObject({ rank: "likely" });
    expect(
      byKey.has(
        canonicalPairKey("purchase", crossAfter50.id, partialRefundBank.id),
      ),
    ).toBe(false);
    expect(
      byKey.get(
        canonicalPairKey("purchase", crossSameDayOrder.id, crossSameDayBank.id),
      ),
    ).toMatchObject({ rank: "possible" });

    // Multi-refund ($70 charge, earliest refund 04-12):
    expect(
      byKey.get(
        canonicalPairKey("purchase", multiBefore.id, multiRefundBank.id),
      ),
    ).toMatchObject({ rank: "likely" });
    expect(
      byKey.get(
        canonicalPairKey("purchase", multiSameDay.id, multiRefundBank.id),
      ),
    ).toMatchObject({ rank: "possible" });
    expect(
      byKey.has(
        canonicalPairKey("purchase", multiAfter.id, multiRefundBank.id),
      ),
    ).toBe(false);

    // Credit-only never matches; void refund still matches as likely.
    expect(
      byKey.has(
        canonicalPairKey("purchase", creditOnlyOrder.id, creditOnlyBank.id),
      ),
    ).toBe(false);
    expect(
      byKey.get(
        canonicalPairKey("purchase", voidRefundOrder.id, voidRefundBank.id),
      ),
    ).toMatchObject({ rank: "likely" });

    // Split payments with refunded donor: before -> likely, same day -> possible, after -> none.
    expect(
      byKey.get(
        canonicalCandidateKey("purchase", {
          kind: "group",
          targetId: splitOrderBefore.id,
          donorIds: [splitDonorRefunded.id, splitDonorPlain.id],
        }),
      ),
    ).toMatchObject({ rank: "likely" });
    expect(
      byKey.get(
        canonicalCandidateKey("purchase", {
          kind: "group",
          targetId: splitOrderSameDay.id,
          donorIds: [splitDonorRefunded.id, splitDonorPlain.id],
        }),
      ),
    ).toMatchObject({ rank: "possible" });
    expect(
      byKey.has(
        canonicalCandidateKey("purchase", {
          kind: "group",
          targetId: splitOrderAfter.id,
          donorIds: [splitDonorRefunded.id, splitDonorPlain.id],
        }),
      ),
    ).toBe(false);

    // Order number and tracking after refund keep full strength.
    expect(
      byKey.get(
        canonicalPairKey(
          "purchase",
          numberedRefunded.id,
          numberedOrderLater.id,
        ),
      ),
    ).toMatchObject({ rank: "proof" });
    expect(
      byKey.get(
        canonicalPairKey(
          "purchase",
          trackedBankRefunded.id,
          trackedOrderAfter.id,
        ),
      ),
    ).toMatchObject({ rank: "possible" });

    // Display total reflects original charge ($50.00) and "—" for credit-only.
    const display = await loadPurchaseDuplicateDisplay(ctx.db, [
      partialRefundBank.id,
      creditOnlyBank.id,
    ]);
    const totalFact = (id: PurchaseId) =>
      display.get(id)?.facts.find((fact) => fact.key === "total")?.value;
    expect(totalFact(partialRefundBank.id)).toBe("$50");
    expect(totalFact(creditOnlyBank.id)).toBe("—");
  });

  it("auto-closes on refund before order date and preserves member decisions across sweeps in both directions", async () => {
    const account = await makeBankAccount();
    const store = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Sweep Survival Store",
    });

    const bankPur = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: store.id,
      date: "2026-10-10",
      orderId: null,
      statedTotal: null,
    });
    const chargeTx = await insert(ctx.db, "financialTransaction", {
      accountId: account.entityId,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-10-10",
      amount: 5_000n,
      merchant: "Synthetic Sweep Bank",
    });
    await commitSettlementAllocations(
      ctx.db,
      [
        {
          transactionId: chargeTx.id,
          next: [
            {
              purchaseId: bankPur.id,
              amountMinor: 5_000n,
              confirmsMerchant: true,
            },
          ],
        },
      ],
      ctx.actor,
      { merchantConfirmation: "explicit" },
    );
    await insertFieldsFixture(ctx.db, "expense", {
      purchaseId: bankPur.id,
      name: "Synthetic Charge Line",
      cost: 5_000n,
      date: "2026-10-10",
      costType: "materials",
      lineBasis: "allocation",
      lineKind: "principal",
      economicRole: "vendor",
    });

    // Order placed on 10-12 (after a refund we will add dated 10-11).
    const orderAutoClose = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: store.id,
      date: "2026-10-12",
      orderId: "SWEEP-CLOSE-1",
      statedTotal: 5_000n,
    });
    // Order placed on 10-10 (before the 10-11 refund), which a member settles as answered.
    const orderAnswered = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: store.id,
      date: "2026-10-10",
      orderId: "SWEEP-MEMBER-ANS",
      statedTotal: 5_000n,
    });
    // Order placed on 10-10 marked distinct by a member.
    const orderDistinct = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: store.id,
      date: "2026-10-10",
      orderId: "SWEEP-MEMBER-DIST",
      statedTotal: 5_000n,
    });
    const [dSub, dSlot] =
      orderDistinct.id < bankPur.id
        ? [`purchase:${orderDistinct.id}`, `purchase:${bankPur.id}`]
        : [`purchase:${bankPur.id}`, `purchase:${orderDistinct.id}`];
    await getDb(ctx.db).insert(decision).values({
      channel: "identity",
      kind: "distinct",
      subject: dSub,
      slot: dSlot,
      field: dSlot,
      actorKind: "member",
      actorId: ctx.actor.userId,
    });

    const autoCloseDedupeKey = likelyDuplicateDedupeKey(
      canonicalPairKey("purchase", orderAutoClose.id, bankPur.id),
    );
    const answeredDedupeKey = likelyDuplicateDedupeKey(
      canonicalPairKey("purchase", orderAnswered.id, bankPur.id),
    );
    const distinctDedupeKey = likelyDuplicateDedupeKey(
      canonicalPairKey("purchase", orderDistinct.id, bankPur.id),
    );

    const firstSweep = await sweepDuplicateTypePage(
      ctx.db,
      purchaseDuplicateType,
      { limit: 100 },
    );
    expect(firstSweep.opened).toBe(2);

    // Mark the second question answered by a member.
    await getDb(ctx.db)
      .update(needsYouQuestion)
      .set({
        status: "answered",
        answeredByUserId: ctx.actor.userId,
        answeredAt: new Date(),
      })
      .where(eq(needsYouQuestion.dedupeKey, answeredDedupeKey));

    // Record a refund dated 10-11 via real writer -> orderAutoClose (10-12) is now AFTER refund.
    const refundTx = await insert(ctx.db, "financialTransaction", {
      accountId: account.entityId,
      kind: "refund",
      status: "posted",
      transactionDate: "2026-10-11",
      postedDate: "2026-10-13",
      amount: -5_000n,
      merchant: "Synthetic Sweep Bank",
    });
    await commitSettlementAllocations(
      ctx.db,
      [
        {
          transactionId: refundTx.id,
          next: [
            {
              purchaseId: bankPur.id,
              amountMinor: -5_000n,
              confirmsMerchant: true,
            },
          ],
        },
      ],
      ctx.actor,
      { merchantConfirmation: "explicit" },
    );

    const secondSweep = await sweepDuplicateTypePage(
      ctx.db,
      purchaseDuplicateType,
      { limit: 100 },
    );
    expect(secondSweep.closed).toBe(1);

    const [closedRow] = await getDb(ctx.db)
      .select()
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.dedupeKey, autoCloseDedupeKey));
    expect(closedRow?.status).toBe("dismissed");

    // Member-answered row and distinct pair survive unchanged.
    const [answeredRowAfterRefund] = await getDb(ctx.db)
      .select()
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.dedupeKey, answeredDedupeKey));
    expect(answeredRowAfterRefund?.status).toBe("answered");
    expect(answeredRowAfterRefund?.answeredByUserId).toBe(ctx.actor.userId);
    const [distinctRow] = await getDb(ctx.db)
      .select()
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.dedupeKey, distinctDedupeKey));
    expect(distinctRow).toBeUndefined();

    // Reverse direction (simulate undo/removal of refund allocation) -> auto-closed row reopens,
    // while member-answered and distinct decisions still survive untouched.
    await commitSettlementAllocations(
      ctx.db,
      [{ transactionId: refundTx.id, next: [] }],
      ctx.actor,
      { merchantConfirmation: "explicit" },
    );
    const thirdSweep = await sweepDuplicateTypePage(
      ctx.db,
      purchaseDuplicateType,
      { limit: 100 },
    );
    expect(thirdSweep.reopened).toBe(1);

    const [reopenedRow] = await getDb(ctx.db)
      .select()
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.dedupeKey, autoCloseDedupeKey));
    expect(reopenedRow?.status).toBe("open");

    const [answeredRowAfterReverse] = await getDb(ctx.db)
      .select()
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.dedupeKey, answeredDedupeKey));
    expect(answeredRowAfterReverse?.status).toBe("answered");
  });

  it("handles reimbursements, extraTrackingNumbers across stores, statedTotal credit-only symmetry, punctuation-only mail keys, and member-decision rollback survival", async () => {
    const account = await makeBankAccount();
    const party = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Edge Case Member",
      kind: "member",
    });
    const storeA = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Edge Store Alpha",
    });
    const storeB = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Edge Store Beta",
    });

    async function makeBankViaWriter(input: {
      vendorId: typeof storeA.id;
      date: string;
      statedTotal?: bigint | null;
      txs: readonly {
        kind: "purchase" | "refund" | "income";
        amountMinor: bigint;
        postedDate: string;
      }[];
    }) {
      const pur = await insertFieldsFixture(ctx.db, "purchase", {
        vendorId: input.vendorId,
        date: input.date,
        orderId: null,
        statedTotal: input.statedTotal ?? null,
      });
      for (const spec of input.txs) {
        const tx = await insert(ctx.db, "financialTransaction", {
          accountId: account.entityId,
          kind: spec.kind,
          status: "posted",
          postedDate: spec.postedDate,
          amount: spec.amountMinor,
          merchant: "Synthetic Edge Bank",
        });
        await commitSettlementAllocations(
          ctx.db,
          [
            {
              transactionId: tx.id,
              next: [
                {
                  purchaseId: pur.id,
                  amountMinor: spec.amountMinor,
                  confirmsMerchant: true,
                },
              ],
            },
          ],
          ctx.actor,
          { merchantConfirmation: "explicit" },
        );
      }
      return pur;
    }

    // 1. Reimbursement (`kind: "income"`) must NOT start the refund clock:
    //    $80 charge on 03-10 + $12 income reimbursement on 03-11 still matches $80 order on 03-12 as likely.
    const reimbursedBank = await makeBankViaWriter({
      vendorId: storeA.id,
      date: "2026-03-10",
      txs: [
        { kind: "purchase", amountMinor: 8_000n, postedDate: "2026-03-10" },
        { kind: "income", amountMinor: -1_200n, postedDate: "2026-03-11" },
      ],
    });
    const orderAfterReimbursement = await insertFieldsFixture(
      ctx.db,
      "purchase",
      {
        vendorId: storeA.id,
        date: "2026-03-12",
        orderId: "EDGE-REIMB-80",
        statedTotal: 8_000n,
      },
    );

    // 2. Cross-store tracking recorded ONLY in `Shipment.extraTrackingNumbers` survives
    //    even when a $50 bank charge has a $20 refund and the later $30 cross-store order fails amount/timing.
    const refundedTrackedBank = await makeBankViaWriter({
      vendorId: storeA.id,
      date: "2026-12-10",
      txs: [
        { kind: "purchase", amountMinor: 5_000n, postedDate: "2026-12-10" },
        { kind: "refund", amountMinor: -2_000n, postedDate: "2026-12-11" },
      ],
    });
    const crossTrackedOrder30 = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeB.id,
      date: "2026-12-12",
      orderId: "EDGE-EXTRA-TRK",
      statedTotal: 3_000n,
    });
    const bankExtraShip = await insert(ctx.db, "shipment", {
      name: "Synthetic Bank Extra Track",
      purchaseId: refundedTrackedBank.id,
    });
    const orderExtraShip = await insert(ctx.db, "shipment", {
      name: "Synthetic Order Extra Track",
      purchaseId: crossTrackedOrder30.id,
    });
    await getDb(ctx.db)
      .update(shipment)
      .set({
        extraTrackingNumbers: [
          {
            trackingNumber: "1Z999AA10177777777",
            carrierId: null,
            carrierName: null,
          },
        ],
      })
      .where(eq(shipment.id, bankExtraShip.id));
    await getDb(ctx.db)
      .update(shipment)
      .set({
        extraTrackingNumbers: [
          {
            trackingNumber: "1Z999AA10177777777",
            carrierId: null,
            carrierName: null,
          },
        ],
      })
      .where(eq(shipment.id, orderExtraShip.id));

    // 3. Credit-only bank purchase whose `statedTotal` happens to equal a cross-store order total:
    //    must be excluded from cross-store SQL in BOTH anchor directions and in Vendor SQL.
    const creditOnlyWithStated = await makeBankViaWriter({
      vendorId: storeA.id,
      date: "2026-04-10",
      statedTotal: 4_400n,
      txs: [{ kind: "refund", amountMinor: -4_400n, postedDate: "2026-04-10" }],
    });
    const crossOrder44 = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeB.id,
      date: "2026-04-10",
      orderId: "EDGE-CRED-44",
      statedTotal: 4_400n,
    });

    // Same-day cross-store refund must be excluded from likely-only Vendor SQL and likely-pair count.
    const sameDayCrossBank = await makeBankViaWriter({
      vendorId: storeA.id,
      date: "2026-05-10",
      txs: [
        { kind: "purchase", amountMinor: 7_700n, postedDate: "2026-05-10" },
        { kind: "refund", amountMinor: -7_700n, postedDate: "2026-05-11" },
      ],
    });
    const sameDayCrossOrder = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeB.id,
      date: "2026-05-11",
      orderId: "EDGE-SAME-77",
      statedTotal: 7_700n,
    });

    // 4. Linked email with punctuation-only `orderKeys: ["#"]` still classifies as bank-only in SQL and TS.
    const hashKeyBank = await makeBankViaWriter({
      vendorId: storeA.id,
      date: "2026-06-10",
      txs: [
        { kind: "purchase", amountMinor: 5_600n, postedDate: "2026-06-10" },
        { kind: "refund", amountMinor: -2_000n, postedDate: "2026-06-11" },
      ],
    });
    const hashEmail = await insert(ctx.db, "email", {
      ledgerPartyId: party.id,
      mailboxId: "synthetic@example.test",
      messageId: "msg-syn-hash-key",
      checksum: "f".repeat(64),
      status: "completed",
      orderKeys: ["#"],
    });
    await getDb(ctx.db).insert(emailPurchaseLink).values({
      emailId: hashEmail.id,
      purchaseId: hashKeyBank.id,
      kind: "linked",
    });

    // SQL checks:
    const sqlMeta = await getDb(ctx.db).execute<{
      id: string;
      eff_total: string | null;
      first_refund_date: string | null;
    }>(sql`
      SELECT
        p.id::text AS id,
        ${effectivePurchaseTotalSql("p")}::text AS eff_total,
        ${firstBankRefundDateSql("p")}::text AS first_refund_date
      FROM "Purchase" p
      WHERE p.id = ANY(${uuidArrayParam([reimbursedBank.id, creditOnlyWithStated.id, hashKeyBank.id])})
    `);
    const sqlMap = new Map(
      sqlMeta.rows.map((r) => [
        r.id,
        {
          total: r.eff_total === null ? null : BigInt(r.eff_total),
          firstRefundDate: r.first_refund_date,
        },
      ]),
    );
    expect(sqlMap.get(reimbursedBank.id)).toEqual({
      total: 8_000n,
      firstRefundDate: null,
    });
    expect(sqlMap.get(creditOnlyWithStated.id)).toEqual({
      total: null,
      firstRefundDate: "2026-04-10",
    });
    expect(sqlMap.get(hashKeyBank.id)).toEqual({
      total: 5_600n,
      firstRefundDate: "2026-06-11",
    });

    // Cross-store credit-only symmetry in both anchor directions.
    for (const anchorId of [crossOrder44.id, creditOnlyWithStated.id]) {
      const pairs = await getDb(ctx.db).execute<{
        left_id: string;
        right_id: string;
      }>(buildPurchaseCandidatePairsSql([anchorId], false));
      expect(
        pairs.rows.map((r) =>
          canonicalPairKey("purchase", r.left_id, r.right_id),
        ),
      ).not.toContain(
        canonicalPairKey("purchase", crossOrder44.id, creditOnlyWithStated.id),
      );
    }

    // Vendor likely-only SQL excludes both credit-only statedTotal shortcut and same-day refund pair.
    const vendorPairsSql = await getDb(ctx.db).execute<{
      left_id: string;
      right_id: string;
    }>(
      buildVendorCrossPurchaseCandidatePairsSql([storeA.id, storeB.id], false),
    );
    expect(vendorPairsSql.rows).toEqual([]);
    const likelyCounts = await countLikelyCrossStorePurchasePairs(ctx.db, [
      [storeA.id, storeB.id],
    ]);
    expect(likelyCounts.size).toBe(0);

    // Full sweep verifies reimbursement match (`likely`), extraTrackingNumbers (`possible`),
    // credit-only (`none`), and same-day cross-store (`possible`).
    const detected = await purchaseDuplicateDetector.detect(ctx.db, {
      kind: "sweep",
      limit: 200,
    });
    const byKey = new Map(detected.results.map((item) => [item.key, item]));
    expect(
      byKey.get(
        canonicalPairKey(
          "purchase",
          orderAfterReimbursement.id,
          reimbursedBank.id,
        ),
      ),
    ).toMatchObject({ rank: "likely" });
    expect(
      byKey.get(
        canonicalPairKey(
          "purchase",
          refundedTrackedBank.id,
          crossTrackedOrder30.id,
        ),
      ),
    ).toMatchObject({ rank: "possible" });
    expect(
      byKey.has(
        canonicalPairKey("purchase", crossOrder44.id, creditOnlyWithStated.id),
      ),
    ).toBe(false);
    expect(
      byKey.get(
        canonicalPairKey("purchase", sameDayCrossOrder.id, sameDayCrossBank.id),
      ),
    ).toMatchObject({ rank: "possible" });

    // Verify hydrated TS matches SQL on punctuation-only mail key (`orderKeys: ["#"]`).
    const hashOrderBefore = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeA.id,
      date: "2026-06-10",
      orderId: "EDGE-HASH-56",
      statedTotal: 5_600n,
    });
    const hashCandidates = await purchaseDuplicateDetector.candidates(ctx.db, {
      kind: "ids",
      ids: [hashOrderBefore.id],
    });
    const hashPair = hashCandidates.candidates.find(
      (c) =>
        c.kind === "pair" &&
        (c.left.id === hashKeyBank.id || c.right.id === hashKeyBank.id),
    );
    expect(hashPair?.kind).toBe("pair");
    if (hashPair?.kind !== "pair") {
      throw new Error("expected hydrated pair candidate for hashKeyBank");
    }
    const bankRec =
      hashPair.left.id === hashKeyBank.id ? hashPair.left : hashPair.right;
    expect(bankRec.isBankOnly).toBe(true);
    expect(effectivePurchaseTotalMinor(bankRec)).toBe(5_600n);
    expect(bankRec.firstRefundDate).toBe("2026-06-11");

    // 5. Rollback survival: $66 bank charge + -$20 refund (dated 07-11) + later $46 same-store order
    //    (dated 07-12). Under the parent net-allocation rule (+66 - 20 = +46, no refund-date gate),
    //    this exact pair ranks `likely`; under the new original-charge + refund-date rule it ranks
    //    `none`. Sweeping both rules with the refund still recorded preserves member decisions both ways.
    const rollbackBank = await makeBankViaWriter({
      vendorId: storeA.id,
      date: "2026-07-10",
      txs: [
        { kind: "purchase", amountMinor: 6_600n, postedDate: "2026-07-10" },
        { kind: "refund", amountMinor: -2_000n, postedDate: "2026-07-11" },
      ],
    });
    await insertFieldsFixture(ctx.db, "expense", {
      purchaseId: rollbackBank.id,
      name: "Synthetic Rollback Bank Charge",
      cost: 6_600n,
      date: "2026-07-10",
      costType: "materials",
      lineBasis: "allocation",
      lineKind: "principal",
      economicRole: "vendor",
    });
    const rollbackOrderAfter = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeA.id,
      date: "2026-07-12",
      orderId: "EDGE-ROLLBACK-46",
      statedTotal: 4_600n,
    });
    const rollbackKey = canonicalPairKey(
      "purchase",
      rollbackOrderAfter.id,
      rollbackBank.id,
    );
    const rollbackDedupeKey = likelyDuplicateDedupeKey(rollbackKey);

    // Confirm the NEW detector evaluates this exact pair as `none` (absent from detect()).
    const newRollbackCheck = await purchaseDuplicateDetector.detect(ctx.db, {
      kind: "ids",
      ids: [rollbackOrderAfter.id],
    });
    expect(
      newRollbackCheck.results.find((item) => item.key === rollbackKey),
    ).toBeUndefined();

    // Read the live signed net allocation sum from Postgres to mirror the parent commit's rule
    // (`sum(amountMinor) > 0` without a firstRefundDate gate) over the same hydrated DB candidates.
    const netAllocRows = await getDb(ctx.db).execute<{
      purchase_id: string;
      net_total: string;
    }>(sql`
      SELECT "purchaseId"::text AS purchase_id, sum("amountMinor")::text AS net_total
      FROM "FinancialTransactionAllocation"
      WHERE "purchaseId" = ${rollbackBank.id}::uuid AND "deletedAt" IS NULL
      GROUP BY "purchaseId"
    `);
    const parentNetMinor = BigInt(netAllocRows.rows[0]!.net_total);
    expect(parentNetMinor).toBe(4_600n);

    const toParentNetRecord = (
      rec: Parameters<typeof effectivePurchaseTotalMinor>[0],
    ) =>
      rec.id === rollbackBank.id
        ? {
            ...rec,
            bankOriginalChargeMinor: parentNetMinor,
            firstRefundDate: null,
          }
        : rec;

    const parentRuleType: typeof purchaseDuplicateType = {
      ...purchaseDuplicateType,
      detector: {
        ...purchaseDuplicateType.detector,
        detect: async (db, scope) => {
          const batch = await purchaseDuplicateDetector.candidates(
            db,
            scope as Parameters<typeof purchaseDuplicateDetector.candidates>[1],
          );
          const adjusted = batch.candidates.map((cand) =>
            cand.kind === "pair"
              ? {
                  ...cand,
                  left: toParentNetRecord(cand.left),
                  right: toParentNetRecord(cand.right),
                }
              : cand,
          );
          return {
            results: purchaseDuplicateDetector
              .evaluate(adjusted)
              .filter((item) => item.rank !== "none"),
            nextCursor: batch.nextCursor,
          };
        },
      },
    };

    // Confirm the PARENT net-allocation detector ranks this exact live DB pair `likely`.
    const parentRollbackCheck = await parentRuleType.detector.detect(ctx.db, {
      kind: "ids",
      ids: [rollbackOrderAfter.id],
    });
    expect(
      parentRollbackCheck.results.find((item) => item.key === rollbackKey),
    ).toMatchObject({ rank: "likely" });

    // Record a member answer on this pair, then sweep BOTH detectors with the refund still recorded.
    const answeredAt = new Date("2026-07-15T00:00:00.000Z");
    await getDb(ctx.db)
      .insert(needsYouQuestion)
      .values({
        dedupeKey: rollbackDedupeKey,
        kind: "duplicate_or_conflict",
        status: "answered",
        urgency: "missing_fact",
        clusterKey: "likely_duplicates",
        prompt: "Are these two purchases the same?",
        primaryEntity: "purchase",
        primaryEntityId:
          rollbackOrderAfter.id < rollbackBank.id
            ? rollbackOrderAfter.id
            : rollbackBank.id,
        primaryShortcode: rollbackOrderAfter.shortcode,
        secondaryEntity: "purchase",
        secondaryEntityId:
          rollbackOrderAfter.id < rollbackBank.id
            ? rollbackBank.id
            : rollbackOrderAfter.id,
        secondaryShortcode: rollbackBank.shortcode,
        memberPartyId: null,
        answeredByUserId: ctx.actor.userId,
        answeredAt,
        actions: [],
        metadata: {},
      });

    // Sweep under NEW rule (pair ranks `none` with refund recorded): member answer survives.
    await sweepDuplicateTypePage(ctx.db, purchaseDuplicateType, { limit: 200 });
    const [afterNewRule] = await getDb(ctx.db)
      .select()
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.dedupeKey, rollbackDedupeKey));
    expect(afterNewRule?.status).toBe("answered");
    expect(afterNewRule?.answeredByUserId).toBe(ctx.actor.userId);

    // Sweep under PARENT net-allocation rule (pair ranks `likely` with refund still recorded):
    // member answer survives rollback without reopening or mutating.
    await sweepDuplicateTypePage(ctx.db, parentRuleType, { limit: 200 });
    const [afterRollbackRule] = await getDb(ctx.db)
      .select()
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.dedupeKey, rollbackDedupeKey));
    expect(afterRollbackRule?.status).toBe("answered");
    expect(afterRollbackRule?.answeredByUserId).toBe(ctx.actor.userId);
  });

  it("normalizes Email.orderKeys in SQL candidate generation and cross-store matching", async () => {
    const party = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Mail Member",
      kind: "member",
    });
    const storeA = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Order Store A",
    });
    const storeB = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Order Store B",
    });

    const withOrder = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeA.id,
      date: "2026-08-01",
      orderId: "SYN-901",
      statedTotal: 4_200n,
    });
    const withUnnormalizedMail = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: storeB.id,
      date: "2026-08-01",
      orderId: null,
      statedTotal: 4_200n,
    });
    const mailA = await insert(ctx.db, "email", {
      ledgerPartyId: party.id,
      mailboxId: "synthetic@example.test",
      messageId: "msg-syn-unnorm-901",
      checksum: "b".repeat(64),
      status: "completed",
      orderKeys: ["Order #syn-901"],
    });
    await getDb(ctx.db).insert(emailPurchaseLink).values({
      emailId: mailA.id,
      purchaseId: withUnnormalizedMail.id,
      kind: "linked",
    });

    // SQL candidate pairs find the pair even though Email.orderKeys is unnormalized.
    const { rows: pairRows } = await getDb(ctx.db).execute<{
      left_id: string;
      right_id: string;
    }>(buildPurchaseCandidatePairsSql([withOrder.id], false));
    const expectedKey = canonicalPairKey(
      "purchase",
      withOrder.id,
      withUnnormalizedMail.id,
    );
    expect(
      pairRows.some(
        (row) =>
          canonicalPairKey("purchase", row.left_id, row.right_id) ===
          expectedKey,
      ),
    ).toBe(true);

    // Reverse direction (anchor on the mail-backed purchase) also finds the pair.
    const { rows: reverseRows } = await getDb(ctx.db).execute<{
      left_id: string;
      right_id: string;
    }>(buildPurchaseCandidatePairsSql([withUnnormalizedMail.id], false));
    expect(
      reverseRows.some(
        (row) =>
          canonicalPairKey("purchase", row.left_id, row.right_id) ===
          expectedKey,
      ),
    ).toBe(true);

    // Cross-store count query also finds the normalized mail cross-reference.
    const crossCounts = await countLikelyCrossStorePurchasePairs(ctx.db, [
      [storeA.id, storeB.id],
    ]);
    expect(
      crossCounts.get(canonicalPairKey("vendor", storeA.id, storeB.id)),
    ).toBe(1);
  });

  it("ignores void and soft-deleted transaction allocations in duplicate display and bank-only status", async () => {
    const account = await makeBankAccount();
    const store = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Void Allocation Store",
    });
    const voidedPurchase = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: store.id,
      date: "2026-08-10",
      orderId: null,
      statedTotal: 3_500n,
    });
    const voidTx = await insert(ctx.db, "financialTransaction", {
      accountId: account.entityId,
      kind: "purchase",
      status: "void",
      postedDate: "2026-08-10",
      amount: 3_500n,
      merchant: "Synthetic Bank",
    });
    await getDb(ctx.db).insert(financialTransactionAllocation).values({
      transactionId: voidTx.id,
      purchaseId: voidedPurchase.id,
      amountMinor: 3_500n,
      confirmsMerchant: true,
    });

    const deletedTxPurchase = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: store.id,
      date: "2026-08-11",
      orderId: null,
      statedTotal: 3_500n,
    });
    const deletedTx = await insert(ctx.db, "financialTransaction", {
      accountId: account.entityId,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-08-11",
      amount: 3_500n,
      merchant: "Synthetic Bank",
      deletedAt: new Date("2026-08-12T00:00:00.000Z"),
    });
    await getDb(ctx.db).insert(financialTransactionAllocation).values({
      transactionId: deletedTx.id,
      purchaseId: deletedTxPurchase.id,
      amountMinor: 3_500n,
      confirmsMerchant: true,
    });

    const display = await loadPurchaseDuplicateDisplay(ctx.db, [
      voidedPurchase.id,
      deletedTxPurchase.id,
    ]);
    expect(
      display
        .get(voidedPurchase.id)
        ?.facts.find((fact) => fact.key === "paymentStatus")?.value,
    ).toBe("Unpaid");
    expect(
      display
        .get(deletedTxPurchase.id)
        ?.facts.find((fact) => fact.key === "paymentStatus")?.value,
    ).toBe("Unpaid");

    // Neither purchase is classified as bank-only in SQL effectivePurchaseTotalSql
    // (it falls back to statedTotalMinor = 3500 instead of summing void/deleted tx allocations).
    const { rows } = await getDb(ctx.db).execute<{
      id: string;
      eff_total: string | null;
    }>(sql`
      SELECT p.id::text AS id, ${effectivePurchaseTotalSql("p")}::text AS eff_total
      FROM "Purchase" p
      WHERE p.id = ANY(${uuidArrayParam([voidedPurchase.id, deletedTxPurchase.id])})
    `);
    for (const row of rows) {
      expect(row.eff_total).toBe("3500");
    }
  });
});
