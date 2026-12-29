import { systemActor } from "@cubby/schemas/context";
import {
  parseEntityId,
  parseShortcodeFor,
  userId,
} from "@cubby/schemas/identifiers";
import { isBrowserReviewHeld } from "@cubby/schemas/purchase-import";
import { ingestRetailerCaptureInput } from "@cubby/schemas/retailer-capture";
import { tradeSchema } from "@cubby/schemas/task-fields";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { and, asc, eq, like, sql } from "drizzle-orm";
import { omit } from "es-toolkit";
import { buildKernelContext } from "tooling/scenarios/context";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { createPurchaseEventRecords } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { answerNeedsYouQuestion } from "~/domains/needs-you/server/repo/answer-needs-you";
import { readRecordTrace } from "~/domains/observability/server/repo/record-trace";
import { readCaptureConvergenceReceipt } from "~/domains/purchase-import/server/operations/capture-convergence";
import { ingestRetailerCapture } from "~/domains/purchase-import/server/operations/ingest-retailer-capture";
import { orderEventKey } from "~/domains/purchase-money/server/policy/payment-keys";
import { prepareDeletedPurchaseReimport } from "~/domains/purchase-money/server/repo/deleted-purchase-reimport";
import { recordUndoneOrder } from "~/domains/purchase-money/server/repo/itemization-undo";
import { commitOrderEvidence } from "~/domains/purchase-money/server/repo/order-purchase-settlement";
import { readItemizations } from "~/domains/purchase-money/server/repo/purchase-itemization";
import { settleOrderEvidence } from "~/domains/purchase-money/server/repo/settle-order-evidence";
import { undoRepairWrite } from "~/domains/retailer-capture/server/operations/save-order-page";
import { releaseHeldReceipt } from "~/domains/retailer-capture/server/repo/held-receipts";
import { readUndoableWrites } from "~/domains/retailer-capture/server/repo/repair-writes";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  expense,
  externalSource,
  financialTransaction,
  financialTransactionAllocation,
  needsYouQuestion,
  purchase,
  sourceOrderObservation,
} from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { decision } from "~/server/db/tables/field-provenance";
import { systemPrincipal } from "~/server/http/authenticate";

import { importsHandlers } from "./imports.server";

const DAY = "2026-02-03";

// Every member, store, order and amount here is synthetic.
const UNCORROBORATED = "Held by the Browser Companion: uncorroborated.";

