import {
  browserPageReference,
  type BrowserCommandObservation,
  type PurchaseRepairMode,
} from "@cubby/schemas/browser-repair";
import { systemActor, type ActorContext } from "@cubby/schemas/context";
import {
  parseShortcodeFor,
  userId,
  type PurchaseId,
} from "@cubby/schemas/identifiers";
import type {
  ItemizePurchaseRequest,
  ItemizePurchaseResult,
} from "@cubby/schemas/purchase-itemization";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { and, asc, eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { updateExpense } from "~/domains/expense/server/repo/crud";
import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { createPurchaseEventRecords } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import {
  readRunItemization,
  setItemizationHold,
  undoPurchaseItemization,
} from "~/domains/purchase-money/server/repo/purchase-itemization";
import { settleOrderEvidence } from "~/domains/purchase-money/server/repo/settle-order-evidence";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import {
  browserAgentCommand,
  browserCompanionGrant,
} from "~/server/db/browser-companion-schema";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  auditLog,
  expense,
  expenseAttribution,
  financialTransactionAllocation,
  run,
  sourceOrderObservation,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";

import { resolveBrowserInstance } from "../repo/grants";
import { setItemizationSwitch } from "../repo/itemization-switch";
import { itemizePurchase } from "./itemize-purchase";

const HOST = "store.example";
const DAY = "2026-02-03";
const ORDER = "TEST-1001";

const pageText = (total = "20.00") => `Order details
Order # ${ORDER}
Order placed February 3, 2026
Pine mug
Qty: 2
$12.00
Oak tray
Qty: 1
$8.00
Grand total $${total}
Payment method
Visa ending in 4242 $${total}`;

const claim: ItemizePurchaseRequest["order"] = {
  orderId: ORDER,
  orderedAt: DAY,
  currency: "USD",
  total: 20,
  subtotal: null,
  lines: [
    {
      title: "Pine mug",
      quantity: 2,
      unit: null,
      unitPrice: null,
      amount: 12,
    },
    { title: "Oak tray", quantity: 1, unit: null, unitPrice: null, amount: 8 },
  ],
  charges: [],
  payments: [
    {
      tender: "card",
      label: "Visa ending in 4242",
      amount: 20,
      cardLastFour: "4242",
    },
  ],
  refunds: [],
  tenderNotes: [],
  tender: "single_payment",
  confidence: "high",
  warnings: [],
};

// Every member, store, order, item and amount here is synthetic.
describe("itemizing a repair Run's purchase from a stored page", () => {
  const ctx = withTestDb();
  const q = () => repositoryQueries(ctx.db);

  async function household() {
    const { db, actor } = ctx;
    const party = await insert(db, "ledgerParty", {
      kind: "member",
      userId: actor.userId,
      name: "Synthetic member",
    });
    const vendor = await insert(db, "vendor", {
      name: "Synthetic ceramics",
      website: `https://${HOST}`,
    });
    const other = await insert(db, "vendor", {
      name: "Other synthetic store",
      website: "https://other.example",
    });
    for (const { id } of [vendor, other])
      await insert(db, "vendorAccount", {
        ledgerPartyId: party.id,
        vendorId: id,
      });
    const card = await insert(db, "financialAccount", {
      name: "Synthetic card",
      identity: { kind: "cash" },
      ledgerPartyId: party.id,
      cardNumbers: [
        {
          last4: "4242",
          kind: "primary",
          validFrom: null,
          validTo: null,
          note: null,
        },
      ],
    });
    await resolveBrowserInstance(db, actor.userId, crypto.randomUUID(), {
      autoRegister: true,
    });
    return { party, vendor, card };
  }
  type Household = Awaited<ReturnType<typeof household>>;

  /** A posted card charge booked as one unexplained line. */
  async function bankPurchase(
    { party, vendor, card }: Household,
    options: { orderId?: string; date?: string; amount?: number } = {},
  ) {
    const date = options.date ?? DAY;
    const cents = moneyToMinor(options.amount ?? 20);
    const system = systemActor();
    const [target] = await createPurchaseEventRecords(
      ctx.db,
      "purchase",
      [
        {
          vendorId: vendor.id,
          date,
          statedTotal: cents,
          purchaserOverrideId: party.id,
          ...(options.orderId ? { orderId: options.orderId } : {}),
        },
      ],
      system,
    );
    const charge = await seedBankTransaction(ctx.db, {
      accountId: card.id,
      kind: "purchase",
      status: "posted",
      amount: cents,
      transactionDate: date,
      postedDate: date,
      merchant: vendor.name,
    });
    await createPurchaseEventRecords(
      ctx.db,
      "expense",
      [
        {
          purchaseId: target!.id,
          name: vendor.name,
          cost: cents,
          date,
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
      amountMinor: cents,
    });
    return target!;
  }

  /** An active repair Run that already read one page. */
  async function repairRun(
    { party }: Household,
    target: { id: PurchaseId; shortcode: string },
    options: {
      mode?: PurchaseRepairMode;
      page?: Partial<BrowserCommandObservation>;
      host?: string;
    } = {},
  ) {
    const generation = crypto.randomUUID();
    const url = `https://${options.host ?? HOST}/orders/1001`;
    const active = await insert(ctx.db, "run", {
      purpose: "purchase_repair",
      status: "running",
      trigger: "manual",
      actorName: party.name,
      actorEmail: "member@example.test",
      actorLedgerPartyShortcode: party.shortcode,
      actorLedgerPartyName: party.name,
      actorLedgerPartyKind: party.kind,
      actorUserId: ctx.actor.userId,
      ledgerPartyId: party.id,
      dispatchEventId: generation,
      input: {
        kind: "purchase_repair",
        mode: options.mode ?? "repair",
        purchaseId: target.id,
        purchaseShortcode: parseShortcodeFor("purchase", target.shortcode),
        initialUrl: url,
        allowedOrigins: [HOST, "other.example"],
      },
    });
    const [grant] = await q()
      .select({ id: browserCompanionGrant.id })
      .from(browserCompanionGrant);
    const [command] = await q()
      .insert(browserAgentCommand)
      .values({
        runId: active.id,
        ledgerPartyId: party.id,
        userId: ctx.actor.userId,
        targetGrantId: grant!.id,
        generation,
        piTaskId: "read",
        kind: "read",
        url,
        expectedHost: options.host ?? HOST,
        status: "completed",
        expiresAt: new Date(Date.now() + 60_000),
        completedAt: new Date(),
        observation: {
          url,
          finalUrl: url,
          origin: new URL(url).origin,
          title: "Order details",
          kind: "order",
          headings: ["Order details"],
          text: pageText(),
          tables: [],
          identifiers: {},
          links: [],
          images: [],
          challenge: { detected: false },
          truncated: false,
          observedAt: new Date().toISOString(),
          ...options.page,
        },
      })
      .returning({ id: browserAgentCommand.id });
    const request = {
      requestKey: "first",
      purchaseShortcode: parseShortcodeFor("purchase", target.shortcode),
      pageRef: await browserPageReference(command!.id),
      order: claim,
    } satisfies ItemizePurchaseRequest;
    const itemize = (
      change: Partial<ItemizePurchaseRequest> = {},
      override: { generation?: string; actor?: ActorContext } = {},
      deps?: Parameters<typeof itemizePurchase>[4],
    ) =>
      itemizePurchase(
        ctx.db,
        { ...(override.actor ?? ctx.actor), writeSource: "pi_repair" },
        { runId: active.id, generation: override.generation ?? generation },
        { ...request, ...change },
        deps,
      );
    return { run: active, itemize };
  }

  /** Everything the write may touch, without bookkeeping timestamps. */
  async function stateOf(purchaseId?: PurchaseId) {
    const only = purchaseId ? sql`WHERE t."purchaseId" = ${purchaseId}` : sql``;
    const rows = async (query: ReturnType<typeof sql>) =>
      (await q().execute<{ row: unknown }>(query)).rows.map(({ row }) => row);
    return {
      purchases: await rows(
        sql`SELECT to_jsonb(t) - 'updatedAt' AS row FROM "Purchase" t ${purchaseId ? sql`WHERE t.id = ${purchaseId}` : sql``} ORDER BY t.id`,
      ),
      expenses: await rows(
        sql`SELECT to_jsonb(t) - 'updatedAt' AS row FROM "Expense" t ${purchaseId ? sql`${only} AND t."deletedAt" IS NULL` : sql``} ORDER BY t.id`,
      ),
      allocations: await rows(
        sql`SELECT to_jsonb(t) - 'updatedAt' AS row FROM "FinancialTransactionAllocation" t ${only} ORDER BY t.id`,
      ),
      attributions: await rows(
        sql`SELECT to_jsonb(t) - 'updatedAt' AS row FROM "ExpenseAttribution" t WHERE t."deletedAt" IS NULL ORDER BY t.id`,
      ),
    };
  }
  const evidence = async () => ({
    observations: await q().$count(sourceOrderObservation),
    audits: await q().$count(auditLog),
    decisions: await q().$count(decision),
    ...(await stateOf()),
  });

  const lines = async (purchaseId: PurchaseId) =>
    (
      await q()
        .select({
          shortcode: expense.shortcode,
          name: expense.name,
          cost: expense.cost,
          quantity: expense.productQuantity,
          basis: expense.lineBasis,
        })
        .from(expense)
        .where(and(eq(expense.purchaseId, purchaseId), notDeleted(expense)))
        .orderBy(asc(expense.name))
    ).map((line) => ({
      ...line,
      shortcode: parseShortcodeFor("expense", line.shortcode),
    }));
  const ITEMS = [
    { name: "Oak tray", cost: 800n, basis: "item_line" },
    { name: "Pine mug", cost: 1200n, basis: "item_line" },
  ];
  const undo = (purchaseId: PurchaseId, receiptRef: string) =>
    undoPurchaseItemization(
      ctx.db,
      { ...ctx.actor, writeSource: "repair_undo" },
      { purchaseId, receiptRef },
    );
  /** What a sweep does with the one stored order observation. */
  const reconcileObservation = () =>
    withTransactionDatabase(ctx.db, async (tx) => {
      const [stored] = await repositoryQueries(tx)
        .select()
        .from(sourceOrderObservation);
      return settleOrderEvidence(tx, [stored!], { actor: systemActor() });
    });
  const applied = (result: Awaited<ReturnType<typeof itemizePurchase>>) => {
    if (result.status !== "applied") throw new Error(JSON.stringify(result));
    return result;
  };

  it.each([
    ["without an order number", undefined],
    ["with an order number", ORDER],
  ])(
    "replaces a bank placeholder %s, replays, and undoes it exactly",
    async (_shape, orderId) => {
      const home = await household();
      const target = await bankPurchase(home, { orderId });
      const sibling = await bankPurchase(home, {
        date: "2026-05-20",
        amount: 31,
      });
      const { run: active, itemize } = await repairRun(home, target);
      const before = await stateOf(target.id);
      const siblingBefore = await stateOf(sibling.id);

      const receipt = applied(await itemize());
      expect(receipt).toMatchObject({ replayed: false, undone: false });
      expect(receipt.expenseShortcodes).toHaveLength(2);
      expect(await lines(target.id)).toMatchObject(ITEMS);
      const after = await stateOf(target.id);
      expect(after.allocations).toEqual(before.allocations);
      expect(after.purchases).toMatchObject([
        { orderId: ORDER, statedTotalMinor: 2000 },
      ]);
      expect(await stateOf(sibling.id)).toMatchObject({
        purchases: siblingBefore.purchases,
        expenses: siblingBefore.expenses,
        allocations: siblingBefore.allocations,
      });
      expect(
        await q()
          .select({ updated: run.updated })
          .from(run)
          .where(eq(run.id, active.id)),
      ).toEqual([{ updated: 1 }]);
      expect(await readRunItemization(ctx.db, active.id)).toMatchObject({
        receiptRef: receipt.receiptRef,
        itemCount: 2,
        undone: false,
      });

      // The same request returns the first receipt and writes nothing.
      const settled = await evidence();
      expect(await itemize()).toEqual({ ...receipt, replayed: true });
      expect(await evidence()).toEqual(settled);
      await expect(
        itemize({ order: { ...claim, confidence: "medium" } }),
      ).rejects.toThrow("already used");
      expect(await itemize({ requestKey: "second" })).toMatchObject({
        status: "refused",
        reason: "already_itemized",
      });

      expect(await undo(target.id, receipt.receiptRef)).toEqual({
        replayed: false,
      });
      expect(await stateOf(target.id)).toEqual(before);
      expect(await undo(target.id, receipt.receiptRef)).toEqual({
        replayed: true,
      });
      expect(await itemize()).toEqual({
        ...receipt,
        replayed: true,
        undone: true,
      });

      // No background pass may put the items back.
      await reconcileObservation();
      expect(await lines(target.id)).toMatchObject([{ basis: "allocation" }]);

      const again = applied(await itemize({ requestKey: "second" }));
      expect(again.receiptRef).not.toBe(receipt.receiptRef);
      expect(await lines(target.id)).toMatchObject(ITEMS);
      await undo(target.id, again.receiptRef);
      expect(await stateOf(target.id)).toMatchObject({
        purchases: before.purchases,
        expenses: before.expenses,
        allocations: before.allocations,
      });
    },
  );

  it("protects the restored placeholder even from released evidence", async () => {
    const home = await household();
    const target = await bankPurchase(home);
    const { itemize } = await repairRun(home, target);
    const receipt = applied(await itemize());
    await undo(target.id, receipt.receiptRef);
    const restored = await stateOf(target.id);
    const [stored] = await q().select().from(sourceOrderObservation);
    await withTransactionDatabase(ctx.db, (tx) =>
      setItemizationHold(tx, stored!.id, ORDER, false),
    );
    await reconcileObservation();
    const { purchases, expenses, allocations } = await stateOf(target.id);
    expect({ purchases, expenses, allocations }).toEqual({
      purchases: restored.purchases,
      expenses: restored.expenses,
      allocations: restored.allocations,
    });
  });

  it("fills an empty purchase with a recorded order number, and undoes it", async () => {
    const home = await household();
    const [target] = await createPurchaseEventRecords(
      ctx.db,
      "purchase",
      [
        {
          vendorId: home.vendor.id,
          date: DAY,
          orderId: ORDER,
          purchaserOverrideId: home.party.id,
        },
      ],
      systemActor(),
    );
    const { itemize } = await repairRun(home, target!);
    const before = await stateOf(target!.id);
    const receipt = applied(await itemize());
    expect(await lines(target!.id)).toMatchObject(ITEMS);
    await undo(target!.id, receipt.receiptRef);
    expect(await stateOf(target!.id)).toEqual(before);
  });

  /** Refuse, then prove the household is byte for byte what it was. */
  /** The refusal's reason, or a complaint if the attempt left anything behind. */
  async function refusal(attempt: () => Promise<ItemizePurchaseResult>) {
    const before = await evidence();
    const result = await attempt();
    expect(await evidence()).toEqual(before);
    return result.status === "refused" ? result.reason : result.status;
  }

  it("keeps a member's edit to the priced line", async () => {
    const home = await household();
    const target = await bankPurchase(home);
    const [line] = await lines(target.id);
    await updateExpense(
      ctx.db,
      line!.shortcode,
      { name: "Synthetic gift set" },
      ctx.actor,
    );
    const { itemize } = await repairRun(home, target);
    expect(await refusal(() => itemize())).toBe("needs_member");
    expect(await lines(target.id)).toMatchObject([
      { name: "Synthetic gift set", basis: "allocation" },
    ]);
  });

  it("refuses to change how a shared purchase is split between people", async () => {
    const home = await household();
    const target = await bankPurchase(home);
    const [line] = await lines(target.id);
    const guest = await insert(ctx.db, "ledgerParty", {
      kind: "guest",
      name: "Synthetic guest",
    });
    await q()
      .update(expenseAttribution)
      .set({ deletedAt: new Date() })
      .where(eq(expenseAttribution.role, "beneficiary"));
    const [row] = await q()
      .select({ id: expense.id })
      .from(expense)
      .where(eq(expense.shortcode, line!.shortcode));
    await q()
      .insert(expenseAttribution)
      .values(
        [home.party, guest].map(({ id }, index) => ({
          expenseId: row!.id,
          role: "beneficiary" as const,
          ledgerPartyId: id,
          weight: index + 1,
        })),
      );
    const { itemize } = await repairRun(home, target);
    expect(await refusal(() => itemize())).toBe("needs_member");
  });

  it("refuses when several purchases could be this order", async () => {
    const home = await household();
    const target = await bankPurchase(home);
    await bankPurchase(home);
    const { itemize } = await repairRun(home, target);
    expect(await refusal(() => itemize())).toBe("several_matches");
  });

  it("refuses a page whose total is a cent off, and a claim that hides it", async () => {
    const home = await household();
    const target = await bankPurchase(home, { amount: 20.01 });
    const { itemize } = await repairRun(home, target);
    expect(await refusal(() => itemize())).toBe("total_differs");
    expect(
      await refusal(() => itemize({ order: { ...claim, total: 20.01 } })),
    ).toBe("not_printed");
  });

  it("never matches on the amount alone", async () => {
    const home = await household();
    const target = await bankPurchase(home, { date: "2026-06-30" });
    const { itemize } = await repairRun(home, target);
    expect(await refusal(() => itemize())).toBe("needs_member");
  });

  it("refuses a value the stored page does not print", async () => {
    const home = await household();
    const target = await bankPurchase(home);
    const { itemize } = await repairRun(home, target);
    const [mug, tray] = claim.lines;
    for (const stated of [
      [{ ...mug!, title: "Birch bowl" }, tray!],
      [
        { ...mug!, amount: 13 },
        { ...tray!, amount: 7 },
      ],
      [{ ...mug!, quantity: 3 }, tray!],
    ])
      expect(
        await refusal(() => itemize({ order: { ...claim, lines: stated } })),
      ).toBe("not_printed");
    expect(
      await refusal(() =>
        itemize({ order: { ...claim, orderId: "TEST-9999" } }),
      ),
    ).toBe("not_printed");
  });

  it("refuses a page from another store and a card that did not pay", async () => {
    const home = await household();
    const target = await bankPurchase(home);
    const elsewhere = await repairRun(home, target, { host: "other.example" });
    expect(await refusal(() => elsewhere.itemize())).toBe("wrong_store");
    const card = await repairRun(home, target, {
      page: { text: pageText().replace("4242", "7777") },
    });
    const [payment] = claim.payments;
    expect(
      await refusal(() =>
        card.itemize({
          order: {
            ...claim,
            payments: [
              {
                ...payment!,
                label: "Visa ending in 7777",
                cardLastFour: "7777",
              },
            ],
          },
        }),
      ),
    ).toBe("account_conflict");
  });

  it("refuses the wrong member, dispatch, page, purchase and mode", async () => {
    const home = await household();
    const target = await bankPurchase(home);
    const sibling = await bankPurchase(home, { date: "2026-05-20" });
    const { itemize } = await repairRun(home, target);
    const before = await evidence();
    await expect(
      itemize(
        {},
        { actor: { ...ctx.actor, userId: userId.parse("someone-else") } },
      ),
    ).rejects.toThrow("no longer active");
    await expect(
      itemize({}, { generation: crypto.randomUUID() }),
    ).rejects.toThrow("no longer active");
    await expect(
      itemize({ pageRef: await browserPageReference(crypto.randomUUID()) }),
    ).rejects.toThrow("no completed page");
    await expect(
      itemize({
        purchaseShortcode: parseShortcodeFor("purchase", sibling.shortcode),
      }),
    ).rejects.toThrow("own target");
    const inspecting = await repairRun(home, target, { mode: "investigate" });
    await expect(inspecting.itemize()).rejects.toThrow("only investigate");
    expect(await evidence()).toEqual(before);
  });

  it("stops new writes at the switch while replay and undo keep working", async () => {
    const home = await household();
    const target = await bankPurchase(home);
    const { itemize } = await repairRun(home, target);
    await setItemizationSwitch(ctx.db, { enabled: false });
    expect(await refusal(() => itemize())).toBe("stopped");
    await setItemizationSwitch(ctx.db, { enabled: true });
    const receipt = applied(await itemize());
    await setItemizationSwitch(ctx.db, { enabled: false });
    expect(await itemize()).toMatchObject({ replayed: true });
    await undo(target.id, receipt.receiptRef);
    expect(await refusal(() => itemize({ requestKey: "second" }))).toBe(
      "stopped",
    );
  });

  it("leaves nothing behind when it fails after settlement", async () => {
    const home = await household();
    const target = await bankPurchase(home);
    const { itemize } = await repairRun(home, target);
    const before = await evidence();
    await expect(
      itemize(
        {},
        {},
        {
          settle: async (...args) => {
            const [outcome] = await settleOrderEvidence(...args);
            expect(outcome?.result?.kind).toBe("enriched_bank_purchase");
            throw new Error("synthetic failure");
          },
        },
      ),
    ).rejects.toThrow("synthetic failure");
    expect(await evidence()).toEqual(before);
    applied(await itemize());
  });

  it("refuses to undo once an item was edited", async () => {
    const home = await household();
    const target = await bankPurchase(home);
    const { itemize } = await repairRun(home, target);
    const receipt = applied(await itemize());
    const [line] = await lines(target.id);
    await updateExpense(
      ctx.db,
      line!.shortcode,
      { name: "Synthetic oak tray" },
      ctx.actor,
    );
    const edited = await evidence();
    await expect(undo(target.id, receipt.receiptRef)).rejects.toThrow(
      "changed after the itemization",
    );
    expect(await evidence()).toEqual(edited);
  });
});
