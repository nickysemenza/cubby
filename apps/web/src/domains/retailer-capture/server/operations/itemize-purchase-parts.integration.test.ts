import {
  parseShortcodeFor,
  type FinancialTransactionId,
  type PurchaseId,
} from "@cubby/schemas/identifiers";
import { holdForReview } from "@cubby/schemas/purchase-import";
import type { ItemizePurchaseRequest } from "@cubby/schemas/purchase-itemization";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { updateExpense } from "~/domains/expense/server/repo/crud";
import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { upsertNeedsYouQuestion } from "~/domains/needs-you/server/repo/needs-you";
import { mergePurchases } from "~/domains/purchase/server/repo/purchase";
import { confirmPurchaseAcquisition } from "~/domains/purchase/server/repo/purchase-products";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import {
  browserCompanionGrant,
  browserOrderLocator,
} from "~/server/db/browser-companion-schema";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  auditLog,
  entityIdentity,
  expense,
  expenseAttribution,
  financialTransaction,
  financialTransactionAllocation,
  purchase,
  sourceOrderObservation,
  vendor as vendorTable,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { needsYouQuestion } from "~/server/db/tables/needs-you";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";

import { claimAsExtraction } from "../policy/ai-receipt-extraction";
import { loadPurchaseRepairContext } from "./browser-repair";
import {
  claim,
  type Claim,
  DAY,
  HOST,
  type Household,
  itemizePurchaseFixture,
  ORDER,
  pageText,
} from "./itemize-purchase.fixtures";

