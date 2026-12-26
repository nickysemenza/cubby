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
import {
  claim,
  type Claim,
  type Household,
  itemizePurchaseFixture,
  type MailShape,
  ORDER,
  pageText,
  type Reading,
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
      prepare,
    }: { orderId?: string | null; prepare?: (home: Household) => unknown } = {},
  ) => {
    const home = await household();
    const target = await bankPurchase(home, { orderId: orderId ?? undefined });
    await prepare?.(home);
    const mail = await receive(home, target, shape);
    const { itemize, reads } = await repairRun(home, target, { reading });
    const before = await stateOf(target.id);
    const result = await itemize({
      ...mail.cite,
      order: { ...claim, ...order },
    });
    return { target, result, reads, before };
  };
  const outcome = (result: Awaited<ReturnType<typeof send>>["result"]) =>
    "reason" in result
      ? [result.reason, "field" in result ? result.field : undefined]
      : [result.status];
  /** How an honest reader reads what this claim says. */
  const readAs = (order: Partial<Claim>): Reading =>
    claimAsExtraction({ ...claim, ...order });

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

  const { lines: items } = claimAsExtraction(claim);
  const [mug, tray] = [items[0]!, items[1]!];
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
    ["misses the number the purchase has", { orderId: null }],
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

  it("dates the order by its charge when the readers give no common day", async () => {
    const { target, result } = await send(
      { text: pageText().replace("Order placed February 3, 2026\n", "") },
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
    ["applied", "a card the account had before", "2025-01-31", "4242"],
    ["account_conflict", "a card the account never had", null, "9898"],
  ])(
    "answers %s for a purchase without a number whose mail prints %s",
    async (answer, _what, validTo, ending) => {
      const { result } = await send(
        { text: pageText().replace("4242", ending) },
        {},
        {},
        {
          orderId: null,
          prepare: ({ card }) =>
            validTo &&
            q()
              .update(financialAccount)
              .set({
                cardNumbers: [
                  { ...cardNumber, last4: "4242", validTo },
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
