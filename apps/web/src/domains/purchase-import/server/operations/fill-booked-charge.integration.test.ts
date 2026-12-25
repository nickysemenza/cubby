/**
 * Failures: a mail books its order a second time beside the charge that paid
 * it; it fills a charge when another could be meant, or when a member changed
 * it; the fill moves money or a date; its undo does not restore the charge
 * exactly, or a later mail of the same order undoes the undo.
 */
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { eq, inArray } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { updateExpense } from "~/domains/expense/server/repo/crud";
import { upsertNeedsYouQuestion } from "~/domains/needs-you/server/repo/needs-you";
import { settleOrderEvidence } from "~/domains/purchase-money/server/repo/settle-order-evidence";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { entityIdentity } from "~/server/db/entity-identity-schema";
import { getDb } from "~/server/db/helpers/core";
import {
  expense,
  financialTransaction,
  needsYouQuestion,
  purchase,
  sourceOrderObservation,
  spendingCategory,
  vendorAccount,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";

import {
  bookedChargeWorldFixture,
  ORDER,
  asks,
  OWNERLESS,
  type World,
  DAY,
} from "./fill-booked-charge.fixtures";

const stale = { reason: "PURCHASE_IMPORT_PREPARATION_STALE" };

describe("an order mail whose charge is already booked", () => {
  const ctx = withTestDb();
  const { world, identities, states, answer } = bookedChargeWorldFixture(ctx);

  it("fills the one charge it fits and changes no money or date", async () => {
    const w = await world();
    const target = await w.charge();
    const before = await w.books();
    const order = await w.mail("order");

    expect(await order.send()).toMatchObject({
      outcome: "updated",
      purchaseId: target.shortcode,
    });
    const filled = await w.books();
    expect(filled.purchases).toEqual([
      {
        ...before.purchases[0],
        orderId: ORDER,
        statedTotal: 4000n,
        vendorAccountId: expect.any(String),
      },
    ]);
    expect(filled.expenses.map(({ name, cost }) => [name, cost])).toEqual(
      expect.arrayContaining([
        ["Workshop admission", 3000n],
        ["Workshop kit", 1000n],
      ]),
    );
    expect(filled.expenses).toHaveLength(2);
    expect(filled.allocations).toEqual(before.allocations);
    expect(filled.charges).toEqual(before.charges);

    // The same order's next mail finds the order by its number.
    expect(await (await w.mail("again")).send()).toMatchObject({
      purchaseId: target.shortcode,
    });
    expect(await w.books()).toEqual(filled);
  });

  it("restores the charge exactly, and no later mail fills it again", async () => {
    const w = await world();
    const target = await w.charge();
    const before = await w.books();
    await (await w.mail("order")).send();
    await w.undo(target);
    expect(await w.books()).toEqual(before);

    await expect((await w.mail("later")).send()).rejects.toMatchObject(asks);
    expect(await w.books()).toEqual(before);
  });

  it("fills a charge without an owner on a shared card, and restores it", async () => {
    const w = await world();
    const target = await w.charge(OWNERLESS);
    await w.cardOf("household", "another", "this");
    const before = await w.books();
    expect(await (await w.mail("order")).send()).toMatchObject({
      outcome: "updated",
      purchaseId: target.shortcode,
    });
    const [filled] = (await w.books()).purchases;
    expect(filled).toMatchObject({ orderId: ORDER, purchaserOverrideId: null });
    const [account] = await getDb(ctx.db)
      .select({ id: vendorAccount.id, member: vendorAccount.ledgerPartyId })
      .from(vendorAccount);
    expect(account).toEqual({
      id: filled!.vendorAccountId,
      member: w.party.id,
    });
    await w.undo(target);
    expect(await w.books()).toEqual(before);
  });

  it.each<[string, Parameters<World["cardOf"]>]>([
    ["another's card this member may use", ["another", "another", "this"]],
    [
      "another's card this member might use until that day",
      ["another", "another", "this", DAY],
    ],
    ["this member's own card", ["this", "this"]],
    ["the household's card", ["household", "household"]],
    ["a household card without a holder", ["household", null]],
  ])("fills a charge without an owner on %s", async (_, card) => {
    const w = await world();
    const target = await w.charge(OWNERLESS);
    await w.cardOf(...card);
    expect(await (await w.mail("order")).send()).toMatchObject({
      outcome: "updated",
      purchaseId: target.shortcode,
    });
  });

  it.each(["before", "after"])(
    "gives a charge without an owner to one member, when the other prepares %s",
    async (when) => {
      const w = await world();
      const target = await w.charge(OWNERLESS);
      const { another } = await w.cardOf("household", "another", "this");
      const mine = await w.mail("mine");
      const theirs = await w.mail("theirs", {
        by: another,
        order: { orderId: "SYNTHETIC-7002" },
        text: "Order total $40.00",
      });
      if (when === "before") await theirs.prepare();
      expect(await mine.send()).toMatchObject({
        purchaseId: target.shortcode,
      });
      const filled = await w.books();
      await expect(
        when === "before" ? theirs.commit() : theirs.send(),
      ).rejects.toMatchObject(asks);
      expect(await w.books()).toEqual(filled);
    },
  );

  it("takes back all the mail said, and reopens what the fill closed", async () => {
    const w = await world();
    const target = await w.charge();
    const ask = (
      dedupeKey: string,
      kind: "world_anomaly" | "duplicate_or_conflict",
    ) =>
      upsertNeedsYouQuestion(ctx.db, {
        dedupeKey,
        kind,
        urgency: "alert",
        clusterKey: dedupeKey,
        prompt: "Synthetic question?",
        primaryEntity: "purchase",
        primaryEntityId: target.id,
        primaryShortcode: target.shortcode,
        memberPartyId: w.party.id,
        actions: [],
      });
    await ask("synthetic:open", "world_anomaly");
    await ask("synthetic:answered", "duplicate_or_conflict");
    await getDb(ctx.db)
      .update(needsYouQuestion)
      .set({ status: "dismissed" })
      .where(eq(needsYouQuestion.dedupeKey, "synthetic:answered"));
    const before = await w.books();
    const order = await w.mail("order");
    await order.send();
    expect(await w.mails()).toEqual({
      emails: [{ status: "completed", outcome: "imported", link: "linked" }],
      orders: [{ orderId: ORDER }],
    });

    await w.undo(target);
    const undone = {
      emails: [
        { status: "unsettled", outcome: "needs_member", link: "suggested" },
      ],
      orders: [],
    };
    expect(await w.books()).toEqual(before);
    expect(await w.mails()).toEqual(undone);

    // Nothing that looks again by itself fills it: not its kept evidence, and
    // not the same mail in a new Run.
    const evidence = await getDb(ctx.db).select().from(sourceOrderObservation);
    expect(await settleOrderEvidence(ctx.db, evidence)).toMatchObject([
      { status: "waiting" },
    ]);
    await expect(order.again()).rejects.toMatchObject({
      reason: "MAIL_MEMBER_DECISION_REQUIRED",
    });
    expect(await w.books()).toEqual(before);
  });

  it("fills by an order without a number once, and asks after its undo", async () => {
    const w = await world();
    const target = await w.charge();
    const before = await w.books();
    const unnumbered = { order: { orderId: null } };
    expect(await (await w.mail("order", unnumbered)).send()).toMatchObject({
      outcome: "updated",
      purchaseId: target.shortcode,
    });
    const filled = await w.books();
    expect(filled.purchases).toMatchObject([{ id: target.id, orderId: null }]);
    await expect(
      (await w.mail("second", unnumbered)).send(),
    ).rejects.toMatchObject(asks);
    expect(await w.books()).toEqual(filled);
    await w.undo(target);
    await expect(
      (await w.mail("third", unnumbered)).send(),
    ).rejects.toMatchObject(asks);
    expect(await w.books()).toEqual(before);
  });

  it("fills a charge whose defaults a member set, and keeps them", async () => {
    const w = await world();
    const project = await insertWithShortcode(ctx.db, "project", {
      name: "Synthetic project",
    });
    const kept = {
      purchaserOverrideId: w.party.id,
      defaultProjectId: project.id,
      defaultTrade: "plumbing" as const,
    };
    const target = await w.charge(kept);
    await logAuditEntry(ctx.db, ctx.actor, {
      entityKind: "purchase",
      entityId: target.id,
      action: "update",
      changes: {
        purchaserOverrideId: { from: null, to: w.party.id },
        defaultProjectId: { from: null, to: project.id },
        defaultTrade: { from: "other", to: "plumbing" },
      },
    });
    const before = await w.books();
    await (await w.mail("order")).send();
    expect((await w.books()).purchases).toMatchObject([
      { id: target.id, orderId: ORDER, ...kept },
    ]);
    await w.undo(target);
    expect(await w.books()).toEqual(before);
  });

  /** A booked charge, and a member's edit of its one line. */
  async function editedCharge() {
    const w = await world();
    const target = await w.charge();
    const [line] = (await w.books()).expenses;
    const category = await insertWithShortcode(ctx.db, "spendingCategory", {
      name: "Synthetic hobbies",
    });
    const project = await insertWithShortcode(ctx.db, "project", {
      name: "Synthetic project",
    });
    const choices = {
      spendingCategoryId: parseShortcodeFor(
        "spendingCategory",
        category.shortcode,
      ),
      projectId: parseShortcodeFor("project", project.shortcode),
    };
    const change = (data: Parameters<typeof updateExpense>[2]) =>
      updateExpense(
        ctx.db,
        parseShortcodeFor("expense", line!.shortcode),
        data,
        ctx.actor,
      );
    return { w, target, category, project, choices, change };
  }

  it.each([
    ["category", ["spendingCategoryId"]],
    ["project", ["projectId"]],
    ["category and project", ["spendingCategoryId", "projectId"]],
  ] as const)(
    "gives every item the %s a member chose for the charge",
    async (_what, fields) => {
      const { w, target, category, project, choices, change } =
        await editedCharge();
      await change(
        Object.fromEntries(fields.map((field) => [field, choices[field]])),
      );
      const before = await w.books();
      const order = await w.mail("order", {
        order: {
          lines: [
            { title: "Workshop admission", amount: 25, lineKind: "principal" },
            { title: "Workshop kit", amount: 10, lineKind: "principal" },
            { title: "Tax", amount: 5, lineKind: "tax" },
          ],
        },
        text: "Workshop admission $25.00\nWorkshop kit $10.00\nTax $5.00\nOrder total $40.00",
      });
      expect(await order.send()).toMatchObject({
        outcome: "updated",
        purchaseId: target.shortcode,
      });
      const chosen = {
        spendingCategoryId: category.id,
        projectId: project.id,
      };
      const none = { spendingCategoryId: null, projectId: null };
      const kept = Object.fromEntries(
        fields.map((field) => [field, chosen[field]]),
      );
      const filled = await w.books();
      expect(
        filled.expenses
          .map(({ name, spendingCategoryId, projectId }) => ({
            name,
            spendingCategoryId,
            projectId,
          }))
          .toSorted((one, other) => one.name.localeCompare(other.name)),
      ).toEqual([
        { name: "Tax", ...none },
        { name: "Workshop admission", ...none, ...kept },
        { name: "Workshop kit", ...none, ...kept },
      ]);
      const decided = await getDb(ctx.db)
        .select({ slot: decision.slot, by: decision.actorKind })
        .from(decision)
        .where(
          inArray(
            decision.subject,
            filled.expenses.map(({ id }) => `expense:${id}`),
          ),
        );
      expect(decided.toSorted((a, b) => a.slot.localeCompare(b.slot))).toEqual(
        expect.arrayContaining(fields.map((slot) => ({ slot, by: "member" }))),
      );
      await w.undo(target);
      expect(await w.books()).toEqual(before);
      // The restored line still has the choice, and still says who made it.
      await expect((await w.mail("later")).send()).rejects.toMatchObject(asks);
      expect(await w.books()).toEqual(before);
    },
  );

  describe("by a subscription receipt that never says total", () => {
    const receipt = {
      order: {
        orderedAt: "2026-09-19",
        lines: [
          {
            title: "Garden club",
            amount: 40,
            lineKind: "principal" as const,
          },
        ],
        payments: [{ amount: 40, tender: "card" as const }],
      },
      text: "Garden club (Monthly)\n$40.00\nSubtotal\n$40.00\nSample Card\n$40.00\nYou will be billed each plan period until you cancel.",
    };

    it("fills the charge booked a day later, and restores it", async () => {
      const { w, target, category, choices, change } = await editedCharge();
      await change({ spendingCategoryId: choices.spendingCategoryId });
      const before = await w.books();
      expect(await (await w.mail("receipt", receipt)).send()).toMatchObject({
        outcome: "updated",
        purchaseId: target.shortcode,
      });
      const filled = await w.books();
      expect(filled.purchases).toMatchObject([
        { id: target.id, orderId: ORDER, date: DAY },
      ]);
      expect(filled.expenses).toMatchObject([
        { name: "Garden club", cost: 4000n, spendingCategoryId: category.id },
      ]);
      expect(filled.allocations).toEqual(before.allocations);
      await w.undo(target);
      expect(await w.books()).toEqual(before);
      await expect(
        (await w.mail("later", receipt)).send(),
      ).rejects.toMatchObject(asks);
    });

    it("asks when two charges fit, or a member changed the line", async () => {
      const { w, change } = await editedCharge();
      const other = await w.charge();
      await expect((await w.mail("two", receipt)).send()).rejects.toMatchObject(
        asks,
      );
      await getDb(ctx.db)
        .update(purchase)
        .set({ date: "2026-08-01" })
        .where(eq(purchase.id, other.id));
      await change({ name: "Synthetic gift" });
      const before = await w.books();
      await expect(
        (await w.mail("changed", receipt)).send(),
      ).rejects.toMatchObject(asks);
      expect(await w.books()).toEqual(before);
    });
  });

  it.each<
    [string, (edited: Awaited<ReturnType<typeof editedCharge>>) => unknown]
  >([
    ["renamed too", ({ change }) => change({ name: "Synthetic gift" })],
    [
      "shared with someone",
      ({ change, w }) =>
        change({
          beneficiaries: [
            {
              partyId: parseShortcodeFor("ledgerParty", w.party.shortcode),
              weight: 1,
            },
          ],
        }),
    ],
    [
      "gave a category that became a group since",
      ({ category }) =>
        getDb(ctx.db)
          .update(spendingCategory)
          .set({ groupOnly: true })
          .where(eq(spendingCategory.id, category.id)),
    ],
    [
      "gave a category that was deleted since",
      async ({ category }) => {
        const deletedAt = new Date();
        await getDb(ctx.db)
          .update(spendingCategory)
          .set({ deletedAt })
          .where(eq(spendingCategory.id, category.id));
        await getDb(ctx.db)
          .update(entityIdentity)
          .set({ deletedAt })
          .where(eq(entityIdentity.id, category.id));
      },
    ],
  ])("asks about a charge whose line a member %s", async (_what, act) => {
    const edited = await editedCharge();
    await edited.change({
      spendingCategoryId: edited.choices.spendingCategoryId,
    });
    await act(edited);
    const before = await edited.w.books();
    await expect((await edited.w.mail("order")).send()).rejects.toMatchObject(
      asks,
    );
    expect(await edited.w.books()).toEqual(before);
  });

  it.each(["fee", "shipping"] as const)(
    "asks when only a %s line is left to take the category a member chose",
    async (lineKind) => {
      const { w, choices, change } = await editedCharge();
      await change({ spendingCategoryId: choices.spendingCategoryId });
      const before = await w.books();
      const order = await w.mail("order", {
        order: { lines: [{ title: "Handling", amount: 40, lineKind }] },
        text: "Handling $40.00\nOrder total $40.00",
      });
      await expect(order.send()).rejects.toMatchObject({
        ...asks,
        message: expect.stringContaining("does not fit its items"),
      });
      expect(await w.books()).toEqual(before);
    },
  );

  it("asks about a charge with a project no member chose", async () => {
    const { w, project } = await editedCharge();
    await getDb(ctx.db).update(expense).set({ projectId: project.id });
    const before = await w.books();
    await expect((await w.mail("order")).send()).rejects.toMatchObject(asks);
    expect(await w.books()).toEqual(before);
  });

  it.each([
    ["a shipping notice", { order: { sourceEvent: "shipped" as const } }],
    ["a mail of another kind", { order: { sourceEvent: "other" as const } }],
    ["a mail that comes weeks later", { receivedAt: new Date("2026-10-25") }],
  ])("fills from %s that prints the whole order", async (_, input) => {
    const w = await world();
    const target = await w.charge();
    const before = await w.books();
    expect(await (await w.mail("order", input)).send()).toMatchObject({
      outcome: "updated",
      purchaseId: target.shortcode,
    });
    expect((await w.books()).expenses).toHaveLength(2);
    await w.undo(target);
    expect(await w.books()).toEqual(before);
  });

  it("fills the charge its target names, and restores it", async () => {
    const w = await world();
    const target = await w.charge();
    const before = await w.books();
    const order = await w.mail("order", { target });
    expect(await order.send()).toMatchObject({
      outcome: "updated",
      purchaseId: target.shortcode,
    });
    const filled = await w.books();
    expect(filled.purchases).toMatchObject([
      { id: target.id, orderId: ORDER, statedTotal: 4000n },
    ]);
    expect(filled.expenses).toHaveLength(2);
    expect(filled.charges).toEqual(before.charges);
    await w.undo(target);
    expect(await w.books()).toEqual(before);
  });

  it("fills the one of two equal charges that a member names", async () => {
    const w = await world();
    const [first, second] = [await w.charge(), await w.charge()];
    const before = await w.books();
    const order = await w.mail("order", { target: second, member: true });
    expect(await order.send()).toMatchObject({
      outcome: "updated",
      purchaseId: second.shortcode,
    });
    const filled = await w.books();
    const of = (books: typeof before, id: string) =>
      books.purchases.find((row) => row.id === id);
    expect(of(filled, second.id)).toMatchObject({ orderId: ORDER });
    expect(of(filled, first.id)).toEqual(of(before, first.id));
    expect(await identities()).toBe(0);
    await w.undo(second);
    expect(await w.books()).toEqual(before);
  });

  it.each<[string, (w: World) => Promise<unknown>, string?]>([
    ["its total is estimated", async () => {}, "Estimated order total $40.00"],
    ["another charge fits as well", (w) => w.charge()],
    [
      "a member edited it",
      async () => {
        const [line] = await getDb(ctx.db).select().from(expense);
        await logAuditEntry(ctx.db, ctx.actor, {
          entityKind: "expense",
          entityId: line!.id,
          action: "update",
          changes: { name: { from: "Before", to: line!.name } },
        });
      },
    ],
  ])(
    "asks about the charge its target names when %s",
    async (_, given, text) => {
      const w = await world();
      const target = await w.charge();
      await given(w);
      const before = await w.books();
      const order = await w.mail("order", { target, text });
      await expect(order.send()).rejects.toMatchObject({
        reason: "ORDER_IDENTITY_CANDIDATE",
        message: expect.stringMatching(/does not prove enough to fill it/u),
      });
      expect(await w.books()).toEqual(before);
      expect(await getDb(ctx.db).select().from(sourceOrderObservation)).toEqual(
        [],
      );
    },
  );

  const split = (first: number, second: number) => ({
    lines: [
      {
        title: "Workshop admission",
        amount: first,
        lineKind: "principal" as const,
      },
      {
        title: "Workshop kit",
        amount: second,
        lineKind: "principal" as const,
      },
    ],
  });
  const refusal = async (
    w: World,
    order: Awaited<ReturnType<World["mail"]>>,
  ) => {
    const before = [await w.books(), await w.mails()];
    const refused = await order.send().then(
      () => null,
      (error: unknown) => error,
    );
    expect([await w.books(), await w.mails()]).toEqual(before);
    return refused;
  };

  it.each([
    ["a shipping notice", "shipped" as const, DAY, false],
    ["a shipping notice days later", "shipped" as const, "2026-09-27", false],
    ["a confirmation", "confirmation" as const, DAY, false],
    ["a Run's target", "confirmation" as const, DAY, true],
  ])(
    "never fills a second charge from %s without a number that splits the total another way",
    async (_, sourceEvent, day, named) => {
      const w = await world();
      await w.charge();
      await (await w.mail("order")).send();
      const second = await w.charge({}, 40, day);
      expect(
        await refusal(
          w,
          await w.mail("late", {
            target: named ? second : undefined,
            receivedAt: new Date(`${day}T18:00:00Z`),
            order: {
              orderId: null,
              orderedAt: `${day}T18:00:00Z`,
              sourceEvent,
              ...split(29, 11),
            },
            text: "Workshop admission $29.00\nWorkshop kit $11.00\nOrder total $40.00",
          }),
        ),
      ).toMatchObject(asks);
    },
  );

  it("fills the second of two orders that print different numbers", async () => {
    const w = await world();
    await w.charge();
    await (await w.mail("order")).send();
    const second = await w.charge();
    const next = await w.mail("next", {
      order: { orderId: "SYNTHETIC-7002", ...split(29, 11) },
      text: "Order SYNTHETIC-7002\nWorkshop admission $29.00\nWorkshop kit $11.00\nOrder total $40.00",
    });
    expect(await next.send()).toMatchObject({ purchaseId: second.shortcode });
  });

  it.each([
    ["another purchase", false],
    ["the target", true],
  ])("reads %s of the same total with an unpriced line", async (_, own) => {
    const w = await world();
    const target = await w.charge();
    const holder = own ? target : await w.charge();
    await getDb(ctx.db)
      .update(purchase)
      .set({ statedTotal: 4000n })
      .where(eq(purchase.id, holder.id));
    await insertWithShortcode(ctx.db, "expense", {
      purchaseId: holder.id,
      name: "Synthetic unpriced item",
      cost: null,
      date: DAY,
      lineKind: "principal",
      costType: "materials",
      trade: "other",
    });
    // Naming the Purchase that holds it still goes to review, as before.
    const named = await w.mail("named", { target });
    const reason = await (own ? named.prepare() : named.send()).then(
      () => null,
      (error: { reason?: string }) => error.reason,
    );
    expect(reason).toBe(own ? null : asks.reason);
    expect(await refusal(w, await w.mail("order"))).toMatchObject(asks);
  });

  it("asks when a member commits the charge a Run chose and another arrived", async () => {
    const w = await world();
    const target = await w.charge();
    const order = await w.mail("order", { target, member: "commits" });
    await order.prepare();
    await w.charge();
    const before = await w.books();
    await expect(order.commit()).rejects.toMatchObject(stale);
    expect(await w.books()).toEqual(before);
    await order.prepare(":again");
    await expect(order.commit(":again")).rejects.toMatchObject(asks);
  });

  it("links an order whose purchase changed since, once prepared again", async () => {
    const w = await world();
    const first = await (await w.mail("order")).send();
    const copy = await w.mail("copy");
    await copy.prepare();
    await getDb(ctx.db)
      .update(purchase)
      .set({ notes: "Synthetic note", updatedAt: new Date() });
    const before = await w.books();
    await expect(copy.commit()).rejects.toMatchObject(stale);
    expect(await w.books()).toEqual(before);
    await copy.prepare(":again");
    expect(await copy.commit(":again")).toMatchObject({
      purchaseId: first?.purchaseId,
    });
  });

  it.each<[string, (w: World) => Promise<unknown>, string?]>([
    ["another charge fits as well", (w) => w.charge()],
    ["its sender is not proven", async () => {}, "orders@elsewhere.example"],
    [
      "it has no owner and only another member uses its card",
      async (w) => {
        await getDb(ctx.db).update(purchase).set(OWNERLESS);
        await w.cardOf("household", "another");
      },
    ],
    [
      "its payment is pending",
      () =>
        getDb(ctx.db).update(financialTransaction).set({ status: "pending" }),
    ],
  ])(
    "gives a charge no number from a target that leaves its total open when %s",
    async (_, given, sender) => {
      const w = await world();
      const target = await w.charge();
      await given(w);
      expect(
        await refusal(
          w,
          await w.mail("open", {
            target,
            sender,
            openTotal: true,
            order: { lines: split(30, 10).lines.slice(0, 1) },
            text: "Workshop admission $30.00\nOrder total $40.00",
          }),
        ),
      ).toMatchObject(asks);
    },
  );

  it.each<[string, (w: World) => Promise<unknown>]>([
    [
      "an order whose items leave the total open",
      async (w) => {
        await w.charge();
        const open = await w.mail("open", {
          openTotal: true,
          order: { lines: split(30, 10).lines.slice(0, 1) },
          text: "Workshop admission $30.00\nOrder total $40.00",
        });
        await open.send();
      },
    ],
    [
      "an order without items",
      (w) =>
        insertWithShortcode(ctx.db, "purchase", {
          vendorId: w.vendor.id,
          orderId: ORDER,
          date: DAY,
          purchaserOverrideId: w.party.id,
        }),
    ],
    ["an order Cubby does not have", async () => {}],
  ])(
    "never books what %s bought from its refund or cancellation",
    async (_, given) => {
      const w = await world();
      await given(w);
      const { expenses } = await w.books();
      for (const sourceEvent of ["cancelled", "refunded"] as const) {
        const notice = await w.mail(sourceEvent, { order: { sourceEvent } });
        await notice.send().catch((error: { reason?: string }) => {
          if (error.reason !== asks.reason) throw error;
        });
        expect((await w.books()).expenses).toEqual(expenses);
      }
    },
  );

  describe("a member is asked", () => {
    /** A charge that no order fills: an agent chose its project and total. */
    const agentEdited = async () => {
      const { w, target, project } = await editedCharge();
      await getDb(ctx.db).update(expense).set({ projectId: project.id });
      await getDb(ctx.db)
        .insert(decision)
        .values({
          channel: "assignment",
          kind: "set",
          subject: `purchase:${target.id}`,
          slot: "statedTotal",
          field: "statedTotal",
          value: 4000,
          actorKind: "agent",
          actorId: "synthetic-agent",
        });
      return { w, target, before: await w.books() };
    };

    it("about a charge an agent edited, and their link changes nothing on it", async () => {
      const { w, target, before } = await agentEdited();
      const order = await w.mail("order");
      await order.leaveOpen();
      expect(await states(order)).toEqual({
        outcome: "needs_member",
        links: [[target.shortcode, "suggested"]],
      });
      await answer(order, target, "linked");
      expect(await w.books()).toEqual(before);
      await expect(
        order.prepare("-2").then(() => order.commit("-2")),
      ).rejects.toMatchObject(asks);
      await order.leaveOpen();
      expect((await states(order)).outcome).toBe("linked");
      await order.readmit();
      await expect(
        order.prepare("-3").then(() => order.commit("-3")),
      ).rejects.toMatchObject(asks);
      await expect((await w.mail("later")).send()).rejects.toMatchObject(asks);
      expect(await w.books()).toEqual(before);
    });

    it("about a charge an agent edited, and distinct books the mail apart", async () => {
      const { w, target, before } = await agentEdited();
      const order = await w.mail("order");
      await order.leaveOpen();
      await answer(order, target, "distinct");
      expect(
        await order.prepare("-2").then(() => order.commit("-2")),
      ).toMatchObject({ outcome: "created" });
      const { purchases, expenses, allocations } = await w.books();
      expect(purchases).toEqual(expect.arrayContaining(before.purchases));
      expect(expenses).toEqual(expect.arrayContaining(before.expenses));
      expect(allocations).toEqual(before.allocations);
    });

    it("about one of two equal charges, and not about the other once linked", async () => {
      const { w, target } = await agentEdited();
      await w.charge();
      const order = await w.mail("order");
      await order.leaveOpen();
      await answer(order, target, "linked");
      await order.leaveOpen();
      expect((await states(order)).outcome).toBe("linked");
    });
  });
});