// Every member, store, order, item and amount here is synthetic.
describe("itemizing a repair Run's purchase from a stored page", () => {
  const ctx = withTestDb();
  const {
    setRepairWritesSwitch,
    q,
    household,
    bankPurchase,
    chargedPart,
    repairRun,
    stateOf,
    evidence,
    lines,
    ITEMS,
    undo,
    undoWrite,
    reconcileObservation,
    applied,
    booked,
    importOrder,
    refusal,
    untilBlocked,
  } = itemizePurchaseFixture(ctx);

  describe("an order charged in several parts", () => {
    it("itemizes a purchase two charges paid when the page prints one payment", async () => {
      const home = await household();
      const target = await bankPurchase(home, { amount: 15 });
      const tip = await seedBankTransaction(ctx.db, {
        accountId: home.card.id,
        kind: "purchase",
        status: "posted",
        amount: 500n,
        transactionDate: "2026-02-04",
        postedDate: "2026-02-04",
        merchant: home.vendor.name,
      });
      await q().insert(financialTransactionAllocation).values({
        transactionId: tip.id,
        purchaseId: target.id,
        amountMinor: 500n,
      });
      await q()
        .update(expense)
        .set({ cost: 2000n })
        .where(eq(expense.purchaseId, target.id));
      await q()
        .update(purchase)
        .set({ statedTotal: null })
        .where(eq(purchase.id, target.id));
      const before = await stateOf(target.id);
      const { itemize } = await repairRun(home, target);

      const receipt = applied(await itemize());
      expect(await lines(target.id)).toMatchObject(ITEMS);
      expect((await stateOf(target.id)).allocations).toEqual(
        before.allocations,
      );
      expect(await booked()).toEqual({ purchases: 1, expenses: 2 });
      await undo(target.id, receipt.receiptRef);
      expect(await stateOf(target.id)).toEqual(before);
    });

    const TIP = { kind: "tip", label: "Tip", amount: 2 } as const;
    const tipped: Claim = {
      ...claim,
      total: 22,
      charges: [TIP],
      payments: [{ ...claim.payments[0]!, amount: 22 }],
    };
    const TIPPED = {
      page: {
        text: pageText("22.00").replace("Grand", "Tip $2.00\nGrand"),
      },
      reading: claimAsExtraction(tipped),
    };

    /** An order's charge and its tip's, and a Run on the order's page. */
    async function tippedOrder(
      options: Parameters<typeof chargedPart>[2] = {},
    ) {
      const home = await household();
      const order = await chargedPart(home, 20, options);
      const { orderId: _own, ...shared } = options;
      const tip = await chargedPart(home, 2, shared);
      const active = await repairRun(home, order, TIPPED);
      const itemize = (change: Partial<ItemizePurchaseRequest> = {}) =>
        active.itemize({ order: tipped, ...change });
      return { ...active, home, order, tip, itemize };
    }
    /** The books, and which rows are live under which merge redirect. */
    const books = async () => ({
      ...(await stateOf()),
      identities: await q()
        .select({
          id: entityIdentity.id,
          deletedAt: entityIdentity.deletedAt,
          mergedIntoId: entityIdentity.mergedIntoId,
        })
        .from(entityIdentity)
        .where(inArray(entityIdentity.kind, ["purchase", "expense"]))
        .orderBy(asc(entityIdentity.id)),
    });
    /** Live money of the whole household, and of each person. */
    const cents = async () => {
      const amount = sql<string>`sum(${expense.cost})`;
      const [total] = await q()
        .select({ amount })
        .from(expense)
        .where(notDeleted(expense));
      const people = await q()
        .select({
          party: expenseAttribution.ledgerPartyId,
          role: expenseAttribution.role,
          amount,
        })
        .from(expenseAttribution)
        .innerJoin(expense, eq(expense.id, expenseAttribution.expenseId))
        .where(and(notDeleted(expense), notDeleted(expenseAttribution)))
        .groupBy(expenseAttribution.ledgerPartyId, expenseAttribution.role)
        .orderBy(asc(expenseAttribution.role));
      return { total: total!.amount, people };
    };
    /** Rows an undo restores under their own ids; the rest it retires. */
    const liveBooks = async () => {
      const now = await books();
      const live = <T>(rows: T[]) =>
        rows.filter((row) => !(row as { deletedAt: unknown }).deletedAt);
      return {
        purchases: live(now.purchases),
        expenses: live(now.expenses),
        allocations: now.allocations,
        attributions: now.attributions,
        identities: live(now.identities),
      };
    };

    it("joins an order's charge and its tip's into one purchase, and undoes both exactly", async () => {
      const { order, tip, itemize } = await tippedOrder();
      const before = await liveBooks();
      const money = await cents();

      const receipt = applied(await itemize());
      expect(await lines(order.id)).toMatchObject([
        ...ITEMS,
        { name: "Tip", cost: 200n },
      ]);
      expect(await cents()).toEqual(money);
      expect(await booked()).toEqual({ purchases: 1, expenses: 3 });
      const after = await stateOf();
      expect(after.allocations).toEqual(
        before.allocations.map((row) => ({
          ...(row as object),
          purchaseId: order.id,
        })),
      );
      // The items take the order's day; each bank charge keeps its own.
      expect(
        await q()
          .selectDistinct({ date: expense.date })
          .from(expense)
          .where(notDeleted(expense)),
      ).toEqual([{ date: DAY }]);
      const [redirect] = await q()
        .select({ into: entityIdentity.mergedIntoId })
        .from(entityIdentity)
        .where(eq(entityIdentity.id, tip.id));
      expect(redirect!.into).toBe(order.id);

      const settled = await evidence();
      expect(await itemize()).toEqual({ ...receipt, replayed: true });
      expect(await evidence()).toEqual(settled);

      expect(await undo(order.id, receipt.receiptRef)).toEqual({
        replayed: false,
      });
      expect(await liveBooks()).toEqual(before);
      expect(await cents()).toEqual(money);
      const undone = await evidence();
      expect(await undo(order.id, receipt.receiptRef)).toEqual({
        replayed: true,
      });
      expect(await evidence()).toEqual(undone);
    });

    it.each([
      [
        "the purchase",
        async () => {
          const home = await household();
          const target = await bankPurchase(home);
          const { itemize } = await repairRun(home, target);
          return { home, target, itemize };
        },
      ],
      [
        "the purchase it joins a part to",
        async () => {
          const { home, order, itemize } = await tippedOrder();
          return { home, target: order, itemize };
        },
      ],
    ])("opens again on undo what it closed about %s", async (_, make) => {
      const { home, target, itemize } = await make();
      for (const status of ["open", "dismissed"] as const) {
        const dedupeKey = `synthetic:${status}`;
        await upsertNeedsYouQuestion(ctx.db, {
          dedupeKey,
          clusterKey: dedupeKey,
          kind: "world_anomaly",
          urgency: "alert",
          primaryEntity: "purchase",
          primaryEntityId: target.id,
          primaryShortcode: target.shortcode,
          memberPartyId: home.party.id,
          prompt: "Synthetic question?",
          actions: [],
        });
        await q()
          .update(needsYouQuestion)
          .set({ status })
          .where(eq(needsYouQuestion.dedupeKey, dedupeKey));
      }
      const open = async () =>
        (
          await q()
            .select({ key: needsYouQuestion.dedupeKey })
            .from(needsYouQuestion)
            .where(eq(needsYouQuestion.status, "open"))
        ).map(({ key }) => key);

      const receipt = applied(await itemize());
      expect(await open()).toEqual([]);
      await undo(target.id, receipt.receiptRef);
      expect(await open()).toEqual(["synthetic:open"]);
    });

    /** Three charges of one order, whose purchases a member merged. */
    async function mergedCharges() {
      const home = await household();
      const target = await chargedPart(home, 12, { orderId: ORDER });
      const parts = [
        await chargedPart(home, 5, { date: "2026-02-04" }),
        await chargedPart(home, 3),
      ];
      await mergePurchases(
        ctx.db,
        {
          keepId: parseShortcodeFor("purchase", target.shortcode),
          mergeIds: parts.map(({ shortcode }) =>
            parseShortcodeFor("purchase", shortcode),
          ),
        },
        ctx.actor,
      );
      const active = await repairRun(home, target);
      const isMissing = async () =>
        (
          await loadPurchaseRepairContext(ctx.db, active.run.id)
        ).purchase?.gaps?.includes("missing_items");
      return { ...active, home, target, isMissing };
    }

    it("replaces the placeholders of merged charges together, and undoes each exactly", async () => {
      const { target, itemize, isMissing } = await mergedCharges();
      const before = await liveBooks();
      const money = await cents();
      expect(await lines(target.id)).toHaveLength(3);
      expect(await isMissing()).toBe(true);

      const receipt = applied(await itemize());
      expect(await lines(target.id)).toMatchObject(ITEMS);
      expect(await cents()).toEqual(money);
      expect((await stateOf()).allocations).toEqual(before.allocations);
      expect(await isMissing()).toBe(false);

      await undo(target.id, receipt.receiptRef);
      expect(await liveBooks()).toEqual(before);
      await reconcileObservation();
      expect(await liveBooks()).toEqual(before);

      expect(await isMissing()).toBe(true);
      const again = applied(await itemize({ requestKey: "second" }));
      expect(await lines(target.id)).toMatchObject(ITEMS);
      await undo(target.id, again.receiptRef);
      expect(await liveBooks()).toEqual(before);
    });

    type Merged = Awaited<ReturnType<typeof mergedCharges>>;
    type Line = Awaited<ReturnType<typeof lines>>[number];
    const onCharge = (
      line: Line,
      change: Partial<typeof financialTransaction.$inferInsert>,
    ) =>
      q()
        .update(financialTransaction)
        .set(change)
        .where(
          sql`${financialTransaction.shortcode} = (SELECT "bookingTransactionCode" FROM "Expense" WHERE shortcode = ${line.shortcode})`,
        );
    const onLine = (line: Line, change: Partial<typeof expense.$inferInsert>) =>
      q()
        .update(expense)
        .set(change)
        .where(eq(expense.shortcode, line.shortcode));
    it.each<[string, (merged: Merged, line: Line) => Promise<unknown>]>([
      [
        "renamed by a member",
        (_merged, line) =>
          updateExpense(
            ctx.db,
            line.shortcode,
            { name: "Synthetic gift" },
            ctx.actor,
          ),
      ],
      [
        "categorized by a member",
        async (_merged, line) => {
          const { shortcode } = await insert(ctx.db, "spendingCategory", {
            name: "Synthetic supplies",
          });
          await updateExpense(
            ctx.db,
            line.shortcode,
            {
              spendingCategoryId: parseShortcodeFor(
                "spendingCategory",
                shortcode,
              ),
            },
            ctx.actor,
          );
        },
      ],
      [
        "moved there by hand",
        async ({ home, target }, line) => {
          const other = await bankPurchase(home, { date: "2026-05-20" });
          for (const { shortcode } of [other, target])
            await updateExpense(
              ctx.db,
              line.shortcode,
              { purchaseId: parseShortcodeFor("purchase", shortcode) },
              ctx.actor,
            );
        },
      ],
      [
        "logged as moved from a purchase that was not merged",
        async ({ home, target }, line) => {
          const other = await bankPurchase(home, { date: "2026-05-20" });
          const [row] = await q()
            .select({ id: expense.id })
            .from(expense)
            .where(eq(expense.shortcode, line.shortcode));
          await logAuditEntry(ctx.db, ctx.actor, {
            entityKind: "expense",
            entityId: row!.id,
            action: "update",
            changes: { purchaseId: { from: other.id, to: target.id } },
          });
        },
      ],
      ["in the future", (_merged, line) => onLine(line, { future: true })],
      [
        "without a bank charge",
        (_merged, line) => onLine(line, { bookingTransactionCode: null }),
      ],
      [
        "on another line's charge",
        async ({ target }, line) => {
          const [other] = await q()
            .select({ code: expense.bookingTransactionCode })
            .from(expense)
            .where(
              and(eq(expense.purchaseId, target.id), eq(expense.cost, 1200n)),
            );
          await onLine(line, { bookingTransactionCode: other!.code });
        },
      ],
      [
        "with a charge that has not posted",
        (_merged, line) => onCharge(line, { status: "pending" }),
      ],
    ])("keeps the placeholders when one is %s", async (_case, change) => {
      const merged = await mergedCharges();
      const line = (await lines(merged.target.id)).find(
        ({ cost }) => cost === 300n,
      )!;
      await change(merged, line);
      const before = await books();
      expect(await merged.isMissing()).toBe(false);
      expect(await merged.itemize()).toMatchObject({ status: "refused" });
      expect(await books()).toEqual(before);
    });

    it("keeps placeholders whose amounts are not their own charges'", async () => {
      const { target, itemize, isMissing } = await mergedCharges();
      const [one, two] = (await lines(target.id)).filter(
        ({ cost }) => cost !== 1200n,
      );
      // Together they still make up the charges and the total.
      await onLine(one!, { cost: one!.cost! + 100n });
      await onLine(two!, { cost: two!.cost! - 100n });
      const before = await books();
      expect(await isMissing()).toBe(false);
      expect(await itemize()).toMatchObject({ status: "refused" });
      expect(await books()).toEqual(before);
    });

    it("combines an undone order again only when it is asked to", async () => {
      const { home, order, itemize } = await tippedOrder();
      const before = await liveBooks();
      const receipt = applied(await itemize());
      await undo(order.id, receipt.receiptRef);
      await reconcileObservation();
      await importOrder(home, claimAsExtraction(tipped));
      expect(await liveBooks()).toEqual(before);

      const again = applied(await itemize({ requestKey: "second" }));
      expect(await booked()).toEqual({ purchases: 1, expenses: 3 });
      await undo(order.id, again.receiptRef);
      expect(await liveBooks()).toEqual(before);

      // Without its number, the same order could be another one with this tip.
      await importOrder(home, { ...claimAsExtraction(tipped), orderId: null });
      expect(await liveBooks()).toEqual(before);
      expect(await refusal(() => itemize({ requestKey: "third" }))).toBe(
        "several_matches",
      );
    });

    it("joins them from the tip's purchase", async () => {
      const { home, tip } = await tippedOrder();
      const before = await liveBooks();
      const { itemize } = await repairRun(home, tip, TIPPED);
      const receipt = applied(await itemize({ order: tipped }));
      expect(await booked()).toEqual({ purchases: 1, expenses: 3 });
      await undo(tip.id, receipt.receiptRef);
      expect(await liveBooks()).toEqual(before);
    });

    it("joins the tip of an order whose number is already saved", async () => {
      const { order, itemize } = await tippedOrder({ orderId: ORDER });
      const before = await liveBooks();
      const receipt = applied(await itemize());
      expect(await booked()).toEqual({ purchases: 1, expenses: 3 });
      await undo(order.id, receipt.receiptRef);
      expect(await liveBooks()).toEqual(before);
    });

    it.each([
      ["Synthetic ceramics", "needs_member"],
      ["Other synthetic store", "account_conflict"],
    ])(
      "joins nothing while a purchase at %s has the number too",
      async (store, reason) => {
        const { home, itemize } = await tippedOrder({ orderId: ORDER });
        const [vendor] = await q()
          .select()
          .from(vendorTable)
          .where(eq(vendorTable.name, store));
        const twin = await insert(ctx.db, "purchase", {
          vendorId: vendor!.id,
          date: DAY,
          purchaserOverrideId: home.party.id,
        });
        const rewrite = (change: Partial<typeof purchase.$inferInsert>) =>
          q().update(purchase).set(change).where(eq(purchase.id, twin.id));
        // Past the writer, which allows one per store.
        await rewrite({ orderId: `#${ORDER.toLowerCase()}` });
        expect(await refusal(() => itemize())).toBe(reason);
        await rewrite({ deletedAt: new Date() });
        applied(await itemize());
      },
    );

    it("saves the order page once the parts are one, and unwinds both", async () => {
      const { home, order, savePage, itemize } = await tippedOrder();
      const before = await liveBooks();
      const { receiptRef } = applied(await itemize());
      const page = await savePage({ requestKey: "again" });
      if (page.status !== "applied") throw new Error(JSON.stringify(page));
      await expect(undoWrite(home, order.id, receiptRef)).rejects.toThrow(
        page.receiptRef,
      );
      await undoWrite(home, order.id, page.receiptRef);
      await undoWrite(home, order.id, receiptRef);
      expect(await liveBooks()).toEqual(before);
    });

    const category = (name: string) =>
      insert(ctx.db, "spendingCategory", { name });

    it("joins parts that share a category a member gave both", async () => {
      const { id } = await category("Synthetic supplies");
      const { order, tip, itemize } = await tippedOrder({ category: id });
      await q()
        .insert(auditLog)
        .values(
          [order, tip].map((part) => ({
            entityKind: "purchase" as const,
            entityId: part.id,
            action: "update" as const,
            userId: ctx.actor.userId,
            changes: { spendingCategoryId: { from: null, to: id } },
          })),
        );
      const before = await liveBooks();
      const receipt = applied(await itemize());
      expect((await stateOf(order.id)).purchases).toMatchObject([
        { spendingCategoryId: id },
      ]);
      await undo(order.id, receipt.receiptRef);
      expect(await liveBooks()).toEqual(before);
    });

    it("takes a charge without a bank status once it is old", async () => {
      const { order, itemize } = await tippedOrder({ status: "observed" });
      const before = await liveBooks();
      vi.useFakeTimers({ now: new Date("2026-02-16"), toFake: ["Date"] });
      try {
        expect(await refusal(() => itemize())).toBe("total_differs");
      } finally {
        vi.useRealTimers();
      }
      const receipt = applied(await itemize());
      await undo(order.id, receipt.receiptRef);
      expect(await liveBooks()).toEqual(before);
    });

    /** The same order from mail that prints both charges. */
    const mailedParts = (home: Household) =>
      importOrder(home, {
        ...claimAsExtraction({
          ...tipped,
          payments: [20, 2].map((amount) => ({
            ...claim.payments[0]!,
            amount,
          })),
          tender: "split_or_stored_value",
        }),
      });
    it.each<[string, () => Promise<Parameters<typeof chargedPart>[2]>, number]>(
      [
        ["plain parts", async () => ({}), 1],
        [
          "parts with a category",
          async () => ({ category: (await category("Synthetic")).id }),
          2,
        ],
        [
          "charges without a bank status",
          async () => ({ status: "observed" as const }),
          2,
        ],
      ],
    )("leaves what mail combines as it was: %s", async (_what, make, kept) => {
      const { home } = await tippedOrder(await make());
      await mailedParts(home);
      expect((await booked()).purchases).toBe(kept);
    });

    type Tipped = Awaited<ReturnType<typeof tippedOrder>>;
    /** Move a part's charge to another account with this card number. */
    async function moveToCard(
      { party }: Household,
      { transactionId }: Tipped["tip"],
      last4: string,
    ) {
      const { id } = await insert(ctx.db, "financialAccount", {
        name: "Other synthetic card",
        identity: { kind: "cash" },
        ledgerPartyId: party.id,
        cardNumbers: [
          {
            last4,
            kind: "primary",
            validFrom: null,
            validTo: null,
            note: null,
          },
        ],
      });
      await q()
        .update(financialTransaction)
        .set({ accountId: id })
        .where(eq(financialTransaction.id, transactionId));
    }
    /** Another order of the store that prints a tip and one payment. */
    const otherOrder = (
      home: Household,
      total: number,
      tip: number,
      { orderedAt = DAY, card = "4242" } = {},
    ) =>
      importOrder(
        home,
        claimAsExtraction({
          ...tipped,
          orderId: "TEST-2002",
          orderedAt,
          total,
          lines: [{ ...claim.lines[0]!, amount: total - tip }],
          charges: [{ ...TIP, amount: tip }],
          payments: [
            { ...claim.payments[0]!, amount: total, cardLastFour: card },
          ],
        }),
      );
    /** Change the stored copy of that other order. */
    async function rewriteOther(
      change: (
        copy: typeof sourceOrderObservation.$inferSelect,
      ) => Partial<typeof sourceOrderObservation.$inferInsert>,
    ) {
      const copies = await q().select().from(sourceOrderObservation);
      const copy = copies.find(
        ({ extraction }) => extraction.candidate?.orderId === "TEST-2002",
      )!;
      await q()
        .update(sourceOrderObservation)
        .set(change(copy))
        .where(eq(sourceOrderObservation.id, copy.id));
    }
    it("joins parts whatever another member's private hold could charge", async () => {
      const { home, order, itemize } = await tippedOrder();
      const { id } = await insert(ctx.db, "ledgerParty", {
        kind: "member",
        name: "Other synthetic member",
      });
      await otherOrder(home, 32, 2);
      await rewriteOther(({ extraction }) => ({
        ledgerPartyId: id,
        purchaseId: null,
        extraction: holdForReview(extraction, {
          detail: "Held by the Browser Companion: uncorroborated.",
        }),
      }));
      applied(await itemize());
      expect(await lines(order.id)).toHaveLength(3);
    });

    const mergedInto = (id: string, into: string) =>
      q()
        .update(entityIdentity)
        .set({ mergedIntoId: into, deletedAt: new Date() })
        .where(eq(entityIdentity.id, id));
    /** A member's answer that two records are not the same. */
    const keptApart = (...pair: [string, string]) => {
      const [subject, other] = pair.toSorted((a, b) => (a < b ? -1 : 1));
      return q().insert(decision).values({
        subject: subject!,
        slot: other!,
        other: other!,
        channel: "identity",
        kind: "distinct",
        actorKind: "member",
        actorId: ctx.actor.userId,
      });
    };
    const takenOff = (
      transactionId: FinancialTransactionId,
      purchaseId: PurchaseId,
    ) =>
      q().insert(financialTransactionAllocation).values({
        transactionId,
        purchaseId,
        amountMinor: 200n,
        deletedAt: new Date(),
      });
    const savedAsAnother = (home: Tipped["home"], purchaseId: PurchaseId) =>
      q()
        .insert(browserOrderLocator)
        .values({
          ledgerPartyId: home.party.id,
          vendorId: home.vendor.id,
          orderKey: "order:TEST-2002",
          orderId: "TEST-2002",
          purchaseId,
          detailUrl: `https://${HOST}/orders/2002`,
          verifiedAt: new Date(),
        });
    it.each<[string, (made: Tipped) => Promise<unknown>]>([
      [
        "a charge moved between purchases since merged",
        async ({ home, order }) => {
          const { id } = await bankPurchase(home, { amount: 9 });
          await takenOff(order.transactionId, id);
          await mergedInto(id, order.id);
        },
      ],
      ["another tip", ({ home }) => otherOrder(home, 33, 3)],
      [
        "a purchase the tip is kept apart from",
        async ({ home, tip }) => {
          const { id } = await bankPurchase(home, { amount: 9 });
          await keptApart(`purchase:${tip.id}`, `purchase:${id}`);
        },
      ],
      [
        "the same tip on another card",
        ({ home }) => otherOrder(home, 32, 2, { card: "7777" }),
      ],
      [
        "the same tip months later",
        ({ home }) => otherOrder(home, 32, 2, { orderedAt: "2026-05-20" }),
      ],
      [
        "a void charge of the whole total",
        ({ home }) =>
          seedBankTransaction(ctx.db, {
            accountId: home.card.id,
            kind: "purchase",
            status: "void",
            amount: 2200n,
            transactionDate: DAY,
            postedDate: DAY,
            merchant: home.vendor.name,
          }),
      ],
    ])("still joins beside %s", async (_what, change) => {
      const made = await tippedOrder();
      await change(made);
      const before = await liveBooks();
      const receipt = applied(await made.itemize());
      await undo(made.order.id, receipt.receiptRef);
      expect(await liveBooks()).toEqual(before);
    });
    const placeholderOf = async ({ id }: { id: PurchaseId }) =>
      (await lines(id))[0]!.shortcode;
    it.each<[string, string, (made: Tipped) => Promise<unknown>]>([
      [
        "two equal tip charges",
        "several_matches",
        ({ home }) => chargedPart(home, 2),
      ],
      [
        "an equal charge from the day before the order",
        "several_matches",
        ({ home }) => chargedPart(home, 2, { date: "2026-02-02" }),
      ],
      [
        "a charge for the whole total",
        "several_matches",
        ({ home }) => chargedPart(home, 22),
      ],
      [
        "charges that only add up to the total",
        "total_differs",
        async ({ order, tip }) => {
          for (const [part, cost] of [
            [order, 1500n],
            [tip, 700n],
          ] as const) {
            await q()
              .update(expense)
              .set({ cost })
              .where(eq(expense.purchaseId, part.id));
            await q()
              .update(financialTransaction)
              .set({ amount: cost })
              .where(eq(financialTransaction.id, part.transactionId));
            await q()
              .update(financialTransactionAllocation)
              .set({ amountMinor: cost })
              .where(eq(financialTransactionAllocation.purchaseId, part.id));
          }
        },
      ],
      [
        "a tip on another card",
        "total_differs",
        async ({ home, tip }) => {
          await moveToCard(home, tip, "7777");
        },
      ],
      [
        "a tip on another account of the same card",
        "needs_member",
        ({ home, tip }) => moveToCard(home, tip, "4242"),
      ],
      ...(
        [
          ["order that prints this tip", 32, 2],
          ["order whose rest is this charge", 23, 3],
        ] as const
      ).map(
        ([what, total, amount]): [
          string,
          string,
          (made: Tipped) => Promise<unknown>,
        ] => [
          `another ${what}`,
          "several_matches",
          ({ home }) => otherOrder(home, total, amount),
        ],
      ),
      [
        "a tip a member said is not this order",
        "needs_member",
        ({ tip }) =>
          q()
            .insert(decision)
            .values({
              subject: `repairLine:${tip.id}`,
              slot: "orderId",
              field: "repairLine",
              channel: "assignment",
              kind: "none",
              value: { orderKey: `order:${ORDER}` },
              actorKind: "member",
              actorId: ctx.actor.userId,
            }),
      ],
      ...Object.entries({
        "a tip purchase kept apart from the order's": ({
          order,
          tip,
        }: Tipped) => keptApart(`purchase:${tip.id}`, `purchase:${order.id}`),
        "a tip charge kept apart from the order's purchase": ({ order, tip }) =>
          keptApart(
            `financialTransaction:${tip.transactionId}`,
            `purchase:${order.id}`,
          ),
        "an order charge kept apart from the tip's purchase": ({
          order,
          tip,
        }) =>
          keptApart(
            `financialTransaction:${order.transactionId}`,
            `purchase:${tip.id}`,
          ),
        "a tip charge booked as not the order's": ({ order, tip }) =>
          keptApart(
            `purchaseEvent:${tip.transactionId}`,
            `purchase:${order.id}`,
          ),
        "a tip kept apart from a purchase since merged into the order's":
          async ({ home, order, tip }) => {
            const { id } = await bankPurchase(home, { amount: 9 });
            await mergedInto(id, order.id);
            await keptApart(`purchase:${tip.id}`, `purchase:${id}`);
          },
        "a duplicate of the tip charge kept apart from the order's purchase":
          async ({ home, order, tip }) => {
            const { id: transactionId } = await seedBankTransaction(ctx.db, {
              accountId: home.card.id,
              kind: "purchase",
              status: "posted",
              amount: 900n,
              transactionDate: DAY,
            });
            await mergedInto(transactionId, tip.transactionId);
            await keptApart(
              `financialTransaction:${transactionId}`,
              `purchase:${order.id}`,
            );
          },
        "a duplicate of the tip charge booked as not the order's": async ({
          home,
          order,
          tip,
        }) => {
          const { id: transactionId } = await seedBankTransaction(ctx.db, {
            accountId: home.card.id,
            kind: "purchase",
            status: "posted",
            amount: 900n,
            transactionDate: DAY,
          });
          await mergedInto(transactionId, tip.transactionId);
          await keptApart(
            `purchaseEvent:${transactionId}`,
            `purchase:${order.id}`,
          );
        },
        "a tip charge once taken off the order's purchase": ({ order, tip }) =>
          takenOff(tip.transactionId, order.id),
        "a tip charge once taken off a purchase since merged into the order's":
          async ({ home, order, tip }) => {
            const { id } = await bankPurchase(home, { amount: 9 });
            await takenOff(tip.transactionId, id);
            await mergedInto(id, order.id);
          },
        "a duplicate of the tip charge once taken off the order's purchase":
          async ({ home, order, tip }) => {
            const { id: transactionId } = await seedBankTransaction(ctx.db, {
              accountId: home.card.id,
              kind: "purchase",
              status: "posted",
              amount: 900n,
              transactionDate: DAY,
            });
            await takenOff(transactionId, order.id);
            await mergedInto(transactionId, tip.transactionId);
          },
        "an order whose purchase has another order's page": ({ home, order }) =>
          savedAsAnother(home, order.id),
        "a tip whose page was saved as another order's": ({ home, tip }) =>
          savedAsAnother(home, tip.id),
      } satisfies Record<string, (made: Tipped) => Promise<unknown>>).map(
        ([what, change]): [
          string,
          string,
          (made: Tipped) => Promise<unknown>,
        ] => [what, "needs_member", change],
      ),
      ...Object.entries({
        "at a store since merged into this one": async () => {
          const [old] = await q()
            .select()
            .from(vendorTable)
            .where(eq(vendorTable.name, "Other synthetic store"));
          const [now] = await q()
            .select()
            .from(vendorTable)
            .where(eq(vendorTable.name, "Synthetic ceramics"));
          await rewriteOther(({ extraction }) => ({
            vendorId: old!.id,
            extraction,
          }));
          await mergedInto(old!.id, now!.id);
        },
        "held for review": () =>
          rewriteOther(({ extraction }) => ({
            extraction: {
              ...extraction,
              browserReviewHold: { detail: "Synthetic hold" },
            },
          })),
        "whose items do not add up": () =>
          rewriteOther(({ extraction: { candidate } }) => ({
            extraction: {
              status: "needs_review",
              reason: "sum_mismatch",
              detail: "Synthetic mismatch",
              candidate: candidate!,
            },
          })),
        "that was cancelled": () =>
          rewriteOther(({ extraction: { candidate } }) => ({
            extraction: {
              status: "ready",
              candidate: { ...candidate!, sourceEvent: "cancelled" },
            },
          })),
        "that was read only in part": () =>
          rewriteOther(({ extraction: { candidate } }) => ({
            extraction: {
              status: "unreadable",
              detail: "Synthetic gap",
              candidate: { ...candidate!, printedGrandTotal: null },
            },
          })),
        "that kept only its tip and one payment": () =>
          rewriteOther(({ extraction: { candidate } }) => ({
            extraction: {
              status: "unreadable",
              detail: "Synthetic gap",
              candidate: {
                ...candidate!,
                printedGrandTotal: null,
                // The tip is neither charge, but the rest of the payment is one.
                lines: candidate!.lines
                  .filter(({ lineKind }) => lineKind === "tip")
                  .map((line) => ({ ...line, amount: 3 })),
                payments: candidate!.payments.map((payment) => ({
                  ...payment,
                  amount: 23,
                })),
              },
            },
          })),
        "whose tip has no price": () =>
          rewriteOther(({ extraction: { candidate } }) => ({
            extraction: {
              status: "needs_review",
              reason: "unpriced_itemization",
              detail: "Synthetic gap",
              candidate: {
                ...candidate!,
                lines: candidate!.lines.map((line) => ({
                  ...line,
                  amount: null,
                })),
              },
            },
          })),
        "from another member on this card": async () => {
          const { id } = await insert(ctx.db, "ledgerParty", {
            kind: "guest",
            name: "Synthetic guest",
          });
          await rewriteOther(({ extraction }) => ({
            ledgerPartyId: id,
            extraction,
          }));
        },
      }).map(
        ([what, change]): [
          string,
          string,
          (made: Tipped) => Promise<unknown>,
        ] => [
          `another order with this tip ${what}`,
          "several_matches",
          async ({ home }) => {
            await otherOrder(home, 32, 2);
            await change();
          },
        ],
      ),
      [
        "a tip linked to a Product",
        "needs_member",
        async ({ tip }) => {
          const { shortcode } = await insert(ctx.db, "product", {
            name: "Synthetic apron",
          });
          await confirmPurchaseAcquisition(ctx.db, {
            purchaseId: parseShortcodeFor("purchase", tip.shortcode),
            productId: parseShortcodeFor("product", shortcode),
          });
        },
      ],
      [
        "a tip another purchase was merged into",
        "needs_member",
        async ({ home, tip }) => {
          const { id } = await bankPurchase(home, { amount: 9 });
          await mergedInto(id, tip.id);
        },
      ],
      [
        "a tip another member bought",
        "needs_member",
        async ({ tip }) => {
          const guest = await insert(ctx.db, "ledgerParty", {
            kind: "guest",
            name: "Synthetic guest",
          });
          await q()
            .update(purchase)
            .set({ purchaserOverrideId: guest.id })
            .where(eq(purchase.id, tip.id));
        },
      ],
      [
        "a tip in another category",
        "needs_member",
        async ({ tip }) =>
          q()
            .update(purchase)
            .set({ spendingCategoryId: (await category("Other")).id })
            .where(eq(purchase.id, tip.id)),
      ],
      [
        "an edited tip line",
        "needs_member",
        async ({ tip }) =>
          updateExpense(
            ctx.db,
            await placeholderOf(tip),
            { name: "Synthetic gift" },
            ctx.actor,
          ),
      ],
      [
        "a renamed tip purchase",
        "needs_member",
        ({ tip }) =>
          q()
            .insert(auditLog)
            .values({
              entityKind: "purchase",
              entityId: tip.id,
              action: "update",
              userId: ctx.actor.userId,
              changes: { displayLabel: { from: null, to: "Synthetic gift" } },
            }),
      ],
      [
        "a tip that has notes",
        "needs_member",
        ({ tip }) =>
          q()
            .update(purchase)
            .set({ notes: "Synthetic note" })
            .where(eq(purchase.id, tip.id)),
      ],
      [
        "a tip with an order number of its own",
        "total_differs",
        ({ tip }) =>
          q()
            .update(purchase)
            .set({ orderId: "TEST-7007" })
            .where(eq(purchase.id, tip.id)),
      ],
      [
        "a tip that is not posted",
        "total_differs",
        ({ tip }) =>
          q()
            .update(financialTransaction)
            .set({ status: "pending" })
            .where(eq(financialTransaction.id, tip.transactionId)),
      ],
      [
        "a tip without a bank status beside a posted one",
        "several_matches",
        async ({ home, tip }) => {
          await q()
            .update(financialTransaction)
            .set({ status: "observed" })
            .where(eq(financialTransaction.id, tip.transactionId));
          await chargedPart(home, 2);
        },
      ],
      [
        "a refunded tip",
        "needs_member",
        ({ home, tip }) => refunded(home, tip.id),
      ],
    ])("changes nothing with %s", async (_what, reason, change) => {
      const made = await tippedOrder();
      await change(made);
      expect(await refusal(() => made.itemize())).toBe(reason);
    });

    /** Money back on a purchase, linked to its refund at the bank. */
    async function refunded({ card, vendor }: Household, id: PurchaseId) {
      const back = await seedBankTransaction(ctx.db, {
        accountId: card.id,
        kind: "refund",
        status: "posted",
        amount: -200n,
        transactionDate: DAY,
        postedDate: DAY,
        merchant: vendor.name,
      });
      const [link] = await q()
        .insert(financialTransactionAllocation)
        .values({ transactionId: back.id, purchaseId: id, amountMinor: -200n })
        .returning({ id: financialTransactionAllocation.id });
      return link!.id;
    }

    it("undoes only once a later refund is taken back, and while stopped", async () => {
      const { home, order, itemize } = await tippedOrder();
      const before = await liveBooks();
      await setRepairWritesSwitch(ctx.db, { enabled: false });
      expect(await refusal(() => itemize())).toBe("stopped");
      await setRepairWritesSwitch(ctx.db, { enabled: true });
      const receipt = applied(await itemize());
      await setRepairWritesSwitch(ctx.db, { enabled: false });
      const link = await refunded(home, order.id);
      const now = await evidence();
      await expect(undo(order.id, receipt.receiptRef)).rejects.toThrow(
        "changed after the itemization",
      );
      expect(await evidence()).toEqual(now);
      await q()
        .delete(financialTransactionAllocation)
        .where(eq(financialTransactionAllocation.id, link));
      await undo(order.id, receipt.receiptRef);
      expect(await liveBooks()).toEqual(before);
    });

    it.each([
      ["parts could join", "joined"],
      ["stored value was noted", "stored"],
    ])("undoes a receipt written before %s", async (_, field) => {
      const home = await household();
      const target = await bankPurchase(home);
      const before = await stateOf(target.id);
      const { itemize } = await repairRun(home, target);
      const { receiptRef } = applied(await itemize());
      const [stored] = await q()
        .select()
        .from(decision)
        .where(eq(decision.slot, "itemization"));
      const { [field]: later, ...older } = stored!.value as Record<
        string,
        unknown
      >;
      expect(later).toBeNull();
      await q()
        .insert(decision)
        .values({
          ...stored!,
          id: crypto.randomUUID(),
          at: new Date(stored!.at.getTime() + 1),
          value: older as typeof decision.$inferSelect.value,
        });
      await undo(target.id, receiptRef);
      expect(await stateOf(target.id)).toEqual(before);
    });

    it("waits for a Run on the other part without a lock cycle", async () => {
      const { tip, itemize } = await tippedOrder();
      let writing: ReturnType<typeof itemize> | undefined;
      await withTransactionDatabase(ctx.db, async (tx) => {
        // The other Run locks its purchase, and then its browser's key.
        await repositoryQueries(tx)
          .select({ id: purchase.id })
          .from(purchase)
          .where(eq(purchase.id, tip.id))
          .for("no key update");
        writing = itemize();
        await untilBlocked(tx);
        await repositoryQueries(tx)
          .select({ id: browserCompanionGrant.id })
          .from(browserCompanionGrant)
          .for("no key update");
      });
      applied(await writing!);
      expect(await booked()).toEqual({ purchases: 1, expenses: 3 });
    });

    it("writes once when a Run on each part asks at the same time", async () => {
      const { home, tip, itemize } = await tippedOrder();
      const money = await cents();
      const other = await repairRun(home, tip, TIPPED);
      const both = [itemize, () => other.itemize({ order: tipped })];
      const results = await Promise.allSettled(both.map((run) => run()));
      const wrote = results.map(
        (result) =>
          result.status === "fulfilled" && result.value.status === "applied",
      );
      expect(wrote.filter(Boolean)).toHaveLength(1);
      // It lost to the join, and not to a lock cycle.
      expect(results[wrote.indexOf(false)]).toMatchObject({
        reason: { message: expect.stringContaining("no longer") },
      });
      expect(await booked()).toEqual({ purchases: 1, expenses: 3 });
      expect(await cents()).toEqual(money);
      // Asking again does not help the one that lost: its purchase is gone.
      const settled = await evidence();
      await expect(both[wrote.indexOf(false)]!()).rejects.toThrow(
        "no longer active",
      );
      expect(await evidence()).toEqual(settled);
    });
  });
});
