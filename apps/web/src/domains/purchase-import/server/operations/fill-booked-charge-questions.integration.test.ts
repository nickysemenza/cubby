/**
 * Failures: a member is asked about a charge they cannot decide, or twice about
 * one they did; their answer fills, books or reads more than they chose.
 */
import {
  parseEntityId,
  parseShortcodeFor,
  type PurchaseId,
} from "@cubby/schemas/identifiers";
import { MAIL_IMPORT_SKILL_REVISION } from "@cubby/schemas/run-fields";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  memberChosenCharge,
  reconcileEmailStates,
} from "~/domains/email/server/repo/email-purchase-decision";
import { offerPurchases } from "~/domains/email/server/repo/email-purchase-links";
import { emailReviewReport } from "~/domains/email/server/repo/report-email";
import { answerEmailPurchase } from "~/domains/purchase-import/server/repo/email-actions";
import { importPendingEmails } from "~/domains/purchase-import/server/repo/mail-import-run";
import { setMailImport } from "~/domains/purchase-import/server/repo/mail-import-settings";
import {
  deletePurchases,
  updatePurchase,
} from "~/domains/purchase/server/repo/purchase";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  account,
  email as emailTable,
  financialAccount,
  orderMail,
  purchase,
  run,
} from "~/server/db/schema";
import { drainDerivedWrites } from "~/server/generic/derived/service/drain";
import { fixtureComputes } from "~/server/testing/derived-refresh";

import {
  bookedChargeWorldFixture,
  type World,
  ORDER,
  asks,
  OWNERLESS,
} from "./fill-booked-charge.fixtures";

