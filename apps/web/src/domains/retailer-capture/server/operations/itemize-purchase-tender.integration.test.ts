import type { BrowserCommandObservation } from "@cubby/schemas/browser-repair";
import { systemActor } from "@cubby/schemas/context";
import { financialTransactionCreateInput } from "@cubby/schemas/financial-transaction";
import { parseShortcodeFor, type PurchaseId } from "@cubby/schemas/identifiers";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { and, eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import {
  createFinancialTransactions,
  updateFinancialTransactions,
} from "~/domains/financial-transaction/server/repo/financial-transaction";
import { createPurchaseEventRecords } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { settleOrderEvidence } from "~/domains/purchase-money/server/repo/settle-order-evidence";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import {
  withTransaction,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  entityLink,
  expense,
  expenseAttribution,
  financialTransaction,
  financialTransactionAllocation,
  purchase,
  sourceOrderObservation,
} from "~/server/db/schema";
import { financialEvidenceAlias } from "~/server/db/tables/finance";
import { linkValues } from "~/server/generic/entity-links/repo/entity-links";

import {
  claim,
  DAY,
  itemizePurchaseFixture,
  ORDER,
  type Claim,
  type Household,
} from "./itemize-purchase.fixtures";

const ctx = withTestDb();
const {
  q,
  household,
  bankPurchase,
  booked,
  verifiedByBank,
  emptyPurchase,
  repairRun,
  refusal,
  applied,
  undo,
  lines,
  stateOf,
  ITEMS,
} = itemizePurchaseFixture(ctx);

const [VISA] = claim.payments;
type Leg = Claim["payments"][number];
const leg = (
  tender: Leg["tender"],
  label: string,
  amount: number | null,
): Leg => ({ tender, label, amount, cardLastFour: null });
const POINTS = leg("points", "Rewards Points", 5);
const GIFT = leg("gift_card", "Gift card", 5);
const card = (amount: number | null) => ({ ...VISA!, amount });

type Page = Partial<BrowserCommandObservation> & { text: string };
/** An order page: what it prints as its total, and below it what paid. */
const pageOf = (total: string, paid: string) => ({
  text: `Order details
Order # ${ORDER}
Order placed February 3, 2026
Pine mug
Qty: 2
$12.00
Oak tray
Qty: 1
$8.00
${total}
Payment method
${paid}`,
});
const orderOf = (payments: Leg[], change: Partial<Claim> = {}): Claim => ({
  ...claim,
  payments,
  tender: "split_or_stored_value",
  ...change,
});
const FULL = "Grand total $20.00";
const SPLIT = pageOf(
  FULL,
  "Rewards Points\n-$5.00\nVisa ending in 4242\n$15.00",
);
const GIFT_SPLIT = pageOf(
  FULL,
  "Gift card\n-$5.00\nVisa ending in 4242\n$15.00",
);

const account = (
  { party, vendor }: Household,
  name: string,
  change: { atStore?: boolean } = {},
) =>
  insert(ctx.db, "financialAccount", {
    name,
    identity: { kind: "stored_value" },
    ledgerPartyId: party.id,
    ...(change.atStore ? { providerVendorId: vendor.id } : {}),
  });
type Account = Awaited<ReturnType<typeof account>>;

/** What paid for a Purchase, by account. */
const paidBy = async (purchaseId: PurchaseId) =>
  (
    await q()
      .select({
        account: financialTransaction.accountId,
        cents: financialTransactionAllocation.amountMinor,
      })
      .from(financialTransactionAllocation)
      .innerJoin(
        financialTransaction,
        eq(
          financialTransaction.id,
          financialTransactionAllocation.transactionId,
        ),
      )
      .where(
        and(
          eq(financialTransactionAllocation.purchaseId, purchaseId),
          notDeleted(financialTransactionAllocation),
          notDeleted(financialTransaction),
        ),
      )
  ).map((row) => [row.account, Number(row.cents)]);
const counted = async (purchaseId: PurchaseId) =>
  (
    await q()
      .select({
        points: purchase.pointsUsed,
        account: purchase.pointsAccountId,
        total: purchase.statedTotal,
      })
      .from(purchase)
      .where(eq(purchase.id, purchaseId))
  )[0]!;
const named = async (purchaseId: PurchaseId) =>
  (await lines(purchaseId)).map(({ name, cost, basis }) => ({
    name,
    cost,
    basis,
  }));

/** Press the page as the Run read it, and as both readers understood it. */
const press = async (
  home: Household,
  target: Awaited<ReturnType<typeof emptyPurchase>>,
  page: Page,
  order: Claim,
  read: Partial<Claim> = order,
) => {
  const { itemize } = await repairRun(home, target, {
    page,
    reading: {
      total: read.total,
      payments: read.payments,
      tender: read.tender,
      tenderNotes: read.tenderNotes,
      ...(read.charges ? { charges: read.charges } : {}),
    },
  });
  return itemize({ order });
};

describe("an order page that points or a gift card paid in part", () => {
  type Case = {
    page: Page;
    order: Claim;
    read?: Partial<Claim>;
    /** The member's balances at the store. */
    accounts?: string[];
  };
  const start = async (accounts = ["Store gift card"]) => {
    const home = await household();
    const known: Account[] = [];
    for (const name of accounts)
      known.push(await account(home, name, { atStore: true }));
    return { home, known, target: await emptyPurchase(home) };
  };
  const choose = (
    { card: { id } }: Household,
    purchaseId: PurchaseId,
    own: Account,
  ) =>
    q()
      .insert(entityLink)
      .values(
        [own.id, id].map((accountId) =>
          linkValues("purchasePaymentAccount", purchaseId, accountId),
        ),
      );

  it("books points on the account the member chose, and undoes it", async () => {
    const { home, target } = await start();
    const points = await account(home, "Synthetic points");
    const order = orderOf([POINTS, card(15)]);
    expect(await press(home, target, SPLIT, order)).toMatchObject({
      status: "refused",
      reason: "needs_member",
      detail: expect.stringContaining('"Payment accounts"'),
    });
    await choose(home, target.id, points);
    const before = await stateOf(target.id);

    const first = applied(await press(home, target, SPLIT, order));
    expect(await named(target.id)).toEqual(ITEMS);
    expect(await paidBy(target.id)).toEqual([[points.id, 500]]);
    expect(await counted(target.id)).toEqual({
      points: null,
      account: null,
      total: 2000n,
    });

    await undo(target.id, first.receiptRef);
    expect(await stateOf(target.id)).toEqual(before);
    expect(await paidBy(target.id)).toEqual([]);

    const again = applied(await press(home, target, SPLIT, order));
    expect(await paidBy(target.id)).toEqual([[points.id, 500]]);
    await undo(target.id, again.receiptRef);
    expect(await stateOf(target.id)).toEqual(before);
  });

  it.each<[string, Case, number]>([
    [
      "a gift card beside a card",
      { page: GIFT_SPLIT, order: orderOf([GIFT, card(15)]) },
      500,
    ],
    [
      "a store credit that the other reading calls a gift card",
      {
        page: pageOf(FULL, "Store credit -$5.00\nVisa ending in 4242 $15.00"),
        order: orderOf([leg("store_credit", "Store credit", 5), card(15)]),
        read: orderOf([leg("gift_card", "Store credit", 5), card(15)]),
      },
      500,
    ],
    [
      "a page that prints as its total only what was left",
      {
        page: pageOf(
          "Gift card -$5.00\nOrder total $15.00",
          "Visa ending in 4242",
        ),
        order: orderOf([GIFT, card(null)], { total: 15 }),
      },
      500,
    ],
    [
      "such a page where one reading adds the parts up itself",
      {
        page: pageOf(
          "Gift card -$5.00\nOrder total $15.00",
          "Visa ending in 4242",
        ),
        order: orderOf([GIFT, card(15)], { total: 15 }),
        read: orderOf([GIFT, card(15)], { total: 20 }),
      },
      500,
    ],
    [
      "a gift card that paid everything, with a card on file",
      {
        page: pageOf(
          "Gift card -$20.00\nOrder total $0.00",
          "Visa ending in 4242",
        ),
        order: orderOf([leg("gift_card", "Gift card", 20), card(null)], {
          total: 0,
        }),
      },
      2000,
    ],
    [
      "both payments on one line",
      {
        page: pageOf(FULL, "Gift card -$5.00 Visa ending in 4242 $15.00"),
        order: orderOf([GIFT, card(15)]),
      },
      500,
    ],
    [
      "a gift card with digits of its own, and a table that repeats it",
      {
        page: {
          ...pageOf(
            FULL,
            "Gift card ending in 9876\n-$5.00\nVisa ending in 4242 $15.00",
          ),
          tables: [{ rows: [["Gift card applied", "-$5.00"]] }],
        },
        order: orderOf([
          { ...GIFT, label: "Gift card ending in 9876", cardLastFour: "9876" },
          card(15),
        ]),
      },
      500,
    ],
  ])("books %s", async (_what, { page, order, read }, cents) => {
    const { home, known, target } = await start();
    const before = await stateOf(target.id);
    const { receiptRef } = applied(
      await press(home, target, page, order, read),
    );
    expect(await named(target.id)).toEqual(ITEMS);
    expect(await paidBy(target.id)).toEqual([[known[0]!.id, cents]]);
    expect((await counted(target.id)).total).toBe(2000n);
    await undo(target.id, receiptRef);
    expect(await stateOf(target.id)).toEqual(before);
  });

  it.each<[string, Case, string]>([
    [
      "a gift card where the one account at the store holds points",
      {
        page: GIFT_SPLIT,
        order: orderOf([GIFT, card(15)]),
        accounts: ["Store Rewards"],
      },
      "needs_member",
    ],
    [
      "a gift card without an account at the store",
      { page: GIFT_SPLIT, order: orderOf([GIFT, card(15)]), accounts: [] },
      "needs_member",
    ],
    [
      "amounts that both readings swap",
      {
        page: GIFT_SPLIT,
        order: orderOf([leg("gift_card", "Gift card", 15), card(5)]),
      },
      "order_unclear",
    ],
    [
      "a discount beside a balance that is left",
      {
        page: pageOf(
          "Gift card balance $5.00\nMember discount -$5.00\nOrder total $15.00",
          "Visa ending in 4242 $15.00",
        ),
        order: orderOf([GIFT, card(15)], { total: 15 }),
      },
      "order_unclear",
    ],
    [
      "a discount under a menu entry",
      {
        page: pageOf(
          "Gift Cards\nMember discount -$5.00\nOrder total $15.00",
          "Visa ending in 4242 $15.00",
        ),
        order: orderOf([GIFT, card(15)], { total: 15 }),
      },
      "order_unclear",
    ],
    [
      "a gift card whose amount nobody read",
      {
        page: pageOf(FULL, "Gift card balance available"),
        order: orderOf([leg("gift_card", "Gift card", null)]),
      },
      "order_unclear",
    ],
    [
      "a points balance without a price",
      {
        page: pageOf(FULL, "Rewards points balance 5,000"),
        order: orderOf([leg("points", "Rewards points", null)]),
      },
      "order_unclear",
    ],
    [
      "a gift card that was charged back",
      {
        page: pageOf(
          FULL,
          "Gift card -$5.00 Chargeback\nVisa ending in 4242 $15.00",
        ),
        order: orderOf([GIFT, card(15)]),
      },
      "order_unclear",
    ],
    ...["Refunded", "Cancelled", "Voided", "Returned"].map(
      (mark): [string, Case, string] => [
        `a gift card marked ${mark}`,
        {
          page: pageOf(
            FULL,
            `Gift card -$5.00 ${mark}\nVisa ending in 4242 $15.00`,
          ),
          order: orderOf([GIFT, card(15)]),
        },
        "order_unclear",
      ],
    ),
    [
      "a price adjustment on the gift card's row",
      {
        page: {
          ...GIFT_SPLIT,
          tables: [
            { rows: [["Gift card", "-$5.00", "Price adjustment", "$1.00"]] },
          ],
        },
        order: orderOf([GIFT, card(15)]),
      },
      "order_unclear",
    ],
    [
      "two payments that a reading adds up",
      {
        page: pageOf(
          FULL,
          "Gift card -$5.00\nStore credit -$5.00\nVisa ending in 4242 $10.00",
        ),
        order: orderOf([leg("gift_card", "Gift card", 10), card(10)]),
      },
      "order_unclear",
    ],
    [
      "one of two equal payments, and a card without its amount",
      {
        page: pageOf(
          FULL,
          "Gift card -$5.00\nGift card -$5.00\nVisa ending in 4242",
        ),
        order: orderOf([GIFT, card(null)]),
      },
      "order_unclear",
    ],
    [
      "miles given as a discount",
      {
        page: pageOf(
          "Miles redeemed -$5.00\nOrder total $15.00",
          "Visa ending in 4242 $15.00",
        ),
        order: orderOf([card(15)], {
          total: 15,
          tender: "single_payment",
          charges: [{ kind: "discount", label: "Miles redeemed", amount: -5 }],
        }),
      },
      "order_unclear",
    ],
    [
      "miles given as a discount beside a gift card",
      {
        page: pageOf(
          "Miles redeemed -$5.00\nOrder total $15.00",
          "Gift card -$5.00\nVisa ending in 4242 $10.00",
        ),
        order: orderOf([GIFT, card(10)], {
          total: 15,
          charges: [{ kind: "discount", label: "Miles redeemed", amount: -5 }],
        }),
      },
      "order_unclear",
    ],
    [
      "a card called after miles whose digits the page does not print",
      {
        page: pageOf(FULL, "Visa $20.00"),
        order: orderOf([{ ...card(20), label: "Visa Miles ending in 4242" }], {
          tender: "single_payment",
        }),
      },
      "not_printed",
    ],
    [
      "a reward, which can be a discount",
      {
        page: pageOf(FULL, "Rewards -$5.00\nVisa ending in 4242 $15.00"),
        order: orderOf([leg("points", "Rewards", 5), card(15)]),
      },
      "order_unclear",
    ],
    [
      "points that were earned",
      {
        page: pageOf(FULL, "Points earned $5.00\nVisa ending in 4242 $15.00"),
        order: orderOf([leg("points", "Points earned", 5), card(15)]),
      },
      "order_unclear",
    ],
    [
      "a promotional gift card",
      {
        page: pageOf(
          FULL,
          "Promotional gift card -$5.00\nVisa ending in 4242 $15.00",
        ),
        order: orderOf([
          leg("gift_card", "Promotional gift card", 5),
          card(15),
        ]),
      },
      "order_unclear",
    ],
    [
      "a discount given as a gift card",
      {
        page: GIFT_SPLIT,
        order: orderOf([card(15)], {
          total: 15,
          tender: "single_payment",
          charges: [{ kind: "discount", label: "Gift card", amount: -5 }],
        }),
      },
      "order_unclear",
    ],
    [
      "payments that miss the total by a cent",
      {
        page: pageOf(FULL, "Gift card -$5.00\nVisa ending in 4242 $14.99"),
        order: orderOf([GIFT, card(14.99)]),
      },
      "order_unclear",
    ],
    [
      "a total that no sum explains",
      {
        page: pageOf(
          "Gift card -$5.00\nOrder total $14.00",
          "Visa ending in 4242",
        ),
        order: orderOf([GIFT, card(null)], { total: 14 }),
      },
      "order_unclear",
    ],
    [
      "a gift card and points together",
      {
        page: pageOf(
          FULL,
          "Gift card -$5.00\nPoints -$5.00\nVisa ending in 4242 $10.00",
        ),
        order: orderOf([GIFT, leg("points", "Points", 5), card(10)]),
      },
      "order_unclear",
    ],
    [
      "a refund to the gift card",
      {
        page: pageOf(
          FULL,
          "Gift card -$5.00\nRefunded to gift card $5.00\nVisa ending in 4242 $15.00",
        ),
        order: orderOf([GIFT, card(15)]),
      },
      "order_unclear",
    ],
    [
      "a gift card that the other reading calls points",
      {
        page: GIFT_SPLIT,
        order: orderOf([GIFT, card(15)]),
        read: orderOf([POINTS, card(15)]),
      },
      "readings_disagree",
    ],
    [
      "a card's part without its amount that no charge shows",
      {
        page: pageOf(FULL, "Gift card -$5.00\nVisa ending in 4242"),
        order: orderOf([GIFT, card(null)]),
      },
      "needs_member",
    ],
  ])("holds %s", async (_what, { page, order, read, accounts }, reason) => {
    const { home, target } = await start(accounts);
    expect(await refusal(() => press(home, target, page, order, read))).toBe(
      reason,
    );
  });

  it("names the accounts that fit, and takes the one the member chose", async () => {
    const { home, known, target } = await start(["Balance A", "Balance B"]);
    const order = orderOf([GIFT, card(15)]);
    expect(await press(home, target, GIFT_SPLIT, order)).toMatchObject({
      status: "refused",
      detail: expect.stringMatching(
        /Balance A, Balance B.*"Payment accounts"/u,
      ),
    });
    await choose(home, target.id, known[1]!);
    applied(await press(home, target, GIFT_SPLIT, order));
    expect(await paidBy(target.id)).toEqual([[known[1]!.id, 500]]);
  });

  it("takes a member's choice for that order only", async () => {
    const { home, target } = await start([]);
    const own = await account(home, "Synthetic points");
    await choose(home, target.id, own);
    applied(await press(home, target, SPLIT, orderOf([POINTS, card(15)])));
    const [next] = await createPurchaseEventRecords(
      ctx.db,
      "purchase",
      [
        {
          vendorId: home.vendor.id,
          date: DAY,
          orderId: "TEST-1002",
          purchaserOverrideId: home.party.id,
        },
      ],
      ctx.actor,
    );
    const page = { text: SPLIT.text.replace(ORDER, "TEST-1002") };
    const { itemize } = await repairRun(home, next!, {
      page,
      reading: {
        orderId: "TEST-1002",
        payments: [POINTS, card(15)],
        tender: "split_or_stored_value",
      },
    });
    expect(
      await itemize({
        order: orderOf([POINTS, card(15)], { orderId: "TEST-1002" }),
      }),
    ).toMatchObject({ status: "refused", reason: "needs_member" });
  });

  /** What a sweep does with the page's stored copy. */
  const settleAgain = () =>
    withTransactionDatabase(ctx.db, async (tx) => {
      const copies = await repositoryQueries(tx)
        .select()
        .from(sourceOrderObservation)
        .where(
          sql`${sourceOrderObservation.extraction}#>>'{candidate,orderId}' = ${ORDER}`,
        );
      expect(copies).toHaveLength(1);
      return settleOrderEvidence(tx, copies, { actor: systemActor() });
    });

  const cardCharge = async (
    { card: { id }, vendor }: Household,
    purchaseId: PurchaseId,
    amount: bigint,
  ) => {
    const charge = await seedBankTransaction(ctx.db, {
      accountId: id,
      kind: "purchase",
      status: "posted",
      amount,
      transactionDate: DAY,
      postedDate: DAY,
      merchant: vendor.name,
    });
    await q().insert(financialTransactionAllocation).values({
      transactionId: charge.id,
      purchaseId,
      amountMinor: amount,
    });
  };

  it("fills the card charge the bank booked, and puts that back", async () => {
    const { home, known } = await start();
    await q().delete(purchase).where(eq(purchase.orderId, ORDER));
    const target = await bankPurchase(home, { orderId: ORDER, amount: 15 });
    const before = await stateOf(target.id);
    const { receiptRef } = applied(
      await press(home, target, GIFT_SPLIT, orderOf([GIFT, card(15)])),
    );
    expect(await named(target.id)).toEqual(ITEMS);
    expect(new Set(await paidBy(target.id))).toEqual(
      new Set([
        [home.card.id, 1500],
        [known[0]!.id, 500],
      ]),
    );
    await undo(target.id, receiptRef);
    expect(await stateOf(target.id)).toEqual(before);
  });

  /** A press, then a card charge of this amount on the same order. */
  const pressThenCharge = async (amount: bigint) => {
    const { home, target } = await start();
    const { receiptRef } = applied(
      await press(home, target, GIFT_SPLIT, orderOf([GIFT, card(15)])),
    );
    await cardCharge(home, target.id, amount);
    return { home, target, receiptRef };
  };

  it("keeps a later card charge of exactly the rest", async () => {
    const { home, target, receiptRef } = await pressThenCharge(1500n);
    await undo(target.id, receiptRef);
    expect(await lines(target.id)).toEqual([]);
    expect(await paidBy(target.id)).toEqual([[home.card.id, 1500]]);
  });

  it("refuses to undo beside another later charge", async () => {
    const { target, receiptRef } = await pressThenCharge(1400n);
    const before = await stateOf(target.id);
    await expect(undo(target.id, receiptRef)).rejects.toThrow(/changed after/u);
    expect(await stateOf(target.id)).toEqual(before);
  });

  /** The bank's own charge, on no Purchase yet. */
  const looseCharge = async (home: Household, amount: number) => {
    const charge = await seedBankTransaction(ctx.db, {
      accountId: home.card.id,
      kind: "purchase",
      status: "posted",
      amount: moneyToMinor(amount),
      transactionDate: DAY,
      postedDate: DAY,
      merchant: home.vendor.name,
    });
    await verifiedByBank(home, charge.id, { amount });
  };

  it("gives a card charge that comes later its part, and books nothing twice", async () => {
    const { home, known, target } = await start();
    const { receiptRef } = applied(
      await press(home, target, GIFT_SPLIT, orderOf([GIFT, card(15)])),
    );
    const was = await booked();
    await looseCharge(home, 15);
    await settleAgain();
    expect(new Set(await paidBy(target.id))).toEqual(
      new Set([
        [home.card.id, 1500],
        [known[0]!.id, 500],
      ]),
    );
    expect(await booked()).toEqual(was);
    await undo(target.id, receiptRef);
    expect(await paidBy(target.id)).toEqual([[home.card.id, 1500]]);
  });

  it("books nothing when the card charge comes after the undo", async () => {
    const { home, target } = await start();
    const { receiptRef } = applied(
      await press(home, target, GIFT_SPLIT, orderOf([GIFT, card(15)])),
    );
    await undo(target.id, receiptRef);
    const was = await booked();
    await looseCharge(home, 15);
    await settleAgain();
    expect(await booked()).toEqual(was);
    expect(await paidBy(target.id)).toEqual([]);
  });

  it("never books twice beside a loose card charge", async () => {
    const { home, target } = await start();
    await looseCharge(home, 15);
    const was = await booked();
    const result = await press(
      home,
      target,
      GIFT_SPLIT,
      orderOf([GIFT, card(15)]),
    );
    expect(result).toMatchObject({
      status: "refused",
      detail: expect.stringContaining("could not be undone"),
    });
    expect(await booked()).toEqual(was);
  });

  it("uses a payment that was there before, and its undo leaves it", async () => {
    const { home, known, target } = await start();
    await cardCharge({ ...home, card: known[0]! }, target.id, 2000n);
    const was = await references();
    const { receiptRef } = applied(
      await press(
        home,
        target,
        pageOf(FULL, "Gift card -$20.00"),
        orderOf([leg("gift_card", "Gift card", 20)]),
      ),
    );
    expect(await paidBy(target.id)).toEqual([[known[0]!.id, 2000]]);
    await undo(target.id, receiptRef);
    expect(await lines(target.id)).toEqual([]);
    expect(await paidBy(target.id)).toEqual([[known[0]!.id, 2000]]);
    expect(await references()).toEqual(was);
  });

  it("holds a charge whose cost several people share", async () => {
    const { home } = await start();
    await q().delete(purchase).where(eq(purchase.orderId, ORDER));
    const target = await bankPurchase(home, { orderId: ORDER, amount: 15 });
    const other = await insert(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Other synthetic member",
    });
    const [line] = await q()
      .select({ id: expense.id })
      .from(expense)
      .where(eq(expense.purchaseId, target.id));
    await q()
      .insert(expenseAttribution)
      .values(
        [home.party, other].map(({ id }) => ({
          expenseId: line!.id,
          ledgerPartyId: id,
          role: "beneficiary" as const,
          weight: 1,
        })),
      );
    expect(
      await refusal(() =>
        press(home, target, GIFT_SPLIT, orderOf([GIFT, card(15)])),
      ),
    ).toBe("needs_member");
  });

  it("does nothing on a second request for the booked order", async () => {
    const { home, target } = await start();
    const order = orderOf([GIFT, card(15)]);
    applied(await press(home, target, GIFT_SPLIT, order));
    expect(await refusal(() => press(home, target, GIFT_SPLIT, order))).toBe(
      "already_itemized",
    );
  });

  it("does not let another card pay the rest beside chosen points", async () => {
    const { home, target } = await start();
    await choose(home, target.id, await account(home, "Synthetic points"));
    applied(await press(home, target, SPLIT, orderOf([POINTS, card(15)])));
    const other = await insert(ctx.db, "financialAccount", {
      name: "Another card",
      identity: { kind: "cash" },
      ledgerPartyId: home.party.id,
    });
    await expect(
      createPayment(other, 15, { purchase: target.shortcode }),
    ).rejects.toThrow(/not among the accounts that paid/u);
  });

  /** A payment the member or a statement booked through the usual writer. */
  const createPayment = (
    { shortcode }: Account,
    amount: number,
    to: { purchase?: string; key?: string },
  ) =>
    withTransaction(ctx.db, (tx) =>
      createFinancialTransactions(
        tx,
        [
          financialTransactionCreateInput.parse({
            accountId: shortcode,
            kind: "purchase",
            status: "posted",
            amount,
            transactionDate: DAY,
            postedDate: DAY,
            merchant: "Synthetic ceramics",
            ...(to.purchase && {
              allocations: [{ purchaseId: to.purchase, amount }],
            }),
            ...(to.key && {
              sourceRefs: [{ source: "retailer-capture", externalId: to.key }],
            }),
          }),
        ],
        ctx.actor,
      ),
    );

  it("finds the debit of an order whose number was spelled another way", async () => {
    const { home, known, target } = await start();
    const scope = `gift-card-debit:${home.party.id}:${home.vendor.id}/order/`;
    await createPayment(known[0]!, 5, { key: scope + ORDER.toLowerCase() });
    const was = await booked();
    expect(
      await refusal(() =>
        press(home, target, GIFT_SPLIT, orderOf([GIFT, card(15)])),
      ),
    ).toBe("needs_member");
    expect(await booked()).toEqual(was);
  });

  const references = async () =>
    (
      await q()
        .select({
          id: financialEvidenceAlias.id,
          source: financialEvidenceAlias.source,
          externalId: financialEvidenceAlias.value,
        })
        .from(financialEvidenceAlias)
        .where(notDeleted(financialEvidenceAlias))
    ).toSorted((a, b) => a.id.localeCompare(b.id));

  it("refuses to undo once another source confirmed the payment", async () => {
    const { home, target } = await start();
    const { receiptRef } = applied(
      await press(home, target, GIFT_SPLIT, orderOf([GIFT, card(15)])),
    );
    const [payment] = await q()
      .select({ code: financialTransaction.shortcode })
      .from(financialTransaction)
      .where(eq(financialTransaction.amount, 500n));
    const own = (await references()).map(({ source, externalId }) => ({
      source,
      externalId,
    }));
    await updateFinancialTransactions(
      ctx.db,
      [
        {
          shortcode: parseShortcodeFor("financialTransaction", payment!.code),
          data: {
            sourceRefs: [
              ...own,
              { source: "statement", externalId: "synthetic-later" },
            ],
          },
        },
      ],
      ctx.actor,
    );
    const was = [await stateOf(target.id), await references()];
    await expect(undo(target.id, receiptRef)).rejects.toThrow(
      /Another source has since confirmed/u,
    );
    expect([await stateOf(target.id), await references()]).toEqual(was);
  });

  it("holds a gift card payment that is there without the card's", async () => {
    const { home, known, target } = await start();
    await cardCharge({ ...home, card: known[0]! }, target.id, 500n);
    expect(
      await press(home, target, GIFT_SPLIT, orderOf([GIFT, card(15)])),
    ).toMatchObject({
      reason: "total_differs",
      detail: expect.stringContaining("is there alone"),
    });
  });
});
