import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import {
  financialAccount,
  orderMail,
  purchase,
  runOperation,
} from "~/server/db/schema";

import { claimAsExtraction } from "../policy/ai-receipt-extraction";
import type { OrderReader } from "./itemize-purchase";
import {
  claim,
  type Claim,
  type Household,
  itemizePurchaseFixture,
  type MailShape,
  ORDER,
  pageText,
  type Reading,
  readingOf,
  receiptMailFixture,
  UNLINKED,
  YES,
} from "./itemize-purchase.fixtures";
import { RIGHT_READINGS, WRONG_READINGS } from "./linked-mail.fixtures";

// Every member, store, order, item and amount here is synthetic.
describe("itemizing from a mail that its purchase's one charge vouches for", () => {
  const ctx = withTestDb();
  const {
    q,
    household,
    bankPurchase,
    repairRun,
    stateOf,
    lines,
    ITEMS,
    applied,
  } = itemizePurchaseFixture(ctx);
  const { receive } = receiptMailFixture(ctx);

  /** Send one claim for a linked mail, beside one second reading. */
  const send = async (
    shape: MailShape,
    order: Partial<Claim> = {},
    reading: Reading = {},
    {
      orderId = ORDER,
      paidOn,
      prepare,
      read,
    }: {
      orderId?: string | null;
      paidOn?: string;
      prepare?: (home: Household) => unknown;
      read?: OrderReader;
    } = {},
  ) => {
    const home = await household();
    const target = await bankPurchase(home, {
      orderId: orderId ?? undefined,
      paidOn,
    });
    await prepare?.(home);
    const mail = await receive(home, target, shape);
    const { itemize, reads } = await repairRun(home, target, { reading });
    const before = await stateOf(target.id);
    const result = await itemize(
      { ...mail.cite, order: { ...claim, ...order } },
      {},
      read && { read },
    );
    return { target, result, reads, before };
  };
  const outcome = (result: Awaited<ReturnType<typeof send>>["result"]) =>
    "reason" in result
      ? [result.reason, "field" in result ? result.field : undefined]
      : [result.status];
  /** How an honest reader reads what this claim says. */
  const readAs = (order: Partial<Claim>): Reading =>
    claimAsExtraction({ ...claim, ...order });

  const { lines: items } = claimAsExtraction(claim);
  const [mug, tray] = [items[0]!, items[1]!];

  const doubts = Object.keys(YES).flatMap((question) =>
    (["no", "unsure"] as const).flatMap((answer) =>
      (["claim", "reading"] as const).map(
        (reader) => [reader, answer, question] as const,
      ),
    ),
  );
  it.each(doubts)(
    "books nothing when the %s answers %s to %s",
    async (reader, answer, question) => {
      const given = { answers: { ...YES, [question]: answer } };
      const { target, result, reads, before } =
        reader === "claim" ? await send({}, given) : await send({}, {}, given);
      expect(outcome(result)).toEqual(["order_unclear", "answers"]);
      expect(result).toMatchObject({
        detail: expect.stringContaining(`"${answer}"`),
      });
      expect(reads).toHaveLength(reader === "claim" ? 0 : 1);
      expect(await stateOf(target.id)).toEqual(before);
    },
  );

  it.each(["no", "unsure", undefined] as const)(
    "keeps a first %s, though its sums disagree and a second look says yes",
    async (answer) => {
      const looks: unknown[] = [];
      const read: OrderReader = async (_page, { again }) => {
        looks.push(again);
        return again
          ? readingOf({ answers: YES })
          : readingOf({
              lines: [mug],
              answers: answer && { ...YES, listsEveryItem: answer },
            });
      };
      const { result } = await send({}, {}, {}, { read });
      expect(outcome(result)[1]).toBe("answers");
      expect(looks).toEqual([undefined]);
    },
  );

  it("asks once more for answers the claim left out", async () => {
    const home = await household();
    const target = await bankPurchase(home, { orderId: ORDER });
    const mail = await receive(home, target);
    const { itemize } = await repairRun(home, target);
    const bare = { ...mail.cite, order: { ...claim, answers: undefined } };
    expect(outcome(await itemize(bare))).toEqual(["not_printed", "answers"]);
    applied(await itemize({ ...mail.cite, requestKey: "second" }));
    expect(await lines(target.id)).toMatchObject(ITEMS);
  });

  it("asks neither reader about a mail that nothing links", async () => {
    const sent = await send(UNLINKED, { answers: undefined });
    applied(sent.result);
    expect(sent.reads[0]).not.toHaveProperty("asks");
  });

  it.each(WRONG_READINGS)("refuses a mail that $name", async (shape) => {
    const no = { ...YES, listsEveryItem: "no" as const };
    const sent = await send({ text: shape.text }, shape.order, {
      ...readAs(shape.order),
      answers: no,
    });
    expect(outcome(sent.result)).toEqual(["order_unclear", "answers"]);
    expect(await stateOf(sent.target.id)).toEqual(sent.before);
  });

  it("refuses a tax that both readers worked out", async () => {
    const order: Partial<Claim> = {
      lines: [{ ...claim.lines[0]!, quantity: 1, amount: 18 }],
      charges: [{ kind: "tax", label: "Tax", amount: 2 }],
    };
    const text = `Order number ${ORDER}\nPine mug $18.00\nPlus tax\nTotal $20.00`;
    const { result } = await send({ text }, order, readAs(order));
    expect(outcome(result)).toEqual(["not_printed", "charges"]);
  });

  it.each(RIGHT_READINGS)("books a mail that $name", async (shape) => {
    const { target, result } = await send(
      { text: shape.text },
      shape.order,
      readAs(shape.order),
    );
    applied(result);
    const booked = await lines(target.id);
    expect(booked.reduce((sum, { cost }) => sum + (cost ?? 0n), 0n)).toBe(
      2000n,
    );
    expect(booked.map(({ name }) => name)).toEqual(
      expect.arrayContaining(shape.order.lines!.map(({ title }) => title)),
    );
  });

  it.each<[string, Reading]>([
    [
      "words every name otherwise",
      {
        lines: [
          { ...mug, title: "Mug, pine" },
          { ...tray, title: "Tray by Synthetic store" },
        ],
      },
    ],
    ["gives another day", { orderedAt: "2026-02-04" }],
    ["gives no payment", { payments: [] }],
    [
      "misses the number the purchase has",
      {
        orderId: null,
        warnings: ["Order number is missing"],
        confidence: "low",
      },
    ],
    [
      "names no total and no currency",
      {
        total: null,
        currency: null,
        warnings: ["Total not printed"],
        confidence: "low",
      },
    ],
  ])(
    "books the claim's names when the second reader %s",
    async (_what, reading) => {
      const { target, result } = await send({}, {}, reading);
      applied(result);
      expect(await lines(target.id)).toMatchObject(ITEMS);
    },
  );

  const swapped = [
    { ...mug, amount: 8 },
    { ...tray, amount: 12 },
  ];
  const shipping = { kind: "shipping" as const, label: "Shipping", amount: 3 };
  it.each<[string, string, Reading]>([
    ["lines", "misses an item", { lines: [mug] }],
    ["lines", "swaps two prices", { lines: swapped }],
    [
      "lines",
      "swaps two prices under other names",
      { lines: swapped.map((one) => ({ ...one, title: `${one.title} set` })) },
    ],
    [
      "lines",
      "takes a count for a weight",
      { lines: [{ ...mug, unit: "kg" }, tray] },
    ],
    ["orderId", "gives another order's number", { orderId: "TEST-1002" }],
    [
      "lines",
      "swaps two counts",
      {
        lines: [
          { ...mug, quantity: 1 },
          { ...tray, quantity: 2 },
        ],
      },
    ],
    ["charges", "sees a charge", { charges: [shipping] }],
    ["total", "sees another total", { total: 21 }],
  ])(
    "books nothing for its %s when the second reader %s",
    async (field, _what, reading) => {
      const { result } = await send({}, {}, reading);
      expect(outcome(result)).toEqual(["readings_disagree", field]);
    },
  );

  const FULL = "58b1c904771200a1b2c3d4e5";
  it.each([
    ["applied", "the opening of its number", "58b1c904", "58b1c904"],
    ["readings_disagree", "too short an opening", "58b1c90", "58b1c90"],
    [
      "readings_disagree",
      "another number that opens alike",
      "58b1c90f",
      "58b1c90f",
    ],
    [
      "readings_disagree",
      "an opening the mail does not print",
      "58b1c904",
      "7001",
    ],
  ])(
    "answers %s when the second reader gives %s",
    async (answer, _what, given, printed) => {
      const { result } = await send(
        { text: `Your order #${printed}\n${pageText().replace(ORDER, FULL)}` },
        { orderId: FULL },
        { orderId: given },
        { orderId: FULL },
      );
      expect(outcome(result)[0]).toBe(answer);
    },
  );

  const giftCard = {
    tender: "gift_card" as const,
    label: "Gift card",
    amount: 5,
    cardLastFour: null,
  };
  it.each<[string, Partial<Claim>]>([
    ["a gift card payment", { payments: [giftCard] }],
    ["a split tender", { tender: "split_or_stored_value" }],
    ["a note of a gift card", { tenderNotes: ["Gift card applied"] }],
  ])("refuses %s in the claim", async (_what, paid) => {
    expect(outcome((await send({}, paid)).result)[0]).toBe("order_unclear");
  });
  it.each<[string, Reading]>([
    [
      "a gift card payment",
      { payments: readAs({ payments: [giftCard] }).payments },
    ],
    [
      "store credit under another name",
      {
        payments: readAs({
          payments: [
            { ...giftCard, tender: "store_credit", label: "Your account" },
          ],
        }).payments,
      },
    ],
    [
      "a card that is a gift card",
      {
        payments: readAs({ payments: [{ ...giftCard, tender: "card" }] })
          .payments,
      },
    ],
    ["a split tender", { tender: "split_or_stored_value" }],
    ["a note of a gift card", { tenderNotes: ["Gift card applied"] }],
  ])("refuses %s that only the second reader sees", async (_what, reading) => {
    expect(outcome((await send({}, {}, reading)).result)[0]).toBe(
      "order_unclear",
    );
  });

  it("refuses a charge whose name the mail does not print", async () => {
    const order: Partial<Claim> = {
      lines: [{ ...claim.lines[0]!, quantity: 1, amount: 12 }],
      charges: [{ kind: "shipping", label: "Courier fee", amount: 8 }],
    };
    const text = `Order number ${ORDER}\nPine mug $12.00\nShipping $8.00\nTotal $20.00`;
    const { result } = await send({ text }, order, readAs(order));
    expect(outcome(result)).toEqual(["not_printed", "charges"]);
  });

  it.each<[string, string, MailShape, Partial<Claim>]>([
    [
      "not_printed",
      "has another order's number",
      { text: pageText().replace(ORDER, "TEST-1002") },
      {},
    ],
    [
      "not_printed",
      "prints no total",
      { text: pageText().replaceAll("$20.00", "") },
      {},
    ],
    [
      "not_printed",
      "names none of a claimed item's words",
      {},
      { lines: [{ ...claim.lines[0]!, title: "Cedar lamp" }, claim.lines[1]!] },
    ],
    [
      "order_unclear",
      "says it was cancelled",
      { subject: "Your order has been cancelled" },
      {},
    ],
    [
      "page_unusable",
      "is cut short",
      { text: `${pageText()}\n${"More about us. ".repeat(20_000)}` },
      {},
    ],
  ])("answers %s for a mail that %s", async (reason, _what, shape, order) => {
    const { result } = await send(shape, order, readAs(order));
    expect(outcome(result)[0]).toBe(reason);
  });

  const undated = pageText().replace("Order placed February 3, 2026\n", "");
  it.each<[string, string, Partial<Claim>, Reading]>([
    ["only the claim", pageText(), {}, { orderedAt: null }],
    [
      "only the second reader",
      undated.replace("Pine", "2026-02-03\nPine"),
      { orderedAt: "2026-01-27" },
      {},
    ],
  ])(
    "refuses an order that %s dates a week after the charge",
    async (_who, text, order, reading) => {
      const { result } = await send({ text }, order, reading, {
        paidOn: "2026-01-27",
      });
      expect(outcome(result)[0]).toBe("needs_member");
    },
  );

  it("refuses an undated mail that came a month after the charge", async () => {
    const { result } = await send(
      { text: undated, receivedAt: new Date("2026-03-03T20:00:00Z") },
      { orderedAt: "2026-03-03" },
      { orderedAt: null },
    );
    expect(outcome(result)[0]).toBe("needs_member");
  });

  it("dates the order by its charge when neither reader finds a day", async () => {
    const { target, result } = await send(
      { text: undated, receivedAt: new Date("2026-02-09T20:00:00Z") },
      { orderedAt: "2026-02-09" },
      { orderedAt: null },
    );
    applied(result);
    const [row] = await q()
      .select({ date: purchase.date })
      .from(purchase)
      .where(eq(purchase.id, target.id));
    expect(row).toEqual({ date: "2026-02-03" });
  });

  const cardNumber = {
    kind: "primary" as const,
    validFrom: null,
    validTo: null,
    note: null,
  };
  it.each([
    [
      "applied",
      "a card the account had before",
      { validTo: "2025-01-31" },
      "4242",
    ],
    [
      "account_conflict",
      "a card the account got later",
      { validFrom: "2026-02-04" },
      "4242",
    ],
    ["account_conflict", "a card the account never had", null, "9898"],
  ])(
    "answers %s for a purchase without a number whose mail prints %s",
    async (answer, _what, valid, ending) => {
      const { result } = await send(
        { text: pageText().replace("4242", ending) },
        {},
        {},
        {
          orderId: null,
          prepare: ({ card }) =>
            valid &&
            q()
              .update(financialAccount)
              .set({
                cardNumbers: [
                  { ...cardNumber, last4: "4242", ...valid },
                  { ...cardNumber, last4: "5353" },
                ],
              })
              .where(eq(financialAccount.id, card.id)),
        },
      );
      expect(outcome(result)[0]).toBe(answer);
    },
  );

  it("books beside another mail of the store that cannot be read", async () => {
    const home = await household();
    const target = await bankPurchase(home);
    const mail = await receive(home, target);
    const rival = await receive(home, target, { mark: "b", linked: false });
    await q()
      .update(orderMail)
      .set({ contentObjectKey: null })
      .where(eq(orderMail.id, rival.id));
    const { itemize } = await repairRun(home, target);
    applied(await itemize(mail.cite));
    expect(await lines(target.id)).toMatchObject(ITEMS);
  });

  it("keeps the answers with the reading, so these bookings can be listed", async () => {
    applied((await send({})).result);
    expect(
      await q()
        .select({ kind: runOperation.kind })
        .from(runOperation)
        .where(sql`${runOperation.result}->'order'->'answers' IS NOT NULL`),
    ).toEqual([{ kind: "browser.order_reading" }]);
  });
});