describe("an order mail whose charge is already booked", () => {
  const ctx = withTestDb();
  const {
    world,
    states,
    answer,
    offers,
    removePurchase,
    decideCharge,
    press,
    decide,
  } = bookedChargeWorldFixture(ctx);

  describe("a member is asked", () => {
    type Mail = Awaited<ReturnType<World["mail"]>>;

    it.each([ORDER, null])(
      "which of two equal charges is order %s, and fills the one they link",
      async (orderId) => {
        const w = await world();
        const [first, second] = [await w.charge(), await w.charge()];
        const before = await w.books();
        const order = await w.mail("order", { order: { orderId } });
        await expect(order.send()).rejects.toMatchObject(asks);
        await order.leaveOpen();
        const asked = await states(order);
        expect(asked.outcome).toBe("needs_member");
        expect(asked.links).toHaveLength(2);
        expect(asked.links).toEqual(
          expect.arrayContaining(
            [first, second].map(({ shortcode }) => [shortcode, "suggested"]),
          ),
        );
        expect(await w.books()).toEqual(before);

        await answer(order, second, "linked");
        expect((await states(order)).links).toEqual([
          [second.shortcode, "linked"],
        ]);
        expect(
          await order.prepare("-2").then(() => order.commit("-2")),
        ).toMatchObject({ outcome: "updated", purchaseId: second.shortcode });
        await w.undo(second);
        expect(await w.books()).toEqual(before);
      },
    );

    it("about a charge without an owner, and fills it once linked", async () => {
      const w = await world();
      const target = await w.charge(OWNERLESS);
      await w.cardOf("household", "another", "this");
      const order = await w.mail("order");
      await order.leaveOpen();
      await answer(order, target, "linked");
      expect(
        await order.prepare("-2").then(() => order.commit("-2")),
      ).toMatchObject({ outcome: "updated", purchaseId: target.shortcode });
    });

    it.each<[string, Parameters<World["cardOf"]>]>([
      ["only another member uses", ["household", "another"]],
      ["another shares with a guest", ["another", "another", "guest"]],
      ["another shares with a third", ["another", "another", "third"]],
      ["another shares with no one known", ["another", "another", "unmatched"]],
    ])("nothing about a charge on a card that %s", async (_, card) => {
      const w = await world();
      await w.charge(OWNERLESS);
      await w.cardOf(...card);
      const order = await w.mail("order");
      await order.leaveOpen();
      expect((await states(order)).links).toEqual([]);
    });

    it("and does not fill a linked charge once its card is another's alone", async () => {
      const w = await world();
      const target = await w.charge(OWNERLESS);
      const { another } = await w.cardOf("another", "another", "this");
      const order = await w.mail("order");
      await order.leaveOpen();
      await answer(order, target, "linked");
      await getDb(ctx.db)
        .update(financialAccount)
        .set({ authorizedUsers: [] })
        .where(eq(financialAccount.ledgerPartyId, another.id));
      const before = await w.books();
      await expect(
        order.prepare("-2").then(() => order.commit("-2")),
      ).rejects.toMatchObject(asks);
      expect(await w.books()).toEqual(before);
    });

    it.each([
      ["the same", "Booking 20417700", true],
      ["no", "Thank you", false],
    ])(
      "about a charge that has a number, when the mail prints %s number",
      async (_case, line, asked) => {
        const orderId = "20417700";
        const w = await world();
        const target = await w.charge({ orderId, statedTotal: 4000n });
        const order = await w.mail("order", {
          cited: true,
          order: { orderId },
          text: `${line}\nAccount 30518811\nWorkshop admission $30.00\nWorkshop kit $10.00\nOrder total $40.00`,
        });
        await order.leaveOpen();
        expect(await states(order)).toMatchObject({
          links: asked ? [[target.shortcode, "suggested"]] : [],
        });
        if (!asked) return;

        const before = await w.books();
        await answer(order, target, "linked");
        await order.leaveOpen();
        expect(await states(order)).toEqual({
          outcome: "linked",
          links: [[target.shortcode, "linked"]],
        });
        expect(await w.books()).toEqual(before);
      },
    );

    it("nothing when no charge fits, and the mail waits as before", async () => {
      const w = await world();
      await w.charge({}, 41);
      const order = await w.mail("order");
      await order.leaveOpen("missing_evidence");
      expect(await states(order)).toEqual({ outcome: "waiting", links: [] });
    });

    it("nothing when the import only failed for a moment", async () => {
      const w = await world();
      await w.charge();
      const order = await w.mail("order");
      await order.leaveOpen("transient_failure");
      expect((await states(order)).links).toEqual([]);
    });

    it("until every charge is marked distinct, and then books the mail apart", async () => {
      const w = await world();
      const [first, second] = [await w.charge(), await w.charge()];
      const order = await w.mail("order");
      await order.leaveOpen();
      await answer(order, first, "distinct", 0);
      expect((await states(order)).outcome).toBe("needs_member");
      await answer(order, second, "distinct");
      const sent = await order.prepare("-2").then(() => order.commit("-2"));
      expect(sent).toMatchObject({ outcome: "created" });
      const { purchases } = await w.books();
      expect(purchases).toHaveLength(3);
    });

    it("never the same question again", async () => {
      const w = await world();
      const target = await w.charge();
      const order = await w.mail("order");
      await order.leaveOpen();
      await answer(order, target, "distinct");
      await order.leaveOpen("missing_evidence");
      expect(await states(order)).toEqual({
        outcome: "waiting",
        links: [[target.shortcode, "distinct"]],
      });
    });

    it("and links only, when the mail cannot fill the charge", async () => {
      const w = await world();
      const target = await w.charge();
      const before = await w.books();
      const order = await w.mail("order", {
        text: "Workshop admission $30.00\nWorkshop kit $10.00\nEstimated total $40.00",
      });
      await order.leaveOpen();
      await answer(order, target, "linked");
      await expect(
        order.prepare("-2").then(() => order.commit("-2")),
      ).rejects.toMatchObject(asks);
      await order.leaveOpen();
      expect(await states(order)).toEqual({
        outcome: "linked",
        links: [[target.shortcode, "linked"]],
      });
      expect(await w.books()).toEqual(before);
    });

    it("again when another charge fits and the linked one changed", async () => {
      const w = await world();
      const target = await w.charge();
      const order = await w.mail("order");
      await order.leaveOpen();
      await answer(order, target, "linked");
      await deletePurchases(
        ctx.db,
        [parseShortcodeFor("purchase", target.shortcode)],
        ctx.actor,
      ).catch(() => undefined);
      await getDb(ctx.db)
        .update(purchase)
        .set({ deletedAt: new Date() })
        .where(eq(purchase.id, target.id));
      const other = await w.charge();
      await order.leaveOpen();
      expect(await states(order)).toEqual({
        outcome: "needs_member",
        links: [[other.shortcode, "suggested"]],
      });
    });

    it("and only links the charge when they edited it after taking its items back", async () => {
      const w = await world();
      const target = await w.charge();
      const order = await w.mail("order");
      await order.send();
      await w.undo(target);
      await answer(order, target, "linked");
      await updatePurchase(
        ctx.db,
        parseShortcodeFor("purchase", target.shortcode),
        { notes: "Synthetic: a gift" },
        ctx.actor,
      );
      const before = await w.books();
      await expect(
        order.prepare("-2").then(() => order.commit("-2")),
      ).rejects.toMatchObject(asks);
      await order.leaveOpen();
      expect((await states(order)).outcome).toBe("linked");
      expect(await w.books()).toEqual(before);
    });

    const mustAsk = { reason: "MAIL_MEMBER_DECISION_REQUIRED" };
    /** What the background does after a write. */
    const settle = () =>
      drainDerivedWrites(ctx.db, fixtureComputes, {
        reconcilers: { emailState: reconcileEmailStates },
      });
    const endRun = (
      order: Mail,
      trigger: "discovery" | "foreground" = "discovery",
    ) =>
      getDb(ctx.db)
        .update(run)
        .set({ status: "completed", endedAt: new Date(), trigger })
        .where(eq(run.id, order.runId()));
    /** The sweep that admits mail; it reads only a connected mailbox. */
    const sweep = async (order: Mail) => {
      const { mailboxId } = order.retained;
      await getDb(ctx.db)
        .insert(account)
        .values({
          id: mailboxId,
          accountId: mailboxId,
          providerId: "google",
          userId: ctx.actor.userId,
          updatedAt: new Date(),
        })
        .onConflictDoNothing();
      await setMailImport(ctx.db, { mailboxId, enabled: true });
      await settle();
      expect((await importPendingEmails(ctx.db)).errors).toEqual([]);
      return (await offers(order)).row.runId;
    };
    const vendorChanges = async (target: { id: PurchaseId }) => {
      const other = await insertWithShortcode(ctx.db, "vendor", {
        name: "Synthetic Other Workshop",
      });
      await getDb(ctx.db)
        .update(purchase)
        .set({ vendorId: other.id, vendorAccountId: null })
        .where(eq(purchase.id, target.id));
    };
    const goesToAnother = async (target: { id: PurchaseId }) => {
      const other = await insertWithShortcode(ctx.db, "ledgerParty", {
        name: "Synthetic Other Member",
        kind: "member",
      });
      await getDb(ctx.db)
        .update(purchase)
        .set({ purchaserOverrideId: other.id })
        .where(eq(purchase.id, target.id));
    };

    it.each([ORDER, null])(
      "and their link never books order %s as another Purchase",
      async (orderId) => {
        const w = await world();
        const target = await w.charge();
        const order = await w.mail("order", { order: { orderId } });
        await order.leaveOpen();
        await answer(order, target, "linked");
        await vendorChanges(target);
        const before = await w.books();
        const refuses = () =>
          expect(
            order.prepare("-2").then(() => order.commit("-2")),
          ).rejects.toMatchObject(mustAsk);
        await refuses();
        await order.leaveOpen();
        // Also not once the mail is closed as linked.
        await order.readmit();
        await expect(
          order.prepare("-3").then(() => order.commit("-3")),
        ).rejects.toMatchObject(mustAsk);
        expect(await w.books()).toEqual(before);
      },
    );

    it.each([ORDER, null])(
      "again after each undo, also of a fill they chose (order %s)",
      async (orderId) => {
        const w = await world();
        const target = await w.charge();
        const before = await w.books();
        const order = await w.mail("order", { order: { orderId } });
        await order.leaveOpen();
        for (const round of [1, 2]) {
          await answer(order, target, "linked");
          expect(
            await order
              .prepare(`-${round}`)
              .then(() => order.commit(`-${round}`)),
          ).toMatchObject({ outcome: "updated" });
          await w.undo(target);
          expect(await w.books()).toEqual(before);
          expect(await states(order)).toEqual({
            outcome: "needs_member",
            links: [[target.shortcode, "suggested"]],
          });
          await order.readmit();
          await expect(
            order.prepare(`-${round}b`).then(() => order.commit(`-${round}b`)),
          ).rejects.toMatchObject(mustAsk);
          expect(await w.books()).toEqual(before);
        }
      },
    );

    it("and a mail booked apart stays gone once they delete its Purchase", async () => {
      const w = await world();
      const target = await w.charge();
      const before = await w.books();
      const order = await w.mail("order");
      await order.leaveOpen();
      await answer(order, target, "distinct");
      const sent = await order.prepare("-2").then(() => order.commit("-2"));
      expect(sent).toMatchObject({ outcome: "created" });
      await endRun(order);
      await removePurchase(sent!.purchaseId!);
      await settle();
      const live = async () => {
        const { purchases, expenses, allocations } = await w.books();
        return { purchases, expenses, allocations };
      };
      const { purchases, expenses, allocations } = before;
      expect(await live()).toEqual({ purchases, expenses, allocations });
      expect(await sweep(order)).toBe(order.runId());
      expect(await live()).toEqual({ purchases, expenses, allocations });
    });

    it.each([
      ["linked", "discovery"],
      ["distinct", "discovery"],
      ["linked", "foreground"],
      ["distinct", "foreground"],
    ] as const)(
      "and %s is read again though an ended %s Run filled the charge",
      async (choice, trigger) => {
        const w = await world();
        const target = await w.charge();
        const order = await w.mail("order");
        await order.send();
        await endRun(order, trigger);
        await w.undo(target);
        await decideCharge(order, target, choice);
        const { row } = await offers(order);
        expect(row.status).toBe("researching");
        expect(row.runId).not.toBe(order.runId());
      },
    );

    it("and says that their answer is saved when the import cannot start", async () => {
      const w = await world();
      const target = await w.charge();
      const order = await w.mail("order");
      await order.leaveOpen();
      const launch = vi.fn(async () => {
        throw new Error("Synthetic outage");
      });
      await expect(
        decideCharge(order, target, "linked", { launch }),
      ).rejects.toThrow(/answer is saved.*Reprocess email/su);
      expect((await states(order)).links).toEqual([
        [target.shortcode, "linked"],
      ]);
    });

    it.each([
      ["goes to another member", goesToAnother],
      [
        "is deleted",
        async (target: { shortcode: string }) => {
          await removePurchase(target.shortcode);
        },
      ],
    ])("nothing more once the only charge %s", async (_, change) => {
      const w = await world();
      const target = await w.charge();
      const order = await w.mail("order");
      await order.leaveOpen();
      const { row, links } = await offers(order);
      await change(target);
      await expect(
        answerEmailPurchase(
          ctx.db,
          {
            id: parseShortcodeFor("email", row.shortcode),
            purchaseId: links[0]!.purchaseId,
            expectedChecksum: order.retained.rawChecksum,
            choiceBasis: links[0]!.choiceBasis!,
            decision: "linked",
          },
          ctx.actor,
        ),
      ).rejects.toMatchObject({ name: "AppError" });
      await settle();
      // A wait that names no order; it shows as "Waiting".
      expect(await states(order)).toEqual({
        outcome: "needs_research",
        links: [],
      });
      // The mail can be left open and asked about again.
      const other = await w.charge();
      await order.readmit();
      await order.leaveOpen();
      expect(await states(order)).toEqual({
        outcome: "needs_member",
        links: [[other.shortcode, "suggested"]],
      });
    });

    it("still about the charge that is left", async () => {
      const w = await world();
      const [first, second] = [await w.charge(), await w.charge()];
      const order = await w.mail("order");
      await order.leaveOpen();
      await goesToAnother(first);
      await settle();
      expect(await states(order)).toEqual({
        outcome: "needs_member",
        links: [[second.shortcode, "suggested"]],
      });
    });

    it("and their link counts for nothing once another member holds the charge", async () => {
      const w = await world();
      const target = await w.charge();
      const order = await w.mail("order");
      await order.leaveOpen();
      await answer(order, target, "linked");
      await goesToAnother(target);
      await settle();
      const { row } = await offers(order);
      expect(
        await memberChosenCharge(ctx.db, {
          emailId: parseEntityId("email", row.id),
          rawChecksum: order.retained.rawChecksum,
        }),
      ).toBeNull();
      const before = await w.books();
      await expect(
        order.prepare("-2").then(() => order.commit("-2")),
      ).rejects.toMatchObject({ name: "AppError" });
      expect(await w.books()).toEqual(before);
    });

    it.each([
      ["linked", ORDER, "updated"],
      ["linked", null, "updated"],
      ["distinct", ORDER, "created"],
      ["distinct", null, "created"],
    ] as const)(
      "about a charge whose fill was taken back, and %s (order %s) settles it",
      async (choice, orderId, outcome) => {
        const w = await world();
        const target = await w.charge();
        const order = await w.mail("order", { order: { orderId } });
        await order.send();
        await w.undo(target);
        expect(await states(order)).toEqual({
          outcome: "needs_member",
          links: [[target.shortcode, "suggested"]],
        });
        // The mail still proves its shop, but only the member fills it again.
        const undone = await w.books();
        await order.readmit();
        await expect(order.prepare("-1")).rejects.toMatchObject({
          reason: "MAIL_MEMBER_DECISION_REQUIRED",
        });
        expect(await w.books()).toEqual(undone);
        await answer(order, target, choice);
        expect(
          await order.prepare("-2").then(() => order.commit("-2")),
        ).toMatchObject({ outcome });
      },
    );

    it("and a late repeat of their first Link answers nothing after its undo", async () => {
      const w = await world();
      const target = await w.charge();
      const order = await w.mail("order");
      await order.leaveOpen();
      const first = await press(order, target, "linked");
      await answer(order, target, "linked");
      await order.prepare("-2").then(() => order.commit("-2"));
      await w.undo(target);
      await expect(
        answerEmailPurchase(ctx.db, first, ctx.actor),
      ).rejects.toMatchObject({ reason: "MAIL_EVIDENCE_STALE" });
      expect(await states(order)).toEqual({
        outcome: "needs_member",
        links: [[target.shortcode, "suggested"]],
      });
    });

    it.each(["member", "agent"] as const)(
      "and an undo also ends the older %s link of the order's other mail",
      async (proposedBy) => {
        const w = await world();
        const target = await w.charge();
        const unnumbered = { order: { orderId: null } };
        const older = await w.mail("older", unnumbered);
        if (proposedBy === "agent")
          await decide(older, target, "linked", proposedBy);
        else {
          await older.leaveOpen();
          await answer(older, target, "linked");
          // It fits nothing for a moment, so the mail closes without items.
          await vendorChanges(target);
          await older.leaveOpen();
          await getDb(ctx.db)
            .update(purchase)
            .set({ vendorId: w.vendor.id })
            .where(eq(purchase.id, target.id));
        }
        expect((await states(older)).links).toEqual([
          [target.shortcode, "linked"],
        ]);
        const before = await w.books();
        expect(await (await w.mail("newer", unnumbered)).send()).toMatchObject({
          outcome: "updated",
          purchaseId: target.shortcode,
        });
        await w.undo(target);
        expect(await w.books()).toEqual(before);
        await older.readmit();
        await expect(
          older.prepare("-2").then(() => older.commit("-2")),
        ).rejects.toMatchObject(asks);
        expect(await w.books()).toEqual(before);
      },
    );

    it("nothing about a charge that was deleted, and the mail imports", async () => {
      const w = await world();
      const target = await w.charge();
      const order = await w.mail("order");
      await order.leaveOpen();
      await removePurchase(target.shortcode);
      await settle();
      await order.readmit();
      expect(await order.send()).toMatchObject({ outcome: "created" });
    });

    it("nothing about a charge that went to another member, and only the import rules hold the mail", async () => {
      const w = await world();
      const target = await w.charge();
      const code = parseShortcodeFor("purchase", target.shortcode);
      const named: (typeof code)[] = [];
      const order = await w.mail("order", { distinct: () => named });
      await order.leaveOpen();
      await goesToAnother(target);
      await settle();
      await order.readmit();
      await expect(order.prepare("-2")).rejects.toMatchObject(asks);
      named.push(code);
      expect(
        await order.prepare("-3").then(() => order.commit("-3")),
      ).toMatchObject({ outcome: "created" });
    });

    it("before an undone mail imports, also once its question names no charge", async () => {
      const w = await world();
      const target = await w.charge();
      const order = await w.mail("order");
      await order.send();
      await w.undo(target);
      await offerPurchases(ctx.db, order.retained.id, []);
      await order.readmit();
      await expect(order.prepare("-2")).rejects.toMatchObject(mustAsk);
    });

    it("nothing they cannot answer, and no sweep reads that mail again", async () => {
      const w = await world();
      // The number's own Purchase; nothing links the mail to it.
      await w.charge({ orderId: ORDER }, 99);
      const order = await w.mail("order");
      await getDb(ctx.db)
        .update(emailTable)
        .set({
          orderKeys: [ORDER],
          mailKeysChecksum: order.retained.rawChecksum,
        })
        .where(eq(emailTable.orderMailId, order.retained.id));
      await getDb(ctx.db)
        .update(orderMail)
        .set({ vendorId: w.vendor.id })
        .where(eq(orderMail.id, order.retained.id));
      await order.leaveOpen("member_decision", "purchase_link");
      const { row, links } = await offers(order);
      expect(row).toMatchObject({
        status: "unsettled",
        latestOutcome: "needs_research",
        latestOutcomeDetail: { waitingOn: null },
      });
      expect(links).toEqual([]);
      const first = order.runId();
      await endRun(order);
      const readBy = (skillRevision: string) =>
        getDb(ctx.db)
          .update(run)
          .set({ skillRevision })
          .where(eq(run.id, first));
      await readBy(MAIL_IMPORT_SKILL_REVISION);
      expect(await sweep(order)).toBe(first);
      expect(await sweep(order)).toBe(first);
      // A newer importer may know more.
      await readBy("purchase-import@0");
      expect(await sweep(order)).not.toBe(first);
    });

    it("and may still mark a charge distinct that they dismissed", async () => {
      const w = await world();
      const target = await w.charge();
      const order = await w.mail("order");
      await order.leaveOpen();
      await answer(order, target, "dismissed", 0);
      const { row } = await offers(order);
      const report = JSON.stringify(
        await emailReviewReport(ctx.db, row.shortcode, null, ctx.actor),
      );
      expect(report).toContain(`distinct:${row.shortcode}:${target.shortcode}`);
      await answer(order, target, "distinct");
      expect(
        await order.prepare("-2").then(() => order.commit("-2")),
      ).toMatchObject({ outcome: "created" });
    });

    it.each([
      ["linked", false, "updated"],
      ["linked", true, "updated"],
      ["distinct", true, "created"],
    ] as const)(
      "and %s after Dismiss reads the mail once (read in between: %s)",
      async (choice, isRead, outcome) => {
        const w = await world();
        const [target, other] = [await w.charge(), await w.charge({}, 41)];
        const order = await w.mail("order");
        await order.leaveOpen();
        await answer(order, target, "dismissed", 0);
        if (isRead) {
          await order.readmit();
          await order.leaveOpen("missing_evidence");
        }
        await answer(order, target, choice);
        expect(
          await order.prepare("-2").then(() => order.commit("-2")),
        ).toMatchObject({ outcome });
        const { purchases } = await w.books();
        expect(purchases.find(({ id }) => id === other.id)).toMatchObject({
          orderId: null,
        });
      },
    );

    it("and each distinct in place of a Dismiss reads the mail", async () => {
      const w = await world();
      const [first, second] = [await w.charge(), await w.charge()];
      const order = await w.mail("order");
      await order.leaveOpen();
      await answer(order, first, "dismissed", 0);
      await answer(order, second, "dismissed", 0);
      await answer(order, first, "distinct");
      // The other charge still held the import back.
      await expect(order.prepare("-2")).rejects.toMatchObject(asks);
      await order.leaveOpen("missing_evidence");
      await answer(order, second, "distinct");
      expect(
        await order.prepare("-3").then(() => order.commit("-3")),
      ).toMatchObject({ outcome: "created" });
      // Nothing is asked now, so the same press again reads nothing.
      await answer(order, second, "distinct", 0);
    });
  });
});
