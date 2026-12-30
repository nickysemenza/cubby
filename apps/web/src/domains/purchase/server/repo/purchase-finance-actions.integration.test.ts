import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { nullableWholeCentToMinor } from "@cubby/schemas/values/money";
import { and, eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { expenseLineRoleClassifier } from "~/domains/expense/server/service/expense-line-role";
import {
  insertPurchaseEventRows,
  updatePurchaseEventWhere,
} from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import {
  createPurchaseEventRecord,
  createPurchaseEventRecords,
} from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { createLedgerParty } from "~/domains/ledger-party/server/repo/ledger-party";
import { splitExpense } from "~/domains/purchase/server/repo/purchase";
import { findOrCreateVendor } from "~/domains/vendor/server/repo/vendor";
import type { DecisionPort } from "~/server/ai/decision-model";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { PURCHASE_IMPORT_EXPENSE_LINE_ROLE_FEATURE } from "~/server/ai/policy/features";
import { unwrapDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { expense, expenseAttribution } from "~/server/db/schema";

import {
  checkLinkExpensesFor,
  explicitlyAttachedProductIds,
  checkSplitFor,
  listLinkExpenseCandidates,
  loadSplitOriginal,
} from "./purchase-finance-actions";
import { attachPurchaseProducts } from "./purchase-products";
import { checkSplitDraft } from "./purchase-split-draft";

const line = {
  date: "2026-09-01",
  lineKind: "principal",
  economicRole: "vendor",
  costType: "materials",
  trade: "other",
} as const;

describe("split and attach checks against the ledger", () => {
  const ctx = withTestDb();

  async function world() {
    const [vendor, otherVendor] = await Promise.all([
      insertWithShortcode(ctx.db, "vendor", { name: "Synthetic Supply" }),
      insertWithShortcode(ctx.db, "vendor", { name: "Synthetic Other Shop" }),
    ]);
    const [target, sameVendor, elsewhere] = await createPurchaseEventRecords(
      ctx.db,
      "purchase",
      [
        { vendorId: vendor.id, date: "2026-09-01" },
        { vendorId: vendor.id, date: "2026-08-01" },
        { vendorId: otherVendor.id, date: "2026-08-02" },
      ],
    );
    const [here, free, sibling, foreign, unpriced] =
      await createPurchaseEventRecords(ctx.db, "expense", [
        {
          ...line,
          name: "Board on this order",
          cost: nullableWholeCentToMinor(5),
          purchaseId: target!.id,
        },
        {
          ...line,
          name: "Free board",
          cost: nullableWholeCentToMinor(12.5),
          purchaseId: null,
        },
        {
          ...line,
          name: "Board on another order of this vendor",
          cost: nullableWholeCentToMinor(0.1),
          purchaseId: sameVendor!.id,
        },
        {
          ...line,
          name: "Board from a different vendor",
          cost: nullableWholeCentToMinor(0.2),
          purchaseId: elsewhere!.id,
        },
        { ...line, name: "Unpriced board", cost: null, purchaseId: null },
      ]);
    return {
      vendor,
      target: target!,
      here: here!,
      free: free!,
      sibling: sibling!,
      foreign: foreign!,
      unpriced: unpriced!,
    };
  }

  it("scopes attach candidates the way the dialog always has", async () => {
    const { target, here, free, sibling, foreign } = await world();
    const names = async (scope: "vendorOrUnattached" | "unattached" | "any") =>
      (
        await listLinkExpenseCandidates(ctx.db, {
          purchaseId: parseShortcodeFor("purchase", target.shortcode),
          scope,
        })
      ).candidates.map((candidate) => candidate.name);

    const vendorOrFree = await names("vendorOrUnattached");
    expect(vendorOrFree).toContain(free.name);
    expect(vendorOrFree).toContain(sibling.name);
    expect(vendorOrFree).not.toContain(foreign.name);
    expect(vendorOrFree).not.toContain(here.name);

    const unattached = await names("unattached");
    expect(unattached).toContain(free.name);
    expect(unattached).not.toContain(sibling.name);

    const any = await names("any");
    expect(any).toContain(foreign.name);
    expect(any).not.toContain(here.name);
  });

  it("words filed and unattached candidates and narrows by search", async () => {
    const { target, sibling } = await world();
    const result = await listLinkExpenseCandidates(ctx.db, {
      purchaseId: parseShortcodeFor("purchase", target.shortcode),
      scope: "any",
      search: "another order",
    });
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]).toMatchObject({
      id: sibling.shortcode,
      filed: true,
      current: "Synthetic Supply",
    });
  });

  it("totals an attach selection in whole cents and flags what would move", async () => {
    const { target, free, sibling, foreign, unpriced } = await world();
    const check = await checkLinkExpensesFor(ctx.db, {
      purchaseId: parseShortcodeFor("purchase", target.shortcode),
      expenseIds: [free, sibling, foreign, unpriced].map((row) =>
        parseShortcodeFor("expense", row.shortcode),
      ),
    });
    expect(check.reason).toBeNull();
    expect(check.selectedTotal).toBe(12.8);
    expect(check.resultingTotal).toBe(17.8);
    expect(check.movedCount).toBe(2);
    expect(check.note).toMatch(/1 without a cost/);
    expect(check.confirm).toMatch(/2 expenses/);
  });

  it("refuses an expense already on the purchase", async () => {
    const { target, here } = await world();
    const already = await checkLinkExpensesFor(ctx.db, {
      purchaseId: parseShortcodeFor("purchase", target.shortcode),
      expenseIds: [parseShortcodeFor("expense", here.shortcode)],
    });
    expect(already.expenseIds).toBeNull();
    expect(already.reason).toMatch(/already on this purchase/);
  });

  it("hides only explicitly attached products, not ones derived from expenses", async () => {
    const { target } = await world();
    const brandId = await findOrCreateVendor(ctx.db, "Synthetic");
    const [attached, derived] = await Promise.all([
      insertWithShortcode(ctx.db, "product", {
        name: "Attached sample",
        brandId,
      }),
      insertWithShortcode(ctx.db, "product", {
        name: "Derived sample",
        brandId,
      }),
    ]);
    await createPurchaseEventRecord(ctx.db, "expense", {
      ...line,
      name: "Itemized line",
      cost: 300n,
      purchaseId: target.id,
      productId: derived.id,
      productQuantity: 1,
    });
    await attachPurchaseProducts(ctx.db, target.id, [attached.id], ctx.actor);
    const hidden = await explicitlyAttachedProductIds(
      ctx.db,
      parseShortcodeFor("purchase", target.shortcode),
    );
    expect([...hidden]).toEqual([attached.shortcode]);
  });

  describe("a split the form accepts is a split the write accepts", () => {
    const roleDecision =
      (selectedRole: string): DecisionPort =>
      async (request) => {
        const roleChoices: readonly string[] =
          PURCHASE_IMPORT_EXPENSE_LINE_ROLE_FEATURE.choices;
        const selectedIndex = roleChoices.indexOf(selectedRole);
        if (selectedIndex < 0)
          throw new Error(`Missing role choice: ${selectedRole}`);
        const choices = Object.keys(request.questions.selection.criteria);
        return {
          answers: {
            selection: {
              type: "choice",
              choice: `c${selectedIndex}`,
              confidence: 0.99,
              probabilities: Object.fromEntries(
                choices.map((key) => [
                  key,
                  key === `c${selectedIndex}`
                    ? 0.99
                    : 0.01 / (choices.length - 1),
                ]),
              ),
            },
          },
        };
      };
    const checkSplit = (
      input: Parameters<typeof checkSplitFor>[1],
      decisionPort?: DecisionPort,
    ) =>
      checkSplitFor(
        ctx.db,
        input,
        ctx.actor,
        expenseLineRoleClassifier(
          decisionPort ??
            (async (request) => {
              const evidence = JSON.parse(request.state) as { name: string };
              const role = /shipping/i.test(evidence.name)
                ? "shipping"
                : "principal";
              return roleDecision(role)(request);
            }),
        ),
      );
    async function original(cost: number) {
      const vendor = await insertWithShortcode(ctx.db, "vendor", {
        name: "Synthetic split vendor",
      });
      const purchase = await createPurchaseEventRecord(ctx.db, "purchase", {
        vendorId: vendor.id,
        date: "2026-09-01",
      });
      return createPurchaseEventRecord(ctx.db, "expense", {
        ...line,
        name: "Sample kit",
        cost: nullableWholeCentToMinor(cost),
        purchaseId: purchase.id,
      });
    }
    const draft = (name: string, cost: string) => ({
      name,
      cost,
      costType: "materials" as const,
      trade: "other" as const,
      projectId: "",
      keepProduct: false,
      productQuantity: "",
    });
    const principalDraft = (name: string, cost: string) => ({
      ...draft(name, cost),
      lineKind: "principal" as const,
    });

    it("conserves cents where floating point would not (0.1 + 0.2)", async () => {
      const source = await original(0.3);
      const check = checkSplitDraft(
        await loadSplitOriginal(
          ctx.db,
          parseShortcodeFor("expense", source.shortcode),
        ),
        {
          expenseId: parseShortcodeFor("expense", source.shortcode),
          parts: [principalDraft("A", "0.1"), principalDraft("B", "0.2")],
        },
      );
      expect(check.reason).toBeNull();
      if (!check.split) throw new Error("expected a split body");
      const result = await splitExpense(ctx.db, check.split, ctx.actor);
      expect(
        result.items.reduce(
          (sum, item) => sum + Math.round((item.cost ?? 0) * 100),
          0,
        ),
      ).toBe(30);
    });

    it("refuses a one-cent mismatch in the check and in the write alike", async () => {
      const source = await original(0.3);
      const code = parseShortcodeFor("expense", source.shortcode);
      const check = checkSplitDraft(await loadSplitOriginal(ctx.db, code), {
        expenseId: code,
        parts: [principalDraft("A", "0.1"), principalDraft("B", "0.21")],
      });
      expect(check.split).toBeNull();
      expect(check.delta).toBe(0.01);
      await expect(
        splitExpense(
          ctx.db,
          {
            expenseId: code,
            parts: [
              {
                ...principalDraft("A", "0.1"),
                cost: 0.1,
                projectId: null,
                productId: null,
                productQuantity: null,
              },
              {
                ...principalDraft("B", "0.21"),
                cost: 0.21,
                projectId: null,
                productId: null,
                productQuantity: null,
              },
            ],
          },
          ctx.actor,
        ),
      ).rejects.toThrow(/exactly/);
      const live = await unwrapDb(ctx.db)
        .select({ id: expense.id })
        .from(expense)
        .where(
          and(eq(expense.shortcode, source.shortcode), notDeleted(expense)),
        );
      expect(live).toHaveLength(1);
    });

    it("refuses a project that does not exist, as the write would", async () => {
      const source = await original(10);
      const code = parseShortcodeFor("expense", source.shortcode);
      const check = await checkSplit({
        expenseId: code,
        parts: [
          { ...principalDraft("A", "4"), projectId: "PRJ-ZZZZ" },
          principalDraft("B", "6"),
        ],
      });
      expect(check.split).toBeNull();
      expect(check.reason).toMatch(/^Part 1:/);
    });

    it("refuses a part with no resolvable trade, as the write would", async () => {
      const source = await original(10);
      const code = parseShortcodeFor("expense", source.shortcode);
      const parts = [
        { ...principalDraft("A", "4"), trade: null },
        { ...principalDraft("B", "6"), trade: null },
      ];
      const check = await checkSplit({ expenseId: code, parts });
      expect(check.split).toBeNull();
      expect(check.reason).toMatch(/requires a trade/);
      await expect(
        splitExpense(
          ctx.db,
          {
            expenseId: code,
            parts: parts.map((part) => ({
              ...part,
              cost: Number(part.cost),
              projectId: null,
              productId: null,
              productQuantity: null,
            })),
          },
          ctx.actor,
        ),
      ).rejects.toThrow(/requires a trade/);
    });

    it("accepts parts the write accepts", async () => {
      const source = await original(10);
      const code = parseShortcodeFor("expense", source.shortcode);
      const check = await checkSplit({
        expenseId: code,
        parts: [principalDraft("A", "4"), principalDraft("B", "6")],
      });
      expect(check.reason).toBeNull();
      expect(check.split).not.toBeNull();
    });

    it("refuses a moved Expense after role classification even when the costs still balance", async () => {
      const source = await original(10);
      const { target } = await world();
      const expenseId = parseShortcodeFor("expense", source.shortcode);
      const classify = vi.fn(async () => {
        await updatePurchaseEventWhere(
          ctx.db,
          "expense",
          { purchaseId: target.id },
          eq(expense.id, source.id),
          ctx.actor,
        );
        return "principal" as const;
      });
      await expect(
        splitExpense(
          ctx.db,
          {
            expenseId,
            parts: [4, 6].map((cost, i) => ({
              costType: line.costType,
              trade: line.trade,
              name: "Replacement " + i,
              cost,
              projectId: null,
              productId: null,
              productQuantity: null,
              ...(i ? { lineKind: "principal" as const } : {}),
            })),
          },
          ctx.actor,
          classify,
        ),
      ).rejects.toThrow(/changed while/);
      expect(classify).toHaveBeenCalledTimes(1);
      const live = await unwrapDb(ctx.db)
        .select({ id: expense.id, purchaseId: expense.purchaseId })
        .from(expense)
        .where(and(notDeleted(expense), eq(expense.id, source.id)));
      expect(live).toEqual([{ id: source.id, purchaseId: target.id }]);
    });

    it("writes the roles decided by the check exactly once", async () => {
      const source = await original(10);
      const code = parseShortcodeFor("expense", source.shortcode);
      let calls = 0;
      const decisionPort: DecisionPort = async (request) => {
        calls += 1;
        const evidence = JSON.parse(request.state) as { name: string };
        const role = /shipping/i.test(evidence.name) ? "shipping" : "principal";
        return roleDecision(role)(request);
      };
      const check = await checkSplit(
        {
          expenseId: code,
          parts: [draft("Goods", "8"), draft("Shipping", "2")],
        },
        decisionPort,
      );
      expect(check.split?.parts.map(({ lineKind }) => lineKind)).toEqual([
        "principal",
        "shipping",
      ]);
      expect(calls).toBe(2);
      if (!check.split) throw new Error("expected a valid split");
      const classifyWrite = vi.fn(async () => {
        throw new Error("The writer must use the reviewed roles");
      });
      const { items } = await splitExpense(
        ctx.db,
        check.split,
        ctx.actor,
        classifyWrite,
      );
      expect(classifyWrite).not.toHaveBeenCalled();
      expect(
        Object.fromEntries(items.map(({ name, lineKind }) => [name, lineKind])),
      ).toEqual({
        Goods: "principal",
        Shipping: "shipping",
      });
      expect(items).toHaveLength(2);
    });

    it("refuses splitting without a Purchase before asking for a role", async () => {
      const source = await createPurchaseEventRecord(ctx.db, "expense", {
        ...line,
        name: "Unattached expense",
        cost: 1000n,
        purchaseId: null,
      });
      const code = parseShortcodeFor("expense", source.shortcode);
      const parts = [draft("Goods", "4"), draft("Delivery", "6")];
      const decisionPort: DecisionPort = vi.fn(async () => {
        throw new Error("Decision should not run for an invalid split");
      });
      const check = await checkSplit({ expenseId: code, parts }, decisionPort);
      expect(check.split).toBeNull();
      expect(check.reason).not.toBeNull();
      await expect(
        splitExpense(
          ctx.db,
          {
            expenseId: code,
            parts: parts.map((part) => ({
              ...part,
              cost: Number(part.cost),
              projectId: null,
              productId: null,
              productQuantity: null,
            })),
          },
          ctx.actor,
          expenseLineRoleClassifier(decisionPort),
        ),
      ).rejects.toThrow("no purchase attached");
      expect(decisionPort).not.toHaveBeenCalled();
    });

    it("allows a categorized principal to split into an uncategorized shipping part", async () => {
      const category = await insertWithShortcode(ctx.db, "spendingCategory", {
        name: "Split category",
      });
      const source = await createPurchaseEventRecord(ctx.db, "expense", {
        ...line,
        name: "Categorized goods",
        cost: 1000n,
        purchaseId: (
          await createPurchaseEventRecord(ctx.db, "purchase", {
            vendorId: (
              await insertWithShortcode(ctx.db, "vendor", {
                name: "Synthetic categorized split vendor",
              })
            ).id,
            date: "2026-09-01",
          })
        ).id,
        spendingCategoryId: category.id,
      });
      const code = parseShortcodeFor("expense", source.shortcode);
      const parts = [draft("Item", "8"), draft("Shipping", "2")];
      const check = await checkSplit({ expenseId: code, parts });
      expect(check.reason).toBeNull();
      if (!check.split) throw new Error("expected a valid split");
      const result = await splitExpense(ctx.db, check.split, ctx.actor);
      expect(result.items).toHaveLength(2);
      expect(
        result.items.find((item) => item.name === "Shipping"),
      ).toMatchObject({ lineKind: "shipping", spendingCategoryId: null });
      expect(result.items.find((item) => item.name === "Item")).toMatchObject({
        lineKind: "principal",
        spendingCategoryId: category.shortcode,
      });
    });

    it("asks for an attribution choice instead of defaulting one", async () => {
      const source = await original(10);
      const code = parseShortcodeFor("expense", source.shortcode);
      const person = await createLedgerParty(
        ctx.db,
        { name: "Synthetic member", kind: "member", notes: null },
        ctx.actor,
      );
      if (!person.entityId) throw new Error("expected party");
      await insertPurchaseEventRows(ctx.db, "ExpenseAttribution", {
        expenseId: source.id,
        role: "funder",
        ledgerPartyId: person.entityId,
        weight: 1,
      });
      const loaded = await loadSplitOriginal(ctx.db, code);
      expect(loaded.hasAttribution).toBe(true);
      const parts = [principalDraft("A", "4"), principalDraft("B", "6")];
      const undecided = checkSplitDraft(loaded, { expenseId: code, parts });
      expect(undecided.needsAttributionPolicy).toBe(true);
      expect(undecided.split).toBeNull();
      const decided = checkSplitDraft(loaded, {
        expenseId: code,
        parts,
        attributionPolicy: "inherit",
      });
      if (!decided.split) throw new Error("expected a split body");
      const split = decided.split;
      const snapshot = async () => ({
        lines: await unwrapDb(ctx.db)
          .select()
          .from(expense)
          .orderBy(expense.id),
        shares: await unwrapDb(ctx.db)
          .select()
          .from(expenseAttribution)
          .orderBy(expenseAttribution.expenseId),
      });
      const before = await snapshot();
      const rollback = new Error("Abort enclosing edit");
      await expect(
        withTransactionDatabase(ctx.db, async (tx) => {
          const staged = await splitExpense(tx, split, ctx.actor);
          expect(staged.conservation).toEqual({
            originalCost: 10,
            partsSum: 10,
            delta: 0,
          });
          expect(staged.items).toHaveLength(2);
          throw rollback;
        }),
      ).rejects.toBe(rollback);
      expect(await snapshot()).toEqual(before);
      const result = await splitExpense(ctx.db, split, ctx.actor);
      expect(result.items).toHaveLength(2);
      // The parts inherit live copies; the original's own share goes with it.
      const shares = await unwrapDb(ctx.db)
        .select({
          expenseId: expenseAttribution.expenseId,
          deletedAt: expenseAttribution.deletedAt,
        })
        .from(expenseAttribution);
      expect(shares.filter((share) => share.expenseId === source.id)).toEqual([
        { expenseId: source.id, deletedAt: expect.any(Date) },
      ]);
      expect(
        shares.filter(
          (share) => share.expenseId !== source.id && share.deletedAt === null,
        ),
      ).toHaveLength(2);
    });
  });
});
