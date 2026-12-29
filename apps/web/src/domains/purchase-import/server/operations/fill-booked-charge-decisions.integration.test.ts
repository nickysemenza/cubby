/**
 * Failures: a mail fills a charge that a member refused or named distinct, or
 * one that is not the same member's; it books an order again beside the charges
 * that paid its parts; two commits fill one charge.
 */
import {
  parseEntityId,
  parseShortcodeFor,
  type PurchaseId,
} from "@cubby/schemas/identifiers";
import type { ExtractedOrderCandidate } from "@cubby/schemas/purchase-import";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { reconcileEmails } from "~/domains/email/server/repo/reconcile-email";
import { reviewImportEvidence } from "~/domains/purchase-import/server/repo/findings";
import { settleOrderEvidence } from "~/domains/purchase-money/server/repo/settle-order-evidence";
import { mergePurchases } from "~/domains/purchase/server/repo/purchase";
import { setRepairWritesSwitch } from "~/domains/retailer-capture/server/repo/itemization-switch";
import { readUndoableWrites } from "~/domains/retailer-capture/server/repo/repair-writes";
import {
  importReviewColumns,
  importReviewHistory,
} from "~/domains/run/server/repo/import-review-read";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  expense,
  externalSource,
  financialTransaction,
  financialTransactionAllocation,
  sourceOrderObservation,
} from "~/server/db/schema";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";
import { drainDerivedWrites } from "~/server/generic/derived/service/drain";
import { fixtureComputes } from "~/server/testing/derived-refresh";

import {
  bookedChargeWorldFixture,
  asks,
  type World,
  DAY,
  ORDER,
  OWNERLESS,
} from "./fill-booked-charge.fixtures";

