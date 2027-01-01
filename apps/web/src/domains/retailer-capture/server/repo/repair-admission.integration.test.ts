import { decisionKind } from "@cubby/schemas/field-provenance";
import type { PurchaseId, RunId } from "@cubby/schemas/identifiers";
import { runPurpose, runStatus, runTrigger } from "@cubby/schemas/run-fields";
import { testUserId } from "@cubby/schemas/testing";
import { and, asc, eq, exists, isNull, ne, or, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { emailLinkDecisionsForPurchasesSql } from "~/domains/email/server/repo/email-decision-sql";
import {
  itemizationNeverUndone,
  itemizedByRun,
} from "~/domains/purchase-money/server/repo/purchase-itemization";
import { purchaseMissesItems } from "~/domains/purchase/server/repo/work-sources";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import type { Database } from "~/server/db";
import { user } from "~/server/db/auth.schema";
import { notDeleted } from "~/server/db/helpers/predicates";
import { outer } from "~/server/db/helpers/related";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  decision,
  financialTransactionAllocation,
  purchase,
  run,
} from "~/server/db/schema";

import {
  itemizePurchaseFixture,
  receiptMailFixture,
} from "../operations/itemize-purchase.fixtures";
import type { CaptureMember } from "./grants";
import { setRepairWritesSwitch } from "./itemization-switch";
import { memberOwnsPurchase, ownedByReceipt } from "./purchase-scope";
import { openRun, receiptsToRead } from "./repair-admission";
import { repairReceiptSourcesSql } from "./repair-receipt";
import { paid } from "./repair-retry";

/** Reference implementation matching the pre-optimization receiptsToRead SQL. */
function referenceReceiptsToRead(
  db: Database,
  member: CaptureMember,
  own?: { runId: RunId; purchaseId: PurchaseId },
) {
  const id = outer(purchase.id);
  const lacks = and(
    own && eq(purchase.id, own.purchaseId),
    purchaseMissesItems(own && itemizedByRun(purchase.id, own.runId)),
    isNull(purchase.sourceCurrency),
    paid,
    itemizationNeverUndone(purchase.id),
    sql`NOT EXISTS (SELECT 1 FROM "DecisionCurrentState" fill
      WHERE fill."subjectType" = 'repairWrite' AND fill.kind = ${decisionKind.enum.none}
        AND fill.value->>'kind' = 'fill_from_billing'
        AND fill.value->>'purchaseId' = ${id}::text)`,
  );
  const lacking = sql`SELECT ${id} AS id FROM ${purchase} WHERE ${lacks}`;
  return repositoryQueries(db)
    .select({
      id: purchase.id,
      shortcode: purchase.shortcode,
      date: purchase.date,
      createdMs: purchase.createdAt,
      amount: sql<number | null>`(coalesce(${purchase.statedTotal},
        (SELECT sum(a."amountMinor") FROM ${financialTransactionAllocation} a
          WHERE a."purchaseId" = ${id} AND ${notDeleted("a")})) / 100.0)::float8`,
      mails: sql<string[] | null>`receipt.checksums`,
      paid: sql<
        string | null
      >`(SELECT max(a."transactionId"::text) || ':' || max(a."amountMinor")
        FROM ${financialTransactionAllocation} a
        WHERE a."purchaseId" = ${id} AND ${notDeleted("a")} HAVING count(*) = 1)`,
      taken: sql<boolean>`${exists(
        repositoryQueries(db)
          .select({ id: run.id })
          .from(run)
          .where(
            and(
              notDeleted(run),
              eq(run.purpose, runPurpose.enum.purchase_repair),
              sql`${run.input}->>'purchaseId' = ${id}::text`,
              or(
                and(openRun, isNull(run.retiredAt)),
                and(
                  ne(run.trigger, runTrigger.enum.scheduled),
                  sql`${run.input}->>'mode' = ${"repair"}`,
                  eq(run.status, runStatus.enum.completed),
                  sql`${run.createdAt} > greatest(receipt."cameAt",
                    (SELECT max(link."createdAt") FROM ${emailLinkDecisionsForPurchasesSql(sql`SELECT ${id} AS id`)} link WHERE link.active),
                    (SELECT max(a."createdAt") FROM ${financialTransactionAllocation} a WHERE a."purchaseId" = ${id} AND ${notDeleted("a")}))`,
                ),
              ),
            ),
          ),
      )}`,
    })
    .from(purchase)
    .leftJoin(
      sql`(SELECT source."purchaseId", array_agg(source.checksum ORDER BY source.checksum) AS checksums, max(mail."createdAt") AS "cameAt"
        FROM (${repairReceiptSourcesSql(lacking, member, "navigate")}) source JOIN "Email" mail ON mail.id = source."emailId" GROUP BY 1) receipt`,
      sql`receipt."purchaseId" = ${id}`,
    )
    .where(
      and(
        lacks,
        or(
          memberOwnsPurchase(member),
          and(sql`receipt."purchaseId" IS NOT NULL`, ownedByReceipt(member)),
        ),
      ),
    )
    .orderBy(sql`${purchase.date} DESC NULLS LAST`, asc(purchase.id))
    .then((rows) =>
      rows.map((row) => ({ ...row, createdMs: row.createdMs.getTime() })),
    );
}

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

    // Compare full read: exact row-for-row and order parity
    const expected = await referenceReceiptsToRead(ctx.db, member);
    const actual = await receiptsToRead(ctx.db, member);
    expect(actual).toEqual(expected);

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
    // Own run scope (used by mayContinue) still matches the reference query.
    const own = { runId: repair.id, purchaseId: target.id };
    const expectedOwn = await referenceReceiptsToRead(ctx.db, member, own);
    const actualOwn = await receiptsToRead(ctx.db, member, own);
    expect(actualOwn).toEqual(expectedOwn);
    expect(actualOwn).toHaveLength(1);
  });
});
