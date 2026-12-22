import {
  browserPageReference,
  type BrowserCommandObservation,
  type PurchaseRepairMode,
} from "@cubby/schemas/browser-repair";
import { systemActor, type ActorContext } from "@cubby/schemas/context";
import {
  parseShortcodeFor,
  userId,
  type ExpenseId,
  type PurchaseId,
} from "@cubby/schemas/identifiers";
import { importExtractionOutcome } from "@cubby/schemas/purchase-import";
import type {
  ItemizePurchaseRequest,
  ItemizePurchaseResult,
} from "@cubby/schemas/purchase-itemization";
import type { SaveOrderPageRequest } from "@cubby/schemas/repair-writes";
import { ingestRetailerCaptureInput } from "@cubby/schemas/retailer-capture";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { and, asc, eq, inArray, like, ne, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { updateExpense } from "~/domains/expense/server/repo/crud";
import { digestValue } from "~/domains/financial-transaction/server/policy/booking-fingerprint";
import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { createPurchaseEventRecords } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { ingestAndSettleRetailerCaptures } from "~/domains/purchase-import/server/operations/ingest-and-settle-captures";
import { ingestRetailerCapture } from "~/domains/purchase-import/server/operations/ingest-retailer-capture";
import { syntheticRetainedMail } from "~/domains/purchase-import/server/service/gmail/retained-mail.fixtures";
import {
  readItemizations,
  readRunItemizations,
  undoPurchaseItemization,
} from "~/domains/purchase-money/server/repo/purchase-itemization";
import { settleOrderEvidence } from "~/domains/purchase-money/server/repo/settle-order-evidence";
import { updatePurchase } from "~/domains/purchase/server/repo/purchase";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import {
  browserAgentCommand,
  browserCompanionGrant,
  browserOrderLocator,
} from "~/server/db/browser-companion-schema";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { appSettings } from "~/server/db/retained-tables";
import {
  auditLog,
  entityExternalId,
  expense,
  expenseAttribution,
  externalSource,
  financialTransactionAllocation,
  ledgerSourceClaim,
  orderMailEvent,
  purchase,
  run,
  shipmentItem,
  sourceOrderObservation,
  vendorAccount,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";

import { captureInputFromExtraction } from "../policy/ai-receipt-extraction";
import { claimAsExtraction } from "../policy/ai-receipt-extraction";
import { resolveBrowserInstance } from "../repo/grants";
import { releaseHeldReceipt } from "../repo/held-receipts";
import { setRepairWritesSwitch } from "../repo/itemization-switch";
import {
  applyBrowserRepairProposal,
  decideBrowserRepairProposal,
  saveBrowserRepairProposal,
  undoBrowserRepairProposal,
} from "./browser-repair";
import { itemizePurchase, type OrderReader } from "./itemize-purchase";
import { saveOrderPage, undoRepairWrite } from "./save-order-page";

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

type Claim = ItemizePurchaseRequest["order"];
const claim: Claim = {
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

/** The clip extraction of an honest reader, which may leave fields null. */
type Reading = Partial<ReturnType<typeof claimAsExtraction>>;
const readingOf = (change: Reading = {}) => ({
  order: { ...claimAsExtraction(claim), ...change },
  model: "synthetic-reader",
});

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
      /** Added to the page's address. */
      query?: string;
      mode?: PurchaseRepairMode;
      page?: Partial<BrowserCommandObservation>;
      host?: string;
      /** What the second reader sees on the page, where it is not `claim`. */
      reading?: Reading;
    } = {},
  ) {
    const reads: Parameters<OrderReader>[0][] = [];
    const generation = crypto.randomUUID();
    const url = `https://${options.host ?? HOST}/orders/1001${options.query ?? ""}`;
    const active = await insert(ctx.db, "run", {
      purpose: "purchase_repair",
      status: "running",
      trigger: "manual",
      agentSessionId: crypto.randomUUID(),
      actorName: party.name,
      actorEmail: "member@example.test",
      actorLedgerPartyShortcode: party.shortcode,
      actorLedgerPartyName: party.name,
      actorLedgerPartyKind: party.kind,
      actorUserId: ctx.actor.userId,
      ledgerPartyId: party.id,
      dispatchEventId: generation,
      coordinatorModel: "synthetic-pi",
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
        (db, work) =>
          withTransactionDatabase(db, (tx) =>
            work(tx, {
              runId: active.id,
              generation: override.generation ?? generation,
            }),
          ),
        { ...request, ...change },
        {
          read: async (page) => {
            reads.push(page);
            return readingOf(options.reading);
          },
          ...deps,
        },
      );
    const savePage = (
      change: Partial<SaveOrderPageRequest> = {},
      override: { generation?: string; actor?: ActorContext } = {},
    ) =>
      saveOrderPage(
        ctx.db,
        { ...(override.actor ?? ctx.actor), writeSource: "pi_repair" },
        (db, work) =>
          withTransactionDatabase(db, (tx) =>
            work(tx, {
              runId: active.id,
              generation: override.generation ?? generation,
            }),
          ),
        {
          requestKey: "page",
          purchaseShortcode: request.purchaseShortcode,
          pageRef: request.pageRef,
          orderId: ORDER,
          ...change,
        },
      );
    return { run: active, itemize, reads, savePage };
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
  /** What the member's own undo does, whichever change the receipt names. */
  const undoWrite = async (
    { party }: Household,
    purchaseId: PurchaseId,
    receiptRef: string,
  ) => {
    const [target] = await q()
      .select({ purchaseShortcode: purchase.shortcode })
      .from(purchase)
      .where(eq(purchase.id, purchaseId));
    return undoRepairWrite(
      ctx.db,
      { ...ctx.actor, writeSource: "repair_undo" },
      party.id,
      { ...target!, receiptRef },
    );
  };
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
      expect(await readRunItemizations(ctx.db, active.id)).toMatchObject([
        { receiptRef: receipt.receiptRef, itemCount: 2, undone: false },
      ]);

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

  /** What the whole household has booked, not only the target. */
  const booked = async () => ({
    purchases: await q().$count(purchase, notDeleted(purchase)),
    expenses: await q().$count(expense, notDeleted(expense)),
  });
  /** The same order from a source of its own, settled as every import is. */
  const importOrder = async (
    { party, vendor }: Household,
    order: { orderId?: string | null; orderedAt?: string },
    externalKey: string = crypto.randomUUID(),
  ) =>
    withTransactionDatabase(ctx.db, async (tx) => {
      const [account] = await repositoryQueries(tx)
        .select()
        .from(vendorAccount)
        .where(eq(vendorAccount.vendorId, vendor.id));
      const known = await repositoryQueries(tx)
        .select({ id: sourceOrderObservation.id })
        .from(sourceOrderObservation);
      await ingestRetailerCapture(
        tx,
        ctx.actor,
        party.id,
        captureInputFromExtraction(
          { ...claimAsExtraction(claim), ...order },
          {
            vendorShortcode: parseShortcodeFor("vendor", vendor.shortcode),
            vendorName: vendor.name,
            vendorAccountShortcode: parseShortcodeFor(
              "vendorAccount",
              account!.shortcode,
            ),
            externalKey,
          },
        ),
      );
      const added = (
        await repositoryQueries(tx).select().from(sourceOrderObservation)
      ).filter((row) => !known.some(({ id }) => id === row.id));
      expect(added).toHaveLength(1);
      return settleOrderEvidence(tx, added, { actor: systemActor() });
    });
  const emptyPurchase = async ({ party, vendor }: Household) =>
    (
      await createPurchaseEventRecords(
        ctx.db,
        "purchase",
        [
          {
            vendorId: vendor.id,
            date: DAY,
            orderId: ORDER,
            purchaserOverrideId: party.id,
          },
        ],
        systemActor(),
      )
    )[0]!;

  it.each([
    ["a bank placeholder", (home: Household) => bankPurchase(home)],
    [
      "a numbered bank placeholder",
      (home: Household) => bankPurchase(home, { orderId: ORDER }),
    ],
    ["an empty purchase", emptyPurchase],
  ])(
    "books an undone order nowhere until it is asked for again: %s",
    async (_shape, make) => {
      const home = await household();
      const target = await make(home);
      const { itemize } = await repairRun(home, target);
      const before = await booked();
      const receipt = applied(await itemize());
      await undo(target.id, receipt.receiptRef);
      expect(await booked()).toEqual(before);
      const restored = await stateOf();

      // A member's release says the receipt may be read, not booked again.
      const [stored] = await q().select().from(sourceOrderObservation);
      await releaseHeldReceipt(
        ctx.db,
        ctx.actor,
        {
          ledgerPartyId: home.party.id,
          userId: userId.parse(ctx.actor.userId),
        },
        stored!.id,
      );
      expect(await booked()).toEqual(before);
      expect(await importOrder(home, {})).toMatchObject([
        { status: "waiting", purchaseId: null },
      ]);
      await importOrder(home, { orderId: `#${ORDER.toLowerCase()}` });
      await importOrder(home, { orderId: null });
      expect(await booked()).toEqual(before);
      const now = await stateOf();
      expect(now.purchases).toEqual(restored.purchases);
      expect(now.expenses).toEqual(restored.expenses);
      expect(now.allocations).toEqual(restored.allocations);

      // Another order of the same store is not part of that decision.
      expect(
        await importOrder(home, {
          orderId: "TEST-2002",
          orderedAt: "2026-04-20",
        }),
      ).toMatchObject([{ status: "settled" }]);
      expect((await booked()).purchases).toBe(before.purchases + 1);
    },
  );

  it.each([
    [
      "an import reference",
      async (expenseId: ExpenseId) => {
        const source = "synthetic-itemize-claim";
        await q()
          .insert(externalSource)
          .values({ slug: source, label: "Synthetic claim" })
          .onConflictDoNothing();
        await q()
          .insert(ledgerSourceClaim)
          .values({
            expenseId,
            source,
            sourceKey: "synthetic-itemize-claim-1",
            sourceKeyVersion: 1,
            normalizedEvidence: {
              amount: 8,
              occurredOn: DAY,
              description: "Synthetic claim",
              context: null,
              disambiguator: null,
            },
            targetAmountMinor: 800n,
            reconciliationDecision: "amounts_match",
          });
      },
    ],
    [
      "a stocked copy",
      async (expenseId: ExpenseId) => {
        const item = await insert(ctx.db, "product", { name: "Synthetic mug" });
        const location = await insert(ctx.db, "location", {
          name: "Synthetic shelf",
          type: "room",
        });
        await insert(ctx.db, "inventory", {
          productId: item.id,
          amountValue: 1,
          amountUnit: "each",
          locationId: location.id,
          sourceExpenseId: expenseId,
        });
      },
    ],
    [
      "a parcel item",
      async (expenseId: ExpenseId) => {
        const item = await insert(ctx.db, "product", { name: "Synthetic mug" });
        const parcel = await insert(ctx.db, "shipment", {
          name: "Synthetic parcel",
          purpose: "incoming",
        });
        await q()
          .insert(shipmentItem)
          .values({ shipmentId: parcel.id, productId: item.id, expenseId });
      },
    ],
  ])("refuses to undo once %s hangs off an item", async (_what, attach) => {
    const home = await household();
    const target = await bankPurchase(home);
    const { itemize } = await repairRun(home, target);
    const receipt = applied(await itemize());
    const [line] = await q()
      .select({ id: expense.id })
      .from(expense)
      .where(eq(expense.shortcode, receipt.expenseShortcodes[0]!));
    await attach(line!.id);
    const attached = await evidence();
    await expect(undo(target.id, receipt.receiptRef)).rejects.toThrow(
      "changed after the itemization",
    );
    expect(await evidence()).toEqual(attached);
  });

  const extractions = async () =>
    new Map(
      (await q().select().from(sourceOrderObservation)).map((row) => [
        row.id,
        row.extraction,
      ]),
    );

  it("leaves a hold that is no longer the undo's own", async () => {
    const home = await household();
    const target = await bankPurchase(home);
    const { itemize } = await repairRun(home, target);
    await undo(target.id, applied(await itemize()).receiptRef);
    const [stored] = await q().select().from(sourceOrderObservation);
    await q()
      .update(sourceOrderObservation)
      .set({
        extraction: importExtractionOutcome.parse({
          ...stored!.extraction,
          browserReviewHold: {
            detail: "Synthetic hold for another reason.",
            aliases: ["order:other"],
          },
        }),
      })
      .where(eq(sourceOrderObservation.id, stored!.id));
    const held = await extractions();
    expect(await refusal(() => itemize({ requestKey: "second" }))).toBe("held");
    expect(await extractions()).toEqual(held);
  });

  it("releases only the hold of the page it books", async () => {
    const home = await household();
    const target = await bankPurchase(home);
    const first = await repairRun(home, target);
    await undo(target.id, applied(await first.itemize()).receiptRef);
    // Another order's page once explained this purchase too, and was undone.
    const later = await repairRun(home, target, {
      page: { text: pageText().replace(ORDER, "TEST-3003") },
      reading: { orderId: "TEST-3003" },
    });
    const order = { ...claim, orderId: "TEST-3003" };
    await undo(target.id, applied(await later.itemize({ order })).receiptRef);
    const held = await extractions();
    expect(held.size).toBe(2);
    applied(await first.itemize({ requestKey: "second" }));
    const changed = [...(await extractions())].filter(
      ([id, extraction]) =>
        JSON.stringify(extraction) !== JSON.stringify(held.get(id)),
    );
    expect(changed).toHaveLength(1);
    expect(changed[0]![1].status).toBe("ready");
  });

  it("fills an empty purchase with a recorded order number, and undoes it", async () => {
    const home = await household();
    const target = await emptyPurchase(home);
    const { itemize } = await repairRun(home, target);
    const before = await stateOf(target.id);
    const receipt = applied(await itemize());
    expect(await lines(target.id)).toMatchObject(ITEMS);
    await undo(target.id, receipt.receiptRef);
    expect(await stateOf(target.id)).toEqual(before);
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

  it("refuses a value the stored page does not print without a second reading", async () => {
    const home = await household();
    const target = await bankPurchase(home);
    const { itemize, reads } = await repairRun(home, target);
    const [mug, tray] = claim.lines;
    for (const stated of [
      [{ ...mug!, title: "Birch bowl" }, tray!],
      [
        { ...mug!, amount: 13 },
        { ...tray!, amount: 7 },
      ],
    ])
      expect(
        await refusal(() => itemize({ order: { ...claim, lines: stated } })),
      ).toBe("not_printed");
    expect(
      await refusal(() =>
        itemize({ order: { ...claim, orderId: "TEST-9999" } }),
      ),
    ).toBe("order_unclear");
    expect(reads).toEqual([]);
    // A count has no label of its own, so only the second reading settles it.
    const miscounted = [{ ...mug!, quantity: 5 }, tray!];
    expect(
      await refusal(() => itemize({ order: { ...claim, lines: miscounted } })),
    ).toBe("readings_disagree");
  });

  /** A receipt around these items, in the wording most stores share. */
  const receipt = (
    items: string,
    {
      number = `Order # ${ORDER}`,
      date = "Order placed February 3, 2026",
      sums = "Grand total $20.00",
      paid = "Visa ending in 4242 $20.00",
    } = {},
  ) =>
    ["Order details", number, date, items, sums, "Payment method", paid].join(
      "\n",
    );
  const item = (
    title: string,
    amount: number,
    quantity: number | null = null,
  ) => ({ title, quantity, unit: null, unitPrice: null, amount }) as const;
  const read = (
    title: string,
    amount: number,
    quantity: number | null = null,
  ) =>
    claimAsExtraction({ ...claim, lines: [item(title, amount, quantity)] })
      .lines[0]!;
  const visa = claim.payments[0]!;
  const charge = (
    kind: Claim["charges"][number]["kind"],
    label: string,
    amount: number,
  ) => ({ kind, label, amount });
  const twelve = {
    sums: "Grand total $12.00",
    paid: "Visa ending in 4242 $12.00",
  };
  const PAID_12 = { total: 12, payments: [{ ...visa, amount: 12 }] };
  const ONE_MUG = { lines: [item("Pine mug", 20)] };

  /** `honest`: the claim that says what the page says, and books. */
  type Misreading = {
    page: string;
    bank?: number;
    reading: Reading;
    wrong: Partial<Claim>;
    refused: { reason: string; field?: string; detail?: unknown };
    honest?: Partial<Claim>;
  };
  const disagree = (field: string, where?: string) => ({
    reason: "readings_disagree",
    field,
    ...(where && { detail: expect.stringContaining(`agree on ${where}.`) }),
  });
  const MISREADINGS: Record<string, Misreading> = {
    "an item that was replaced": {
      page: receipt(
        "Pine mug\nOut of stock\nReplaced with\nCeramic cup\n$12.00",
        twelve,
      ),
      bank: 12,
      reading: { ...PAID_12, lines: [read("Ceramic cup", 12)] },
      wrong: { ...PAID_12, lines: [item("Pine mug", 12)] },
      refused: disagree("lines", "the title of line 1"),
      honest: { ...PAID_12, lines: [item("Ceramic cup", 12)] },
    },
    "a variant as the item's name": {
      page: receipt("Crew Neck T-Shirt\nNavy / M\n$12.00", twelve),
      bank: 12,
      reading: {
        ...PAID_12,
        lines: [read("Crew Neck T-Shirt - Navy / M", 12)],
      },
      wrong: { ...PAID_12, lines: [item("Navy / M", 12)] },
      refused: disagree("lines"),
      honest: { ...PAID_12, lines: [item("Crew Neck T-Shirt Navy / M", 12)] },
    },
    "a longer title's first words": {
      page: receipt("Pine mug lid\n$20.00\nRelated: Pine mug"),
      reading: { lines: [read("Pine mug lid", 20)] },
      wrong: ONE_MUG,
      refused: disagree("lines"),
      honest: { lines: [item("Pine mug lid", 20)] },
    },
    "two of one item as one at the struck price": {
      page: receipt("Pine mug\n$20.00\n$12.00\nPine mug\n$8.00"),
      reading: { lines: [read("Pine mug", 12), read("Pine mug", 8)] },
      wrong: ONE_MUG,
      refused: disagree("lines", "how many items there are"),
      honest: { lines: [item("Pine mug", 8), item("Pine mug", 12)] },
    },
    "a charge as an item": {
      page: receipt("Pine mug\n$12.00\nShipping\n$8.00"),
      reading: {
        lines: [read("Pine mug", 12)],
        charges: [charge("shipping", "Shipping", 8)],
      },
      wrong: { lines: [item("Pine mug", 12), item("Shipping", 8)] },
      refused: disagree("lines"),
      honest: {
        lines: [item("Pine mug", 12)],
        charges: [charge("shipping", "Shipping", 8)],
      },
    },
    "a bare count left out": {
      page: receipt("Pine mug 2 $20.00"),
      reading: { lines: [read("Pine mug", 20, 2)] },
      wrong: ONE_MUG,
      refused: disagree("lines", "the count of line 1"),
      honest: { lines: [item("Pine mug", 20, 2)] },
    },
    "a count before its title left out": {
      page: receipt("Qty: 2\nPine mug\n$20.00"),
      reading: { lines: [read("Pine mug", 20, 2)] },
      wrong: { lines: [item("Pine mug", 20, 1)] },
      refused: disagree("lines"),
      honest: { lines: [item("Pine mug", 20, 2)] },
    },
    "a count inside the title": {
      page: receipt("Pine mug\nQty: 2\n$20.00"),
      reading: { lines: [read("Pine mug", 20, 2)] },
      wrong: { lines: [item("Pine mug Qty: 2", 20)] },
      refused: { reason: "not_printed", field: "lines" },
      honest: { lines: [item("Pine mug", 20, 2)] },
    },
    "the cheaper of two items for the whole total": {
      page: pageText(),
      reading: {},
      wrong: { lines: [item("Oak tray", 20)] },
      refused: disagree("lines"),
      honest: {},
    },
    "a recommended product": {
      page: `${pageText()}\nYou may also like\nBirch bowl\n$20.00`,
      reading: {},
      wrong: { lines: [item("Birch bowl", 20)] },
      refused: disagree("lines"),
      honest: {},
    },
    "one printed row twice": {
      page: receipt("Pine mug\n$10.00\nOak tray\n$10.00"),
      reading: { lines: [read("Pine mug", 10), read("Oak tray", 10)] },
      wrong: { lines: [item("Pine mug", 10), item("Pine mug", 10)] },
      refused: disagree("lines"),
      honest: { lines: [item("Pine mug", 10), item("Oak tray", 10)] },
    },
    "a year as the order number": {
      page: receipt("Pine mug\n$20.00", { number: `Confirmation ${ORDER}` }),
      reading: { lines: [read("Pine mug", 20)] },
      wrong: { ...ONE_MUG, orderId: "2026" },
      refused: disagree("orderId"),
      honest: ONE_MUG,
    },
    "a name that goes on in the next line": {
      page: receipt("Mug\nWarmer\n$20.00"),
      reading: { lines: [read("Mug Warmer", 20)] },
      wrong: { lines: [item("Mug", 20)] },
      refused: disagree("lines"),
      honest: { lines: [item("Mug Warmer", 20)] },
    },
    "a recommendation that starts like the item": {
      page: receipt("Pine mug lid\n$20.00\nRelated\nPine mug\nLid organizer"),
      reading: { lines: [read("Pine mug lid", 20)] },
      wrong: ONE_MUG,
      refused: disagree("lines"),
      honest: { lines: [item("Pine mug lid", 20)] },
    },
    "a weight without its number": {
      page: receipt("Pine nuts\n1 kg\n$20.00"),
      reading: { lines: [{ ...read("Pine nuts", 20, 1), unit: "kg" }] },
      wrong: { lines: [{ ...item("Pine nuts", 20), unit: "kg" }] },
      refused: { reason: "not_printed", field: "lines" },
      honest: { lines: [{ ...item("Pine nuts", 20, 1), unit: "kg" }] },
    },
    "an item's name on a charge": {
      page: receipt("Pine mug\n$12.00\nShipping\n$8.00"),
      reading: {
        lines: [read("Pine mug", 12)],
        charges: [charge("shipping", "Shipping", 8)],
      },
      wrong: {
        lines: [item("Pine mug", 12)],
        charges: [charge("shipping", "Pine mug", 8)],
      },
      refused: disagree("charges"),
      honest: {
        lines: [item("Pine mug", 12)],
        charges: [
          charge("shipping", "Shipping", 8),
          charge("tax", "Pine mug", 0),
        ],
      },
    },
    "the year of a dated order from a yearless delivery": {
      page: receipt("Pine mug\n$20.00", {
        date: "Order placed February 3, 2025\nDelivery confirmed February 3",
      }),
      reading: { lines: [read("Pine mug", 20)], orderedAt: "2025-02-03" },
      wrong: ONE_MUG,
      refused: { reason: "not_printed", field: "orderedAt" },
    },
    ...Object.fromEntries(
      [
        "Order placed 2025/02/03",
        "Order placed 02/03/25",
        "Order placed 2025-2-3",
        "Order placed 20250203",
        "Order placed 020325",
        "Order placed 3 Feb 25",
        "Order placed 3rd Feb 25",
        "Order placed February 3,25",
        "Order placed 02/03 25",
        "Order placed February 3, \u201925",
      ].map((placed): [string, Misreading] => [
        `another year for "${placed}"`,
        {
          page: receipt("Pine mug\n$20.00", {
            date: `${placed}\nConfirmed February 3`,
          }),
          reading: { lines: [read("Pine mug", 20)], orderedAt: "2025-02-03" },
          wrong: ONE_MUG,
          refused: disagree("orderedAt"),
        },
      ]),
    ),
    "a pickup day as the order date": {
      page: receipt("Pine mug\n$20.00", {
        date: "Pickup confirmed February 3",
      }),
      reading: { lines: [read("Pine mug", 20)] },
      wrong: ONE_MUG,
      refused: { reason: "not_printed", field: "orderedAt" },
    },
    "a recommendation that spells the item over two lines": {
      page: receipt(
        "Mug Warmer / Coaster\n$20.00\nRelated\nMug\nWarmer / Coaster",
      ),
      reading: { lines: [read("Mug Warmer / Coaster", 20)] },
      wrong: { lines: [item("Mug", 20)] },
      refused: disagree("lines"),
      honest: { lines: [item("Mug Warmer / Coaster", 20)] },
    },
    "an item's name that starts like the charge": {
      page: receipt("Shipping boxes\n$12.00\nShipping & handling\n$8.00"),
      reading: {
        lines: [read("Shipping boxes", 12)],
        charges: [charge("shipping", "Shipping", 8)],
      },
      wrong: {
        lines: [item("Shipping boxes", 12)],
        charges: [charge("shipping", "Shipping boxes", 8)],
      },
      refused: disagree("charges"),
      honest: {
        lines: [item("Shipping boxes", 12)],
        charges: [charge("shipping", "Shipping & handling", 8)],
      },
    },
    ...Object.fromEntries(
      [
        "Visa ending in (9999)",
        "Visa last four 9999",
        "Visa ...9999",
        "Visa \u20269999",
      ].map((label): [string, Misreading] => [
        `another card as "${label}"`,
        {
          page: pageText(),
          reading: {},
          wrong: { payments: [{ ...visa, label }] },
          refused: disagree("payments"),
          honest: {},
        },
      ]),
    ),
    "a state's tax as shipping": {
      page: receipt("Pine mug\n$18.00\nCA sales tax\n$2.00", {
        paid: "Visa 4242 Exp 11 2028 $20.00",
      }),
      reading: {
        lines: [read("Pine mug", 18)],
        charges: [charge("tax", "Sales tax", 2)],
        payments: [{ ...visa, label: "Visa 4242 Exp 11 2028" }],
      },
      wrong: {
        lines: [item("Pine mug", 18)],
        charges: [charge("shipping", "CA sales tax", 2)],
      },
      refused: disagree("charges"),
      honest: {
        lines: [item("Pine mug", 18)],
        charges: [charge("tax", "CA sales tax", 2)],
        payments: [{ ...visa, label: "Visa 4242 Exp 11 2028" }],
      },
    },
    "a payment label that names another card": {
      page: `Store card ending in 9999\n${pageText()}`,
      reading: {},
      wrong: { payments: [{ ...visa, label: "card ending in 9999" }] },
      refused: disagree("payments"),
    },
    "the delivery date as the order date": {
      page: receipt("Pine mug\n$20.00", {
        date: "Order placed February 1, 2026\nDelivered February 3, 2026",
      }),
      reading: { lines: [read("Pine mug", 20)], orderedAt: "2026-02-01" },
      wrong: ONE_MUG,
      refused: disagree("orderedAt"),
      honest: { ...ONE_MUG, orderedAt: "2026-02-01" },
    },
    "a confirmed delivery as the order date": {
      page: receipt("Pine mug\n$20.00", {
        date: "Delivery confirmed February 3, 2026",
      }),
      reading: { lines: [read("Pine mug", 20)], orderedAt: null },
      wrong: ONE_MUG,
      refused: disagree("orderedAt"),
    },
    "the subtotal as the total": {
      page: receipt("Pine mug\n$20.00", {
        sums: "Subtotal $20.00\nTax $5.00\nGrand total $25.00",
        paid: "Visa ending in 4242",
      }),
      reading: {
        lines: [read("Pine mug", 20)],
        charges: [charge("tax", "Tax", 5)],
        total: 25,
        payments: [{ ...visa, amount: 25 }],
      },
      wrong: ONE_MUG,
      refused: disagree("total"),
    },
    "the total's label as a payment": {
      page: pageText(),
      reading: {},
      wrong: {
        payments: [{ ...visa, label: "Grand total", cardLastFour: null }],
      },
      refused: disagree("payments"),
      honest: {},
    },
    "a card number from elsewhere on the page": {
      page: `SKU 4242\n${pageText().replace("4242", "9999")}`,
      reading: { payments: [{ ...visa, cardLastFour: "9999" }] },
      wrong: {},
      refused: disagree("payments"),
    },
    "shipping as a discount": {
      page: receipt("Pine mug\n$14.00\nShipping\n$6.00"),
      reading: {
        lines: [read("Pine mug", 14)],
        charges: [charge("shipping", "Shipping", 6)],
      },
      wrong: {
        lines: [item("Pine mug", 14)],
        charges: [charge("discount", "Shipping", -6)],
      },
      refused: disagree("charges"),
      honest: {
        lines: [item("Pine mug", 14)],
        charges: [charge("shipping", "Shipping", 6)],
      },
    },
    "cash as a bank payment": {
      page: receipt("Pine mug\n$20.00", { paid: "Cash $20.00" }),
      reading: {
        lines: [read("Pine mug", 20)],
        payments: [
          { tender: "other", label: "Cash", amount: 20, cardLastFour: null },
        ],
      },
      wrong: {
        ...ONE_MUG,
        payments: [
          { tender: "bank", label: "Cash", amount: 20, cardLastFour: null },
        ],
      },
      refused: { reason: "order_unclear", field: "payments" },
    },
  };
  it.each(Object.entries(MISREADINGS))(
    "refuses %s, then books the honest claim",
    async (_what, { page, bank, reading, wrong, refused, honest }) => {
      const home = await household();
      const target = await bankPurchase(home, { amount: bank });
      const { itemize, reads } = await repairRun(home, target, {
        page: { text: page },
        reading,
      });
      const before = await evidence();
      expect(await itemize({ order: { ...claim, ...wrong } })).toMatchObject({
        status: "refused",
        ...refused,
      });
      expect(await evidence()).toEqual(before);
      if (!honest) return;
      const order = { ...claim, ...honest };
      applied(await itemize({ order }));
      const booked = await lines(target.id);
      expect(booked.map(({ name }) => name)).toEqual(
        expect.arrayContaining(
          order.lines.map(({ title }) => expect.stringContaining(title)),
        ),
      );
      expect(booked).toHaveLength(
        order.lines.length + order.charges.filter((row) => row.amount).length,
      );
      // The corrected claim met the reading already made of this page.
      expect(reads).toHaveLength(1);
    },
  );

  // Both readings are the same and wrong. Money or the page still refuses.
  const noEnding = {
    payments: [{ ...visa, label: "Visa", cardLastFour: null }],
  };
  it.each<[string, string, Partial<Claim>, number, string]>([
    [
      "the subtotal for the total",
      receipt("Pine mug\n$20.00", {
        sums: "Subtotal $20.00\nTax $5.00\nGrand total $25.00",
        paid: "Visa ending in 4242",
      }),
      ONE_MUG,
      25,
      "total_differs",
    ],
    [
      "one item missing",
      pageText(),
      { lines: [item("Pine mug", 12, 2)] },
      20,
      "order_unclear",
    ],
    [
      "a title nobody printed",
      pageText(),
      { lines: [item("Birch bowl", 20)] },
      20,
      "not_printed",
    ],
    [
      "a second order",
      `${pageText()}\nOrder # TEST-2002`,
      {},
      20,
      "order_unclear",
    ],
    [
      "a card on two lines",
      pageText().replace("4242", "\n9999"),
      noEnding,
      20,
      "account_conflict",
    ],
    [
      "a card in brackets",
      pageText().replace("ending in 4242", "(9999)"),
      noEnding,
      20,
      "account_conflict",
    ],
    [
      "a card by its last four",
      pageText().replace("ending in 4242", "last four digits: 9999"),
      noEnding,
      20,
      "account_conflict",
    ],
    [
      "a masked card",
      pageText().replace("ending in 4242", "\u2022\u2022\u2022\u2022 9999"),
      noEnding,
      20,
      "account_conflict",
    ],
  ])(
    "refuses when both readings miss the same thing: %s",
    async (_what, text, shared, amount, reason) => {
      const home = await household();
      // The order number names the target, so nothing else vouches for it.
      const target = await bankPurchase(home, { amount, orderId: ORDER });
      const order = { ...claim, ...shared };
      const { itemize } = await repairRun(home, target, {
        page: { text },
        reading: claimAsExtraction(order),
      });
      expect(await refusal(() => itemize({ order }))).toBe(reason);
    },
  );

  it("shows the second reader the page and nothing else, outside the money lock", async () => {
    const home = await household();
    const target = await bankPurchase(home);
    const { itemize, reads } = await repairRun(home, target);
    const receipt = applied(
      await itemize(
        {},
        {},
        {
          read: async (page) => {
            reads.push(page);
            // Another writer takes the lock and the Run while the model reads.
            await withMoneyLock(
              ctx.db,
              (tx) => repositoryQueries(tx).update(run).set({ updated: 7 }),
              { limits: "queued" },
            );
            return readingOf();
          },
        },
      ),
    );
    expect(reads).toEqual([
      {
        pageUrl: `https://${HOST}/orders/1001`,
        title: "Order details",
        compactText: pageText(),
        tables: "",
        readOn: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/u),
      },
    ]);
    // A replay needs no model.
    expect(await itemize()).toEqual({ ...receipt, replayed: true });
    expect(reads).toHaveLength(1);
  });

  it("checks the Run and the switch again after the second reading", async () => {
    const home = await household();
    const target = await bankPurchase(home);
    const { itemize } = await repairRun(home, target);
    const during = (change: () => Promise<unknown>) =>
      itemize(
        {},
        {},
        {
          read: async () => {
            await change();
            return readingOf();
          },
        },
      );
    const before = await stateOf();
    expect(
      await during(() => setRepairWritesSwitch(ctx.db, { enabled: false })),
    ).toMatchObject({ status: "refused", reason: "stopped" });
    await setRepairWritesSwitch(ctx.db, { enabled: true });
    const other = await repairRun(home, target);
    await expect(
      other.itemize(
        {},
        {},
        {
          read: async () => {
            await q()
              .update(run)
              .set({ dispatchEventId: crypto.randomUUID() })
              .where(eq(run.id, other.run.id));
            return readingOf();
          },
        },
      ),
    ).rejects.toThrow("no longer active");
    expect(await stateOf()).toEqual(before);
  });

  it("saves nothing when the page cannot be read again, and can be retried", async () => {
    const home = await household();
    const target = await bankPurchase(home);
    const { itemize } = await repairRun(home, target);
    expect(
      await refusal(() =>
        itemize(
          {},
          {},
          {
            read: async () => {
              throw new Error("synthetic budget refusal");
            },
          },
        ),
      ),
    ).toBe("reader_unavailable");
    applied(await itemize());
  });

  it("refuses a page from another store and a card that did not pay", async () => {
    const home = await household();
    const target = await bankPurchase(home);
    const elsewhere = await repairRun(home, target, { host: "other.example" });
    expect(await refusal(() => elsewhere.itemize())).toBe("wrong_store");
    const payments = [
      { ...claim.payments[0]!, label: "Visa", cardLastFour: "7777" },
    ];
    const card = await repairRun(home, target, {
      page: { text: pageText().replace("4242", "7777") },
      reading: { payments },
    });
    expect(
      await refusal(() => card.itemize({ order: { ...claim, payments } })),
    ).toBe("account_conflict");
  });

  it("accepts a yearless date or unprinted payment only with the bank's support", async () => {
    const home = await household();
    const recent = new Date(Date.now() - 20 * 86_400_000);
    const date = recent.toISOString().slice(0, 10);
    const day = recent.toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      timeZone: "UTC",
    });
    const text = pageText()
      .replace(
        "Order placed February 3, 2026",
        `Shipping information\nConfirmed ${day}`,
      )
      .replace("4242 $20.00", "4242");
    const order = {
      ...claim,
      orderedAt: date,
      payments: [{ ...claim.payments[0]!, amount: null }],
    };
    // Same order number and total, but the bank paid in another season.
    const far = await bankPurchase(home, {
      orderId: ORDER,
      date: "2025-01-15",
    });
    // The reader dates it from the day the page was read.
    const reading = {
      orderedAt: date,
      payments: order.payments,
    };
    const wrong = await repairRun(home, far, { page: { text }, reading });
    expect(await refusal(() => wrong.itemize({ order }))).toBe("needs_member");
    await q()
      .update(purchase)
      .set({ deletedAt: new Date() })
      .where(eq(purchase.id, far.id));

    const target = await bankPurchase(home, { date });
    const { itemize } = await repairRun(home, target, {
      page: { text },
      reading,
    });
    const receipt = applied(await itemize({ order }));
    await undo(target.id, receipt.receiptRef);
    // An empty purchase has no payment that could support either.
    const unpaid = await repairRun(home, target, { page: { text }, reading });
    await q()
      .update(financialTransactionAllocation)
      .set({ deletedAt: new Date() })
      .where(eq(financialTransactionAllocation.purchaseId, target.id));
    expect(await refusal(() => unpaid.itemize({ order }))).toBe("needs_member");
  });

  it("asks about a much later order that reuses an undone order's number", async () => {
    const home = await household();
    const target = await bankPurchase(home);
    const { itemize } = await repairRun(home, target);
    const receipt = applied(await itemize());
    await undo(target.id, receipt.receiptRef);
    const orderDecisions = () =>
      q()
        .select({ subject: decision.subject, field: decision.field })
        .from(decision)
        .where(like(decision.subject, "purchaseEvent:%"));
    const on = async (orderedAt: string, amount: number) => {
      const { items } = await ingestAndSettleRetailerCaptures(
        ctx.db,
        ctx.actor,
        home.party.id,
        ingestRetailerCaptureInput.parse({
          orders: [
            {
              vendorId: home.vendor.shortcode,
              source: { externalKey: `synthetic:${orderedAt}` },
              orderId: ORDER,
              orderedAt,
              defaultTrade: "other",
              currency: "USD",
              printedGrandTotal: amount,
              lines: [{ title: "Birch bowl", amount, lineKind: "principal" }],
              payments: [{ amount, tender: "card", cardLastFour: "4242" }],
            },
          ],
        }),
      );
      return items[0]!;
    };
    expect(await on("2026-02-10", 45)).toMatchObject({
      settlementStatus: "held",
    });
    // An instant counts on the household's day, here the sixtieth.
    const before = await orderDecisions();
    expect(await on("2026-04-05T01:00:00Z", 45)).toMatchObject({
      settlementStatus: "held",
    });
    expect(await orderDecisions()).toEqual(before);
    // Release those copies, so only the undo's own hold is left.
    for (const { id } of await q()
      .select({ id: sourceOrderObservation.id })
      .from(sourceOrderObservation)
      .where(
        inArray(sourceOrderObservation.sourceExternalKey, [
          "synthetic:2026-02-10",
          "synthetic:2026-04-05T01:00:00Z",
        ]),
      ))
      await releaseHeldReceipt(
        ctx.db,
        ctx.actor,
        { ledgerPartyId: home.party.id, userId: ctx.actor.userId },
        id,
      );
    expect(await on("2026-10-03", 45)).toMatchObject({
      settlementStatus: "conflict",
      settlementReason: expect.stringMatching(/two orders are distinct/u),
      purchaseId: null,
    });
    expect(await lines(target.id)).toHaveLength(1);
  });

  it("reads one page once however often the Run opened it", async () => {
    const home = await household();
    const target = await bankPurchase(home);
    const { run: active, itemize, reads } = await repairRun(home, target);
    const wrong = { ...claim, lines: [{ ...claim.lines[1]!, amount: 20 }] };
    expect(await refusal(() => itemize({ order: wrong }))).toBe(
      "readings_disagree",
    );
    const [first] = await q()
      .select()
      .from(browserAgentCommand)
      .where(eq(browserAgentCommand.runId, active.id));
    const { id: _, ...copy } = first!;
    const [again] = await q()
      .insert(browserAgentCommand)
      .values(copy)
      .returning({ id: browserAgentCommand.id });
    applied(
      await itemize({
        requestKey: "second",
        pageRef: await browserPageReference(again!.id),
      }),
    );
    expect(reads).toHaveLength(1);
  });

  it("refuses a Run bound to another store account", async () => {
    const home = await household();
    const target = await bankPurchase(home);
    const { run: active, itemize } = await repairRun(home, target);
    const [elsewhere] = await q()
      .select({ id: vendorAccount.id })
      .from(vendorAccount)
      .where(ne(vendorAccount.vendorId, home.vendor.id));
    await q()
      .update(run)
      .set({ vendorAccountId: elsewhere!.id })
      .where(eq(run.id, active.id));
    expect(await refusal(() => itemize())).toBe("account_conflict");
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
    await setRepairWritesSwitch(ctx.db, { enabled: false });
    expect(await refusal(() => itemize())).toBe("stopped");
    await setRepairWritesSwitch(ctx.db, { enabled: true });
    const receipt = applied(await itemize());
    await setRepairWritesSwitch(ctx.db, { enabled: false });
    expect(await itemize()).toMatchObject({ replayed: true });
    await undo(target.id, receipt.receiptRef);
    expect(await refusal(() => itemize({ requestKey: "second" }))).toBe(
      "stopped",
    );
  });

  it("obeys a stop stored before the switch covered every repair write", async () => {
    const home = await household();
    const target = await bankPurchase(home, { orderId: ORDER });
    const { itemize, savePage } = await repairRun(home, target);
    // The row `run.set_itemization` writes, spelled out: a member may store it
    // before this rename ships, so neither the id nor the shape may change.
    await q()
      .insert(appSettings)
      .values({
        id: "21cfde4f-c435-4b3e-b167-8caccfa22683",
        metadata: { enabled: false },
      });
    const before = await stateOf();
    expect(await refusal(() => itemize())).toBe("stopped");
    expect(await savePage()).toMatchObject({
      status: "refused",
      reason: "stopped",
    });
    expect(await stateOf()).toEqual(before);
    // Turning the new switch on lifts that same stop.
    await setRepairWritesSwitch(ctx.db, { enabled: true });
    applied(await itemize());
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

  it("rolls back when booking the order would touch another purchase", async () => {
    const home = await household();
    const target = await bankPurchase(home);
    const sibling = await bankPurchase(home, { date: "2026-05-20" });
    const { itemize } = await repairRun(home, target);
    expect(
      await refusal(() =>
        itemize(
          {},
          {},
          {
            settle: async (tx, ...rest) => {
              await repositoryQueries(tx)
                .update(expense)
                .set({ notes: "Synthetic side effect" })
                .where(eq(expense.purchaseId, sibling.id));
              return settleOrderEvidence(tx, ...rest);
            },
          },
        ),
      ),
    ).toBe("different_purchase");
  });

  it("files the evidence under the Run and its receipt under the page read", async () => {
    const home = await household();
    const target = await bankPurchase(home);
    const { run: active, itemize } = await repairRun(home, target);
    applied(await itemize());
    const [command] = await q().select().from(browserAgentCommand);
    const [entry] = await withTransactionDatabase(ctx.db, (tx) =>
      readItemizations(tx, target.id),
    );
    expect(entry?.receipt).toMatchObject({
      runId: active.id,
      commandId: command!.id,
      pageRef: await browserPageReference(command!.id),
      generation: command!.generation,
      claimModel: "synthetic-pi",
      readerModel: "synthetic-reader",
      readingDigest: digestValue(readingOf().order),
    });
    expect(
      await q()
        .select({ runId: sourceOrderObservation.runId })
        .from(sourceOrderObservation),
    ).toEqual([{ runId: active.id }]);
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

  describe("saving the order page", () => {
    const PAGE = `https://${HOST}/orders/1001`;
    /** A verified link an earlier visit saved for this purchase. */
    const saveLink = (
      { party, vendor }: Household,
      purchaseId: PurchaseId,
      change: Partial<typeof browserOrderLocator.$inferInsert> = {},
    ) =>
      q()
        .insert(browserOrderLocator)
        .values({
          ledgerPartyId: party.id,
          vendorId: vendor.id,
          orderKey: `order:${ORDER}`,
          orderId: ORDER,
          purchaseId,
          detailUrl: PAGE,
          verifiedAt: new Date("2026-02-04T00:00:00Z"),
          ...change,
        });
    const links = () =>
      q()
        .select({
          orderKey: browserOrderLocator.orderKey,
          orderId: browserOrderLocator.orderId,
          purchaseId: browserOrderLocator.purchaseId,
          detailUrl: browserOrderLocator.detailUrl,
          verifiedAt: browserOrderLocator.verifiedAt,
        })
        .from(browserOrderLocator)
        .orderBy(asc(browserOrderLocator.orderKey));
    /** The books, the saved links and the live aliases. */
    const records = async () => ({
      ...(await stateOf()),
      links: await links(),
      aliases: await q()
        .select({ id: entityExternalId.id })
        .from(entityExternalId)
        .where(notDeleted(entityExternalId))
        .orderBy(asc(entityExternalId.id)),
    });
    const everything = async () => ({
      ...(await evidence()),
      ...(await records()),
    });
    const saved = (result: Awaited<ReturnType<typeof saveOrderPage>>) => {
      if (result.status !== "applied") throw new Error(JSON.stringify(result));
      return result;
    };
    it("fills a blank number and refreshes its link, replays, and undoes both", async () => {
      const home = await household();
      const target = await bankPurchase(home);
      await saveLink(home, target.id);
      const { savePage } = await repairRun(home, target);
      const before = await records();

      const receipt = saved(await savePage());
      expect(receipt).toMatchObject({
        orderId: ORDER,
        orderUrl: PAGE,
        replayed: false,
        undone: false,
      });
      const [row] = (await stateOf(target.id)).purchases;
      expect(row).toMatchObject({ orderId: ORDER, statedTotalMinor: 2000 });
      const [link] = await links();
      expect(link!.verifiedAt! > before.links[0]!.verifiedAt!).toBe(true);

      const settled = await everything();
      expect(await savePage()).toEqual({ ...receipt, replayed: true });
      await expect(savePage({ orderId: undefined })).rejects.toThrow(
        "already used",
      );
      expect(await everything()).toEqual(settled);

      const back = () => undoWrite(home, target.id, receipt.receiptRef);
      expect(await back()).toEqual({ replayed: false });
      expect(await records()).toEqual(before);
      expect(await back()).toEqual({ replayed: true });
      expect(await savePage()).toEqual({
        ...receipt,
        replayed: true,
        undone: true,
      });
      expect(await records()).toEqual(before);
    });

    it("saves the first link of a numbered purchase, and removes it on undo", async () => {
      const home = await household();
      const target = await bankPurchase(home, { orderId: ORDER });
      const { savePage } = await repairRun(home, target);
      const before = await records();
      const receipt = saved(await savePage({ orderId: undefined }));
      expect(await links()).toMatchObject([
        { orderId: ORDER, detailUrl: PAGE, purchaseId: target.id },
      ]);
      expect(await stateOf()).toMatchObject({ purchases: before.purchases });
      await undoWrite(home, target.id, receipt.receiptRef);
      expect(await records()).toEqual(before);
    });

    type Case = {
      orderId?: string;
      page?: Partial<BrowserCommandObservation>;
      request?: Partial<SaveOrderPageRequest>;
      prepare?: (
        home: Household,
        target: { id: PurchaseId },
      ) => Promise<unknown>;
    };
    const REFUSALS: [string, string, Case][] = [
      [
        "different_purchase",
        "a purchase with another number",
        { orderId: "TEST-2002" },
      ],
      [
        "different_purchase",
        "a page saved for another purchase",
        {
          prepare: async (home) =>
            saveLink(
              home,
              (await bankPurchase(home, { date: "2026-05-20" })).id,
            ),
        },
      ],
      [
        "number_missing",
        "a purchase without a number and none given",
        { request: { orderId: undefined } },
      ],
      ["page_unusable", "a cut-off page", { page: { truncated: true } }],
      [
        "page_unusable",
        "an incomplete page",
        {
          page: {
            incomplete: {
              reason: "synthetic",
              textChars: 0,
              linkCount: 0,
              retryable: true,
            },
          },
        },
      ],
      [
        "page_unusable",
        "a page of another order",
        { page: { text: pageText().replace(ORDER, "TEST-3003") } },
      ],
      [
        "needs_choice",
        "a number nothing ties to the purchase",
        { prepare: async () => undefined },
      ],
      [
        "needs_choice",
        "a saved number without a verified link",
        {
          prepare: (home, target) =>
            saveLink(home, target.id, {
              detailUrl: null,
              verifiedAt: null,
            }),
        },
      ],
      [
        "needs_choice",
        "another link saved for the numbered purchase",
        {
          orderId: ORDER,
          prepare: (home, target) =>
            saveLink(home, target.id, { detailUrl: `${PAGE}-older` }),
        },
      ],
      [
        "touches_mail",
        "a number that retained mail carries",
        {
          prepare: async (home, target) => {
            await saveLink(home, target.id);
            const mail = await syntheticRetainedMail(ctx.db, {
              ledgerPartyId: home.party.id,
              vendorId: home.vendor.id,
              mailboxId: "synthetic-mailbox",
              messageId: "synthetic-order",
              sender: "orders@example.test",
              subject: "Synthetic order",
              receivedAt: new Date("2026-02-03T12:00:00Z"),
              rawChecksum: "e".repeat(64),
              content: { bodyText: "Synthetic", bodyHtml: null, snippet: null },
            });
            await q().insert(orderMailEvent).values({
              orderMailId: mail.id,
              event: "placed",
              orderId: ORDER,
              sourceKey: "synthetic-order",
            });
          },
        },
      ],
      [
        "stopped",
        "every write while the switch is off",
        {
          prepare: async (home, target) => {
            await saveLink(home, target.id);
            await setRepairWritesSwitch(ctx.db, { enabled: false });
          },
        },
      ],
    ];
    it.each(REFUSALS)(
      "answers %s for %s and writes nothing",
      async (reason, _what, { orderId, page, request, prepare = null }) => {
        const home = await household();
        const target = await bankPurchase(home, { orderId });
        await (prepare
          ? prepare(home, target)
          : orderId || saveLink(home, target.id));
        const { savePage } = await repairRun(home, target, { page });
        const before = await everything();
        expect(await savePage(request)).toMatchObject({
          status: "refused",
          reason,
        });
        expect(await everything()).toEqual(before);
      },
    );

    it("refuses the wrong member, dispatch, purchase and mode", async () => {
      const home = await household();
      const target = await bankPurchase(home);
      const sibling = await bankPurchase(home, { date: "2026-05-20" });
      await saveLink(home, target.id);
      const { savePage } = await repairRun(home, target);
      const inspecting = await repairRun(home, target, { mode: "investigate" });
      const before = await everything();
      const someoneElse = {
        ...ctx.actor,
        userId: userId.parse("someone-else"),
      };
      await expect(savePage({}, { actor: someoneElse })).rejects.toThrow(
        "no longer active",
      );
      await expect(
        savePage({}, { generation: crypto.randomUUID() }),
      ).rejects.toThrow("no longer active");
      await expect(
        savePage({
          purchaseShortcode: parseShortcodeFor("purchase", sibling.shortcode),
        }),
      ).rejects.toThrow("own target");
      await expect(inspecting.savePage()).rejects.toThrow("only investigate");
      const other = await insert(ctx.db, "ledgerParty", {
        kind: "member",
        name: "Other synthetic member",
      });
      await q()
        .update(purchase)
        .set({ purchaserOverrideId: other.id })
        .where(eq(purchase.id, target.id));
      await expect(savePage()).rejects.toThrow("no longer active");
      await q()
        .update(purchase)
        .set({ purchaserOverrideId: home.party.id })
        .where(eq(purchase.id, target.id));
      expect(await everything()).toEqual(before);
    });

    it("refuses another store's page and another account", async () => {
      const home = await household();
      const target = await bankPurchase(home, { orderId: ORDER });
      const elsewhere = await repairRun(home, target, {
        host: "other.example",
      });
      const { run: active, savePage } = await repairRun(home, target);
      const [other] = await q()
        .select({ id: vendorAccount.id })
        .from(vendorAccount)
        .where(ne(vendorAccount.vendorId, home.vendor.id));
      await q()
        .update(run)
        .set({ vendorAccountId: other!.id })
        .where(eq(run.id, active.id));
      const before = await everything();
      expect(await elsewhere.savePage()).toMatchObject({
        reason: "wrong_store",
      });
      expect(await savePage()).toMatchObject({ reason: "account_conflict" });
      expect(await everything()).toEqual(before);
    });

    it.each([undefined, ORDER])(
      "saves an undone order again only once the member set its number (before: %s)",
      async (orderId) => {
        const home = await household();
        const target = await bankPurchase(home, { orderId });
        if (!orderId) await saveLink(home, target.id);
        const { itemize, savePage } = await repairRun(home, target);
        const receipt = saved(await savePage());
        await undoWrite(home, target.id, receipt.receiptRef);
        const setNumber = (number: string | null) =>
          updatePurchase(
            ctx.db,
            parseShortcodeFor("purchase", target.shortcode),
            { orderId: number },
            ctx.actor,
          );
        const refused = async (again: typeof savePage) => {
          const before = await everything();
          expect(await again({ requestKey: "fresh" })).toMatchObject({
            status: "refused",
            reason: "needs_choice",
          });
          expect(await everything()).toEqual(before);
        };
        // Another Run, or another address of the page, is the same order.
        await refused(savePage);
        await refused((await repairRun(home, target)).savePage);
        await refused(
          (await repairRun(home, target, { query: "?page=2" })).savePage,
        );
        // Itemizing would fill the undone number, so it waits as well.
        const items = await itemize();
        expect(items).toMatchObject(
          orderId
            ? { status: "applied" }
            : { status: "refused", reason: "needs_member" },
        );
        await refused(savePage);
        if (items.status === "applied")
          await undoWrite(home, target.id, items.receiptRef);
        await setNumber(null);
        await refused(savePage);
        await setNumber(ORDER);
        saved(await savePage({ requestKey: "asked" }));
        applied(await itemize({ requestKey: "asked" }));
      },
    );

    it("undoes an itemization only after the page that needs its number", async () => {
      const home = await household();
      const target = await bankPurchase(home);
      const { itemize, savePage } = await repairRun(home, target);
      const before = await records();
      const items = applied(await itemize());
      const page = saved(await savePage());
      const back = ({ receiptRef }: { receiptRef: string }) =>
        undoWrite(home, target.id, receiptRef);
      const booked = await everything();
      await expect(back(items)).rejects.toThrow(page.receiptRef);
      expect(await everything()).toEqual(booked);
      await back(page);
      await back(items);
      const { purchases, allocations, links: restored } = await records();
      expect({ purchases, allocations, restored }).toEqual({
        purchases: before.purchases,
        allocations: before.allocations,
        restored: before.links,
      });
    });

    it("refuses to undo a saved link once the order number changed", async () => {
      const home = await household();
      const target = await bankPurchase(home, { orderId: ORDER });
      const { savePage } = await repairRun(home, target);
      const receipt = saved(await savePage());
      await q()
        .update(purchase)
        .set({ orderId: "OTHER-2" })
        .where(eq(purchase.id, target.id));
      await expect(
        undoWrite(home, target.id, receipt.receiptRef),
      ).rejects.toThrow("order number was changed");
    });

    it("keeps its own request keys, and replays and undoes while stopped", async () => {
      const home = await household();
      const target = await bankPurchase(home, { orderId: ORDER });
      const { savePage, itemize } = await repairRun(home, target);
      const key = { requestKey: "shared" };
      const receipt = saved(await savePage(key));
      const items = applied(await itemize(key));
      await undo(target.id, items.receiptRef);
      await setRepairWritesSwitch(ctx.db, { enabled: false });
      expect(await savePage(key)).toEqual({ ...receipt, replayed: true });
      expect(await undoWrite(home, target.id, receipt.receiptRef)).toEqual({
        replayed: false,
      });
    });

    it.each(["itemize", "savePage"] as const)(
      "refuses an undo of %s that waited while the purchase changed hands",
      async (write) => {
        const home = await household();
        const target = await bankPurchase(home, { orderId: ORDER });
        const active = await repairRun(home, target);
        const receipt = await active[write]();
        const receiptRef =
          receipt.status === "applied" ? receipt.receiptRef : "";
        const next = await insert(ctx.db, "ledgerParty", {
          kind: "member",
          name: "Other synthetic member",
        });
        let waiting: Promise<unknown> = Promise.resolve();
        await withMoneyLock(ctx.db, async (tx) => {
          await repositoryQueries(tx)
            .update(purchase)
            .set({ purchaserOverrideId: next.id })
            .where(eq(purchase.id, target.id));
          waiting = undoWrite(home, target.id, receiptRef).catch(String);
          await vi.waitFor(
            async () => {
              const { rows } = await repositoryQueries(tx).execute<{
                blocked: number;
              }>(
                sql`SELECT count(*)::int AS blocked FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`,
              );
              expect(rows[0]!.blocked).toBeGreaterThan(0);
            },
            { timeout: 1_500, interval: 20 },
          );
        });
        expect(await waiting).toContain("Only the member who owns");
      },
    );

    it("lets an account Run reach only that account's purchases in its window", async () => {
      const home = await household();
      const target = await bankPurchase(home, { orderId: ORDER });
      // An account Run may open an order through the link saved for it.
      await saveLink(home, target.id);
      const { run: active, itemize, savePage } = await repairRun(home, target);
      const accounts = await q()
        .select()
        .from(vendorAccount)
        .orderBy(asc(vendorAccount.shortcode));
      const own = accounts.find((a) => a.vendorId === home.vendor.id)!;
      const aim = (from: string) =>
        q()
          .update(run)
          .set({
            input: {
              kind: "purchase_repair",
              targetKind: "vendor_account",
              mode: "repair",
              vendorAccountId: own.id,
              vendorAccountShortcode: parseShortcodeFor(
                "vendorAccount",
                own.shortcode,
              ),
              vendorId: home.vendor.id,
              vendorName: home.vendor.name,
              initialUrl: null,
              allowedOrigins: [HOST],
              reconciliation: { mode: "fill_gaps", from },
            },
          })
          .where(eq(run.id, active.id));
      await aim(DAY);
      // The purchase is the member's, but not on this account.
      await expect(savePage()).rejects.toThrow("no longer available");
      await q()
        .update(purchase)
        .set({ vendorAccountId: own.id })
        .where(eq(purchase.id, target.id));
      await aim("2026-03-01");
      await expect(savePage()).rejects.toThrow("no longer available");
      await aim(DAY);
      await expect(itemize()).rejects.toThrow("own target");
      saved(await savePage());
    });

    it("leaves nothing behind when it fails after the write", async () => {
      const home = await household();
      const target = await bankPurchase(home);
      await saveLink(home, target.id);
      const { savePage } = await repairRun(home, target);
      const before = await everything();
      {
        using _failure = vi
          .spyOn(await import("../repo/repair-writes"), "recordRepairWrite")
          .mockRejectedValue(new Error("synthetic failure"));
        await expect(savePage()).rejects.toThrow("synthetic failure");
      }
      expect(await everything()).toEqual(before);
      saved(await savePage());
    });

    it("takes the number back when mail starts to carry it during the write", async () => {
      const home = await household();
      const target = await bankPurchase(home);
      await saveLink(home, target.id);
      const { savePage } = await repairRun(home, target);
      const before = await everything();
      {
        const mail =
          await import("~/domains/email/server/repo/email-purchase-links");
        using touches = vi
          .spyOn(mail, "orderNumberTouchesMail")
          .mockResolvedValueOnce(false)
          .mockImplementationOnce(async (tx) => {
            // The number is already written when mail is checked again.
            const [row] = await repositoryQueries(tx)
              .select({ orderId: purchase.orderId })
              .from(purchase)
              .where(eq(purchase.id, target.id));
            expect(row).toEqual({ orderId: ORDER });
            return true;
          });
        expect(await savePage()).toMatchObject({
          status: "refused",
          reason: "touches_mail",
        });
        expect(touches).toHaveBeenCalledTimes(2);
      }
      expect(await everything()).toEqual(before);
    });

    it("refuses to undo once a member changed the number or the link", async () => {
      const home = await household();
      const target = await bankPurchase(home);
      await saveLink(home, target.id);
      const { savePage } = await repairRun(home, target);
      const receipt = saved(await savePage());
      const number = (orderId: string) =>
        q().update(purchase).set({ orderId }).where(eq(purchase.id, target.id));
      await number("TEST-1001-B");
      const back = () => undoWrite(home, target.id, receipt.receiptRef);
      let edited = await everything();
      await expect(back()).rejects.toThrow("order number was changed");
      expect(await everything()).toEqual(edited);
      await number(ORDER);
      await q()
        .update(browserOrderLocator)
        .set({ detailUrl: `${PAGE}-newer` });
      edited = await everything();
      await expect(back()).rejects.toThrow("locator URL changed");
      expect(await everything()).toEqual(edited);
    });

    it("unwinds with an itemization of the same purchase", async () => {
      const home = await household();
      const target = await bankPurchase(home);
      await saveLink(home, target.id);
      const { itemize, savePage } = await repairRun(home, target);
      const before = await records();
      const page = saved(await savePage());
      const items = applied(await itemize());
      const link = saved(await savePage({ requestKey: "again" }));
      const back = ({ receiptRef }: { receiptRef: string }) =>
        undoWrite(home, target.id, receiptRef);
      // The number it filled is part of what both later receipts restore.
      await expect(back(page)).rejects.toThrow(link.receiptRef);
      await back(link);
      await expect(back(page)).rejects.toThrow(items.receiptRef);
      await back(items);
      expect(await lines(target.id)).toMatchObject([{ basis: "allocation" }]);
      await back(page);
      const { purchases, allocations, links: restored } = await records();
      expect({ purchases, allocations, restored }).toEqual({
        purchases: before.purchases,
        allocations: before.allocations,
        restored: before.links,
      });
    });

    it("keeps the number when the purchase moved to another store", async () => {
      const home = await household();
      const target = await bankPurchase(home);
      await saveLink(home, target.id);
      const { savePage } = await repairRun(home, target);
      const page = saved(await savePage());
      const elsewhere = await insert(ctx.db, "vendor", {
        name: "Synthetic replacement",
      });
      await updatePurchase(
        ctx.db,
        parseShortcodeFor("purchase", target.shortcode),
        { vendorId: parseShortcodeFor("vendor", elsewhere.shortcode) },
        ctx.actor,
      );
      const moved = await everything();
      await expect(undoWrite(home, target.id, page.receiptRef)).rejects.toThrow(
        "moved to another vendor",
      );
      expect(await everything()).toEqual(moved);
    });

    it.each(["# test-1001", "test-1001", ORDER])(
      "unwinds an itemization and two pages in order (%s)",
      async (orderId) => {
        const home = await household();
        const target = await bankPurchase(home);
        const { itemize, savePage } = await repairRun(home, target);
        const items = applied(await itemize());
        const first = saved(await savePage({ orderId }));
        const second = saved(await savePage({ orderId, requestKey: "two" }));
        const back = ({ receiptRef }: { receiptRef: string }) =>
          undoWrite(home, target.id, receiptRef);
        await expect(back(items)).rejects.toThrow(second.receiptRef);
        await expect(back(first)).rejects.toThrow(second.receiptRef);
        await back(second);
        await expect(back(items)).rejects.toThrow(first.receiptRef);
        await back(first);
        await back(items);
        expect((await stateOf(target.id)).purchases).toMatchObject([
          { orderId: null },
        ]);
        expect(await links()).toEqual([]);
      },
    );

    it("unwinds a page saved while the itemization was being read", async () => {
      const home = await household();
      const target = await bankPurchase(home);
      await saveLink(home, target.id);
      const { itemize, savePage } = await repairRun(home, target);
      let pageRef = "";
      const items = applied(
        await itemize(
          {},
          {},
          {
            read: async () => {
              pageRef = saved(await savePage()).receiptRef;
              return readingOf();
            },
          },
        ),
      );
      await expect(undoWrite(home, target.id, pageRef)).rejects.toThrow(
        items.receiptRef,
      );
      await undoWrite(home, target.id, items.receiptRef);
      await undoWrite(home, target.id, pageRef);
      expect((await stateOf(target.id)).purchases).toMatchObject([
        { orderId: null },
      ]);
    });

    describe("next to a proposal of the older kind", () => {
      type Active = Awaited<ReturnType<typeof repairRun>>["run"];
      const propose = async (
        { party }: Household,
        { id, shortcode, dispatchEventId }: Active,
        target: { shortcode: string },
        change: { orderId?: string; orderLocatorUrl?: string },
      ) => {
        const proposalId = crypto.randomUUID();
        const generation = dispatchEventId!;
        const result = await saveBrowserRepairProposal(ctx.db, id, {
          generation,
          proposalId,
          piTaskId: "older",
          proposal: {
            summary: "Order",
            findings: [],
            actions: [
              {
                id: "fill",
                kind: "update_purchase_metadata",
                label: "Order",
                rationale: "Order details",
                purchaseShortcode: parseShortcodeFor(
                  "purchase",
                  target.shortcode,
                ),
                ...change,
              },
            ],
          },
        });
        return {
          result,
          // The decision is saved even though no agent wakes in a test.
          approve: () =>
            decideBrowserRepairProposal(ctx.db, ctx.actor, party, shortcode, {
              proposalId,
              decision: "approved",
              approvedActionIds: ["fill"],
            }).catch((error: unknown) => {
              if (!String(error).includes("decision was saved")) throw error;
            }),
          apply: () =>
            applyBrowserRepairProposal(ctx.db, id, {
              generation,
              proposalId,
              operationId: "apply",
            }),
          back: () =>
            undoBrowserRepairProposal(ctx.db, ctx.actor, party, shortcode, {
              proposalId,
            }),
        };
      };

      it("undoes an itemization only after a proposal's link on its number", async () => {
        const home = await household();
        const target = await bankPurchase(home);
        const active = await repairRun(home, target);
        const items = applied(await active.itemize());
        const later = await propose(home, active.run, target, {
          orderLocatorUrl: PAGE,
        });
        expect(later.result.autoApprovedActionIds).toEqual(["fill"]);
        await expect(
          undoWrite(home, target.id, items.receiptRef),
        ).rejects.toThrow(`order link saved in ${active.run.shortcode}`);
        expect(await later.back()).toMatchObject({ undoneCount: 1 });
        expect(await links()).toEqual([]);
        await undoWrite(home, target.id, items.receiptRef);
        expect(await stateOf(target.id)).toMatchObject({
          purchases: [{ orderId: null }],
        });
      });

      it("does not cover an undo with an approval given while it waited", async () => {
        const home = await household();
        const target = await bankPurchase(home);
        const active = await repairRun(home, target);
        const older = await propose(home, active.run, target, {
          orderId: ORDER,
        });
        await saveLink(home, target.id);
        const page = saved(await active.savePage());
        let waiting: Promise<unknown> = Promise.resolve();
        await withMoneyLock(ctx.db, async (tx) => {
          waiting = undoWrite(home, target.id, page.receiptRef);
          await vi.waitFor(async () => {
            const { rows } = await repositoryQueries(tx).execute<{
              n: number;
            }>(
              sql`select count(*)::int as n from pg_locks where not granted and pg_backend_pid() = any(pg_blocking_pids(pid))`,
            );
            expect(rows[0]!.n).toBeGreaterThan(0);
          });
          await older.approve();
        });
        await waiting;
        expect((await older.apply()).summary.appliedCount).toBe(0);
        expect(await stateOf(target.id)).toMatchObject({
          purchases: [{ orderId: null }],
        });
      });

      it.each([false, true])(
        "undoes its number only after the page that needs it (itemized: %s)",
        async (itemized) => {
          const home = await household();
          const target = await bankPurchase(home);
          await saveLink(home, target.id);
          const active = await repairRun(home, target);
          const before = await records();
          const older = await propose(home, active.run, target, {
            orderId: ORDER,
          });
          expect(older.result.autoApprovedActionIds).toEqual(["fill"]);
          const items = itemized ? applied(await active.itemize()) : null;
          const page = saved(await active.savePage());
          const booked = await records();
          for (const { receiptRef } of items ? [page, items] : [page]) {
            expect(await older.back()).toMatchObject({
              undoneCount: 0,
              messages: [expect.stringContaining(receiptRef)],
            });
            await undoWrite(home, target.id, receiptRef);
          }
          expect(booked.purchases).toMatchObject([{ orderId: ORDER }]);
          expect(await older.back()).toMatchObject({ undoneCount: 1 });
          const { purchases, links: restored } = await records();
          expect({ purchases, restored }).toEqual({
            purchases: before.purchases,
            restored: before.links,
          });
        },
      );

      it.each([
        [undefined, ""],
        [undefined, "?page=2"],
        [ORDER, ""],
        [ORDER, "?page=2"],
      ])(
        "leaves an undone order to the member (before: %s, address: %s)",
        async (orderId, query) => {
          const home = await household();
          const target = await bankPurchase(home, { orderId });
          if (!orderId) await saveLink(home, target.id);
          const { savePage } = await repairRun(home, target);
          const page = saved(await savePage());
          await undoWrite(home, target.id, page.receiptRef);
          const before = await records();
          const { run: active } = await repairRun(home, target, { query });
          const { result } = await propose(home, active, target, {
            ...(orderId ? {} : { orderId: ORDER }),
            orderLocatorUrl: PAGE + query,
          });
          expect(result.autoApprovedActionIds).toEqual([]);
          expect(await records()).toEqual(before);
        },
      );

      it.each(["before", "after"] as const)(
        "applies a member's approval given %s the undo only if it is later",
        async (approved) => {
          const home = await household();
          const target = await bankPurchase(home);
          const { run: active, savePage } = await repairRun(home, target);
          const older = await propose(home, active, target, { orderId: ORDER });
          expect(older.result.pendingReviewActionIds).toEqual(["fill"]);
          await saveLink(home, target.id);
          const page = saved(await savePage());
          if (approved === "before") await older.approve();
          await undoWrite(home, target.id, page.receiptRef);
          if (approved === "after") await older.approve();
          const applies = approved === "after";
          const { summary } = await older.apply();
          expect(summary.appliedCount).toBe(applies ? 1 : 0);
          expect((await stateOf(target.id)).purchases).toMatchObject([
            { orderId: applies ? ORDER : null },
          ]);
          // It answers for that one change, not for later Runs.
          expect(await savePage({ requestKey: "fresh" })).toMatchObject({
            status: "refused",
            reason: "needs_choice",
          });
        },
      );
    });
  });
});
