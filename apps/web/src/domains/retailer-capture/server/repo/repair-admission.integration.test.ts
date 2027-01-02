import type { PurchaseId } from "@cubby/schemas/identifiers";
import { testUserId } from "@cubby/schemas/testing";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { user } from "~/server/db/auth.schema";
import {
  decision,
  financialTransactionAllocation,
  purchase,
} from "~/server/db/schema";

import {
  itemizePurchaseFixture,
  receiptMailFixture,
} from "../operations/itemize-purchase.fixtures";
import type { CaptureMember } from "./grants";
import { setRepairWritesSwitch } from "./itemization-switch";
import { receiptsToRead } from "./repair-admission";

describe("receiptsToRead equivalence with reference admission query", () => {
  const ctx = withTestDb();
  const fixture = itemizePurchaseFixture(ctx);
  const { q, bankPurchase, repairRun, applied } = fixture;
  const { receive } = receiptMailFixture(ctx);

  async function requireItems(id: PurchaseId) {
    await q()
      .update(purchase)
      .set({ itemizationExpectation: "required" })
      .where(eq(purchase.id, id));
  }

  async function makePartner(vendorId: typeof purchase.$inferSelect.vendorId) {
    const userId = testUserId("synthetic-equivalence-partner");
    await q().insert(user).values({
      id: userId,
      name: "Synthetic partner",
      email: "equiv-partner@example.test",
      updatedAt: new Date(),
    });
    const party = await insert(ctx.db, "ledgerParty", {
      kind: "member",
      userId,
      name: "Synthetic partner",
    });
    const account = await insert(ctx.db, "vendorAccount", {
      ledgerPartyId: party.id,
      vendorId,
    });
    return { party, account };
  }

  it("matches reference query across all undo, ownership, receipt, payment and run cases", async () => {
    const home = await fixture.household();
    const other = await makePartner(home.vendor.id);
    const member: CaptureMember = {
      ledgerPartyId: home.party.id,
      userId: ctx.actor.userId,
    };

    // 1. Linked receipt (member-owned)
    const linked = await bankPurchase(home, { date: "2026-05-10" });
    await requireItems(linked.id);
    await receive(home, linked, { mark: "a" });

    // 2. Unlinked receipt (member-owned, no linked mail -> mails: null)
    const unlinked = await bankPurchase(home, { date: "2026-05-09" });
    await requireItems(unlinked.id);
    await receive(home, unlinked, { mark: "b", linked: false });

    // 3. Undone itemization (latest decision is none -> excluded)
    const undoneItem = await bankPurchase(home, { date: "2026-05-08" });
    await requireItems(undoneItem.id);
    await q()
      .insert(decision)
      .values({
        channel: "assignment",
        kind: "none",
        subject: `purchaseItemization:${undoneItem.id}`,
        slot: "itemization",
        field: "itemization",
        value: { receiptRef: "r-undone", holdDigest: null },
        actorKind: "member",
      });

    // 4. Historical undone itemization superseded by a later set -> still excluded
    const historicalUndoneItem = await bankPurchase(home, {
      date: "2026-05-07",
    });
    await requireItems(historicalUndoneItem.id);
    await q()
      .insert(decision)
      .values([
        {
          channel: "assignment",
          kind: "none",
          subject: `purchaseItemization:${historicalUndoneItem.id}`,
          slot: "itemization",
          field: "itemization",
          value: { receiptRef: "r-old-undo", holdDigest: null },
          actorKind: "member",
          at: new Date("2026-05-07T10:00:00Z"),
        },
        {
          channel: "assignment",
          kind: "set",
          subject: `purchaseItemization:${historicalUndoneItem.id}`,
          slot: "itemization",
          field: "itemization",
          value: { receiptRef: "r-later-set", runId: crypto.randomUUID() },
          actorKind: "member",
          at: new Date("2026-05-07T11:00:00Z"),
        },
      ]);

    // 5. Undone billing fill -> excluded
    const undoneBilling = await bankPurchase(home, { date: "2026-05-06" });
    await requireItems(undoneBilling.id);
    await q()
      .insert(decision)
      .values({
        channel: "assignment",
        kind: "none",
        subject: `repairWrite:${crypto.randomUUID()}`,
        slot: "write",
        field: "repairWrite",
        value: { kind: "fill_from_billing", purchaseId: undoneBilling.id },
        actorKind: "member",
      });

    // 6. Unrelated undos (on another purchase, plus a non-billing repairWrite undo
    //    on this purchase) -> must stay included
    const unaffectedByUnrelatedUndo = await bankPurchase(home, {
      date: "2026-05-05",
    });
    await requireItems(unaffectedByUnrelatedUndo.id);
    await q()
      .insert(decision)
      .values({
        channel: "assignment",
        kind: "none",
        subject: `repairWrite:${crypto.randomUUID()}`,
        slot: "write",
        field: "repairWrite",
        value: {
          kind: "link_products",
          purchaseId: unaffectedByUnrelatedUndo.id,
        },
        actorKind: "member",
      });

    // 7. Not owned: partner override, partner account, unowned without receipt,
    //    unowned with both members' receipts
    const partnerOwned = await bankPurchase(home, { date: "2026-05-04" });
    await requireItems(partnerOwned.id);
    await q()
      .update(purchase)
      .set({ purchaserOverrideId: other.party.id })
      .where(eq(purchase.id, partnerOwned.id));
    await receive(home, partnerOwned, { mark: "c" });

    const partnerAccount = await bankPurchase(home, { date: "2026-05-03" });
    await requireItems(partnerAccount.id);
    await q()
      .update(purchase)
      .set({ purchaserOverrideId: null, vendorAccountId: other.account.id })
      .where(eq(purchase.id, partnerAccount.id));

    const unownedNoReceipt = await bankPurchase(home, { date: "2026-05-02" });
    await requireItems(unownedNoReceipt.id);
    await q()
      .update(purchase)
      .set({ purchaserOverrideId: null, vendorAccountId: null })
      .where(eq(purchase.id, unownedNoReceipt.id));

    const unownedSharedReceipt = await bankPurchase(home, {
      date: "2026-05-01",
    });
    await requireItems(unownedSharedReceipt.id);
    await q()
      .update(purchase)
      .set({ purchaserOverrideId: null, vendorAccountId: null })
      .where(eq(purchase.id, unownedSharedReceipt.id));
    await receive(home, unownedSharedReceipt, { mark: "d" });
    await receive(home, unownedSharedReceipt, {
      mark: "e",
      ledgerPartyId: other.party.id,
    });

    // 8. Owned by receipt: unowned with only member's receipt -> included
    const ownedByMail = await bankPurchase(home, { date: "2026-04-30" });
    await requireItems(ownedByMail.id);
    await q()
      .update(purchase)
      .set({ purchaserOverrideId: null, vendorAccountId: null })
      .where(eq(purchase.id, ownedByMail.id));
    await receive(home, ownedByMail, { mark: "f" });

    // 9. Paid in parts (2 allocations) -> included with paid: null
    const paidInParts = await bankPurchase(home, { date: "2026-04-29" });
    await requireItems(paidInParts.id);
    const secondCharge = await insert(ctx.db, "financialTransaction", {
      accountId: home.card.id,
      kind: "purchase",
      status: "posted",
      amount: 500n,
      postedDate: "2026-04-29",
    });
    await q().insert(financialTransactionAllocation).values({
      transactionId: secondCharge.id,
      purchaseId: paidInParts.id,
      amountMinor: 500n,
    });

    // 10. Taken by an active run -> included with taken: true
    const takenActive = await bankPurchase(home, { date: "2026-04-28" });
    await requireItems(takenActive.id);
    await repairRun(home, takenActive);

    const actual = await receiptsToRead(ctx.db, member);

    const byId = new Map(actual.map((row) => [row.id, row]));
    expect(byId.get(linked.id)).toMatchObject({
      mails: ["a".repeat(64)],
      taken: false,
    });
    expect(byId.get(linked.id)?.paid).toMatch(/^\S+:2000$/u);
    expect(byId.get(unlinked.id)).toMatchObject({ mails: null, taken: false });
    expect(byId.has(undoneItem.id)).toBe(false);
    expect(byId.has(historicalUndoneItem.id)).toBe(false);
    expect(byId.has(undoneBilling.id)).toBe(false);
    expect(byId.has(unaffectedByUnrelatedUndo.id)).toBe(true);
    expect(byId.has(partnerOwned.id)).toBe(false);
    expect(byId.has(partnerAccount.id)).toBe(false);
    expect(byId.has(unownedNoReceipt.id)).toBe(false);
    expect(byId.has(unownedSharedReceipt.id)).toBe(false);
    expect(byId.get(ownedByMail.id)).toMatchObject({
      mails: ["f".repeat(64)],
      taken: false,
    });
    expect(byId.get(paidInParts.id)).toMatchObject({
      paid: null,
      taken: false,
    });
    expect(byId.get(takenActive.id)).toMatchObject({ taken: true });

    // Compare plain single-purchase scope against full read for every purchase
    const allIds = [
      linked.id,
      unlinked.id,
      undoneItem.id,
      historicalUndoneItem.id,
      undoneBilling.id,
      unaffectedByUnrelatedUndo.id,
      partnerOwned.id,
      partnerAccount.id,
      unownedNoReceipt.id,
      unownedSharedReceipt.id,
      ownedByMail.id,
      paidInParts.id,
      takenActive.id,
    ];
    for (const id of allIds) {
      const scoped = await receiptsToRead(ctx.db, member, { purchaseId: id });
      const row = byId.get(id);
      expect(scoped).toEqual(row ? [row] : []);
    }
  });

  it("plain purchaseId scope excludes an already-itemized purchase while own scope allows its own run", async () => {
    const home = await fixture.household();
    await setRepairWritesSwitch(
      ctx.db,
      { enabled: true, unattended: true },
      home.party.id,
    );
    const member: CaptureMember = {
      ledgerPartyId: home.party.id,
      userId: ctx.actor.userId,
    };
    const target = await bankPurchase(home);
    await requireItems(target.id);
    const mail = await receive(home, target, { mark: "a" });
    const { run: repair, itemize } = await repairRun(home, target);
    applied(await itemize(mail.cite));

    // Plain purchase scope (used by locked recheck) must NOT admit an itemized purchase.
    expect(
      await receiptsToRead(ctx.db, member, { purchaseId: target.id }),
    ).toEqual([]);
    // Own run scope (used by mayContinue) still admits its own run.
    const own = { runId: repair.id, purchaseId: target.id };
    const actualOwn = await receiptsToRead(ctx.db, member, own);
    expect(actualOwn).toHaveLength(1);
    expect(actualOwn[0]).toMatchObject({
      id: target.id,
      mails: ["a".repeat(64)],
    });
  });
});
