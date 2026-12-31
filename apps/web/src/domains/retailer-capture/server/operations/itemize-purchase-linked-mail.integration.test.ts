import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { and, eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  mailSource,
  memberImport,
  retainedMailFixture,
} from "~/domains/purchase-import/server/operations/order-import.fixtures";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import {
  decisionCurrentState,
  financialAccount,
  orderMail,
  orderMailAttachment,
  purchase,
  runOperation,
} from "~/server/db/schema";

import { claimAsExtraction } from "../policy/ai-receipt-extraction";
import type { OrderReader } from "./itemize-purchase";
import {
  claim,
  type Claim,
  type Household,
  type ItemPairs,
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
    undo,
    booked,
    importOrder,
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
      pairs,
      prepare,
      read,
    }: {
      orderId?: string | null;
      paidOn?: string;
      pairs?: ItemPairs;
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
    const { itemize, reads, askedPairs } = await repairRun(home, target, {
      reading,
      pairs,
    });
    const before = await stateOf(target.id);
    const result = await itemize(
      { ...mail.cite, order: { ...claim, ...order } },
      {},
      read && { read },
    );
    return { target, result, reads, askedPairs, before };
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
      expect(outcome(result)).toEqual(["unclear_evidence", "answers"]);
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
    expect(outcome(await itemize(bare))).toEqual(["claim_mismatch", "answers"]);
    applied(await itemize({ ...mail.cite, requestKey: "second" }));
    expect(await lines(target.id)).toMatchObject(ITEMS);
  });

  const unsure = { answers: { ...YES, listsEveryItem: "no" as const } };
  it.each<[string, Partial<Claim>, Reading]>([
    ["claim", unsure, {}],
    ["second reading", {}, unsure],
  ])("asks the %s about a mail that nothing links", async (_, ...given) => {
    const { result } = await send(UNLINKED, ...given);
    expect(outcome(result)).toEqual(["unclear_evidence", "answers"]);
  });

  it("refuses a gift card that both readers take for a discount", async () => {
    const { text, order } = WRONG_READINGS.find(({ name }) =>
      name.includes("gift card"),
    )!;
    const { result } = await send({ text }, order, readAs(order));
    expect(outcome(result)).toEqual(["unclear_evidence", undefined]);
  });

  it("refuses a tax that both readers worked out", async () => {
    const order: Partial<Claim> = {
      lines: [{ ...claim.lines[0]!, quantity: 1, amount: 18 }],
      charges: [{ kind: "tax", label: "Tax", amount: 2 }],
    };
    const text = `Order number ${ORDER}\nPine mug $18.00\nPlus tax\nTotal $20.00`;
    const { result } = await send({ text }, order, readAs(order));
    expect(outcome(result)).toEqual(["claim_mismatch", "charges"]);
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
    ["orderId", "gives another order's number", { orderId: "TEST-1002" }],
    ["charges", "sees a charge", { charges: [shipping] }],
    ["total", "sees another total", { total: 21 }],
  ])(
    "books nothing for its %s when the second reader %s",
    async (field, _what, reading) => {
      const { result } = await send({}, {}, reading);
      expect(outcome(result)).toEqual(["unclear_evidence", field]);
    },
  );

  const FULL = "58b1c904771200a1b2c3d4e5";
  it.each([
    ["applied", "month", null],
    ["applied", "room(s) x 1 night(s)", 1],
    ["applied", "lb", null],
    ["unclear_evidence", "month", 2],
    ["unclear_evidence", "lb", 1],
    ["unclear_evidence", "ft.", 1],
  ])("gives %s when only one reader has the unit %s, %s", async (...given) => {
    const [status, unit, quantity] = given;
    const order = {
      lines: [{ ...claim.lines[0]!, quantity: 1 }, claim.lines[1]!],
    };
    const { result } = await send({}, order, {
      lines: [{ ...mug, title: "Mug, pine", unit, quantity }, tray],
    });
    expect(outcome(result)[0]).toBe(status);
  });

  it("books an item whose count alone is in dispute", async () => {
    const { target, result, askedPairs } = await send(
      {},
      {},
      { lines: [{ ...mug, quantity: 2.25, unit: "lb" }, tray] },
    );
    applied(result);
    expect(askedPairs).toEqual([]);
    expect(await lines(target.id)).toMatchObject(ITEMS);
  });

  it.each<[string, string, Reading, Partial<Claim>?]>([
    ["applied", "is not yet shipped", { warnings: ["not yet shipped"] }],
    [
      "applied",
      "has a name that is cut off",
      { warnings: ["An item is cut off"] },
    ],
    ["unclear_evidence", "was cancelled", { warnings: ["Item cancelled"] }],
    ["unclear_evidence", "was returned", { warnings: ["One item returned"] }],
    ["unclear_evidence", "used credit", { warnings: ["Store credit applied"] }],
    [
      "unclear_evidence",
      "has a doubt of the claim itself",
      {},
      { warnings: ["not yet shipped"], confidence: "low" },
    ],
  ])(
    "answers %s when the second reader warns that the paid order %s",
    async (answer, _what, reading, order) => {
      const { result } = await send({}, order, {
        ...reading,
        ...(reading.warnings && { confidence: "low" as const }),
      });
      expect(outcome(result)[0]).toBe(answer);
    },
  );

  const show = pageText().replace(
    "Order placed February 3, 2026",
    "Doors open March 20, 2026",
  );
  it.each([
    ["applied", "with the charge", "2026-02-03"],
    ["applied", "three days after it", "2026-02-06"],
    ["needs_member", "four days after it", "2026-02-07"],
    ["needs_member", "four days before it", "2026-01-30"],
  ])(
    "answers %s for a ticket whose reader gives the show's day and whose mail came %s",
    async (answer, _what, came) => {
      const { target, result } = await send(
        { text: show, receivedAt: new Date(`${came}T20:00:00Z`) },
        { orderedAt: null },
        { orderedAt: "2026-03-20" },
      );
      expect(outcome(result)[0]).toBe(answer);
      const [row] = await q()
        .select({ date: purchase.date })
        .from(purchase)
        .where(eq(purchase.id, target.id));
      expect(row).toEqual({ date: "2026-02-03" });
    },
  );

  it.each([
    ["ton", "ton", "Pine mug (1 ton)"],
    ["Month", "month", "Pine mug (1 Month)"],
    ["month", null, "Pine mug"],
    [null, "month", "Pine mug"],
    ["month", "plan", "Pine mug"],
  ])(
    "books a unit only as both readers give it: %s and %s",
    async (own, other, booked) => {
      const [plan, rest] = [
        { ...claim.lines[0]!, quantity: 1 },
        claim.lines[1]!,
      ];
      const { target, result } = await send(
        {},
        { lines: [{ ...plan, unit: own }, rest] },
        { lines: [{ ...mug, quantity: 1, unit: other }, tray] },
      );
      applied(result);
      expect((await lines(target.id)).map(({ name }) => name)).toContain(
        booked,
      );
    },
  );

  it("books no month that one reader gives for a mail nothing links", async () => {
    const plan = { ...claim.lines[0]!, quantity: 1, unit: "month" };
    const { target, result } = await send(
      { ...UNLINKED, text: pageText().replace("Qty: 2", "Qty: 1") },
      { lines: [plan, claim.lines[1]!] },
      { lines: [{ ...mug, quantity: 1 }, tray] },
    );
    applied(result);
    expect((await lines(target.id)).map(({ name }) => name)).toContain(
      "Pine mug",
    );
  });

  it("gives each item its own name beside one that was taken off", async () => {
    const own = claim.lines[1]!;
    const { target, result } = await send(
      {
        text: `Order number ${ORDER}\nCedar bowl $5.00\nAcme pine mug $12.00\nAcme oak tray $8.00\nCedar bowl unavailable -$5.00\nTotal $20.00`,
      },
      {
        lines: [
          { ...own, title: "Cedar bowl", amount: 5 },
          { ...own, title: "Mug pine", amount: 12 },
          { ...own, title: "Tray oak", amount: 8 },
        ],
        charges: [
          { kind: "discount", label: "Cedar bowl unavailable", amount: -5 },
        ],
      },
      {
        lines: [
          { ...tray, title: "Acme oak tray" },
          { ...mug, title: "Acme pine mug", quantity: 1 },
        ],
      },
      {
        pairs: [
          { a: 1, b: 2 },
          { a: 2, b: 1 },
        ],
      },
    );
    applied(result);
    expect(await lines(target.id)).toMatchObject([
      { name: "Acme oak tray", cost: 800n },
      { name: "Acme pine mug", cost: 1200n },
    ]);
  });

  it.each([
    [
      "the claim's",
      "Acme 70% pine\n  oil",
      "Pine oil 70%",
      "Acme 70% pine oil",
    ],
    [
      "the second reader's, as the claim's has a word too many,",
      "Acme 70% Is pine oil",
      "Acme 70% pine oil",
      "Acme 70% pine oil",
    ],
    [
      "the claim's, as neither stands there,",
      "Oil pine",
      "70% oil",
      "Oil pine",
    ],
  ])("books %s name", async (_what, own, other, booked) => {
    const { target, result } = await send(
      {
        text: `Order number ${ORDER}\nThis is final.\nAcme 70%  pine\noil\n$20.00\nTotal $20.00`,
      },
      { lines: [{ ...claim.lines[0]!, title: own, quantity: 1, amount: 20 }] },
      { lines: [{ ...mug, title: other, quantity: 1, amount: 20 }] },
      { pairs: [{ a: 1, b: 1 }] },
    );
    applied(result);
    expect((await lines(target.id)).map(({ name }) => name)).toEqual([booked]);
  });

  it.each([
    ["applied", "the opening of its number", "58b1c904", "58b1c904"],
    ["unclear_evidence", "too short an opening", "58b1c90", "58b1c90"],
    [
      "unclear_evidence",
      "another number that opens alike",
      "58b1c90f",
      "58b1c90f",
    ],
    [
      "unclear_evidence",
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
    expect(outcome((await send({}, paid)).result)[0]).toBe("unclear_evidence");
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
      "unclear_evidence",
    );
  });

  it("refuses a charge whose name the mail does not print", async () => {
    const order: Partial<Claim> = {
      lines: [{ ...claim.lines[0]!, quantity: 1, amount: 12 }],
      charges: [{ kind: "shipping", label: "Courier fee", amount: 8 }],
    };
    const text = `Order number ${ORDER}\nPine mug $12.00\nShipping $8.00\nTotal $20.00`;
    const { result } = await send({ text }, order, readAs(order));
    expect(outcome(result)).toEqual(["claim_mismatch", "charges"]);
  });

  it("refuses a short number that is another purchase's own", async () => {
    const { result } = await send(
      { text: `Previous order #58b1c904\n${pageText().replace(ORDER, FULL)}` },
      { orderId: FULL },
      { orderId: "58b1c904" },
      {
        orderId: FULL,
        prepare: (home) => bankPurchase(home, { orderId: "58b1c904" }),
      },
    );
    expect(outcome(result)).toEqual(["unclear_evidence", "orderId"]);
  });

  it.each<[string, string, MailShape, Partial<Claim>]>([
    [
      "claim_mismatch",
      "has another order's number",
      { text: pageText().replace(ORDER, "TEST-1002") },
      {},
    ],
    [
      "claim_mismatch",
      "prints no total",
      { text: pageText().replaceAll("$20.00", "") },
      {},
    ],
    [
      "claim_mismatch",
      "names none of a claimed item's words",
      {},
      { lines: [{ ...claim.lines[0]!, title: "Cedar lamp" }, claim.lines[1]!] },
    ],
    [
      "unclear_evidence",
      "says it was cancelled",
      { subject: "Your order has been cancelled" },
      {},
    ],
    [
      "source_unusable",
      "is cut short",
      { text: `${pageText()}\n${"More about us. ".repeat(20_000)}` },
      {},
    ],
  ])("answers %s for a mail that %s", async (reason, _what, shape, order) => {
    const read: OrderReader = async ({ title }) =>
      readingOf({
        ...readAs(order),
        answers: { ...YES, stands: title.includes("cancelled") ? "no" : "yes" },
      });
    const { result } = await send(shape, order, {}, { read });
    expect(outcome(result)[0]).toBe(reason);
  });

  const undated = pageText().replace("Order placed February 3, 2026\n", "");
  it.each<[string, string, Partial<Claim>, Reading]>([
    ["only the claim", pageText(), {}, { orderedAt: null }],
    ["only the second reader", pageText(), { orderedAt: null }, {}],
    ["both readers, printed short,", `02/03/26\n${undated}`, {}, {}],
    [
      "a reader, in no known form,",
      undated,
      { orderedAt: null },
      { orderedAt: "the third" },
    ],
  ])(
    "refuses an order that %s dates a week after the charge",
    async (_who, text, order, reading) => {
      const { target, result, before } = await send({ text }, order, reading, {
        paidOn: "2026-01-27",
      });
      expect(result.status).toBe("refused");
      expect(await stateOf(target.id)).toEqual(before);
    },
  );

  it.each<[string, string, string]>([
    ["the claim", "2026-01-03", "2026-02-03"],
    ["the second reader", "2026-02-03", "2026-01-03"],
    ["both readers", "2026-01-03", "2026-01-03"],
  ])(
    "refuses a receipt that %s dates a month before the charge",
    async (_who, own, other) => {
      const { target, result, before } = await send(
        {
          text: `${pageText().replace("February 3", "January 3")}\nRenews February 3, 2026`,
        },
        { orderedAt: own },
        { orderedAt: other },
      );
      expect(outcome(result)).toEqual(["needs_member", "orderedAt"]);
      expect(await stateOf(target.id)).toEqual(before);
    },
  );

  const noDay = { orderedAt: null };
  it.each(["2026-01-03", "2026-03-03"])(
    "refuses an undated mail that came a month from the charge, on %s",
    async (came) => {
      const { result } = await send(
        { text: undated, receivedAt: new Date(`${came}T20:00:00Z`) },
        noDay,
        noDay,
      );
      expect(outcome(result)[0]).toBe("needs_member");
    },
  );

  it("takes a dated receipt from a week before the charge", async () => {
    const { result } = await send(
      { receivedAt: new Date("2026-02-03T20:00:00Z") },
      {},
      {},
      { paidOn: "2026-02-10" },
    );
    expect(result.status).toBe("applied");
  });

  it.each(["2026-01-25", "2026-02-09"])(
    "dates the order by its charge when its mail of %s gives neither reader a day",
    async (came) => {
      const { target, result } = await send(
        { text: undated, receivedAt: new Date(`${came}T20:00:00Z`) },
        noDay,
        noDay,
      );
      applied(result);
      const [row] = await q()
        .select({ date: purchase.date })
        .from(purchase)
        .where(eq(purchase.id, target.id));
      expect(row).toEqual({ date: "2026-02-03" });
    },
  );

  const renamed: Reading = {
    lines: [
      { ...tray, title: "Tray by Synthetic store" },
      { ...mug, title: "Mug, pine" },
    ],
  };
  const crossed = [
    { a: 1, b: 2 },
    { a: 2, b: 1 },
  ];
  it("asks a model, by name alone, which item is which", async () => {
    const { target, result, askedPairs } = await send({}, {}, renamed, {
      pairs: crossed,
    });
    applied(result);
    expect(askedPairs).toEqual([
      [
        ["Pine mug", "Oak tray"],
        ["Tray by Synthetic store", "Mug, pine"],
      ],
    ]);
    expect(await lines(target.id)).toMatchObject(ITEMS);
  });

  it("books nothing for items a model cannot pair", async () => {
    const home = await household();
    const target = await bankPurchase(home, { orderId: ORDER });
    const mail = await receive(home, target);
    const { itemize } = await repairRun(home, target, {
      reading: renamed,
      pairs: [
        { a: 1, b: 2 },
        { a: 2, b: "unsure" },
      ],
    });
    const before = await stateOf(target.id);
    for (const _try of ["first", "again"])
      expect(outcome(await itemize(mail.cite))).toEqual([
        "unclear_evidence",
        "lines",
      ]);
    expect(await stateOf(target.id)).toEqual(before);
  });

  const priced = (...named: [title: string, amount: number][]) => ({
    lines: named.map(([title, amount]) => ({ ...tray, title, amount })),
  });
  it("takes the one item of both readings for the same by its price alone", async () => {
    const { target, result, askedPairs } = await send(
      {
        text: `Order # ${ORDER}\nOrder placed February 3, 2026\nHarbor X\nTrip fare $20.00\nTotal $20.00`,
      },
      priced(["Harbor X", 20]),
      priced(["Trip fare", 20]),
    );
    applied(result);
    expect(askedPairs).toEqual([]);
    expect(await lines(target.id)).toMatchObject([{ name: "Harbor X" }]);
  });

  it.each<[string, string, Partial<Claim["lines"][number]>]>([
    ["refused", "price", { amount: 20 }],
    ["applied", "count", { quantity: 2 }],
    ["applied", "measure", { quantity: 1, unit: "lb" }],
  ])(
    "answers %s for another %s of the one item of both, and never books it",
    async (status, _what, other) => {
      const one = { ...claim.lines[0]!, quantity: 1, amount: 18 };
      const order: Partial<Claim> = {
        lines: [one],
        charges: [{ kind: "shipping", label: "Shipping", amount: 2 }],
      };
      const { result, target } = await send(
        {
          text: `Order # ${ORDER}\nPine mug $18.00\nShipping $2.00\nTotal $20.00`,
        },
        order,
        readAs({ ...order, lines: [{ ...one, ...other }] }),
      );
      expect(result.status).toBe(status);
      const booked = await lines(target.id);
      expect(booked.map(({ quantity }) => quantity)).toEqual(
        status === "applied" ? [null, null] : [null],
      );
    },
  );

  it("books a gift card that was bought", async () => {
    const order: Partial<Claim> = {
      lines: [
        {
          ...claim.lines[0]!,
          title: "Synthetic e-gift card",
          quantity: 1,
          amount: 20,
        },
      ],
    };
    const { result, target } = await send(
      { text: `Order # ${ORDER}\nSynthetic e-gift card $20.00\nTotal $20.00` },
      order,
      readAs(order),
    );
    applied(result);
    expect(await lines(target.id)).toMatchObject([
      { name: "Synthetic e-gift card", cost: 2000n },
    ]);
  });

  const loose = { quantity: null, unitPrice: 20, amount: null };
  it.each([
    ["the second reader", {}, loose],
    ["the claim", loose, {}],
    ["both readers", loose, loose],
  ])(
    "takes a price of one without a count, from %s, for the amount",
    async (_who, own, other) => {
      const one = { ...claim.lines[0]!, quantity: 1, amount: 20 };
      const { target, result } = await send(
        { text: `Order # ${ORDER}\nPine mug $20.00\nTotal $20.00` },
        { lines: [{ ...one, ...own }] },
        { lines: [{ ...mug, quantity: 1, amount: 20, ...other }] },
      );
      applied(result);
      expect(await lines(target.id)).toMatchObject([
        { name: "Pine mug", cost: 2000n },
      ]);
    },
  );

  it("still refuses a price of one that is not the whole", async () => {
    const { result } = await send(
      { text: `Order # ${ORDER}\nPine mug $10.00 each\nTotal $20.00` },
      { lines: [{ ...claim.lines[0]!, ...loose, unitPrice: 10 }] },
    );
    expect(outcome(result)[0]).toBe("claim_mismatch");
  });

  describe("without an order number", () => {
    const text = pageText().replace(`Order # ${ORDER}\n`, "");
    const none = { orderId: null };

    it("books the items, leaves the number open and can be undone and asked again", async () => {
      const home = await household();
      const target = await bankPurchase(home);
      const mail = await receive(home, target, { text });
      const { itemize } = await repairRun(home, target, { reading: none });
      const cite = { ...mail.cite, order: { ...claim, ...none } };
      const before = await stateOf(target.id);
      const receipt = applied(await itemize(cite));
      expect(await lines(target.id)).toMatchObject(ITEMS);
      const [row] = await q()
        .select({ orderId: purchase.orderId })
        .from(purchase)
        .where(eq(purchase.id, target.id));
      expect(row).toEqual(none);
      await undo(target.id, receipt.receiptRef);
      expect(await lines(target.id)).toHaveLength(1);
      const { purchases, expenses } = await stateOf(target.id);
      expect(purchases).toEqual(before.purchases);
      const undone = await booked();
      await importOrder(home, none);
      expect(await booked()).toEqual(undone);
      // Another order of the same total, weeks later, is no part of the undo.
      const later = { orderId: "TEST-2002", orderedAt: "2026-04-20" };
      await importOrder(home, later);
      expect((await booked()).purchases).toBe(undone.purchases + 1);
      expect((await stateOf(target.id)).expenses).toEqual(expenses);
      applied(await itemize({ ...cite, requestKey: "again" }));
      expect(await lines(target.id)).toMatchObject(ITEMS);
    });

    const SECOND = "TEST-2002";
    /** A purchase of the same store and total two days after that one. */
    const TWO_DAYS_LATER = "2026-02-05";
    /** Itemize from a mail of its own, by the Run of a member. */
    const fill = async (
      home: Household,
      target: Awaited<ReturnType<typeof bankPurchase>>,
      mark: string,
      orderId: string | null,
      orderedAt = "2026-02-03",
    ) => {
      const printed = pageText()
        .replace(`Order # ${ORDER}\n`, orderId ? `Order # ${orderId}\n` : "")
        .replace("February 3", `February ${Number(orderedAt.slice(-2))}`);
      const mail = await receive(home, target, {
        text: printed,
        mark,
        receivedAt: new Date(`${orderedAt}T20:00:00Z`),
      });
      const reading = { orderId, orderedAt };
      const { itemize } = await repairRun(home, target, { reading });
      return applied(
        await itemize({ ...mail.cite, order: { ...claim, ...reading } }),
      );
    };

    it.each([
      ["with a number", SECOND],
      ["without one", null],
    ])("fills another purchase like the undone one, %s", async (_, orderId) => {
      const home = await household();
      const first = await bankPurchase(home);
      const { receiptRef } = await fill(home, first, "a", null);
      await undo(first.id, receiptRef);
      const other = await bankPurchase(home, { date: TWO_DAYS_LATER });
      await fill(home, other, "b", orderId, TWO_DAYS_LATER);
      expect(await lines(other.id)).toMatchObject(ITEMS);
      // The undo still stands on its own purchase.
      const before = await booked();
      await importOrder(home, none);
      expect(await booked()).toEqual(before);
      expect(await lines(first.id)).toHaveLength(1);
    });

    it.each([
      ["with a number, then without one", ORDER, null],
      ["without a number, then with one", null, ORDER],
    ])("fills one purchase again: %s", async (_what, undone, again) => {
      const home = await household();
      const target = await bankPurchase(home);
      const { receiptRef } = await fill(home, target, "a", undone);
      await undo(target.id, receiptRef);
      await fill(home, target, "b", again);
      expect(await lines(target.id)).toMatchObject(ITEMS);
      const live = await q()
        .select({ subject: decisionCurrentState.subject })
        .from(decisionCurrentState)
        .where(
          and(
            eq(decisionCurrentState.subjectType, "itemizationUndo"),
            eq(decisionCurrentState.kind, "set"),
          ),
        );
      expect(live).toEqual([]);
    });

    it.each([
      ["with a number", SECOND],
      ["without one", null],
    ])(
      "keeps the undo when a member imports another order, %s",
      async (_what, orderId) => {
        const home = await household();
        const first = await bankPurchase(home);
        const { receiptRef } = await fill(home, first, "a", null);
        await undo(first.id, receiptRef);
        const mail = await retainedMailFixture(ctx.db, {
          ledgerPartyId: home.party.id,
          vendorId: home.vendor.id,
          messageId: "synthetic-other",
          checksum: "b".repeat(64),
          sender: "orders@mail.store.example",
          receivedAt: new Date(`${TWO_DAYS_LATER}T20:00:00Z`),
        });
        const { committed } = await memberImport(ctx.db, ctx.actor, {
          key: "another-order",
          defaultTrade: "other",
          orders: [
            {
              stableOrderId: "another-order",
              vendorId: parseShortcodeFor("vendor", home.vendor.shortcode),
              source: mailSource(mail),
              distinctFromPurchases: [
                parseShortcodeFor("purchase", first.shortcode),
              ],
              extraction: {
                status: "ready",
                candidate: {
                  orderId,
                  orderedAt: `${TWO_DAYS_LATER}T12:00:00Z`,
                  merchant: home.vendor.name,
                  currency: "USD",
                  printedGrandTotal: 20,
                  lines: [
                    { title: "Cedar lamp", amount: 20, lineKind: "principal" },
                  ],
                  payments: [],
                },
              },
            },
          ],
        });
        const added = committed.items[0]!.purchaseId;
        expect(added).toBeTruthy();
        expect(added).not.toBe(first.shortcode);
        const before = await booked();
        await importOrder(home, none);
        expect(await booked()).toEqual(before);
        expect(await lines(first.id)).toHaveLength(1);
      },
    );

    it("leaves the number open when only the second reader finds one", async () => {
      const { target, result } = await send({}, none, {}, { orderId: null });
      applied(result);
      expect(await lines(target.id)).toMatchObject(ITEMS);
      const [row] = await q()
        .select({ orderId: purchase.orderId })
        .from(purchase)
        .where(eq(purchase.id, target.id));
      expect(row).toEqual(none);
    });

    it.each<[string, string, string, Partial<Claim>, Reading, string | null]>([
      ["claim_mismatch", "Pi gives one of its own", text, {}, none, null],
      [
        "unclear_evidence",
        "only the claim finds the printed number",
        pageText(),
        {},
        none,
        null,
      ],
      ["wrong_target", "the purchase has one", text, none, none, ORDER],
    ])(
      "answers %s when %s",
      async (reason, _what, printed, order, reading, orderId) => {
        const { target, result, before } = await send(
          { text: printed },
          order,
          reading,
          { orderId },
        );
        expect(outcome(result)[0]).toBe(reason);
        expect(await stateOf(target.id)).toEqual(before);
      },
    );

    it("books from a mail that nothing links", async () => {
      const { target, result } = await send(
        { ...UNLINKED, stored: { ...UNLINKED.stored, orderKeys: [] }, text },
        none,
        none,
        {
          orderId: null,
        },
      );
      applied(result);
      expect(await lines(target.id)).toMatchObject(ITEMS);
    });
  });

  it.each<[string, string, Reading, Reading, ItemPairs]>([
    [
      "two adapters at each other's price",
      "VGA to HDMI adapter $12.00\nHDMI to VGA adapter $8.00",
      priced(["VGA to HDMI adapter", 8], ["HDMI to VGA adapter", 12]),
      priced(["VGA to HDMI adapter", 12], ["HDMI to VGA adapter", 8]),
      [
        { a: 1, b: 1 },
        { a: 2, b: 2 },
      ],
    ],
    ...[
      ["Resistor 1 MΩ", "Resistor 1 mΩ"] as const,
      ["Cable 100 Mb/s", "Cable 100 MB/s"] as const,
    ].map(
      ([one, two]) =>
        [
          `${one} at the price of ${two}`,
          `${one} $12.00\n${two} $8.00`,
          priced([one, 8], [two, 12]),
          priced([one, 12], [two, 8]),
          [
            { a: 1, b: 1 },
            { a: 2, b: 2 },
          ],
        ] satisfies [string, string, Reading, Reading, ItemPairs],
    ),
    [
      "two adapters worded otherwise at each other's price",
      "VGA to HDMI adapter $12.00\nHDMI to VGA adapter $8.00",
      priced(["VGA to HDMI adapter", 8], ["HDMI to VGA adapter", 12]),
      priced(["Adapter, VGA to HDMI", 12], ["Adapter, HDMI to VGA", 8]),
      [
        { a: 1, b: 1 },
        { a: 2, b: 2 },
      ],
    ],
  ])("does not book %s", async (_what, printed, order, reading, pairs) => {
    const text = `Order # ${ORDER}\nOrder placed February 3, 2026\n${printed}\nGrand total $20.00`;
    const { target, result, before } = await send(
      { text },
      order as Partial<Claim>,
      reading,
      { pairs },
    );
    expect(outcome(result)).toEqual(["unclear_evidence", "lines"]);
    expect(await stateOf(target.id)).toEqual(before);
  });

  it("books names that differ only in case as they are printed", async () => {
    const order = priced(["Resistor 1 MΩ", 12], ["Resistor 1 mΩ", 8]);
    const text = `Order # ${ORDER}\nOrder placed February 3, 2026\nResistor 1 MΩ $12.00\nResistor 1 mΩ $8.00\nGrand total $20.00`;
    const { target, result, askedPairs } = await send({ text }, order, {
      lines: order.lines.toReversed(),
    });
    applied(result);
    expect(askedPairs).toEqual([]);
    const booked = await lines(target.id);
    expect(new Map(booked.map(({ name, cost }) => [name, cost]))).toEqual(
      new Map([
        ["Resistor 1 MΩ", 1200n],
        ["Resistor 1 mΩ", 800n],
      ]),
    );
  });

  it("books nothing while no model can be asked about the names", async () => {
    const home = await household();
    const target = await bankPurchase(home, { orderId: ORDER });
    const mail = await receive(home, target);
    const { itemize } = await repairRun(home, target, { reading: renamed });
    const pair = () => Promise.reject(new Error("no model"));
    const read = async () => readingOf({ answers: YES, ...renamed });
    expect(outcome(await itemize(mail.cite, {}, { read, pair }))[0]).toBe(
      "unavailable",
    );
  });

  it.each<[string, Reading]>([
    ["say the same", {}],
    ["differ in a price", { lines: [{ ...mug, amount: 11 }, tray] }],
    ["differ in their number", { lines: [mug] }],
    ["leave a doubt", { ...renamed, answers: { ...YES, stands: "unsure" } }],
  ])(
    "asks no model about names when the readings %s",
    async (_what, reading) => {
      expect((await send({}, {}, reading)).askedPairs).toEqual([]);
    },
  );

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
    ["applied", "a card nobody knows, such as a phone's", null, "9898"],
    ["account_conflict", "a card of another account", null, "7777"],
  ])(
    "answers %s for a purchase without a number whose mail prints %s",
    async (answer, _what, valid, ending) => {
      const { result } = await send(
        { text: pageText().replace("4242", ending) },
        {},
        {},
        {
          orderId: null,
          prepare: async ({ card, party }) => {
            await insert(ctx.db, "financialAccount", {
              name: "Other synthetic card",
              identity: { kind: "cash" },
              ledgerPartyId: party.id,
              cardNumbers: [{ ...cardNumber, last4: "7777" }],
            });
            if (valid)
              await q()
                .update(financialAccount)
                .set({
                  cardNumbers: [
                    { ...cardNumber, last4: "4242", ...valid },
                    { ...cardNumber, last4: "5353" },
                  ],
                })
                .where(eq(financialAccount.id, card.id));
          },
        },
      );
      expect(outcome(result)[0]).toBe(answer);
    },
  );

  it.each([
    ["applied", "one decimal", ["12.0", "8.0", "20.0"]],
    ["claim_mismatch", "another amount", ["12.0", "8.0", "21.0"]],
  ])(
    "answers %s for a mail that prints money with %s",
    async (answer, _what, [first, second, total]) => {
      const text = `Order ${ORDER}\nPine mug Quantity: 2 Total: ${first}\nOak tray Total: ${second}\nOrder total: ${total}`;
      expect(outcome((await send({ text })).result)[0]).toBe(answer);
    },
  );

  describe("when its items are only in an attached PDF", () => {
    const BODY = "Synthetic store\nThank you. Your invoice is attached.";
    const invoice = async (
      shape: MailShape,
      readPdf: () => Promise<{ markdown: string } | null>,
      mimeType = "application/pdf",
    ) => {
      const home = await household();
      const target = await bankPurchase(home);
      const mail = await receive(home, target, shape);
      await q()
        .insert(orderMailAttachment)
        .values({
          orderMailId: mail.id,
          providerAttachmentId: "synthetic-invoice",
          filename: "invoice.pdf",
          mimeType,
          checksum: "c".repeat(64),
          pendingObjectKey: "order-mail-attachment/synthetic-invoice",
        });
      const { itemize, reads } = await repairRun(home, target);
      return { result: await itemize(mail.cite, {}, { readPdf }), reads };
    };
    const printed = async () => ({ markdown: pageText() });

    it("gives both the checks and the second reader its text", async () => {
      const { result, reads } = await invoice({ text: BODY }, printed);
      expect(outcome(result)).toEqual(["applied"]);
      expect(reads).toEqual([
        expect.objectContaining({
          compactText: expect.stringMatching(/Your invoice[^]*Pine mug/u),
        }),
      ]);
    });

    it("keeps an over-budget non-ASCII mail unusable with a matching attached invoice", async () => {
      const { result, reads } = await invoice(
        { text: `${BODY}\n${"説明 ".repeat(20_000)}` },
        printed,
      );
      expect(outcome(result)[0]).toBe("source_unusable");
      expect(reads).toEqual([]);
    });

    it("knows a name whose cell runs into the next", async () => {
      const { result } = await invoice({ text: BODY }, async () => ({
        markdown: `Order # ${ORDER} February 3, 2026\nDescription PricePine mugQty 2\n$12.00Oak trayQty 1\n$8.00Total $20.00`,
      }));
      expect(outcome(result)).toEqual(["applied"]);
    });

    it("reads a PDF that its sender gave no type", async () => {
      const { result } = await invoice(
        { text: BODY },
        printed,
        "application/octet-stream",
      );
      expect(outcome(result)).toEqual(["applied"]);
    });

    it.each([
      ["gives", "a PDF", "Invoice for February", true],
      [
        "leaves out",
        "a PDF too long to read whole",
        "terms ".repeat(2e5),
        false,
      ],
    ])(
      "%s the second reader %s beside a mail that prints the order itself",
      async (_answer, _what, markdown, isGiven) => {
        const { result, reads } = await invoice({}, async () => ({ markdown }));
        expect(outcome(result)).toEqual(["applied"]);
        expect(reads[0]!.compactText.includes("Attached PDF")).toBe(isGiven);
      },
    );

    it.each<[string, () => Promise<null>, string?]>([
      ["has no text", async () => null],
      [
        "cannot be loaded",
        async () => {
          throw new Error("Synthetic storage failure");
        },
      ],
    ])("books nothing when the attachment %s", async (_, readPdf, type) => {
      const { result } = await invoice({ text: BODY }, readPdf, type);
      expect(outcome(result)[0]).toBe("claim_mismatch");
    });

    it("does not send a non-PDF attachment to the PDF reader", async () => {
      const readPdf = vi.fn(async () => null);
      const { result } = await invoice({ text: BODY }, readPdf, "image/png");
      expect(outcome(result)[0]).toBe("claim_mismatch");
      expect(readPdf).not.toHaveBeenCalled();
    });

    it("reads the PDF of a mail that nothing links", async () => {
      const { result } = await invoice({ ...UNLINKED, text: BODY }, printed);
      expect(outcome(result)).toEqual(["applied"]);
    });
  });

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

  it("re-books the exact observation returned by intake after booking A, undoing, booking B, undoing, and re-requesting A", async () => {
    const home = await household();
    const target = await bankPurchase(home, { orderId: ORDER });
    const text = [
      `Order # ${ORDER}`,
      "Order placed February 3, 2026",
      "Pine mug $12.00",
      "Oak tray $8.00",
      "Cedar mug $12.00",
      "Birch tray $8.00",
      "Order total: $20.00",
    ].join("\n");
    const mail = await receive(home, target, { text });
    const orderA: Claim = {
      ...claim,
      lines: [
        { ...claim.lines[0]!, title: "Pine mug", quantity: 1, amount: 12 },
        { ...claim.lines[1]!, title: "Oak tray", quantity: 1, amount: 8 },
      ],
    };
    const orderB: Claim = {
      ...claim,
      lines: [
        { ...claim.lines[0]!, title: "Cedar mug", quantity: 1, amount: 12 },
        { ...claim.lines[1]!, title: "Birch tray", quantity: 1, amount: 8 },
      ],
    };

    const runA1 = await repairRun(home, target, {
      reading: claimAsExtraction(orderA),
    });
    const receiptA1 = applied(
      await runA1.itemize({ ...mail.cite, order: orderA, requestKey: "a1" }),
    );
    expect(await lines(target.id)).toMatchObject([
      { name: "Oak tray", cost: 800n },
      { name: "Pine mug", cost: 1200n },
    ]);
    await undo(target.id, receiptA1.receiptRef);

    const runB = await repairRun(home, target, {
      reading: claimAsExtraction(orderB),
    });
    const receiptB = applied(
      await runB.itemize({ ...mail.cite, order: orderB, requestKey: "b1" }),
    );
    expect(await lines(target.id)).toMatchObject([
      { name: "Birch tray", cost: 800n },
      { name: "Cedar mug", cost: 1200n },
    ]);
    await undo(target.id, receiptB.receiptRef);

    const runA2 = await repairRun(home, target, {
      reading: claimAsExtraction(orderA),
    });
    applied(
      await runA2.itemize({ ...mail.cite, order: orderA, requestKey: "a2" }),
    );
    expect(await lines(target.id)).toMatchObject([
      { name: "Oak tray", cost: 800n },
      { name: "Pine mug", cost: 1200n },
    ]);
  });
});