describe("an order mail whose charge is already booked", () => {
  const ctx = withTestDb();
  const { world, decide, removePurchase, identities, states, answer } =
    bookedChargeWorldFixture(ctx);

  it.each([
    ["agent", asks.reason],
    ["heuristic", asks.reason],
    ["member", null],
  ] as const)(
    "takes a link by the %s for one of two equal charges as the member's word or not",
    async (proposedBy, refused) => {
      const w = await world();
      const [first] = [await w.charge(), await w.charge()];
      const order = await w.mail("order", {
        member: true,
        order: { orderId: null },
      });
      await decide(order, first, "linked", proposedBy);
      const reason = await order.send().then(
        (sent) => (sent?.outcome === "updated" ? null : sent),
        (error: { reason?: string }) => error.reason,
      );
      expect(reason).toBe(refused);
    },
  );

  it("takes a charge marked distinct as refused, though another link to it stands", async () => {
    const w = await world();
    const target = await w.charge();
    const order = await w.mail("order", { order: { orderId: null } });
    await decide(order, target, "linked", "member");
    await decide(order, target, "distinct", "member", "synthetic-second");
    const before = await w.books();
    await expect(order.send()).rejects.toMatchObject(asks);
    expect(await w.books()).toEqual(before);
  });

  it.each<
    [
      string,
      (
        order: Awaited<ReturnType<World["mail"]>>,
        first: { id: PurchaseId },
        second: { id: PurchaseId },
      ) => Promise<unknown>,
      boolean,
    ]
  >([
    ["stays", async () => {}, true],
    [
      "moves to the other charge",
      (order, _, second) => decide(order, second, "linked", "member"),
      false,
    ],
    [
      "becomes a distinct choice",
      (order, first) => decide(order, first, "distinct", "member"),
      false,
    ],
    [
      "gets a distinct choice beside it",
      (order, first) =>
        decide(order, first, "distinct", "member", "synthetic-second"),
      false,
    ],
    [
      "gets a second one beside it",
      (order, _, second) =>
        decide(order, second, "linked", "member", "synthetic-second"),
      false,
    ],
  ])(
    "commits a Run's preparation by a member's link only while it %s",
    async (_, change, fills) => {
      const w = await world();
      const [first, second] = [await w.charge(), await w.charge()];
      const order = await w.mail("order", { order: { orderId: null } });
      await decide(order, first, "linked", "member");
      await order.prepare();
      await change(order, first, second);
      const before = await w.books();
      const sent = await order.commit().then(
        (done) => done?.outcome,
        (error: Error) => error.message,
      );
      expect(sent).toMatch(fills ? /^updated$/u : /changed before commit/u);
      expect((await w.books()).expenses.length).toBe(
        before.expenses.length + (fills ? 1 : 0),
      );
    },
  );

  it.each([
    ["linked the mail to another Purchase", "linked"],
    ["marked that charge distinct", "distinct"],
  ] as const)("never fills by itself once a member %s", async (_, choice) => {
    const w = await world();
    const [fits, other] = [await w.charge(), await w.charge({}, 25)];
    const order = await w.mail("order");
    await order.prepare();
    await decide(order, choice === "linked" ? other : fits, choice, "member");
    const before = await w.books();
    await expect(order.commit()).rejects.toMatchObject(asks);
    expect(await w.books()).toEqual(before);
  });

  it.each([
    ["open_total", true, 30],
    ["unpriced_itemization", "unpriced_itemization", null],
  ] as const)(
    "imports %s onto a Purchase recorded by hand without a payment",
    async (_, openTotal, amount) => {
      const w = await world();
      const target = await w.charge();
      await getDb(ctx.db).delete(financialTransactionAllocation);
      const order = await w.mail("order", {
        target,
        member: true,
        openTotal,
        order: {
          lines: [
            { title: "Workshop admission", amount, lineKind: "principal" },
          ],
        },
        text: "Workshop admission\nOrder total $40.00",
      });
      expect(await order.send()).toMatchObject({
        purchaseId: target.shortcode,
      });
    },
  );

  it.each([null, 40])(
    "books a total-only refund or holds it against an existing itemization (prior spend: %s)",
    async (bought) => {
      const w = await world();
      if (bought) {
        await w.charge();
        await (await w.mail("order")).send();
      }
      const refund = await w.mail("refund", {
        openTotal: "unpriced_itemization",
        order: {
          sourceEvent: "refunded",
          printedGrandTotal: -10,
          lines: [
            { title: "Workshop kit", amount: null, lineKind: "principal" },
          ],
        },
        text: "Workshop kit\nRefund total -$10.00",
      });
      const before = await w.books();
      const result = await refund.send();
      const after = await w.books();
      expect(result).toMatchObject({
        outcome: bought ? "conflict" : "created",
      });
      const actualExpenses = bought
        ? after.expenses
        : after.expenses.flatMap(({ cost }) => (cost === null ? [] : [cost]));
      expect(actualExpenses).toEqual(bought ? before.expenses : [-1_000n]);
    },
  );

  it("asks about an exchange mail whose order it has not seen", async () => {
    const w = await world();
    const exchange = await w.mail("exchange", {
      order: {
        sourceEvent: "refunded",
        printedGrandTotal: -11,
        lines: [
          { title: "Workshop kit", amount: 3, lineKind: "principal" },
          { title: "Workshop apron", amount: -14, lineKind: "principal" },
        ],
      },
      text: "Workshop kit $3.00\nWorkshop apron -$14.00\nRefund total -$11.00",
    });
    await expect(exchange.send()).rejects.toMatchObject(asks);
    expect((await w.books()).expenses).toEqual([]);
  });

  it("asks about a refund mail that prices only its order's total", async () => {
    const w = await world();
    const refund = await w.mail("refund", {
      order: {
        sourceEvent: "refunded",
        lines: [{ title: "Workshop kit", amount: null, lineKind: "principal" }],
        payments: [{ amount: -11, chargedAt: `${DAY}T20:00:00Z` }],
      },
      openTotal: "unpriced_itemization",
      text: "Workshop kit\nOrder total $40.00\nRefunded -$11.00",
    });
    await expect(refund.send()).rejects.toMatchObject(asks);
    expect((await w.books()).expenses).toEqual([]);
  });

  it("asks at commit about a charge only settlement matched", async () => {
    const w = await world();
    // Booked on the day the order says it was paid, far from order and mail.
    await w.charge({}, 40, "2026-10-20");
    const before = await w.books();
    const order = await w.mail("order", {
      order: { payments: [{ amount: 40, chargedAt: "2026-10-20T18:00:00Z" }] },
    });
    await order.prepare();
    await expect(order.commit()).rejects.toMatchObject({
      ...asks,
      message: expect.stringMatching(/nobody chose it/u),
    });
    expect(await w.books()).toEqual(before);
  });

  it.each([
    ["dismissed", "imported"],
    // Its Run is still open here.
    ["deleted", "importing"],
  ])(
    "says a mail needs its member until its order's review is %s",
    async (closed, then) => {
      const w = await world();
      await w.charge();
      await w.mail("order").then((order) => order.send());
      const later = await w.mail("later", {
        // Only a mail that arrives after the import can reopen its money.
        receivedAt: new Date(Date.now() + 60_000),
        order: {
          printedGrandTotal: 45,
          lines: [
            { title: "Workshop admission", amount: 30, lineKind: "principal" },
            { title: "Workshop kit", amount: 15, lineKind: "principal" },
          ],
        },
        text: "Workshop admission $30.00\nWorkshop kit $15.00\nOrder total $45.00",
      });
      await later.send();
      const outcomes = async () =>
        (await w.mails()).emails.map(({ outcome }) => outcome);
      expect(await outcomes()).toEqual(["imported", "needs_member"]);

      if (closed === "deleted") {
        const [held] = (await w.books()).purchases;
        await removePurchase(held!.shortcode);
        await drainDerivedWrites(ctx.db, fixtureComputes, {
          reconcilers: {
            emailState: async (db, ids) => {
              await reconcileEmails(db, ids);
            },
          },
        });
      } else {
        const [review] = await getDb(ctx.db)
          .select({ id: importReviewColumns.id })
          .from(importReviewHistory);
        await reviewImportEvidence(
          ctx.db,
          { id: review!.id, action: "dismiss" },
          ctx.actor,
        );
      }
      expect(await outcomes()).toEqual(["imported", then]);
    },
  );

  it("asks when only naming one of two equal charges distinct leaves one", async () => {
    const w = await world();
    await w.charge();
    const other = await w.charge();
    const before = await w.books();
    const order = await w.mail("order", { distinct: () => [other.shortcode] });
    await expect(order.prepare()).rejects.toMatchObject(asks);
    expect(await w.books()).toEqual(before);
  });

  it("counts an installment the mail names distinct as another possible purchase", async () => {
    const w = await world();
    await w.charge();
    const other = await w.charge({ statedTotal: 12000n });
    await getDb(ctx.db)
      .update(expense)
      .set({ cost: 12000n })
      .where(eq(expense.purchaseId, other.id));
    const before = await w.books();
    const order = await w.mail("order", { distinct: () => [other.shortcode] });
    await expect(order.prepare()).rejects.toMatchObject(asks);
    expect(await w.books()).toEqual(before);
  });

  it.each([
    ["automatic writes stopped", undefined],
    ["an unproven sender", "orders@relay.example"],
  ])(
    "never settles onto a charge named distinct, with %s",
    async (_, sender) => {
      const w = await world();
      const target = await w.charge();
      if (!sender)
        await setRepairWritesSwitch(ctx.db, { enabled: false }, w.party.id);
      const before = await w.books();
      const order = await w.mail("order", {
        sender,
        distinct: () => [target.shortcode],
      });
      expect(await order.send()).toMatchObject({ outcome: "created" });
      const after = await w.books();
      expect(after.purchases).toHaveLength(2);
      expect(after.purchases).toEqual(
        expect.arrayContaining([before.purchases[0]]),
      );
      expect(after.expenses).toEqual(
        expect.arrayContaining([before.expenses[0]]),
      );
    },
  );

  /** The bank booked the order's two payments as two Purchases. */
  const inTwoCharges = async (w: World) => {
    const booked = [await w.charge({}, 30), await w.charge({}, 10)];
    await getDb(ctx.db)
      .insert(externalSource)
      .values({ slug: "monarch", label: "Synthetic feed" })
      .onConflictDoNothing();
    const feed = await insertWithShortcode(ctx.db, "transactionImport", {
      source: "monarch",
      label: "Synthetic feed",
      fingerprint: "synthetic-feed",
    });
    const charges = await getDb(ctx.db).select().from(financialTransaction);
    for (const charge of charges) {
      const id = parseEntityId("sourceTransactionRecord", crypto.randomUUID());
      await insertWithShortcode(ctx.db, "sourceTransactionRecord", {
        id,
        eventId: id,
        source: "monarch",
        batchId: feed.id,
        identityScope: `monarch:${charge.accountId}`,
        identityKind: "provider",
        providerIdentity: id,
        providerTransactionId: id,
        accountId: charge.accountId,
        accountDescriptor: "Synthetic card",
        statementDate: DAY,
        amount: charge.amount,
        providerAmount: charge.amount,
        rawDescription: charge.merchant!,
        providerStatus: "posted",
        factFingerprint: id,
        acceptedTransactionId: charge.id,
      });
    }
    const payments = [30, 10].map((amount) => ({
      amount,
      chargedAt: `${DAY}T18:00:00Z`,
    }));
    return { booked, order: { payments } };
  };

  it("leaves an order whose payments are all booked to settlement", async () => {
    const w = await world();
    const { order } = await inTwoCharges(w);
    const before = await w.books();
    await (await w.mail("order", { order })).send();
    const folded = await w.books();
    expect(folded.purchases).toMatchObject([
      { orderId: ORDER, statedTotal: 4000n },
    ]);
    expect(folded.expenses.map(({ name }) => name).toSorted()).toEqual([
      "Workshop admission",
      "Workshop kit",
    ]);
    expect(folded.charges).toEqual(before.charges);
  });

  /** A $40 order paid from a balance and, for $15, by a card. */
  const IN_PARTS =
    "Workshop admission $30.00\nWorkshop kit $10.00\nOrder total $40.00\nShop balance $25.00\nVisa ending in 4242 $15.00";
  type Payment = ExtractedOrderCandidate["payments"][number];
  const paidBy = (tender: Payment["tender"], amount: number): Payment => ({
    tender,
    amount,
  });
  const readings: [string, Payment[], string?][] = [
    ["both payments", [paidBy("stored_value", 25), paidBy("card", 15)]],
    ["both payments, no tender", [{ amount: 25 }, { amount: 15 }]],
    ["only the card", [paidBy("card", 15)]],
    ["only the balance", [paidBy("stored_value", 25)]],
    ["one payment of the total", [paidBy("card", 40)]],
    ["no payment", []],
    ["a card amount the mail does not print", [paidBy("card", 15)], "Paid"],
  ];
  it.each(
    readings.flatMap(([reading, payments, text = IN_PARTS]) =>
      [false, true].map((member) => ({ reading, payments, text, member })),
    ),
  )(
    "books no order beside its booked part when Pi reads $reading, by a member: $member",
    async ({ payments, text, member }) => {
      const w = await world();
      const target = await w.charge({}, 15);
      const before = await w.books();
      const order = await w.mail("order", {
        member,
        text,
        order: { payments },
      });
      const refused = await order.prepare().catch((error: unknown) => error);
      expect(refused).toMatchObject(asks);
      expect(String(refused)).toContain(target.shortcode);
      expect(await w.books()).toEqual(before);
    },
  );

  it("asks when the booked part arrives between prepare and commit", async () => {
    const w = await world();
    const order = await w.mail("order", { text: IN_PARTS });
    await order.prepare();
    await w.charge({}, 15);
    const before = await w.books();
    await expect(order.commit()).rejects.toMatchObject(asks);
    expect(await w.books()).toEqual(before);
  });

  it.each([
    ["the order's day", DAY, "2026-11-20"],
    ["the mail's day", "2026-11-18", "2026-11-20"],
  ])("asks about a booked part near %s", async (_, booked, received) => {
    const w = await world();
    await w.charge({}, 15, booked);
    const order = await w.mail("order", {
      text: IN_PARTS,
      receivedAt: new Date(`${received}T18:00:00Z`),
    });
    await expect(order.prepare()).rejects.toMatchObject(asks);
  });

  it.each<[string, number, string?]>([
    ["an amount the mail does not print", 16],
    ["a higher amount than the total", 41],
    ["a part of it, a month away", 15, "2026-08-20"],
  ])("books an order beside a charge for %s", async (_, amount, date) => {
    const w = await world();
    await w.charge({}, amount, date);
    expect(
      await (await w.mail("order", { text: IN_PARTS })).send(),
    ).toMatchObject({ outcome: "created" });
  });

  it("still fills the charge of the whole total beside a smaller one", async () => {
    const w = await world();
    const target = await w.charge();
    await w.charge({}, 10);
    expect(await (await w.mail("order")).send()).toMatchObject({
      outcome: "updated",
      purchaseId: target.shortcode,
    });
  });

  it("folds no payment whose Purchase it was named distinct from", async () => {
    const w = await world();
    const { booked, order } = await inTwoCharges(w);
    const before = await w.books();
    await (
      await w.mail("order", {
        order,
        distinct: () => booked.map(({ shortcode }) => shortcode),
      })
    ).send();
    const after = await w.books();
    expect(after.purchases).toHaveLength(3);
    expect(after.purchases).toEqual(expect.arrayContaining(before.purchases));
  });

  /** An order booked as its own Purchase beside a charge it is not. */
  const apart = async (w: World, order?: Partial<ExtractedOrderCandidate>) => {
    const target = await w.charge();
    // Else a mail without the distinct choice may fill the charge.
    const mail = await w.mail("order", {
      order,
      sender: "orders@relay.example",
      distinct: () => [target.shortcode],
    });
    const sent = await mail.send();
    expect(sent).toMatchObject({ outcome: "created" });
    return { target, mail, own: sent!.purchaseId! };
  };

  it("keeps a charge named distinct apart from the order's later evidence", async () => {
    const w = await world();
    const { mail, own } = await apart(w);
    const settled = await w.books();
    expect(settled.purchases).toHaveLength(2);

    expect(await mail.again()).toMatchObject({ outcome: "replayed" });
    expect(await w.books()).toEqual(settled);
    expect(await (await w.mail("next")).send()).toMatchObject({
      purchaseId: own,
    });
    const evidence = await getDb(ctx.db).select().from(sourceOrderObservation);
    await settleOrderEvidence(ctx.db, evidence);
    const after = await w.books();
    expect(after.purchases.map(({ id }) => id)).toEqual(
      settled.purchases.map(({ id }) => id),
    );
    expect(after.expenses).toEqual(settled.expenses);
    expect(after.allocations).toEqual(settled.allocations);
    expect(await identities()).toBe(1);
  });

  it("keeps a charge named distinct apart from an order booked before it", async () => {
    const w = await world();
    const first = await w.mail("order");
    const { purchaseId: held } = (await first.send())!;
    const target = await w.charge();
    const mail = await w.mail("second", {
      distinct: () => [target.shortcode, target.shortcode],
    });
    expect(await mail.send()).toMatchObject({ purchaseId: held });
    const settled = await w.books();
    expect(settled.purchases).toHaveLength(2);

    expect(await mail.again()).toMatchObject({ outcome: "replayed" });
    expect(await (await w.mail("third")).send()).toMatchObject({
      purchaseId: held,
    });
    const evidence = await getDb(ctx.db).select().from(sourceOrderObservation);
    await settleOrderEvidence(ctx.db, evidence);
    const after = await w.books();
    expect(after.purchases).toEqual(settled.purchases);
    expect(after.expenses).toEqual(settled.expenses);
    expect(after.allocations).toEqual(settled.allocations);
    expect(await identities()).toBe(1);
  });

  it("lets go of a distinct choice with the order's own Purchase", async () => {
    const w = await world();
    const { target, own } = await apart(w);
    await removePurchase(own);
    const later = await w.mail("later", { order: { orderId: null } });
    expect(await later.send()).toMatchObject({
      outcome: "updated",
      purchaseId: target.shortcode,
    });
  });

  it("says how to change a distinct choice, and keeps the change", async () => {
    const w = await world();
    const { target, own } = await apart(w);
    await expect((await w.mail("later", { target })).prepare()).rejects.toThrow(
      /merge them/u,
    );

    await mergePurchases(
      ctx.db,
      {
        keepId: parseShortcodeFor("purchase", own),
        mergeIds: [parseShortcodeFor("purchase", target.shortcode)],
      },
      ctx.actor,
    );
    const merged = await w.books();
    expect(merged.purchases).toHaveLength(1);
    expect(merged.expenses).toHaveLength(2);
    expect(await (await w.mail("next")).send()).toMatchObject({
      purchaseId: own,
    });
    expect((await w.books()).purchases).toEqual(merged.purchases);
  });

  it("refuses to name distinct the Purchase that has this order's number", async () => {
    const w = await world();
    const target = await w.charge();
    await (await w.mail("order")).send();
    const filled = await w.books();
    const later = await w.mail("later", {
      distinct: () => [target.shortcode],
    });
    await expect(later.prepare()).rejects.toMatchObject(asks);
    expect(await w.books()).toEqual(filled);
    expect(await identities()).toBe(0);
  });

  it("links a mail whose items leave the total open and keeps the charge's line", async () => {
    const w = await world();
    const target = await w.charge();
    const before = await w.books();
    const order = await w.mail("open", {
      text: "Workshop admission $30.00\nOrder total $40.00",
      openTotal: true,
      order: {
        lines: [
          { title: "Workshop admission", amount: 30, lineKind: "principal" },
        ],
      },
    });
    expect(await order.send()).toMatchObject({ purchaseId: target.shortcode });
    const linked = await w.books();
    expect(linked.purchases).toMatchObject([{ orderId: ORDER }]);
    expect(linked.expenses).toEqual(before.expenses);
    await w.undo(target);
    expect(await w.books()).toEqual(before);
    await expect((await w.mail("later")).send()).rejects.toMatchObject(asks);
    expect(await w.books()).toEqual(before);
  });

  const refusals: [
    string,
    (w: World) => Promise<unknown>,
    Parameters<World["mail"]>[1]?,
  ][] = [
    [
      "two equal charges",
      async (w) => {
        await w.charge();
        await w.charge({}, 40, "2026-09-14");
      },
    ],
    [
      "two equal charges without an owner",
      async (w) => {
        await w.charge(OWNERLESS);
        await w.charge(OWNERLESS);
        await w.cardOf("household", "another", "this");
      },
    ],
    ...(["household", "another"] as const).map(
      (owner): (typeof refusals)[number] => [
        `a charge without an owner on the ${owner}'s card that only another member uses`,
        async (w) => {
          await w.charge(OWNERLESS);
          await w.cardOf(owner, "another");
        },
      ],
    ),
    ...(["guest", "third", "unmatched"] as const).map(
      (user): (typeof refusals)[number] => [
        `a charge without an owner on another's card with a ${user} user`,
        async (w) => {
          await w.charge(OWNERLESS);
          await w.cardOf("another", "another", user);
        },
      ],
    ),
    [
      "a charge without an owner on another's card this member could use before",
      async (w) => {
        await w.charge(OWNERLESS);
        await w.cardOf("another", "another", "this", "2026-09-19");
      },
    ],
    [
      "another member's charge",
      async (w) => {
        const other = await insertWithShortcode(ctx.db, "ledgerParty", {
          name: "Synthetic other member",
          kind: "member",
        });
        await w.charge({ purchaserOverrideId: other.id });
      },
    ],
    [
      "a charge with another order number",
      (w) => w.charge({ orderId: "SYNTHETIC-OTHER" }),
    ],
    [
      "a charge outside the tight window",
      (w) => w.charge({}, 40, "2026-09-14"),
    ],
    [
      "a charge four days before the printed day",
      (w) => w.charge({}, 40, "2026-09-16"),
      { order: { orderedAt: DAY } },
    ],
    [
      "a charge twelve days before the order",
      (w) => w.charge({}, 40, "2026-09-08"),
    ],
    [
      "a charge ten days after the order",
      (w) => w.charge({}, 40, "2026-09-30"),
    ],
    [
      "a charge whose purchase a member edited",
      async (w) => {
        const { id } = await w.charge();
        await logAuditEntry(ctx.db, ctx.actor, {
          entityKind: "purchase",
          entityId: id,
          action: "update",
          changes: { notes: { from: null, to: "Synthetic note" } },
        });
      },
    ],
    [
      "a charge whose line a member edited",
      async (w) => {
        const { id } = await w.charge();
        const [line] = await getDb(ctx.db)
          .select({ id: expense.id })
          .from(expense)
          .where(eq(expense.purchaseId, id));
        await logAuditEntry(ctx.db, ctx.actor, {
          entityKind: "expense",
          entityId: line!.id,
          action: "update",
          changes: { name: { from: "a", to: "b" } },
        });
      },
    ],
    [
      "a charge that is still pending",
      async (w) => {
        await w.charge();
        await getDb(ctx.db)
          .update(financialTransaction)
          .set({ status: "pending" });
      },
    ],
    [
      "a charge that paid for more than this purchase",
      async (w) => {
        await w.charge();
        await getDb(ctx.db).update(financialTransaction).set({ amount: 9000n });
      },
    ],
    [
      "a mail that says the order was refunded",
      (w) => w.charge(),
      { order: { sourceEvent: "refunded" } },
    ],
    [
      "a mail that labels a second total",
      (w) => w.charge(),
      { text: "Order total $40.00\nTotal paid $25.00" },
    ],
    [
      "a sender that is not proven for the shop",
      (w) => w.charge(),
      { sender: "orders@relay.example" },
    ],
    ...[
      "Estimated order total $40.00",
      "Order total $40.00 (estimated)",
      "Order total CAD $40.00",
      "Order total 40.00 CHF",
      "Order total -$40.00",
      "Order total ($40.00)",
      "Order total\n-$40.00",
      "Order total $40.00\nFinal total: $60.00",
      "Order total $40.00\nTotal due: $60.00",
      "Order total $40.00\nTotal due: $25.00",
      "Order total $40.00\nBalance due\n$25.00",
      "Order total $40.00\nBalance due\nUSD 25.00",
      "Order total $40.00\nNew sum: $60.00",
      "Order total $40.00\nTotal due: USD 90",
      "Order total $40.00\nTotal charged: USD 90",
      "Order total $40.00\nTotal charged\nUSD 90",
      "Order total $40.00\nTotal charged: ninety dollars",
      "Order total $40.00\nTotal charged: $40.00, then USD 90",
      "Order total $40.00\nYou paid 90 today",
      "Order total $40.00\nHandling USD 90",
      "Order total $40.00\nRevised amount $25.00",
      "Order total $40.00\nNew amount $25.00",
      "Order total $40.00\nFinal charge 25",
      "Order total $40.00\nGift card applied: $15.00\nCard payment amount:\n$25.00",
      "Order total $40.00\nPayment\nVisa ending in 4242\n$25.00",
    ].map((text): (typeof refusals)[number] => [
      `a mail that prints ${JSON.stringify(text)}`,
      (w) => w.charge(),
      { text },
    ]),
    ...["Revised order total $25.00", "You paid USD 90"].map(
      (subject): (typeof refusals)[number] => [
        `a mail with the subject ${JSON.stringify(subject)}`,
        (w) => w.charge(),
        { subject },
      ],
    ),
    [
      "a total the mail does not print",
      (w) => w.charge(),
      { text: "Workshop admission $30.00\nWorkshop kit $10.00" },
    ],
    [
      "a mail that also brings a parcel",
      (w) => w.charge(),
      {
        order: {
          shipments: [
            {
              shipmentId: null,
              sourceShipmentKey: "synthetic-parcel",
              distinctPackageEvidence: "Synthetic parcel 1",
              carrierId: null,
              carrierName: null,
              trackingNumber: null,
              extraTrackingNumbers: [],
              purpose: "incoming",
              observations: [
                {
                  sourceEventKey: null,
                  kind: "label_created",
                  time: { kind: "date", value: DAY },
                  timeBasis: "stated_event",
                  rawStatus: "Synthetic label created",
                  location: null,
                  carrierId: null,
                  carrierName: null,
                  trackingNumber: null,
                },
              ],
            },
          ],
        },
      },
    ],
    [
      "a household that stopped automatic writes",
      async (w) => {
        await w.charge();
        await setRepairWritesSwitch(ctx.db, { enabled: false }, w.party.id);
      },
    ],
  ];
  it.each(refusals)("still asks about %s", async (_, seed, input) => {
    const w = await world();
    await seed(w);
    const before = await w.books();
    await expect(
      (await w.mail("order", input)).prepare(),
    ).rejects.toMatchObject(asks);
    expect(await w.books()).toEqual(before);
  });

  it("never fills a charge a member refused for this mail", async () => {
    const w = await world();
    const target = await w.charge();
    const before = await w.books();
    const order = await w.mail("order");
    await decide(order, target, "dismissed", "member");
    await expect(order.send()).rejects.toMatchObject(asks);
    expect(await w.books()).toEqual(before);
  });

  it("asks when an equal charge arrives between prepare and commit", async () => {
    const w = await world();
    await w.charge();
    const order = await w.mail("order");
    await order.prepare();
    await w.charge();
    const before = await w.books();
    await expect(order.commit()).rejects.toMatchObject(asks);
    expect(await w.books()).toEqual(before);
  });

  it("asks about a charge near the order's day that is long before its mail", async () => {
    const w = await world();
    // Near the order's day, but long before the mail came.
    await w.charge({}, 40, "2026-08-22");
    const before = await w.books();
    const order = await w.mail("order", {
      order: { orderedAt: "2026-09-01" },
    });
    await expect(order.prepare()).rejects.toMatchObject(asks);
    expect(await w.books()).toEqual(before);
  });

  it("fills a charge once when two orders commit at the same time", async () => {
    const w = await world();
    const target = await w.charge();
    const orders = [
      await w.mail("first"),
      await w.mail("second", { order: { orderId: null } }),
    ];
    for (const order of orders) await order.prepare();
    const results = await Promise.allSettled(
      orders.map((order) => order.commit()),
    );
    expect(results.map(({ status }) => status).toSorted()).toEqual([
      "fulfilled",
      "rejected",
    ]);
    const filled = await w.books();
    expect(filled.purchases.map(({ id }) => id)).toEqual([target.id]);
    expect(filled.expenses).toHaveLength(2);
    expect(
      await readUndoableWrites(ctx.db, w.party.id, target.shortcode),
    ).toHaveLength(1);
  });

  it("fills a charge once when two mails of its order were prepared together", async () => {
    const w = await world();
    const target = await w.charge();
    const [first, second] = [await w.mail("first"), await w.mail("second")];
    await first.prepare();
    await second.prepare();
    await first.commit();
    const filled = await w.books();
    await second.commit().catch(() => undefined);
    expect(await w.books()).toEqual(filled);
    expect(filled.purchases.map(({ id }) => id)).toEqual([target.id]);
  });

  describe("a member is asked", () => {
    it("about a charge that paid a part, and only links it", async () => {
      const w = await world();
      const target = await w.charge({}, 15);
      const before = await w.books();
      const order = await w.mail("order", { text: IN_PARTS });
      await expect(order.send()).rejects.toMatchObject(asks);
      await order.leaveOpen();
      expect(await states(order)).toEqual({
        outcome: "needs_member",
        links: [[target.shortcode, "suggested"]],
      });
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

    it("about a charge that paid a part, and books the order apart once distinct", async () => {
      const w = await world();
      const target = await w.charge({}, 15);
      const before = await w.books();
      const order = await w.mail("order", { text: IN_PARTS });
      await order.leaveOpen();
      await answer(order, target, "distinct");
      expect(
        await order.prepare("-2").then(() => order.commit("-2")),
      ).toMatchObject({ outcome: "created" });
      const { purchases } = await w.books();
      expect(purchases).toHaveLength(2);
      expect(purchases).toEqual(expect.arrayContaining(before.purchases));
    });

    it.each([
      ["a part", 15],
      ["the whole", 40],
    ])(
      "about %s booked days before the mail, and only links it",
      async (_, amount) => {
        const w = await world();
        const target = await w.charge({}, amount, "2026-09-12");
        const before = await w.books();
        const order = await w.mail("order", { text: IN_PARTS });
        await expect(order.send()).rejects.toMatchObject(asks);
        await order.leaveOpen();
        expect(await states(order)).toEqual({
          outcome: "needs_member",
          links: [[target.shortcode, "suggested"]],
        });
        await answer(order, target, "linked");
        await expect(
          order.prepare("-2").then(() => order.commit("-2")),
        ).rejects.toMatchObject(asks);
        await order.leaveOpen();
        expect((await states(order)).outcome).toBe("linked");
        expect(await w.books()).toEqual(before);
      },
    );

    it("nothing about a part that another member paid, and the mail waits", async () => {
      const w = await world();
      await w.charge(OWNERLESS, 15);
      await w.cardOf("another", "another");
      const order = await w.mail("order", { text: IN_PARTS });
      await expect(order.send()).rejects.toMatchObject(asks);
      await order.leaveOpen("missing_evidence");
      expect(await states(order)).toEqual({ outcome: "waiting", links: [] });
    });
  });
});
