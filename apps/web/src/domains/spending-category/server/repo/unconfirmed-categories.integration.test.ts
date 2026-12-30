import { suggestionAnswer } from "@cubby/schemas/ai-evaluation";
import { entitySchema } from "@cubby/schemas/entity-core";
import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import { answerProducer } from "@cubby/schemas/field-provenance";
import type {
  ExpenseId,
  ExpenseShortcode,
  PurchaseId,
} from "@cubby/schemas/identifiers";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { SHORTCODE_CHARS } from "@cubby/schemas/values/shortcode";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { HISTORY_CATEGORY_SUGGESTION_FEATURE } from "~/domains/expense/server/repo/expense-category-suggestion-sql";
import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { createPurchaseEventRecord } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { refreshExpenseContributions } from "~/domains/household-contribution/server/repo/expense-contribution-store";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { FIELD_SUGGESTION_FEATURE } from "~/server/ai/policy/features";
import { getDb, unwrapDb } from "~/server/db/helpers/core";
import {
  expenseAttribution,
  financialTransaction,
  purchase as purchaseTable,
  spendingCategory,
  vendor as vendorTable,
} from "~/server/db/schema";
import { answer, decision } from "~/server/db/tables/field-provenance";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { executeEntity } from "~/server/entity-kernel/execute";
import { createTestRequestContext } from "~/server/testing/request-context";

import {
  applySpendingClassificationReview,
  previewSpendingClassificationReview,
} from "./spending-classification-review";
import {
  unconfirmedExpenses,
  unconfirmedExpensesSql,
  unconfirmedSellers,
  unconfirmedSellersSql,
} from "./unconfirmed-categories";

const planNode = z.object({
  "Relation Name": z.string().optional(),
  "CTE Name": z.string().optional(),
  "Actual Loops": z.number(),
  "Actual Rows": z.number(),
  get Plans() {
    return z.array(planNode).optional();
  },
});

