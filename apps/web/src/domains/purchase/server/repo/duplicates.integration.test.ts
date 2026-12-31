import type { PurchaseId } from "@cubby/schemas/identifiers";
import { eq, sql } from "drizzle-orm";
import { createRepoIdentity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import {
  buildPurchaseCandidatePairsSql,
  buildPurchaseSplitChargeGroupsSql,
  purchaseDuplicateDetector,
} from "~/domains/purchase/server/repo/duplicates";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  decision,
  emailPurchaseLink,
  financialTransactionAllocation,
  purchase,
  purchasePaymentEvidence,
} from "~/server/db/schema";
import {
  canonicalCandidateKey,
  canonicalPairKey,
  MAX_SWEEP_PAGE_LIMIT,
  type DetectedDuplicate,
} from "~/server/generic/duplicates/core";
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

    // 4. Same-store 2 split charges summing to order within 5 cents (-3..+14d) -> ONE group.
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
      amountMinor: 5_998n,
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
});