describe("settling receipts ingested over MCP", () => {
  const ctx = withTestDb();
  const q = () => repositoryQueries(ctx.db);

  async function household() {
    const party = await insert(ctx.db, "ledgerParty", {
      kind: "member",
      userId: userId.parse(ctx.actor.userId),
      name: "Synthetic member",
    });
    const vendor = await insert(ctx.db, "vendor", { name: "Synthetic store" });
    return { party, vendor };
  }
  type Household = Awaited<ReturnType<typeof household>>;

  const order = (
    { vendor }: Household,
    orderId: string,
    options: { printedGrandTotal?: number } = {},
  ) => ({
    vendorId: parseShortcodeFor("vendor", vendor.shortcode),
    source: { externalKey: `synthetic:${orderId}` },
    orderId,
    orderedAt: DAY,
    currency: "USD",
    printedGrandTotal: options.printedGrandTotal ?? 20,
    lines: [
      { title: `Pine mug ${orderId}`, amount: 12, lineKind: "principal" },
      { title: `Oak tray ${orderId}`, amount: 8, lineKind: "principal" },
    ],
    payments: [{ amount: 20, tender: "card", cardLastFour: "4242" }] as {
      amount: number;
      tender: string;
      cardLastFour?: string;
    }[],
  });
  type Order = ReturnType<typeof order> & Record<string, unknown>;
  const input = (...orders: Order[]) =>
    ingestRetailerCaptureInput.parse({ orders });

  async function ingest(...orders: Order[]) {
    const result = await importsHandlers.operations.ingestRetailerCapture({
      data: input(...orders),
      request: {
        principal: systemPrincipal(
          buildKernelContext(ctx.db, ctx.actor.userId),
        ),
        headers: new Headers(),
        signal: new AbortController().signal,
      },
    });
    if (!result.ok) throw new Error(result.error.message);
    return result.data;
  }
  const purchases = () =>
    q()
      .select()
      .from(purchase)
      .where(notDeleted(purchase))
      .orderBy(asc(purchase.orderId));
  const observations = () => q().select().from(sourceOrderObservation);

  it("books each ready order and names its purchase", async () => {
    const home = await household();
    const { items } = await ingest(
      order(home, "TEST-1"),
      order(home, "TEST-2"),
    );
    const booked = await purchases();
    expect(booked.map((row) => row.orderId)).toEqual(["TEST-1", "TEST-2"]);
    expect(items).toMatchObject(
      booked.map((row) => ({
        status: "ingested",
        settlementStatus: "settled",
        settlementReason: null,
        purchaseId: row.shortcode,
      })),
    );
    const lines = await q()
      .select({ cost: expense.cost })
      .from(expense)
      .where(and(eq(expense.purchaseId, booked[0]!.id), notDeleted(expense)));
    expect(lines.map((line) => line.cost)).toEqual(
      expect.arrayContaining([1200n, 800n]),
    );
    expect(lines).toHaveLength(2);
    // Nothing in the call proves that the agent read a page.
    expect((await observations()).map(({ route }) => route)).toEqual([
      null,
      null,
    ]);
  });

  it("keeps the other orders and all evidence when one order fails", async () => {
    const home = await household();
    await getDb(ctx.db).execute(sql`
      CREATE FUNCTION refuse_synthetic_order() RETURNS trigger AS $$
      BEGIN
        IF NEW."orderId" = 'TEST-2' THEN
          RAISE EXCEPTION 'synthetic failure';
        END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`);
    await getDb(ctx.db).execute(sql`
      CREATE TRIGGER refuse_synthetic_order BEFORE INSERT ON "Purchase"
      FOR EACH ROW EXECUTE FUNCTION refuse_synthetic_order()`);
    const batch = ["TEST-1", "TEST-2", "TEST-3"].map((id) => order(home, id));
    const failed = await ingest(...batch);
    expect(failed.items.map((item) => item.settlementStatus)).toEqual([
      "settled",
      "failed",
      "settled",
    ]);
    expect(failed.items[1]).toMatchObject({
      settlementReason: expect.stringMatching(/replay/iu),
      purchaseId: null,
    });
    expect(await observations()).toHaveLength(3);
    expect(await purchases()).toHaveLength(2);

    await getDb(ctx.db).execute(
      sql`DROP TRIGGER refuse_synthetic_order ON "Purchase"`,
    );
    const replay = await ingest(...batch);
    expect(replay.replayedCount).toBe(3);
    expect(replay.items.map((item) => item.settlementStatus)).toEqual([
      "already_settled",
      "settled",
      "already_settled",
    ]);
    expect(replay.items[0]!.purchaseId).toBe(failed.items[0]!.purchaseId);
    expect(await purchases()).toHaveLength(3);
    expect(await observations()).toHaveLength(3);
  });

  it("settles an identical replay that an earlier capture left unbound", async () => {
    const home = await household();
    await ingestRetailerCapture(
      ctx.db,
      ctx.actor,
      home.party.id,
      input(order(home, "TEST-1")),
    );
    expect(await purchases()).toHaveLength(0);
    const { items } = await ingest(order(home, "TEST-1"));
    const [booked] = await purchases();
    expect(items).toMatchObject([
      {
        status: "replayed",
        settlementStatus: "settled",
        purchaseId: booked!.shortcode,
      },
    ]);
  });

  it("books one order once when a batch repeats it", async () => {
    const home = await household();
    const { items } = await ingest(
      order(home, "TEST-1"),
      order(home, "TEST-1"),
    );
    expect(items.map((item) => item.settlementStatus)).toEqual([
      "settled",
      "already_settled",
    ]);
    expect(await purchases()).toHaveLength(1);
  });

  it("never settles an unready, held or undone order", async () => {
    const home = await household();
    const unready = await ingest(
      order(home, "TEST-1", { printedGrandTotal: 21 }),
    );
    expect(unready.items).toMatchObject([
      {
        settlementStatus: "needs_review",
        settlementReason: "sum_mismatch",
        purchaseId: null,
      },
    ]);

    await ingestRetailerCapture(
      ctx.db,
      ctx.actor,
      home.party.id,
      input(order(home, "TEST-2")),
      { reviewHold: { detail: "Synthetic hold" } },
    );
    const held = await ingest(order(home, "TEST-2"));
    expect(held.items).toMatchObject([
      { settlementStatus: "held", purchaseId: null },
    ]);

    const undone = await insert(ctx.db, "purchase", {
      vendorId: home.vendor.id,
      date: DAY,
    });
    await recordUndoneOrder(
      ctx.db,
      ctx.actor,
      { orderId: "TEST-3" },
      {
        purchaseId: undone.id,
        receiptRef: "synthetic",
        vendorId: home.vendor.id,
        ledgerPartyId: home.party.id,
        totalMinor: 2000,
        date: DAY,
      },
    );
    const waiting = await ingest(order(home, "TEST-3"));
    expect(waiting.items).toMatchObject([
      {
        settlementStatus: "waiting",
        settlementReason: "itemization_undone",
        purchaseId: null,
      },
    ]);
    expect((await purchases()).map((row) => row.id)).toEqual([undone.id]);
  });

  const hold = (home: Household, id: string) =>
    ingestRetailerCapture(
      ctx.db,
      ctx.actor,
      home.party.id,
      input(order(home, id)),
      { reviewHold: { detail: UNCORROBORATED } },
    );

  it("keeps a changed copy of a held receipt held, and files nothing for its order", async () => {
    const home = await household();
    const item = await insert(ctx.db, "product", { name: "Synthetic mug" });
    await hold(home, "TEST-1");
    const orderDecisions = () =>
      q()
        .select({ subject: decision.subject })
        .from(decision)
        .where(like(decision.subject, "purchaseEvent:%"));
    const before = await orderDecisions();
    const base = order(home, "#test-1");
    const { items } = await ingest({
      ...base,
      lines: [{ ...base.lines[0]!, title: "Pine mug, glazed" }, base.lines[1]!],
      productResolutions: [
        {
          kind: "existing",
          lineIndex: 0,
          productId: parseShortcodeFor("product", item.shortcode),
        },
      ],
    });
    expect(items).toMatchObject([
      { status: "ingested", settlementStatus: "held", purchaseId: null },
    ]);
    expect(await purchases()).toEqual([]);
    expect(await orderDecisions()).toEqual(before);

    // Once the member released both copies, the order books once.
    const member = {
      ledgerPartyId: home.party.id,
      userId: userId.parse(ctx.actor.userId),
    };
    for (const { id } of await observations())
      await releaseHeldReceipt(ctx.db, ctx.actor, member, id);
    expect(await purchases()).toHaveLength(1);
  });

  it("does not hold a booked receipt over a later held copy", async () => {
    const home = await household();
    const first = await ingest(order(home, "TEST-1"));
    const other = order(home, "TEST-1");
    await ingestRetailerCapture(
      ctx.db,
      ctx.actor,
      home.party.id,
      input({ ...other, source: { externalKey: "synthetic:other" } }),
      { reviewHold: { detail: "Synthetic hold" } },
    );
    expect((await ingest(order(home, "TEST-1"))).items).toMatchObject([
      {
        settlementStatus: "already_settled",
        purchaseId: first.items[0]!.purchaseId,
      },
    ]);
  });

  it("reports a booked order that lost an item, and books nothing again", async () => {
    const home = await household();
    const first = await ingest(order(home, "TEST-1"));
    const [line] = await q().select().from(expense).where(notDeleted(expense));
    await q()
      .update(expense)
      .set({ deletedAt: new Date() })
      .where(eq(expense.id, line!.id));
    expect((await ingest(order(home, "TEST-1"))).items).toMatchObject([
      {
        settlementStatus: "conflict",
        settlementReason: expect.stringMatching(/removed/u),
        purchaseId: first.items[0]!.purchaseId,
      },
    ]);
    expect(await costs()).toHaveLength(1);
  });

  it.each(["moved", "deleted"])(
    "books nothing again once every item was %s",
    async (change) => {
      const home = await household();
      await ingest(order(home, "TEST-1"));
      const elsewhere = await insert(ctx.db, "purchase", {
        vendorId: home.vendor.id,
        date: DAY,
      });
      await q()
        .update(expense)
        .set(
          change === "moved"
            ? { purchaseId: elsewhere.id }
            : { deletedAt: new Date() },
        )
        .where(notDeleted(expense));
      const before = await costs();
      const base = order(home, "TEST-1");
      const recaptured = { ...base, source: { externalKey: "synthetic:new" } };
      for (const again of [base, recaptured])
        expect((await ingest(again)).items).toMatchObject([
          { settlementStatus: "conflict" },
        ]);
      await settleOrderEvidence(ctx.db, await observations(), {
        actor: ctx.actor,
      });
      expect(await costs()).toEqual(before);
    },
  );

  it("books nothing again when moved items were bound before line decisions", async () => {
    const home = await household();
    await ingest(order(home, "TEST-1"));
    const [booked] = await observations();
    const live = await q().select().from(expense).where(notDeleted(expense));
    // Older evidence names its Expenses on the receipt itself.
    await q()
      .update(sourceOrderObservation)
      .set({
        productBindings: booked!.productBindings.map((binding, index) => ({
          ...binding,
          legacyExpenseId: live[index]!.id,
        })),
      })
      .where(eq(sourceOrderObservation.id, booked!.id));
    const lineRecords = like(decision.slot, "line-record:%");
    await q()
      .insert(decision)
      .values(
        (await q().select().from(decision).where(lineRecords)).map((row) => ({
          ...omit(row, ["id", "at"]),
          kind: "release" as const,
          value: null,
        })),
      );
    const elsewhere = await insert(ctx.db, "purchase", {
      vendorId: home.vendor.id,
      date: DAY,
    });
    await q().update(expense).set({ purchaseId: elsewhere.id });
    const before = await costs();
    const recaptured = {
      ...order(home, "TEST-1"),
      source: { externalKey: "synthetic:new" },
    };
    expect((await ingest(recaptured)).items).toMatchObject([
      { settlementStatus: "conflict" },
    ]);
    expect(await costs()).toEqual(before);
  });

  it("reports a changed copy of an order that lost an item", async () => {
    const home = await household();
    await ingest(order(home, "TEST-1"));
    const [line] = await q().select().from(expense).where(notDeleted(expense));
    await q()
      .update(expense)
      .set({ deletedAt: new Date() })
      .where(eq(expense.id, line!.id));
    const { items } = await ingest({
      ...order(home, "TEST-1"),
      source: { externalKey: "synthetic:new" },
    });
    expect(items).toMatchObject([{ settlementStatus: "conflict" }]);
    expect(await costs()).toHaveLength(1);
  });

  it("says so when the order's purchase was deleted", async () => {
    const home = await household();
    await ingest(order(home, "TEST-1"));
    await q().update(expense).set({ deletedAt: new Date() });
    await q().update(purchase).set({ deletedAt: new Date() });
    expect((await ingest(order(home, "TEST-1"))).items).toMatchObject([
      {
        settlementStatus: "conflict",
        settlementReason: expect.stringMatching(/deleted/u),
        purchaseId: null,
      },
    ]);
    expect(await purchases()).toEqual([]);
  });

  describe("at a sibling retailer", () => {
    async function siblings() {
      const home = await household();
      const [parent, child] = await Promise.all(
        ["amazon.com", "wholefoodsmarket.com"].map((domain) =>
          insert(ctx.db, "vendor", {
            name: `Synthetic ${domain}`,
            website: `https://${domain}`,
          }),
        ),
      );
      const at = (vendor: typeof parent) => ({ ...home, vendor: vendor! });
      return { parent: at(parent), child: at(child) };
    }

    it("links a sibling's held copy once the other one is released", async () => {
      const { parent, child } = await siblings();
      // The booked order needs an owner before a sibling's copy may join it.
      const account = await insert(ctx.db, "vendorAccount", {
        vendorId: parent.vendor.id,
        ledgerPartyId: parent.party.id,
      });
      const held = { reviewHold: { detail: UNCORROBORATED } };
      for (const copy of [
        { ...order(parent, "TEST-1"), vendorAccountId: account.shortcode },
        order(child, "TEST-1"),
      ])
        await ingestRetailerCapture(
          ctx.db,
          ctx.actor,
          parent.party.id,
          input(copy),
          held,
        );
      const originals = await observations();
      expect(originals).toHaveLength(2);
      const first = originals.find(
        ({ vendorId }) => vendorId === parent.vendor.id,
      );
      expect(first).toBeDefined();
      await releaseHeldReceipt(
        ctx.db,
        ctx.actor,
        {
          ledgerPartyId: parent.party.id,
          userId: userId.parse(ctx.actor.userId),
        },
        first!.id,
      );
      const [booked, ...rest] = await purchases();
      expect(rest).toEqual([]);
      expect(
        (await observations()).map(({ id, purchaseId }) => ({
          id,
          purchaseId,
        })),
      ).toEqual(
        expect.arrayContaining(
          originals.map(({ id }) => ({ id, purchaseId: booked!.id })),
        ),
      );
      expect(await costs()).toHaveLength(2);
    });

    it("books nothing again once the order's items were moved", async () => {
      const { parent, child } = await siblings();
      await ingest(order(parent, "TEST-1"));
      const elsewhere = await insert(ctx.db, "purchase", {
        vendorId: parent.vendor.id,
        date: DAY,
      });
      await q()
        .update(purchase)
        .set({ purchaserOverrideId: parent.party.id })
        .where(eq(purchase.orderId, "TEST-1"));
      await q().update(expense).set({ purchaseId: elsewhere.id });
      const before = await costs();
      expect((await ingest(order(child, "TEST-1"))).items).toMatchObject([
        { settlementStatus: "conflict" },
      ]);
      expect(await costs()).toEqual(before);
    });

    it("waits for the owner of an order that a sibling holds", async () => {
      const { parent, child } = await siblings();
      await ingest(order(parent, "TEST-1"));
      await q().update(purchase).set({ purchaserOverrideId: null });
      expect((await ingest(order(child, "TEST-1"))).items).toMatchObject([
        {
          settlementStatus: "conflict",
          settlementReason: expect.stringMatching(/no owner/u),
          purchaseId: null,
        },
      ]);
      expect(await costs()).toHaveLength(2);
      expect(await q().select().from(needsYouQuestion)).toEqual([]);

      await q().update(purchase).set({ purchaserOverrideId: parent.party.id });
      expect((await ingest(order(child, "TEST-1"))).items).toMatchObject([
        { settlementStatus: "settled" },
      ]);
      expect(await costs()).toHaveLength(2);
      expect(await purchases()).toHaveLength(1);
    });

    it("says when the order itself names no owner", async () => {
      const { parent, child } = await siblings();
      await ingest(order(parent, "TEST-1"));
      await ingestRetailerCapture(
        ctx.db,
        ctx.actor,
        child.party.id,
        input(order(child, "TEST-1")),
      );
      const [unowned] = await q()
        .update(sourceOrderObservation)
        .set({ ledgerPartyId: null })
        .where(eq(sourceOrderObservation.vendorId, child.vendor.id))
        .returning();
      const settle = () =>
        settleOrderEvidence(ctx.db, [unowned!], { actor: ctx.actor });
      expect(await settle()).toMatchObject([
        {
          status: "conflict",
          error: expect.stringMatching(/^This order has no owner/u),
        },
      ]);
      expect(await purchases()).toHaveLength(1);
    });
  });

  it("answers which purchase an order is only once its held copy is released", async () => {
    const home = await household();
    const target = await bankPurchase(home);
    await bankPurchase(home);
    await ingest(order(home, "TEST-1"));
    const [card] = await q().select().from(needsYouQuestion);
    const answer = () =>
      answerNeedsYouQuestion(
        ctx.db,
        ctx.actor,
        {
          questionId: card!.id,
          actionId: card!.actions.find(({ label }) =>
            label.includes(target.shortcode),
          )!.id,
        },
        { memberPartyId: card!.memberPartyId },
      );
    const copy = {
      ...order(home, "TEST-1"),
      source: { externalKey: "synthetic:other" },
    };
    await ingestRetailerCapture(ctx.db, ctx.actor, home.party.id, input(copy), {
      reviewHold: { detail: "Synthetic hold" },
    });
    await expect(answer()).rejects.toThrow(/waits for review/u);
    expect(await costs()).toHaveLength(2);

    const held = (await observations()).find(
      (row) => row.sourceExternalKey === "synthetic:other",
    );
    await releaseHeldReceipt(
      ctx.db,
      ctx.actor,
      {
        ledgerPartyId: home.party.id,
        userId: userId.parse(ctx.actor.userId),
      },
      held!.id,
    );
    await answer();
    expect(await costs()).toEqual([
      [800n, "item_line"],
      [1200n, "item_line"],
      [2000n, "allocation"],
    ]);
  });

  describe("releasing one of several held copies", () => {
    const holdCopy = (home: Household, change: Partial<Order> = {}) =>
      ingestRetailerCapture(
        ctx.db,
        ctx.actor,
        home.party.id,
        input({
          ...order(home, "TEST-1"),
          orderId: "#test-1",
          source: { externalKey: crypto.randomUUID() },
          ...change,
        }),
        { reviewHold: { detail: UNCORROBORATED } },
      );
    async function copies(home: Household, change?: Partial<Order>) {
      await hold(home, "TEST-1");
      const { items } = await holdCopy(home, change);
      const other = items[0]!.observationId;
      const first = (await observations()).find(({ id }) => id !== other)!.id;
      return { first, other };
    }
    const release = (home: Household, id: string) =>
      releaseHeldReceipt(
        ctx.db,
        ctx.actor,
        {
          ledgerPartyId: home.party.id,
          userId: userId.parse(ctx.actor.userId),
        },
        id,
      );
    const isHeld = async (id: string) =>
      isBrowserReviewHeld(
        (await observations()).find((row) => row.id === id)!.extraction,
      );
    const openQuestions = () =>
      q().$count(needsYouQuestion, eq(needsYouQuestion.status, "open"));

    it("books the order once and links the copies that agree", async () => {
      const home = await household();
      const { first, other } = await copies(home);
      const out = await release(home, first);
      const [booked, ...rest] = await purchases();
      expect(rest).toEqual([]);
      expect(out).toEqual({ released: true, purchaseId: booked!.id });
      expect((await observations()).map((row) => row.purchaseId)).toEqual([
        booked!.id,
        booked!.id,
      ]);
      expect(await costs()).toHaveLength(2);
      expect(await openQuestions()).toBe(0);
      for (const id of [first, other])
        expect(await release(home, id)).toEqual({ released: false });
      expect(await purchases()).toHaveLength(1);
    });

    it("links a copy imported while the first one waited", async () => {
      const home = await household();
      await hold(home, "TEST-1");
      const [first] = await observations();
      const { items } = await ingest({
        ...order(home, "TEST-1"),
        source: { externalKey: "synthetic:other" },
      });
      expect(items).toMatchObject([{ settlementStatus: "held" }]);
      await release(home, first!.id);
      const [booked] = await purchases();
      expect((await observations()).map((row) => row.purchaseId)).toEqual([
        booked!.id,
        booked!.id,
      ]);
    });

    it("keeps a copy that records a refund, whatever it is held for", async () => {
      const home = await household();
      const { first, other } = await copies(home, {
        storedValueRefunds: [
          { reference: "SYN-REFUND", amount: 5, creditedAt: "2026-02-04" },
        ],
      });
      await release(home, first);
      const copy = (await observations()).find(({ id }) => id === other)!;
      expect(copy.purchaseId).toBeNull();
      expect(copy.extraction).toHaveProperty("browserReviewHold");
    });

    it("books once when both copies are released at the same time", async () => {
      const home = await household();
      const { first, other } = await copies(home);
      await Promise.all([release(home, first), release(home, other)]);
      const [booked, ...rest] = await purchases();
      expect(rest).toEqual([]);
      expect(await costs()).toHaveLength(2);
      const observed = (await observations()).map(({ id, purchaseId }) => ({
        id,
        purchaseId,
      }));
      expect(observed).toHaveLength(2);
      expect(observed).toEqual(
        expect.arrayContaining(
          [first, other].map((id) => ({ id, purchaseId: booked!.id })),
        ),
      );
    });

    it.each<[string, Partial<Order>]>([
      [
        "total",
        {
          printedGrandTotal: 25,
          lines: [{ title: "Pine bowl", amount: 25, lineKind: "principal" }],
          payments: [{ amount: 25, tender: "card", cardLastFour: "4242" }],
        },
      ],
      ["day", { orderedAt: "2026-02-05" }],
    ])(
      "keeps a copy with another %s held, and never books it apart",
      async (_what, change) => {
        const home = await household();
        const { first, other } = await copies(home, change);
        await release(home, first);
        const [booked] = await purchases();
        const lines = await costs();
        expect(await isHeld(other)).toBe(true);
        await release(home, other);
        expect((await purchases()).map(({ id }) => id)).toEqual([booked!.id]);
        expect(await costs()).toEqual(lines);
      },
    );

    /** Unallocated charges on a card of the member. */
    const chargesOn = async (
      home: Household,
      last4: string,
      amounts: number[],
      date = DAY,
    ) => {
      const card = await insert(ctx.db, "financialAccount", {
        name: `Synthetic card ${last4}`,
        identity: { kind: "cash" },
        ledgerPartyId: home.party.id,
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
        .insert(externalSource)
        .values({ slug: "monarch", label: "Synthetic bank feed" })
        .onConflictDoNothing();
      const batch = await insert(ctx.db, "transactionImport", {
        source: "monarch",
        label: "Synthetic statement",
        fingerprint: crypto.randomUUID(),
      });
      for (const amount of amounts) {
        const charge = await seedBankTransaction(ctx.db, {
          accountId: card.id,
          kind: "purchase",
          status: "posted",
          amount: moneyToMinor(amount),
          transactionDate: date,
          postedDate: date,
          merchant: home.vendor.name,
        });
        // Only charges a bank import vouches for settle as a set.
        const id = parseEntityId(
          "sourceTransactionRecord",
          crypto.randomUUID(),
        );
        await insert(ctx.db, "sourceTransactionRecord", {
          id,
          eventId: id,
          source: "monarch",
          batchId: batch.id,
          identityScope: `monarch:${card.id}`,
          identityKind: "provider",
          providerIdentity: id,
          providerTransactionId: id,
          accountId: card.id,
          accountDescriptor: home.vendor.name,
          statementDate: date,
          amount: moneyToMinor(amount),
          providerAmount: moneyToMinor(amount),
          rawDescription: home.vendor.name,
          providerStatus: "posted",
          factFingerprint: id,
          acceptedTransactionId: charge.id,
        });
      }
    };
    const allocated = () =>
      q().$count(
        financialTransactionAllocation,
        notDeleted(financialTransactionAllocation),
      );

    const dated = { chargedAt: `${DAY}T12:00:00Z` };
    it.each<[string, number[], { chargedAt?: string }]>([
      ["another card, with charge dates", [20], dated],
      ["another card, without charge dates", [20], {}],
      ["no payments, with charge dates", [], dated],
      ["no payments, without charge dates", [], {}],
    ])(
      "keeps a copy held whose payments differ from %s",
      async (_what, released, date) => {
        const home = await household();
        await chargesOn(home, "4242", [10, 8, 2]);
        await chargesOn(home, "8181", []);
        const hold = async (cardLastFour: string, amounts: number[]) => {
          const { items } = await holdCopy(home, {
            payments: amounts.map((amount) => ({
              amount,
              tender: "card",
              cardLastFour,
              ...date,
            })),
          });
          return items[0]!.observationId;
        };
        const booking = await hold("8181", released);
        const split = await hold("4242", [10, 8, 2]);
        expect(await release(home, booking)).toMatchObject({ released: true });
        expect(await purchases()).toHaveLength(1);
        expect(await allocated()).toBe(0);
        expect(await isHeld(split)).toBe(true);
      },
    );

    const fewer: [string, Partial<Order>][] = [
      ["no payments", { payments: [] }],
      ["no card", { payments: [{ amount: 20, tender: "card" }] }],
    ];
    it.each(fewer)("links a copy that names %s", async (_what, change) => {
      const home = await household();
      // An order in a currency Cubby has no rate for settles on its items.
      const { items } = await holdCopy(home, { currency: "XTS" });
      const other = await holdCopy(home, { currency: "XTS", ...change });
      await release(home, items[0]!.observationId);
      const [booked, ...rest] = await purchases();
      expect(booked).toBeDefined();
      expect(rest).toEqual([]);
      const copy = (await observations()).find(
        ({ id }) => id === other.items[0]!.observationId,
      );
      expect(copy?.purchaseId).toBe(booked!.id);
      expect(await isHeld(other.items[0]!.observationId)).toBe(false);
    });

    it.each(fewer)(
      "keeps a copy that names %s held when linking it leaves a question",
      async (_what, change) => {
        const home = await household();
        const { first, other } = await copies(home, change);
        await release(home, first);
        expect(await purchases()).toHaveLength(1);
        expect(await isHeld(other)).toBe(true);
      },
    );

    it("never pays the order through a copy that agrees", async () => {
      const home = await household();
      const later = "2026-04-20";
      await chargesOn(home, "4242", [10, 8, 2], later);
      const hold = async (date: { chargedAt?: string }) => {
        const { items } = await holdCopy(home, {
          payments: [10, 8, 2].map((amount) => ({
            amount,
            tender: "card",
            cardLastFour: "4242",
            ...date,
          })),
        });
        return items[0]!.observationId;
      };
      const undated = await hold({});
      const paid = await hold({ chargedAt: `${later}T12:00:00Z` });
      await release(home, undated);
      expect(await purchases()).toHaveLength(1);
      expect(await allocated()).toBe(0);
      expect(await isHeld(paid)).toBe(true);
    });

    it("leaves the other copies alone when the released one does not book", async () => {
      const home = await household();
      const { first, other } = await copies(home, { printedGrandTotal: 21 });
      expect(await release(home, other)).toMatchObject({ purchaseId: null });
      expect(await purchases()).toEqual([]);
      expect(await isHeld(first)).toBe(true);
      await release(home, first);
      expect(await purchases()).toHaveLength(1);
    });

    it("books nothing for an order that was undone", async () => {
      const home = await household();
      const target = await bankPurchase(home);
      const { first, other } = await copies(home);
      await recordUndoneOrder(
        ctx.db,
        ctx.actor,
        { orderId: "TEST-1" },
        {
          purchaseId: target.id,
          receiptRef: "synthetic",
          vendorId: home.vendor.id,
          ledgerPartyId: home.party.id,
          totalMinor: 2000,
          date: DAY,
        },
      );
      expect(await release(home, first)).toMatchObject({ purchaseId: null });
      expect(await isHeld(other)).toBe(true);
      expect(await purchases()).toHaveLength(1);
      expect(await costs()).toHaveLength(1);
    });
  });

  it("finds the replacement of a deleted purchase that was reimported", async () => {
    const home = await household();
    await ingest(order(home, "TEST-1"));
    const [first] = await purchases();
    // Detach the items, delete their purchase, then import the order again.
    await q().update(expense).set({ purchaseId: null });
    await q()
      .update(purchase)
      .set({ deletedAt: new Date() })
      .where(eq(purchase.id, first!.id));
    await withMoneyLock(ctx.db, async (tx) => {
      const booked = await observations();
      const { decisions, proofs } = await prepareDeletedPurchaseReimport(
        tx,
        booked,
      );
      await commitOrderEvidence(tx, ctx.actor, {
        observations: booked,
        decisions,
        acceptedReplayObservations: new Set(),
        reimportProofs: proofs,
        explicitReceiptObservationIds: [],
        applyDefaultTrade: false,
      });
    });
    const [replacement] = await purchases();
    expect(replacement!.id).not.toBe(first!.id);
    const before = await costs();
    expect((await ingest(order(home, "TEST-1"))).items).toMatchObject([
      {
        settlementStatus: "already_settled",
        purchaseId: replacement!.shortcode,
      },
    ]);
    expect(await costs()).toEqual(before);
    expect(before).toHaveLength(2);
  });

  it("holds a booked receipt's copy that names a product while another waits", async () => {
    const home = await household();
    const item = await insert(ctx.db, "product", { name: "Synthetic mug" });
    const base = order(home, "TEST-1");
    await ingest(base);
    await ingestRetailerCapture(
      ctx.db,
      ctx.actor,
      home.party.id,
      input({ ...base, source: { externalKey: "synthetic:other" } }),
      { reviewHold: { detail: "Synthetic hold" } },
    );
    const { items } = await ingest({
      ...base,
      productResolutions: [
        {
          kind: "existing",
          lineIndex: 0,
          productId: parseShortcodeFor("product", item.shortcode),
        },
      ],
    });
    expect(items).toMatchObject([{ settlementStatus: "held" }]);
    const all = await observations();
    expect(all.map((row) => row.extraction.status).toSorted()).toEqual([
      "needs_review",
      "needs_review",
      "ready",
    ]);
    // A later sweep over the whole order files nothing either.
    await settleOrderEvidence(ctx.db, all, { actor: ctx.actor });
    const products = await q()
      .select({ productId: expense.productId })
      .from(expense)
      .where(notDeleted(expense));
    expect(products.map(({ productId }) => productId)).toEqual([null, null]);
  });

  it("files no new product for a linked order while a copy of it is held", async () => {
    const home = await household();
    const item = await insert(ctx.db, "product", { name: "Synthetic mug" });
    const target = await bankPurchase(home);
    const named = {
      ...order(home, "TEST-1"),
      targetPurchaseId: parseShortcodeFor("purchase", target.shortcode),
    };
    await ingest(named);
    const other = order(home, "TEST-1");
    await ingestRetailerCapture(
      ctx.db,
      ctx.actor,
      home.party.id,
      input({ ...other, source: { externalKey: "synthetic:other" } }),
      { reviewHold: { detail: "Synthetic hold" } },
    );
    const orderDecisions = () =>
      q()
        .select({ subject: decision.subject, field: decision.field })
        .from(decision)
        .where(like(decision.subject, "purchaseEvent:%"));
    const before = await orderDecisions();
    const { items } = await ingest({
      ...named,
      productResolutions: [
        {
          kind: "existing",
          lineIndex: 0,
          productId: parseShortcodeFor("product", item.shortcode),
        },
      ],
    });
    expect(items).toMatchObject([{ settlementStatus: "held" }]);
    expect(await orderDecisions()).toEqual(before);
  });

  /** A card charge booked as one unexplained line. */
  async function bankPurchase(
    { party, vendor }: Household,
    rawDescription?: string,
  ) {
    const system = systemActor();
    const card = await insert(ctx.db, "financialAccount", {
      name: "Synthetic card",
      identity: { kind: "cash" },
      ledgerPartyId: party.id,
    });
    const [target] = await createPurchaseEventRecords(
      ctx.db,
      "purchase",
      [
        {
          vendorId: vendor.id,
          date: DAY,
          statedTotal: 2000n,
          purchaserOverrideId: party.id,
        },
      ],
      system,
    );
    const charge = await seedBankTransaction(ctx.db, {
      accountId: card.id,
      kind: "purchase",
      status: "posted",
      amount: 2000n,
      transactionDate: DAY,
      postedDate: DAY,
      merchant: vendor.name,
      rawDescription,
    });
    await createPurchaseEventRecords(
      ctx.db,
      "expense",
      [
        {
          purchaseId: target!.id,
          name: vendor.name,
          cost: 2000n,
          date: DAY,
          lineBasis: "allocation",
          lineKind: "principal",
          costType: "materials",
          trade: "other",
          economicRole: "vendor",
          bookingTransactionCode: charge.shortcode,
        },
      ],
      system,
    );
    await q().insert(financialTransactionAllocation).values({
      transactionId: charge.id,
      purchaseId: target!.id,
      amountMinor: 2000n,
    });
    return target!;
  }
  const costs = async () =>
    (
      await q()
        .select({ cost: expense.cost, basis: expense.lineBasis })
        .from(expense)
        .where(notDeleted(expense))
        .orderBy(asc(expense.cost))
    ).map(({ cost, basis }) => [cost, basis]);

  it("itemizes the charge a bank booked before the receipt arrived", async () => {
    const home = await household();
    const target = await bankPurchase(home);
    const { items } = await ingest(order(home, "TEST-1"));
    expect(items).toMatchObject([
      { settlementStatus: "settled", purchaseId: target.shortcode },
    ]);
    expect(await purchases()).toMatchObject([{ id: target.id }]);
    expect(await costs()).toEqual([
      [800n, "item_line"],
      [1200n, "item_line"],
    ]);
    expect((await ingest(order(home, "TEST-1"))).items).toMatchObject([
      { settlementStatus: "already_settled", purchaseId: target.shortcode },
    ]);
  });

  it.each(["pending", "void"] as const)(
    "does not count a matching %s allocation as settlement",
    async (status) => {
      const home = await household();
      const target = await bankPurchase(home);
      const capture = order(home, "TEST-1");
      await ingest(capture);
      const read = () =>
        readCaptureConvergenceReceipt(ctx.db, {
          externalKeys: [capture.source.externalKey],
          includeItems: true,
        });
      expect((await read()).items).toMatchObject([
        {
          purchaseId: target.shortcode,
          itemized: true,
          paymentSettled: true,
          settledAmount: 20,
        },
      ]);
      const [allocation] = await q()
        .select()
        .from(financialTransactionAllocation)
        .where(eq(financialTransactionAllocation.purchaseId, target.id));
      if (!allocation)
        throw new Error("Missing synthetic statement allocation");
      await q()
        .update(financialTransaction)
        .set({ status, postedDate: null })
        .where(eq(financialTransaction.id, allocation.transactionId));
      expect((await read()).items).toMatchObject([
        {
          purchaseId: target.shortcode,
          status: "materialized_unsettled",
          paymentSettled: false,
          settledAmount: 0,
        },
      ]);
    },
  );

  it("repeats the conflict of a named purchase it never booked", async () => {
    const home = await household();
    const target = await bankPurchase(home);
    const named = {
      ...order(home, "TEST-1"),
      payments: [],
      targetPurchaseId: parseShortcodeFor("purchase", target.shortcode),
    };
    const first = await ingest(named);
    expect(first.items).toMatchObject([
      {
        settlementStatus: "conflict",
        settlementReason: expect.stringContaining(
          "Confirm which posted charge",
        ),
      },
    ]);
    const again = await ingest(named);
    expect(again.items).toMatchObject([
      {
        status: "replayed",
        settlementStatus: "conflict",
        settlementReason: first.items[0]!.settlementReason,
      },
    ]);
    expect(await costs()).toEqual([[2000n, "allocation"]]);
    expect(
      await readCaptureConvergenceReceipt(ctx.db, {
        externalKeys: [named.source.externalKey],
        includeItems: true,
      }),
    ).toMatchObject({
      converged: false,
      totals: { materialized: 1, itemized: 0, settled: 0, unresolved: 1 },
      items: [
        {
          status: "materialized_unsettled",
          paymentSettled: true,
          reasons: ["itemization_missing"],
        },
      ],
    });
  });

  it("itemizes a named bank charge whose statement identifies the order", async () => {
    const home = await household();
    const number = "TEST-82431";
    const target = await bankPurchase(home, `Order #${number}`);
    const named = {
      ...order(home, number),
      payments: [],
      targetPurchaseId: parseShortcodeFor("purchase", target.shortcode),
    };
    const allocations = () => q().select().from(financialTransactionAllocation);
    const before = await allocations();
    const [placeholder] = await q().select().from(expense);
    expect((await ingest(named)).items).toMatchObject([
      { settlementStatus: "settled", purchaseId: target.shortcode },
    ]);
    expect(await purchases()).toMatchObject([
      { id: target.id, orderId: number },
    ]);
    expect(await costs()).toEqual([
      [800n, "item_line"],
      [1200n, "item_line"],
    ]);
    expect((await ingest(named)).items).toMatchObject([
      { settlementStatus: "already_settled", purchaseId: target.shortcode },
    ]);
    expect(await allocations()).toEqual(before);

    const [itemization] = await readItemizations(ctx.db, target.id);
    const receipt = itemization!.receipt;
    expect(receipt).toMatchObject({
      runId: null,
      retiredExpenseIds: [placeholder!.id],
    });
    const trace = await readRecordTrace(
      ctx.db,
      target.shortcode,
      home.party.id,
    );
    expect(trace.hops).toContainEqual(
      expect.objectContaining({ label: "Added items" }),
    );
    expect(
      await readUndoableWrites(
        ctx.db,
        home.party.id,
        parseShortcodeFor("purchase", target.shortcode),
      ),
    ).toMatchObject([
      { receiptRef: receipt.receiptRef, kind: "itemize_purchase" },
    ]);
    const undo = () =>
      undoRepairWrite(ctx.db, ctx.actor, home.party.id, {
        purchaseShortcode: target.shortcode,
        receiptRef: receipt.receiptRef,
      });
    const [item] = await q().select().from(expense).where(notDeleted(expense));
    await q()
      .update(expense)
      .set({ name: "Synthetic edited item" })
      .where(eq(expense.id, item!.id));
    await expect(undo()).rejects.toThrow(/changed after the itemization/u);
    await q()
      .update(expense)
      .set({ name: item!.name })
      .where(eq(expense.id, item!.id));
    await expect(undo()).resolves.toEqual({ replayed: false });
    await expect(undo()).resolves.toEqual({ replayed: true });
    expect(await costs()).toEqual([[2000n, "allocation"]]);
    expect(await purchases()).toMatchObject([{ id: target.id, orderId: null }]);
    expect(await allocations()).toEqual(before);
    expect((await ingest(named)).items).toMatchObject([
      { settlementStatus: "held" },
    ]);
  });

  it("retries a corrected capture after a separate same-payment decision", async () => {
    const home = await household();
    const target = await bankPurchase(home);
    const original = {
      ...order(home, "TEST-1"),
      payments: [],
      targetPurchaseId: parseShortcodeFor("purchase", target.shortcode),
    };
    const corrected = {
      ...original,
      lines: original.lines.map((line) => ({
        ...line,
        title: `Revised ${line.title}`,
      })),
    };
    expect((await ingest(original)).items).toMatchObject([
      { settlementStatus: "conflict" },
    ]);
    expect((await ingest(corrected)).items).toMatchObject([
      { settlementStatus: "conflict" },
    ]);
    const [source] = await observations();
    const [allocation] = await q()
      .select()
      .from(financialTransactionAllocation);
    const peer = `financialTransaction:${allocation!.transactionId}`;
    await q()
      .insert(decision)
      .values({
        channel: "identity",
        subject: orderEventKey(source!),
        slot: peer,
        field: peer,
        other: peer,
        kind: "same",
        actorKind: "member",
        actorId: ctx.actor.userId,
      });
    expect((await ingest(corrected)).items).toMatchObject([
      {
        status: "replayed",
        settlementStatus: "settled",
        purchaseId: target.shortcode,
      },
    ]);
    expect((await ingest(corrected)).items).toMatchObject([
      { settlementStatus: "already_settled" },
    ]);
    expect(await costs()).toEqual([
      [800n, "item_line"],
      [1200n, "item_line"],
    ]);
    expect(await readItemizations(ctx.db, target.id)).toHaveLength(1);
  });

  it.each(["different order", "edited Expense"])(
    "leaves the allocation in place when the target has a %s",
    async (conflict) => {
      const home = await household();
      const number = "TEST-82431";
      const target = await bankPurchase(
        home,
        `Order #${conflict === "different order" ? "TEST-99999" : number}`,
      );
      if (conflict === "edited Expense") {
        const [placeholder] = await q().select().from(expense);
        await q()
          .insert(decision)
          .values({
            channel: "assignment",
            subject: `expense:${placeholder!.id}`,
            slot: "name",
            field: "name",
            value: "Synthetic member label",
            kind: "set",
            actorKind: "member",
            actorId: ctx.actor.userId,
          });
      }
      expect(
        (
          await ingest({
            ...order(home, number),
            payments: [],
            targetPurchaseId: parseShortcodeFor("purchase", target.shortcode),
          })
        ).items,
      ).toMatchObject([{ settlementStatus: "conflict" }]);
      expect(await costs()).toEqual([[2000n, "allocation"]]);
      expect(await readItemizations(ctx.db, target.id)).toEqual([]);
    },
  );

  it("reports missing items when a corrected capture still binds to the aggregate", async () => {
    const home = await household();
    const target = await bankPurchase(home);
    const corrected = {
      ...order(home, "TEST-1"),
      payments: [],
      targetPurchaseId: parseShortcodeFor("purchase", target.shortcode),
    };
    await ingestRetailerCapture(
      ctx.db,
      ctx.actor,
      home.party.id,
      input(corrected),
    );
    const [source] = await observations();
    const [placeholder] = await q().select().from(expense);
    await q()
      .update(sourceOrderObservation)
      .set({ purchaseId: target.id })
      .where(eq(sourceOrderObservation.id, source!.id));
    const line = source!.productBindings[0]!;
    const slot = `line-record:${line.stableLineId ?? line.lineIndex}`;
    await q()
      .insert(decision)
      .values({
        channel: "assignment",
        subject: orderEventKey(source!),
        slot,
        field: slot,
        value: placeholder!.id,
        kind: "set",
        actorKind: "member",
        actorId: ctx.actor.userId,
      });
    expect((await ingest(corrected)).items).toMatchObject([
      {
        status: "replayed",
        settlementStatus: "conflict",
      },
    ]);
    expect(await costs()).toEqual([[2000n, "allocation"]]);
  });

  it("rolls back a proved replacement that changes an unsupported field", async () => {
    const home = await household();
    const number = "TEST-82431";
    const target = await bankPurchase(home, `Order #${number}`);
    await getDb(ctx.db).execute(sql`
      CREATE FUNCTION change_synthetic_trade() RETURNS trigger AS $$
      BEGIN
        NEW."defaultTrade" := ${sqlEnumConstant(tradeSchema, tradeSchema.enum.plumbing)};
        RETURN NEW;
      END $$ LANGUAGE plpgsql`);
    await getDb(ctx.db).execute(sql`
      CREATE TRIGGER change_synthetic_trade BEFORE UPDATE OF "orderId" ON "Purchase"
      FOR EACH ROW EXECUTE FUNCTION change_synthetic_trade()`);
    expect(
      (
        await ingest({
          ...order(home, number),
          payments: [],
          targetPurchaseId: parseShortcodeFor("purchase", target.shortcode),
        })
      ).items,
    ).toMatchObject([
      {
        settlementStatus: "conflict",
        settlementReason: expect.stringContaining("could not record an undo"),
      },
    ]);
    expect(await costs()).toEqual([[2000n, "allocation"]]);
    expect(await purchases()).toMatchObject([
      { id: target.id, orderId: null, defaultTrade: target.defaultTrade },
    ]);
    expect(await readItemizations(ctx.db, target.id)).toEqual([]);
  });

  it("asks a member about an undone order's number on a much later order", async () => {
    const home = await household();
    const undone = await insert(ctx.db, "purchase", {
      vendorId: home.vendor.id,
      date: DAY,
    });
    await recordUndoneOrder(
      ctx.db,
      ctx.actor,
      { orderId: "TEST-1" },
      {
        purchaseId: undone.id,
        receiptRef: "synthetic",
        vendorId: home.vendor.id,
        ledgerPartyId: home.party.id,
        totalMinor: 4500,
        date: DAY,
      },
    );
    const on = (orderedAt: string) =>
      ingest({
        ...order(home, "TEST-1"),
        source: { externalKey: `synthetic:${orderedAt}` },
        orderedAt,
      });
    expect((await on("2026-04-04")).items).toMatchObject([
      { settlementStatus: "waiting", settlementReason: "itemization_undone" },
    ]);
    const { items } = await on("2026-04-05");
    expect(items).toMatchObject([
      {
        settlementStatus: "conflict",
        settlementReason: expect.stringMatching(/two orders are distinct/u),
        purchaseId: null,
      },
    ]);
    expect(await purchases()).toHaveLength(1);
  });
});