// A category a person confirms teaches later suggestions, so accepting must
// save only what was on screen and must be fully reversible.
describe("unconfirmed categories by seller", () => {
  const ctx = withTestDb();
  const context = () =>
    entityKernelContextSchema.parse({
      ...createTestRequestContext(ctx.db, {
        auth: { userId: ctx.actor.userId },
      }),
      actorContext: ctx.actor,
    });
  const category = async (name: string) => {
    const row = await insertFieldsFixture(ctx.db, "spendingCategory", {
      name: `Synthetic ${name}`,
    });
    return {
      id: row.id,
      code: parseShortcodeFor("spendingCategory", row.shortcode),
    };
  };
  const seller = async (name: string) => {
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: `Synthetic ${name}`,
    });
    const purchase = await createPurchaseEventRecord(ctx.db, "purchase", {
      date: "2026-09-01",
      vendorId: vendor.id,
    });
    return {
      code: parseShortcodeFor("vendor", vendor.shortcode),
      purchaseId: purchase.id,
    };
  };
  const line = async (
    purchaseId: PurchaseId | null,
    costMinor: bigint,
    values: Partial<
      Parameters<typeof createPurchaseEventRecord<"expense">>[2]
    > = {},
  ) => {
    const row = await createPurchaseEventRecord(ctx.db, "expense", {
      name: `Synthetic line ${costMinor}`,
      date: "2026-09-01",
      cost: costMinor,
      costType: "materials",
      trade: "other",
      lineKind: "principal",
      future: false,
      purchaseId,
      ...values,
    });
    return { id: row.id, code: parseShortcodeFor("expense", row.shortcode) };
  };
  /** Each call is the line's newest answer. */
  const suggest = (
    id: ExpenseId,
    value: string,
    source: "model" | "history" = "history",
    confidence = 0.6,
    runnerUp: { value: string; confidence: number } | null = null,
  ) =>
    getDb(ctx.db)
      .insert(answer)
      .values({
        inputHash: `synthetic:${crypto.randomUUID()}`,
        feature:
          source === "model"
            ? FIELD_SUGGESTION_FEATURE.feature
            : HISTORY_CATEGORY_SUGGESTION_FEATURE,
        producer: answerProducer.enum[source === "model" ? "model" : "source"],
        promptVersion: "1",
        field: "spendingCategoryId",
        recordKey: `expense:${id}`,
        output: {
          proposal: {
            value,
            label: null,
            confidence,
            runnerUp: runnerUp && { ...runnerUp, label: null },
          },
          outcome: "guess",
        },
        createdAt: sql`clock_timestamp()`,
      });
  type Seller = Awaited<
    ReturnType<typeof unconfirmedSellers>
  >["sellers"][number];
  /** What the page sends to accept these sellers' suggestions together. */
  const accept = (...sellers: (Seller | null)[]) => ({
    action: "expenseAssignments" as const,
    acceptAllFrom: sellers.map((row) => row!.vendor!.id),
    assignments: sellers.flatMap((row) =>
      row!.acceptAll!.expenseIds.map((expenseId) => ({
        expenseId,
        spendingCategoryId: row!.acceptAll!.spendingCategoryId,
      })),
    ),
  });

  it("lists sellers by absolute amount, following merges, with their suggestions", async () => {
    const coffee = await category("coffee");
    const tools = await category("tools");
    const small = await seller("small");
    const refunds = await seller("refunds");
    const donor = await seller("donor");
    const first = await line(small.purchaseId, 2000n);
    await suggest(first.id, coffee.id);
    // Net zero, so a signed total would sort this seller last.
    const charge = await line(refunds.purchaseId, 9000n);
    const refund = await line(refunds.purchaseId, -9000n);
    await suggest(charge.id, tools.id, "model", 0.4);
    await suggest(refund.id, coffee.id);
    // None of these is an unconfirmed purchase line.
    await line(small.purchaseId, 700000n, { spendingCategoryId: coffee.id });
    await line(small.purchaseId, 800000n, { lineKind: "tax" });
    await line(small.purchaseId, 900000n, { future: true });
    const absorbed = await line(donor.purchaseId, 500n);
    await line(null, 100n);
    await executeEntity(context(), {
      action: "merge",
      entity: "vendor",
      data: { keepId: small.code, mergeIds: [donor.code] },
    });

    expect(await unconfirmedSellers(ctx.db, {})).toEqual({
      sellerCount: 3,
      expenseCount: 5,
      sellers: [
        {
          vendor: { id: refunds.code, name: "Synthetic refunds" },
          expenseCount: 2,
          spent: 90,
          back: 90,
          unsuggestedCount: 0,
          sureCount: 0,
          acceptAll: null,
          suggestions: expect.arrayContaining([
            {
              spendingCategoryId: coffee.code,
              name: "Synthetic coffee",
              emoji: null,
              expenseCount: 1,
            },
            {
              spendingCategoryId: tools.code,
              name: "Synthetic tools",
              emoji: null,
              expenseCount: 1,
            },
          ]),
        },
        {
          vendor: { id: small.code, name: "Synthetic small" },
          expenseCount: 2,
          spent: 25,
          back: 0,
          unsuggestedCount: 1,
          sureCount: 0,
          acceptAll: {
            spendingCategoryId: coffee.code,
            expenseIds: [first.code],
            sources: ["history"],
            probability: 0.6,
            onlyExpense: {
              id: first.code,
              name: "Synthetic line 2000",
              date: "2026-09-01",
            },
          },
          suggestions: [
            {
              spendingCategoryId: coffee.code,
              name: "Synthetic coffee",
              emoji: null,
              expenseCount: 1,
            },
          ],
        },
        expect.objectContaining({
          vendor: null,
          expenseCount: 1,
          spent: 1,
          back: 0,
          acceptAll: null,
        }),
      ],
    });
    // An old link to the merged seller opens the surviving one.
    const opened = await unconfirmedExpenses(ctx.db, { vendorId: donor.code });
    expect(opened.seller?.vendor?.id).toBe(small.code);
    expect(opened.expenses.map(({ id }) => id)).toEqual([
      first.code,
      absorbed.code,
    ]);
    expect(opened.expenses[0]?.suggestion).toEqual({
      spendingCategoryId: coffee.code,
      name: "Synthetic coffee",
      emoji: null,
      source: "history",
      probability: 0.6,
      runnerUp: null,
    });
    // The line without a suggestion is never part of accepting them all.
    expect(opened.seller?.acceptAll?.expenseIds).toEqual([first.code]);
    const mixed = await unconfirmedExpenses(ctx.db, { vendorId: refunds.code });
    expect(mixed.seller?.acceptAll).toBeNull();
    expect(
      mixed.expenses.find(({ id }) => id === charge.code)?.suggestion,
    ).toMatchObject({ source: "model", probability: 0.4 });
  });

  it("shows the bank transaction, and the person and memo of a payment app", async () => {
    const app = await seller("Venmo");
    const account = async (name: string, kind: "stored_value" | "checking") =>
      insertFieldsFixture(ctx.db, "financialAccount", {
        name,
        identity:
          kind === "stored_value"
            ? { kind }
            : { kind: "bank_account", accountType: kind },
      });
    const balance = await account("Synthetic Venmo balance", "stored_value");
    const checking = await account("Synthetic checking", "checking");
    const booked = async (
      accountId: typeof balance.id,
      amount: bigint,
      values: Partial<Parameters<typeof seedBankTransaction>[1]>,
    ) => {
      const transaction = await seedBankTransaction(ctx.db, {
        accountId,
        kind: "purchase",
        status: "posted",
        amount,
        transactionDate: "2026-09-01",
        postedDate: "2026-09-01",
        ...values,
      });
      const expense = await line(app.purchaseId, amount, {
        bookingTransactionCode: transaction.shortcode,
      });
      return { ...expense, transactionId: transaction.id };
    };
    const quoted = await booked(balance.id, 5000n, {
      merchant: "Robin Example",
      rawDescription: 'Robin Example "Cabin"',
      sourceCategory: "Transfer",
    });
    const noted = await booked(balance.id, 4000n, {
      merchant: "Robin Example",
      rawDescription: "Robin Example",
      notes: "Synthetic picnic",
    });
    const unnamed = await booked(balance.id, 3000n, { merchant: "Venmo" });
    const card = await booked(checking.id, 2000n, {
      rawDescription: "VENMO *ROBIN EXAMPLE",
    });
    const removed = await booked(balance.id, 1000n, { merchant: "Robin" });
    await getDb(ctx.db)
      .update(financialTransaction)
      .set({ deletedAt: new Date() })
      .where(eq(financialTransaction.id, removed.transactionId));

    const { expenses } = await unconfirmedExpenses(ctx.db, {
      vendorId: app.code,
    });
    const shown = new Map(expenses.map((row) => [row.id, row]));
    expect(shown.get(quoted.code)).toMatchObject({
      paymentApp: { person: "Robin Example", memo: "Cabin" },
      transaction: {
        description: 'Robin Example "Cabin"',
        category: "Transfer",
        account: { id: balance.shortcode, name: "Synthetic Venmo balance" },
        notes: null,
      },
    });
    expect(shown.get(noted.code)?.paymentApp).toEqual({
      person: "Robin Example",
      memo: "Synthetic picnic",
    });
    expect(shown.get(unnamed.code)?.paymentApp).toEqual({
      person: null,
      memo: null,
    });
    // A card charge that names the app was not paid from its balance.
    expect(shown.get(card.code)).toMatchObject({
      paymentApp: null,
      transaction: {
        account: { id: checking.shortcode, name: "Synthetic checking" },
      },
    });
    expect(shown.get(removed.code)).toMatchObject({
      paymentApp: null,
      transaction: null,
    });
  });

  it("shows who bought it, who it was for, and its project and outing", async () => {
    const party = async (name: string, kind: "member" | "household") => {
      const row = await insertFieldsFixture(ctx.db, "ledgerParty", {
        name: `Synthetic ${name}`,
        kind,
        activeFrom: kind === "household" ? "2020-01-01" : null,
      });
      return { row, ref: { id: row.shortcode, name: row.name } };
    };
    const robin = await party("Robin", "member");
    const sam = await party("Sam", "member");
    const household = await party("household", "household");
    const deck = await insertFieldsFixture(ctx.db, "project", {
      name: "Synthetic deck",
    });
    const garden = await insertFieldsFixture(ctx.db, "project", {
      name: "Synthetic garden",
    });
    const trip = await insertFieldsFixture(ctx.db, "outing", {
      name: "Synthetic trip",
      startDate: "2026-09-01",
    });
    const shop = await seller("shop");
    await getDb(ctx.db)
      .update(purchaseTable)
      .set({
        purchaserOverrideId: robin.row.id,
        defaultProjectId: deck.id,
        defaultOutingId: trip.id,
      })
      .where(eq(purchaseTable.id, shop.purchaseId));
    const inherits = await line(shop.purchaseId, 3000n);
    const own = await line(shop.purchaseId, 2000n, { projectId: garden.id });
    await getDb(ctx.db)
      .insert(expenseAttribution)
      .values(
        [
          { row: robin.row, weight: 30 },
          { row: sam.row, weight: 70 },
        ].map(({ row, weight }) => ({
          expenseId: own.id,
          role: "beneficiary" as const,
          ledgerPartyId: row.id,
          weight,
        })),
      );
    const other = await seller("other");
    const unknown = await line(other.purchaseId, 1000n);
    await refreshExpenseContributions(ctx.db, [
      inherits.id,
      own.id,
      unknown.id,
    ]);

    const { expenses } = await unconfirmedExpenses(ctx.db, {
      vendorId: shop.code,
    });
    expect(expenses).toMatchObject([
      {
        id: inherits.code,
        purchaser: robin.ref,
        beneficiaries: [{ party: robin.ref, basis: "derived_from_purchaser" }],
        project: { id: deck.shortcode, name: "Synthetic deck" },
        outing: { id: trip.shortcode, name: "Synthetic trip" },
      },
      {
        id: own.code,
        purchaser: robin.ref,
        beneficiaries: [
          { party: sam.ref, basis: "recorded" },
          { party: robin.ref, basis: "recorded" },
        ],
        project: { id: garden.shortcode, name: "Synthetic garden" },
      },
    ]);
    // Nobody recorded who this was for, and the read has to say so.
    const unattributed = await unconfirmedExpenses(ctx.db, {
      vendorId: other.code,
    });
    expect(unattributed.expenses).toMatchObject([
      {
        purchaser: null,
        beneficiaries: [{ party: household.ref, basis: "assumed_household" }],
        project: null,
        outing: null,
      },
    ]);
  });

  it("offers the winning answer's runner-up only while it can be chosen", async () => {
    const coffee = await category("coffee");
    const tools = await category("tools");
    const garden = await category("garden");
    const shop = await seller("shop");
    const one = await line(shop.purchaseId, 3000n);
    const vetoed = await line(shop.purchaseId, 2000n);
    const second = { value: tools.id, confidence: 0.3 };
    // The losing answer's second choice must never be shown.
    await suggest(one.id, garden.id, "model", 0.4, {
      value: garden.id,
      confidence: 0.2,
    });
    await suggest(one.id, coffee.id, "history", 0.6, second);
    await suggest(vetoed.id, coffee.id, "history", 0.6, second);
    await getDb(ctx.db)
      .insert(decision)
      .values({
        channel: "veto",
        kind: "veto",
        subject: `expense:${vetoed.id}`,
        slot: "spendingCategoryId",
        field: "spendingCategoryId",
        value: tools.id,
        actorKind: "member",
        actorId: ctx.actor.userId,
      });
    const suggestions = async () =>
      (await unconfirmedExpenses(ctx.db, { vendorId: shop.code })).expenses.map(
        (row) => row.suggestion,
      );
    const runnerUps = async () =>
      (await suggestions()).map((suggestion) => {
        expect(suggestion?.spendingCategoryId).toBe(coffee.code);
        return suggestion?.runnerUp ?? null;
      });
    const offered = {
      spendingCategoryId: tools.code,
      name: "Synthetic tools",
      emoji: null,
      probability: 0.3,
    };
    expect(await runnerUps()).toEqual([offered, null]);
    const change = (values: Partial<typeof spendingCategory.$inferInsert>) =>
      getDb(ctx.db)
        .update(spendingCategory)
        .set(values)
        .where(eq(spendingCategory.id, tools.id));
    await change({ groupOnly: true });
    expect(await runnerUps()).toEqual([null, null]);
    await change({ groupOnly: false, deletedAt: new Date() });
    expect(await runnerUps()).toEqual([null, null]);
    await change({ deletedAt: null });
    expect(await runnerUps()).toEqual([offered, null]);
    await executeEntity(context(), {
      action: "merge",
      entity: "spendingCategory",
      data: { keepId: coffee.code, mergeIds: [tools.code] },
    });
    // The veto follows the merge, so the second line now has no suggestion.
    expect(await suggestions()).toEqual([
      expect.objectContaining({
        spendingCategoryId: coffee.code,
        runnerUp: null,
      }),
      null,
    ]);
  });

  it("hints at the latest eligible charge, including dates equal to the refund date", async () => {
    const shop = await seller("shop");
    const donor = await seller("donor");
    const other = await seller("other");
    const at = (date: string) => ({ date });
    await line(shop.purchaseId, 9000n, at("2026-08-01"));
    const origin = await line(donor.purchaseId, 5000n, at("2026-08-20"));
    await line(shop.purchaseId, 3999n, at("2026-08-25"));
    await line(shop.purchaseId, 8000n, at("2026-09-02"));
    await line(shop.purchaseId, 8000n, { ...at("2026-08-26"), future: true });
    await line(shop.purchaseId, 8000n, {
      ...at("2026-08-26"),
      lineKind: "tax",
    });
    await line(other.purchaseId, 8000n, at("2026-08-26"));
    const refund = await line(shop.purchaseId, -4000n, at("2026-09-01"));
    const huge = await line(shop.purchaseId, -9900n, at("2026-09-01"));
    await executeEntity(context(), {
      action: "merge",
      entity: "vendor",
      data: { keepId: shop.code, mergeIds: [donor.code] },
    });
    const origins = async () =>
      new Map(
        (
          await unconfirmedExpenses(ctx.db, { vendorId: shop.code })
        ).expenses.map((row) => [row.id, row.possibleOrigin]),
      );
    const shown = await origins();
    expect(shown.get(refund.code)).toEqual({
      id: origin.code,
      name: "Synthetic line 5000",
      date: "2026-08-20",
      amount: 50,
    });
    expect(shown.get(huge.code)).toBeNull();
    expect(shown.get(origin.code)).toBeNull();
    const sameDay = await line(shop.purchaseId, 4500n, at("2026-09-01"));
    expect((await origins()).get(refund.code)).toMatchObject({
      id: sameDay.code,
      date: "2026-09-01",
    });
    // Money back through a payment app repays a person, not a charge.
    await getDb(ctx.db)
      .update(vendorTable)
      .set({ name: "Venmo" })
      .where(eq(vendorTable.shortcode, shop.code));
    expect((await origins()).get(refund.code)).toBeNull();
  });

  it("accepts a seller's suggestions and undoes them exactly, with money unchanged", async () => {
    const coffee = await category("coffee");
    const shop = await seller("shop");
    const lines = [
      await line(shop.purchaseId, 3000n),
      await line(shop.purchaseId, -1000n),
      await line(shop.purchaseId, 500n),
    ] as const;
    await line(shop.purchaseId, 101n, { lineKind: "tax" });
    await suggest(lines[0].id, coffee.id);
    await suggest(lines[1].id, coffee.id);
    // Saving refreshes the shares, so start from refreshed ones.
    await refreshExpenseContributions(
      ctx.db,
      lines.map(({ id }) => id),
    );
    const read = () => unconfirmedExpenses(ctx.db, { vendorId: shop.code });
    const before = await read();
    const request = accept(before.seller);
    const preview = await previewSpendingClassificationReview(ctx.db, request);
    const totals = (side: "beforeCents" | "afterCents") =>
      preview.categoryDeltas.reduce((sum, row) => sum + BigInt(row[side]), 0n);
    expect(totals("afterCents")).toBe(totals("beforeCents"));
    expect(await read()).toEqual(before);

    const saved = await applySpendingClassificationReview(context(), {
      request,
      fingerprint: preview.fingerprint,
    });
    expect((await read()).expenses.map(({ id }) => id)).toEqual([
      lines[2].code,
    ]);
    await applySpendingClassificationReview(context(), saved.undo!);
    expect(await read()).toEqual(before);
    const money = await unwrapDb(ctx.db).execute(
      sql`SELECT sum("costMinor")::int AS total FROM "Expense"`,
      "objects",
    );
    expect(money).toEqual([{ total: 2601 }]);
  });

  it("refuses a suggestion that changed, before the preview or before saving", async () => {
    const coffee = await category("coffee");
    const tools = await category("tools");
    const shop = await seller("shop");
    const one = await line(shop.purchaseId, 3000n);
    const two = await line(shop.purchaseId, 2000n);
    await suggest(one.id, coffee.id);
    await suggest(two.id, coffee.id);
    const all = accept(
      (await unconfirmedExpenses(ctx.db, { vendorId: shop.code })).seller,
    );
    const single = {
      action: "expenseAssignments" as const,
      assignments: [
        {
          expenseId: one.code,
          spendingCategoryId: coffee.code,
          suggested: coffee.code,
        },
      ],
    };
    const reviewed = await previewSpendingClassificationReview(ctx.db, all);
    const reviewedOne = await previewSpendingClassificationReview(
      ctx.db,
      single,
    );
    // Another line at the seller now disagrees; line one still does not.
    await suggest(two.id, tools.id);
    const partial = { ...all, assignments: [all.assignments[0]!] };
    await expect(
      previewSpendingClassificationReview(ctx.db, partial),
    ).rejects.toThrow(/more than one suggested category/u);
    await expect(
      applySpendingClassificationReview(context(), {
        request: all,
        fingerprint: reviewed.fingerprint,
      }),
    ).rejects.toThrow(/Synthetic shop now has more than one suggested/u);

    await suggest(one.id, tools.id);
    await expect(
      previewSpendingClassificationReview(ctx.db, single),
    ).rejects.toThrow(/changed since you saw it/u);
    await expect(
      applySpendingClassificationReview(context(), {
        request: single,
        fingerprint: reviewedOne.fingerprint,
      }),
    ).rejects.toThrow(/changed since you saw it/u);
    // A category someone already confirmed is not a suggestion to accept.
    await executeEntity(context(), {
      action: "update",
      entity: "expense",
      id: one.code,
      data: { spendingCategoryId: coffee.code },
    });
    await expect(
      previewSpendingClassificationReview(ctx.db, single),
    ).rejects.toThrow(/changed since you saw it/u);
    expect(
      (await unconfirmedExpenses(ctx.db, { vendorId: shop.code })).expenses,
    ).toHaveLength(1);
  });

  it("accepts several sellers together, refuses them together, and undoes them exactly", async () => {
    const coffee = await category("coffee");
    const tools = await category("tools");
    const cafe = await seller("cafe");
    const depot = await seller("depot");
    const beans = await line(cafe.purchaseId, 3000n);
    const drill = await line(depot.purchaseId, 2000n);
    const bit = await line(depot.purchaseId, -400n);
    const unsuggested = await line(depot.purchaseId, 100n);
    await suggest(beans.id, coffee.id, "model", 0.4);
    await suggest(drill.id, tools.id, "history", 0.8);
    await suggest(bit.id, tools.id, "model", 0.3);
    const before = await unconfirmedSellers(ctx.db, {});
    // The row has to show the weakest suggestion it would accept.
    expect(
      before.sellers.find((row) => row.vendor?.id === depot.code)?.acceptAll,
    ).toEqual({
      spendingCategoryId: tools.code,
      expenseIds: [drill.code, bit.code],
      sources: ["history", "model"],
      probability: 0.3,
      onlyExpense: null,
    });
    const request = accept(...before.sellers);
    const { fingerprint } = await previewSpendingClassificationReview(
      ctx.db,
      request,
    );
    const saved = await applySpendingClassificationReview(context(), {
      request,
      fingerprint,
    });
    const after = await unconfirmedSellers(ctx.db, {});
    expect(after).toMatchObject({ sellerCount: 1, expenseCount: 1 });
    expect(
      (
        await unconfirmedExpenses(ctx.db, { vendorId: depot.code })
      ).expenses.map(({ id }) => id),
    ).toEqual([unsuggested.code]);
    await applySpendingClassificationReview(context(), saved.undo!);
    expect(await unconfirmedSellers(ctx.db, {})).toEqual(before);

    // A new line makes only the depot disagree, after the preview was read.
    const again = await previewSpendingClassificationReview(ctx.db, request);
    await suggest(unsuggested.id, coffee.id);
    await expect(
      applySpendingClassificationReview(context(), {
        request,
        fingerprint: again.fingerprint,
      }),
    ).rejects.toThrow(/Synthetic depot now has more than one suggested/u);
    expect(await unconfirmedSellers(ctx.db, {})).toMatchObject({
      sellerCount: 2,
      expenseCount: 4,
    });
  });

  it("refuses a manual choice once someone else confirmed the expense", async () => {
    const coffee = await category("coffee");
    const tools = await category("tools");
    const shop = await seller("shop");
    const guessed = await line(shop.purchaseId, 3000n);
    const blank = await line(shop.purchaseId, 2000n);
    await suggest(guessed.id, coffee.id);
    const choose = (
      expenseId: ExpenseShortcode,
      shown: typeof coffee | null,
    ) => ({
      action: "expenseAssignments" as const,
      assignments: [
        {
          expenseId,
          spendingCategoryId: tools.code,
          suggested: shown?.code ?? null,
        },
      ],
    });
    const requests = [choose(guessed.code, coffee), choose(blank.code, null)];
    const reviewed = await Promise.all(
      requests.map((request) =>
        previewSpendingClassificationReview(ctx.db, request),
      ),
    );
    await expect(
      previewSpendingClassificationReview(ctx.db, choose(blank.code, coffee)),
    ).rejects.toThrow(/changed since you saw it/u);
    for (const { code } of [guessed, blank])
      await executeEntity(context(), {
        action: "update",
        entity: "expense",
        id: code,
        data: { spendingCategoryId: coffee.code },
      });
    for (const [index, request] of requests.entries()) {
      await expect(
        previewSpendingClassificationReview(ctx.db, request),
      ).rejects.toThrow(/was confirmed/u);
      await expect(
        applySpendingClassificationReview(context(), {
          request,
          fingerprint: reviewed[index]!.fingerprint,
        }),
      ).rejects.toThrow(/was confirmed/u);
    }
  });

  it("caps accepting sellers at 100 expenses, whatever the page sends", async () => {
    const coffee = await category("coffee");
    const shop = await seller("shop");
    const request = {
      action: "expenseAssignments" as const,
      assignments: Array.from({ length: 101 }, (_, index) => ({
        expenseId: parseShortcodeFor(
          "expense",
          `EXP-ZZ${SHORTCODE_CHARS[Math.floor(index / SHORTCODE_CHARS.length)]}${SHORTCODE_CHARS[index % SHORTCODE_CHARS.length]}`,
        ),
        spendingCategoryId: coffee.code,
      })),
    };
    const accepting = { ...request, acceptAllFrom: [shop.code] };
    await expect(
      previewSpendingClassificationReview(ctx.db, accepting),
    ).rejects.toThrow(/at most 100/u);
    await expect(
      applySpendingClassificationReview(context(), {
        request: accepting,
        fingerprint: "0".repeat(64),
      }),
    ).rejects.toThrow(/at most 100/u);
    // An ordinary assignment keeps its own limit and gets past this check.
    await expect(
      previewSpendingClassificationReview(ctx.db, request),
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: expect.stringContaining(request.assignments[0]!.expenseId),
    });
  });

  it("reads 10,000 expenses without resolving categories once per line", async () => {
    const db = getDb(ctx.db);
    const coffee = await category("coffee");
    const tools = await category("tools");
    const { vendor, purchase, expense } = entitySchema.enum;
    // Every other line is unconfirmed; the first seller holds a third of them.
    const code = (n: string) =>
      sql.raw(`translate(lpad((${n})::text, 5, '0'), '01', 'AB')`);
    await db.execute(sql`WITH v AS (
        INSERT INTO "Vendor" (id, shortcode, name, "spendingProfile")
        SELECT gen_random_uuid(), 'VEN-' || ${code("n")}, 'Synthetic seller ' || n, ${"unspecified"}
        FROM generate_series(1, 700) n RETURNING id, shortcode
      ), p AS (
        INSERT INTO "Purchase" (id, shortcode, "vendorId", date)
        SELECT gen_random_uuid(), 'PUR-' || ${code("n")}, v.id, DATE '2025-01-01' + n % 500
        FROM generate_series(1, 5000) n JOIN v ON v.shortcode =
          'VEN-' || ${code("CASE WHEN n % 3 = 0 THEN 1 ELSE n % 700 + 1 END")}
        RETURNING id, shortcode, date
      ), e AS (
        INSERT INTO "Expense" (id, shortcode, name, "costMinor", date, "lineKind", "costType", future, "purchaseId", "spendingCategoryId")
        SELECT gen_random_uuid(), 'EXP-' || ${code("n * 2 + slot - 1")}, 'Synthetic line', 1000 + n * slot,
          p.date, ${expenseLineKindSchema.enum.principal}, ${"materials"}, false, p.id, CASE WHEN slot = 1 THEN ${coffee.id}::uuid END
        FROM generate_series(1, 5000) n JOIN p ON p.shortcode = 'PUR-' || ${code("n")}
        CROSS JOIN generate_series(1, 2) slot RETURNING id, shortcode, "costMinor", "spendingCategoryId"
      ), a AS (
        INSERT INTO "Answer" ("inputHash", feature, producer, "promptVersion", field, "recordKey", output, "createdAt")
        SELECT 'synthetic:' || e.id, ${HISTORY_CATEGORY_SUGGESTION_FEATURE}, ${answerProducer.enum.source}, '1', 'spendingCategoryId', 'expense:' || e.id,
          jsonb_build_object('outcome', ${suggestionAnswer.enum.guess}::text, 'proposal', jsonb_build_object('confidence', 0.5,
            'value', CASE WHEN e."costMinor" % 4 = 0 THEN ${tools.id} ELSE ${coffee.id} END)), now()
        FROM e WHERE e."spendingCategoryId" IS NULL
      )
      INSERT INTO "Entity" (id, kind, shortcode)
      SELECT id, ${vendor}, shortcode FROM v UNION ALL SELECT id, ${purchase}, shortcode FROM p
      UNION ALL SELECT id, ${expense}, shortcode FROM e`);
    const plan = async (label: string, query: ReturnType<typeof sql>) => {
      const [row] = await unwrapDb(ctx.db).execute(
        sql`EXPLAIN (ANALYZE, FORMAT JSON) ${query}`,
        "objects",
      );
      const [timing] = z
        .array(
          z.object({
            Plan: planNode,
            "Planning Time": z.number(),
            "Execution Time": z.number(),
          }),
        )
        .parse(row?.["QUERY PLAN"]);
      console.info(
        `[EXPLAIN 10k expenses] ${label}: plan ${timing!["Planning Time"].toFixed(0)}ms, run ${timing!["Execution Time"].toFixed(0)}ms`,
      );
      // Time depends on the machine, so assert on work done: each saved answer
      // is read once, and no step scans the finished lines once per line.
      let answers = 0;
      let rescans = 0;
      const inspect = (node: z.infer<typeof planNode>) => {
        if (node["Relation Name"] === "Answer")
          answers += node["Actual Rows"] * node["Actual Loops"];
        if (/^(?:candidate|unconfirmed|line)$/u.test(node["CTE Name"] ?? ""))
          rescans = Math.max(rescans, node["Actual Loops"]);
        node.Plans?.forEach(inspect);
      };
      inspect(timing!.Plan);
      expect(answers).toBeGreaterThan(0);
      expect(answers).toBeLessThanOrEqual(5_000);
      expect(rescans).toBe(1);
    };
    const largest = parseShortcodeFor("vendor", "VEN-AAAAB");
    // Autovacuum may have analyzed Expense while an earlier reset had emptied
    // it. The planner would then expect one row, which is not "none".
    await db.execute(sql`UPDATE pg_class SET reltuples = -1, relpages = 0
      WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'`);
    for (const statistics of ["none", "full"]) {
      if (statistics === "full") await db.execute(sql`ANALYZE`);
      await plan(`sellers, ${statistics} statistics`, unconfirmedSellersSql(0));
      await plan(
        `largest seller, ${statistics} statistics`,
        unconfirmedExpensesSql(largest, 0),
      );
    }
    const page = await unconfirmedSellers(ctx.db, { offset: 50 });
    expect(page).toMatchObject({ sellerCount: 700, expenseCount: 5000 });
    expect(page.sellers).toHaveLength(50);
  }, 120_000);
});
