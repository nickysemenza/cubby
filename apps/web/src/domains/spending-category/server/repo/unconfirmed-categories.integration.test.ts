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
import { sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { HISTORY_CATEGORY_SUGGESTION_FEATURE } from "~/domains/expense/server/repo/expense-category-suggestion-sql";
import { createPurchaseEventRecord } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { FIELD_SUGGESTION_FEATURE } from "~/server/ai/policy/features";
import { getDb, unwrapDb } from "~/server/db/helpers/core";
import { answer } from "~/server/db/tables/field-provenance";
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
          proposal: { value, label: null, confidence, runnerUp: null },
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
          amount: 180,
          unsuggestedCount: 0,
          acceptAll: null,
          suggestions: expect.arrayContaining([
            {
              spendingCategoryId: coffee.code,
              name: "Synthetic coffee",
              expenseCount: 1,
            },
            {
              spendingCategoryId: tools.code,
              name: "Synthetic tools",
              expenseCount: 1,
            },
          ]),
        },
        {
          vendor: { id: small.code, name: "Synthetic small" },
          expenseCount: 2,
          amount: 25,
          unsuggestedCount: 1,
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
              expenseCount: 1,
            },
          ],
        },
        expect.objectContaining({
          vendor: null,
          expenseCount: 1,
          amount: 1,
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
      source: "history",
      probability: 0.6,
    });
    // The line without a suggestion is never part of accepting them all.
    expect(opened.seller?.acceptAll?.expenseIds).toEqual([first.code]);
    const mixed = await unconfirmedExpenses(ctx.db, { vendorId: refunds.code });
    expect(mixed.seller?.acceptAll).toBeNull();
    expect(
      mixed.expenses.find(({ id }) => id === charge.code)?.suggestion,
    ).toMatchObject({ source: "model", probability: 0.4 });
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
          `EXP-${String(index).padStart(4, "2").replaceAll("0", "A").replaceAll("1", "B")}`,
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
    ).rejects.not.toThrow(/at most 100/u);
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
