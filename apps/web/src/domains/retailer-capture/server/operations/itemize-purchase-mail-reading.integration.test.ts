import { moneyToMinor } from "@cubby/schemas/values/money";
import { and, eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { householdLocalDate } from "~/lib/household-date";
import {
  expense,
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
  purchase,
} from "~/server/db/schema";

import { claimAsExtraction } from "../policy/ai-receipt-extraction";
import {
  type BankStatus,
  claim,
  type Claim,
  DAY,
  itemizePurchaseFixture,
  ORDER,
  pageText,
  type Reading,
  receiptMailFixture,
} from "./itemize-purchase.fixtures";

// Every member, store, order, item and amount here is synthetic.
describe("itemizing a repair Run's purchase from a stored page", () => {
  const ctx = withTestDb();
  const {
    q,
    household,
    bankPurchase,
    repairRun,
    stateOf,
    lines,
    ITEMS,
    undo,
    applied,
  } = itemizePurchaseFixture(ctx);

  describe("from its receipt mail", () => {
    const { receive } = receiptMailFixture(ctx);

    const line = (title: string, amount: number | null, rest = {}) => ({
      ...claim.lines[0]!,
      title,
      quantity: null,
      amount,
      ...rest,
    });
    const charge = (
      kind: Claim["charges"][number]["kind"],
      label: string,
      amount: number,
    ) => ({ kind, label, amount });
    const visa = (amount: number, rest = {}) => ({
      ...claim.payments[0]!,
      amount,
      ...rest,
    });
    const plan: Claim = {
      ...claim,
      total: 11,
      subtotal: 11,
      lines: [line("Pine plan, monthly", 11)],
      payments: [visa(11)],
    };
    /** A plain receipt: these lines under its item, and these at its end. */
    const receipt = (money = "$11.00\nSubtotal\n$11.00", ...end: string[]) =>
      [
        `Order number ${ORDER}`,
        "February 3, 2026",
        "Pine plan, monthly",
        money,
        "Visa ending in 4242",
        "$11.00",
        "Renews February 15",
        ...end,
      ].join("\n");
    /** A subscription's receipt, its lines in the order a real one has them. */
    const subscription = {
      text: `Receipt
February 3, 2026
Order ID:
${ORDER}
Document:
123456789012
Synthetic store
Pine plan
Monthly Subscription (Monthly)
Renews February 23, 2026
$11.00
Billing and Payment
Sample Member
1 Example Street
Sampletown, CA 90000
Subtotal
$11.00
Apple Card
$11.00
Manage your subscription in your account settings.`,
      order: {
        lines: [line("Pine plan Monthly Subscription (Monthly)", 11)],
        payments: [visa(11, { label: "Apple Card", cardLastFour: null })],
      },
    };
    /** How the real reader answers such a receipt, though it prints no total. */
    const MADE_UP: Reading = {
      total: 11,
      warnings: [],
      confidence: "high",
      tender: "single_payment",
    };
    const deducted = (label: string) => ({
      text: receipt(`$16.00\nSubtotal\n$16.00\n${label}\n-$5.00`),
      order: {
        subtotal: 16,
        lines: [line("Pine plan, monthly", 16)],
        charges: [charge("discount", label, -5)],
      },
    });
    it.each<
      [
        string,
        string,
        {
          text?: string;
          /** What both readings say. */
          order?: Partial<Claim>;
          /** What only the second one says. */
          reading?: Reading;
          amount?: number;
          status?: BankStatus;
          /** How long ago the payment was. */
          days?: number;
        },
      ]
    >([
      ["applied", "nothing else", {}],
      ...[
        "grand total missing",
        "grand total is missing or illegible",
        "No grand total printed",
      ].map((warning): [string, string, { text: string; reading: Reading }] => [
        "applied",
        `a document number and an address, read as "${warning}"`,
        { ...subscription, reading: { warnings: [warning] } },
      ]),
      ["applied", "a total the reader made up", { reading: MADE_UP }],
      [
        "readings_disagree",
        "a made-up total beside another amount",
        {
          text: receipt(undefined, "Amount charged $25.00"),
          reading: MADE_UP,
        },
      ],
      [
        "applied",
        "the amount paid for a total",
        { text: receipt(undefined, "Amount paid $11.00"), reading: MADE_UP },
      ],
      [
        "needs_member",
        "a made-up total and a pending charge",
        { reading: MADE_UP, status: "pending" },
      ],
      [
        "applied",
        "the same price for the renewal",
        { text: receipt().replace("15", "15 for $11.00") },
      ],
      [
        "applied",
        "a tax and a free delivery",
        {
          text: receipt("$9.00\nSubtotal: $9.00\nDelivery $0.00\nTax USD 2.00"),
          order: {
            subtotal: 9,
            lines: [line("Pine plan, monthly", 9)],
            charges: [
              charge("shipping", "Delivery", 0),
              charge("tax", "Tax", 2),
            ],
          },
        },
      ],
      [
        "applied",
        "the price of one",
        {
          text: receipt("2 x $5.50\n$11.00\nSubtotal\n$11.00"),
          order: {
            lines: [
              line("Pine plan, monthly", 11, { quantity: 2, unitPrice: 5.5 }),
            ],
          },
        },
      ],
      [
        "readings_disagree",
        "no subtotal",
        { text: receipt("$11.00"), order: { subtotal: null } },
      ],
      [
        "readings_disagree",
        "a subtotal not printed",
        { text: receipt("$11.00") },
      ],
      [
        "readings_disagree",
        "a subtotal the reader left out",
        { reading: { subtotal: null } },
      ],
      [
        "readings_disagree",
        "a tax its price includes",
        {
          text: receipt("$11.00\nSubtotal\n$9.00\nTax\n$2.00"),
          order: { subtotal: null },
        },
      ],
      [
        "readings_disagree",
        "the price of one that only fits as a line's",
        {
          text: receipt("2 x $6.00\nOak tray\n$5.00\nSubtotal\n$11.00"),
          order: {
            lines: [
              line("Pine plan, monthly", null, { quantity: 2, unitPrice: 6 }),
              line("Oak tray", 5),
            ],
          },
        },
      ],
      ["readings_disagree", "an account balance", deducted("Account balance")],
      ["readings_disagree", "a prior payment", deducted("Prior payment")],
      [
        "readings_disagree",
        "a deduction among the items",
        {
          text: receipt("$16.00\nMember price\n-$5.00\nSubtotal\n$11.00"),
          order: {
            lines: [line("Pine plan, monthly", 16), line("Member price", -5)],
          },
        },
      ],
      [
        "readings_disagree",
        "a second card",
        { text: receipt(undefined, "Mastercard ending in 9999", "$11.00") },
      ],
      [
        "readings_disagree",
        "two payments",
        {
          text: receipt(undefined, "Visa ending in 4242", "$5.00", "$6.00"),
          order: { payments: [visa(5), visa(6)] },
        },
      ],
      [
        "readings_disagree",
        "a payment that is no card",
        { order: { payments: [visa(11, { tender: "gift_card" })] } },
      ],
      [
        "readings_disagree",
        "a payment without its amount",
        { reading: { payments: [{ ...visa(11), amount: null }] } },
      ],
      ...[
        "Amount charged $25.00",
        "Due today $0.00",
        "Grand Total\nUSD\n25.00",
        "Grand total 25",
        "Due on delivery",
        "Account balance -5",
        "Receipt for a cedar bowl $7.00",
        "Subtotal $11.00",
        "Item subtotal",
      ].map((end): [string, string, { text: string }] => [
        "readings_disagree",
        end,
        { text: receipt(undefined, end) },
      ]),
      ["total_differs", "another recorded payment", { amount: 25 }],
      ...(["pending", "expected", "void"] as const).map(
        (status): [string, string, { status: BankStatus }] => [
          "needs_member",
          `a charge that is ${status}`,
          { status },
        ],
      ),
      [
        "needs_member",
        "a fresh charge without a status",
        { status: "observed", days: 1 },
      ],
      ["applied", "an old one", { status: "observed", days: 15 }],
      [
        "order_unclear",
        "another doubt",
        { reading: { warnings: ["Grand total missing", "Order pending"] } },
      ],
      [
        "order_unclear",
        "a doubt about what the total covers",
        { reading: { warnings: ["An item is missing from the total"] } },
      ],
    ])(
      "answers %s for a receipt without a total, with %s",
      async (
        answer,
        _what,
        { text = receipt(), order, reading, amount = 11, status, days = 1 },
      ) => {
        const home = await household();
        const target = await bankPurchase(home, { amount, status });
        const mail = await receive(home, target, { text });
        const claimed = { ...plan, ...order };
        const { itemize } = await repairRun(home, target, {
          reading: {
            ...claimAsExtraction(claimed),
            // As the reader gives them, before Cubby fills or drops any.
            lines: claimed.lines.map((own, at) => ({
              ...claimAsExtraction(claimed).lines[at]!,
              amount: own.amount,
              unitPrice: own.unitPrice,
            })),
            charges: claimed.charges,
            total: null,
            confidence: "low",
            warnings: ["Grand total is missing"],
            tender: "not_printed",
            ...reading,
          },
        });
        vi.useFakeTimers({ toFake: ["Date"] });
        try {
          vi.setSystemTime(Date.parse(DAY) + days * 86_400_000);
          const result = await itemize({ ...mail.cite, order: claimed });
          expect("reason" in result ? result.reason : result.status).toBe(
            answer,
          );
        } finally {
          vi.useRealTimers();
        }
      },
    );

    const NAME = "Pine Plan: Meal Tracker";
    const LAST = "Monthly Subscription (Monthly)";
    const FULL = `${NAME} Subscription ${LAST}`;
    // The reader's own dash, and without the name's middle line.
    const JOINED = `${NAME} \u2014 ${LAST}`;
    const NAMED = `${NAME}\nSubscription\n${LAST}\nRenews March 3`;
    const PRINTED = `${NAMED}\n$11.00`;
    // The name again on its own line, which a joined title leaves out.
    const APP = "Birch Notes - Sketch & Plan";
    const PLAN = "Premium Subscription (Annual)";
    const YEARLY = `${APP} ${PLAN}`;
    const SHORT = `Birch Notes ${PLAN}`;
    const REPEATED = `${APP}\nBirch Notes\n${PLAN}\n$11.00`;
    const CLOUD = "Birch+ with 2 TB storage (Monthly)";
    const MONTHLY =
      "Pine\nMonthly Plan\n$11.00\nSubtotal\n$11.00\nOrder total $11.00\nVisa ending in 4242\n$11.00";
    const ALSO = "You may also like\nBirch\nMonthly Plan\n$11.00";
    // A name beside its price, and its plan or term on the line under it.
    const RENEWAL = "Birch (Automatic Renewal)";
    const TERM = `${RENEWAL} $11.00\n${RENEWAL} (Monthly)\nRenews March 3`;
    const LISTS = "Birch: Notes & Lists";
    const NOTES = "Birch - Notes Monthly Plan (Monthly)";
    const RENEWS = "\nRenews March 3";
    const BESIDE = `Birch - Notes $11.00\nMonthly Plan (Monthly)${RENEWS}`;
    const CLOUDS = `Birch\n${CLOUD}\nRenews March 3\n$11.00`;
    it.each<[string, string, string[], string[], string, string?]>([
      ["applied", "a name's first line", [NAME], [JOINED], PRINTED],
      ["applied", "all lines to its first", [FULL], [NAME], PRINTED],
      ["applied", "all lines to two of them", [FULL], [JOINED], PRINTED],
      ["applied", "the first line to all", [NAME], [FULL], PRINTED],
      // Each way to title it, against each way the reader can.
      ...[YEARLY, SHORT, APP, "Birch Notes", PLAN].flatMap((own) =>
        [YEARLY, SHORT, APP, "Birch Notes", PLAN].map(
          (read): [string, string, string[], string[], string] => [
            own === PLAN
              ? "not_printed"
              : read === PLAN && !own.includes(PLAN)
                ? "readings_disagree"
                : "applied",
            `"${own}" where the reader gives "${read}"`,
            [own],
            [read],
            REPEATED,
          ],
        ),
      ),
      ...[
        ["another item with its first word", "Birch Tray"],
        ["a seller", "Synthetic store"],
        ["part of its second word", "Birch No"],
      ].flatMap(([what, second]) =>
        [`${second} ${PLAN}`, second!].map(
          (read): [string, string, string[], string[], string] => [
            "readings_disagree",
            `a name above ${what}, read as "${read}"`,
            [YEARLY],
            [read],
            REPEATED.replace("\nBirch Notes\n", `\n${second}\n`),
          ],
        ),
      ),
      [
        "readings_disagree",
        `a name repeated below the price, read as "${SHORT}"`,
        [YEARLY],
        [SHORT],
        `${APP}\n${PLAN}\n$11.00\nBirch Notes`,
      ],
      // The reader left out the app's name on the line above.
      ["applied", "the app's line too", [`Birch ${CLOUD}`], [CLOUD], CLOUDS],
      ...(
        [
          ["the term's line", `${RENEWAL} (Monthly)`, TERM],
          ["words of both lines", `${RENEWAL} Birch (Monthly)`, TERM],
          [
            "the plan's line too",
            `${LISTS} Yearly subscription (Yearly)`,
            `${LISTS} $11.00\nYearly subscription (Yearly)\nRenews March 3`,
          ],
        ] as const
      ).map(
        ([what, read, printed]): [
          string,
          string,
          string[],
          string[],
          string,
        ] => [
          "applied",
          `the line beside the price, where the reader gives ${what}`,
          [read.startsWith(LISTS) ? LISTS : RENEWAL],
          [read],
          printed,
        ],
      ),
      ...(
        [
          [
            "readings_disagree",
            "a word inside the name",
            "Birch Deluxe (Automatic Renewal)",
            "",
          ],
          [
            "readings_disagree",
            "a word before the name",
            `New ${RENEWAL} (Monthly)`,
            "",
          ],
          [
            "readings_disagree",
            "another name",
            `${RENEWAL} (Monthly)`.replace("Birch", "Cedar"),
            "",
          ],
          ["applied", "a size printed nowhere", `${RENEWAL} Large`, ""],
          ["applied", "words two lines below", `${RENEWAL} Renews March 3`, ""],
          [
            "applied",
            "the term, beside a recommendation with its own price",
            `${RENEWAL} (Monthly)`,
            `\nYou may also like\n${RENEWAL} $9.00`,
          ],
        ] as const
      ).map(
        ([answer, what, read, more]): [
          string,
          string,
          string[],
          string[],
          string,
        ] => [
          answer,
          `the line beside the price, where the reader gives ${what}`,
          [RENEWAL],
          [read],
          `${TERM}${more}`,
        ],
      ),
      [
        "applied",
        "the line beside the price, after a recommendation of it",
        [RENEWAL],
        [`${RENEWAL} (Monthly)`],
        `You may also like\n${RENEWAL} $9.00\n${TERM}`,
      ],
      [
        "applied",
        "the line beside the price, read with the item under it",
        ["Pine mug"],
        ["Pine mug Oak tray"],
        "Pine mug $11.00\nOak tray $5.00",
      ],
      [
        "not_printed",
        "part of the line beside the price",
        ["Birch"],
        [`${RENEWAL} (Monthly)`],
        TERM,
      ],
      [
        "applied",
        "the line beside the price, with a second item",
        [RENEWAL, "Oak tray"],
        [`${RENEWAL} (Monthly)`, "Oak tray"],
        `${TERM.replace("11", "6")}\nOak tray\n$5.00`,
      ],
      // The price stands between the two lines of the title.
      ...(
        [
          ["applied", "", BESIDE],
          ["applied", ", with nothing under it", BESIDE.replace(RENEWS, "")],
          [
            "not_printed",
            " that has a price",
            `${BESIDE.replace(RENEWS, "")} $9.00`,
          ],
          [
            "not_printed",
            " with a price under it",
            BESIDE.replace(RENEWS, "\n$9.00"),
          ],
          ["not_printed", " that goes on", BESIDE.replace(RENEWS, " Family")],
          ["not_printed", ", beside a longer name", `Pine ${BESIDE}`],
          [
            "not_printed",
            ", with a line between",
            BESIDE.replace("\n", "\nFamily\n"),
          ],
          ["not_printed", ", beside another price", BESIDE.replace("11", "9")],
          [
            "not_printed",
            ", beside two prices",
            BESIDE.replace("$", "$15.00 $"),
          ],
        ] as const
      ).map(
        ([answer, what, printed]): [
          string,
          string,
          string[],
          string[],
          string,
        ] => [
          answer,
          `the line beside the price and the next one${what}`,
          [NOTES],
          [NOTES],
          printed,
        ],
      ),
      ...(
        [
          [
            "part of the line beside the price and the next one",
            NOTES.replace("Birch - ", ""),
          ],
          [
            "the line beside the price and part of the next one",
            NOTES.replace(" (Monthly)", ""),
          ],
          [
            "the line beside the price and the next two",
            `${NOTES} Renews March 3`,
          ],
          [
            "the line beside the price and the second one below",
            "Birch - Notes Renews March 3",
          ],
          [
            "the line under the price before the one beside it",
            "Monthly Plan (Monthly) Birch - Notes",
          ],
        ] as const
      ).map(([what, title]): [string, string, string[], string[], string] => [
        "not_printed",
        what,
        [title],
        [title],
        BESIDE,
      ]),
      [
        "not_printed",
        "the line beside the price and the next one, with a second item",
        [NOTES, "Oak tray"],
        [NOTES, "Oak tray"],
        `${BESIDE.replace("11", "6")}\nOak tray\n$5.00`,
      ],
      [
        "not_printed",
        "the line beside the price and the next one with its price",
        [`${NOTES} 9.00`],
        [`${NOTES} 9.00`],
        BESIDE.replace(RENEWS, " 9.00"),
      ],
      ...["Birch - Notes", "Birch - Notes Yearly Plan (Yearly)"].map(
        (read): [string, string, string[], string[], string] => [
          read === "Birch - Notes" ? "applied" : "readings_disagree",
          `the line beside the price and the next one, where the reader gives "${read}"`,
          [NOTES],
          [read],
          BESIDE,
        ],
      ),
      [
        "applied",
        "the item's own app, beside a recommendation",
        ["Pine Monthly Plan"],
        ["Monthly Plan"],
        `${MONTHLY}\n${ALSO}`,
      ],
      [
        "applied",
        "the app's line, with nothing recommended",
        ["Pine Monthly Plan"],
        ["Monthly Plan"],
        MONTHLY,
      ],
      [
        "applied",
        "the app's line above two that the reader gives",
        [`Birch ${CLOUD} Family`],
        [`${CLOUD} Family`],
        CLOUDS.replace("\nRenews", "\nFamily\nRenews"),
      ],
      ...(
        [
          ["a line below the price", "Birch mug", `${CLOUDS}\nBirch mug`],
          ["a line that the claim leaves out", "Family", `Family\n${CLOUDS}`],
        ] as const
      ).map(
        ([what, read, printed]): [
          string,
          string,
          string[],
          string[],
          string,
        ] => [
          "readings_disagree",
          `the app's line too, where the reader gives ${what}`,
          [`Birch ${CLOUD}`],
          [read],
          printed,
        ],
      ),
      [
        "applied",
        "the app's line too, beside another item",
        [`Birch ${CLOUD}`, "Oak tray"],
        [CLOUD, "Oak tray"],
        `${CLOUDS.replace("11", "6")}\nOak tray\n$5.00`,
      ],
      [
        "not_printed",
        "a name and what follows its price",
        [`${APP} Oak tray`],
        [`${APP} Oak tray`],
        `${REPEATED}\nOak tray`,
      ],
      [
        "not_printed",
        "a plan before its name",
        [`Premium Subscription (Annual) ${APP}`],
        [`Premium Subscription (Annual) ${APP}`],
        REPEATED,
      ],
      [
        "not_printed",
        "a name and its plan beside another item",
        [YEARLY, "Oak tray"],
        [YEARLY, "Oak tray"],
        `${REPEATED.replace("11", "6")}\nOak tray\n$5.00`,
      ],
      [
        "not_printed",
        "a name and its plan without the weight under them",
        [YEARLY],
        [YEARLY],
        `${REPEATED}\n2 lb @ $5.50/lb`,
      ],
      ["readings_disagree", "a name's last line", [LAST], [JOINED], PRINTED],
      [
        "not_printed",
        "a plan and its renewal without the name above",
        [`${PLAN} Renews March 3`],
        [`${PLAN} Renews March 3`],
        REPEATED.replace("\n$", "\nRenews March 3\n$"),
      ],
      // A line above that nothing repeats can be a heading or the store.
      ...[
        "Items ordered",
        "Acorn store\nAcorn store",
        "Acorn store\nAcorn",
      ].map((above, at): [string, string, string[], string[], string] => [
        at < 2 ? "applied" : "not_printed",
        `an item's own name under "${above}"`,
        ["Oak tray"],
        ["Oak tray"],
        `${above}\nOak tray\n$11.00`,
      ]),
      [
        "applied",
        "an item under the store its subject starts with",
        ["Oak tray"],
        ["Oak tray"],
        "Acorn\nOak tray\n$11.00",
        "Acorn store",
      ],
      // The printed line goes on after the claimed title.
      ...["Pine Plan", "Pine Plan: Meal"].flatMap((cut) =>
        [cut, NAME, JOINED].map(
          (read): [string, string, string[], string[], string] => [
            "not_printed",
            `"${cut}" of a line where the reader gives "${read}"`,
            [cut],
            [read],
            PRINTED,
          ],
        ),
      ),
      ["applied", "a line the reader cut", [NAME], ["Pine Plan"], PRINTED],
      [
        "not_printed",
        "a name with part of its plan",
        ["Birch Notes Premium"],
        ["Birch Notes Premium"],
        REPEATED,
      ],
      [
        "not_printed",
        "part of one of two items",
        ["Pine", "Oak tray"],
        ["Pine", "Oak tray"],
        "Pine mug\n$6.00\nOak tray\n$5.00",
      ],
      ...["x1 $11.00", "Qty: 1 $11.00", "- $11.00", "$11.00 Ships soon"].map(
        (rest): [string, string, string[], string[], string] => [
          "applied",
          `a title before "${rest}"`,
          ["Pine mug"],
          ["Pine mug"],
          `Pine mug ${rest}`,
        ],
      ),
      [
        "readings_disagree",
        "a line the reader cut off",
        [FULL],
        [`${NAME} Monthly Sub`],
        PRINTED,
      ],
      [
        "applied",
        "a word less than the reader made up",
        [NAME],
        [`${NAME} Premium`],
        PRINTED,
      ],
      [
        "applied",
        "the first line of one of two items",
        [NAME, "Oak tray"],
        [JOINED, "Oak tray"],
        `${NAMED}\n$6.00\nOak tray\n$5.00`,
      ],
      [
        "applied",
        "a recommendation after the price",
        [NAME],
        [`${NAME} Oak tray`],
        `${NAME}\n$11.00\nOak tray`,
      ],
    ])(
      "answers %s for a receipt whose claim gives %s",
      async (answer, _what, claimed, given, printed, subject) => {
        const home = await household();
        const target = await bankPurchase(home, { amount: 11 });
        const amounts = claimed.length > 1 ? [6, 5] : [11];
        const titled = (titles: string[]) =>
          titles.map((title, at) => line(title, amounts[at]!));
        const order = { ...plan, subtotal: null, lines: titled(claimed) };
        const item = "Pine plan, monthly\n";
        const rest = receipt("", "Order total $11.00");
        const mail = await receive(home, target, {
          subject,
          // Right under a subject that matters, else in the item's place.
          text: subject
            ? `${printed}\n${rest.replace(item, "")}`
            : rest.replace(item, printed),
        });
        const { itemize } = await repairRun(home, target, {
          reading: {
            ...claimAsExtraction(order),
            lines: claimAsExtraction({ ...order, lines: titled(given) }).lines,
          },
        });
        const result = await itemize({ ...mail.cite, order });
        expect("reason" in result ? result.reason : result.status).toBe(answer);
        const booked = await q()
          .select({ name: expense.name })
          .from(expense)
          .where(
            and(
              eq(expense.purchaseId, target.id),
              eq(expense.lineBasis, "item_line"),
            ),
          );
        expect(booked.map(({ name }) => name)).toEqual(
          answer === "applied" ? claimed : [],
        );
      },
    );

    it("books a shop builder's whole mail, which prints no day", async () => {
      const items = [6.45, 7.2, 5.1, 8.35, 4.9, 6.75, 3.6, 9.15, 5.8, 7.3].map(
        (amount, index) => ({
          title: `Pine spice ${"ABCDEFGHIJ"[index]}`,
          quantity: 1,
          unit: null,
          unitPrice: null,
          amount,
        }),
      );
      const text = [
        `Order #${ORDER}`,
        "Thank you for your order!",
        "We're getting your order ready to be shipped.",
        "Order summary\r\n-------------",
        ...items.flatMap(({ title, amount }) => [
          `${title} × 1`,
          "100g (3.5oz)",
          `$${amount.toFixed(2)}`,
        ]),
        "Subtotal\r\n\r\n$64.60\r\n\r\nShipping\r\n\r\n$5.99",
        "3.00 USD\r\n\r\n(-$3.00)",
        "Taxes\r\n\r\n$0.00\r\n\r\nTotal\r\n\r\n$70.59 USD",
        "You saved $3.00",
        "Customer information\r\n--------------------",
        "Shipping address\r\n----------------",
        "Sample Member\r\n1 Example Street\r\nSampletown CA 90000",
        "Payment\r\n-------",
        "Visa\r\nending with 4242",
        "Shipping method\r\n---------------",
        "Standard Shipping — Duties & Taxes included",
        "If you have any questions, reply to this email.",
      ].join("\r\n\r\n");
      const order: Claim = {
        ...claim,
        total: 70.59,
        subtotal: 64.6,
        lines: items,
        charges: [
          { kind: "shipping", label: "Shipping", amount: 5.99 },
          { kind: "discount", label: "3.00 USD", amount: -3 },
        ],
        payments: [
          {
            tender: "card",
            label: "Visa ending with 4242",
            amount: null,
            cardLastFour: "4242",
          },
        ],
        tender: "not_printed",
      };
      const home = await household();
      const target = await bankPurchase(home, { amount: 70.59 });
      const mail = await receive(home, target, { text });
      const before = await stateOf(target.id);
      const book = async (reading: Reading) => {
        const { itemize, reads } = await repairRun(home, target, { reading });
        const result = await itemize({ ...mail.cite, order });
        expect(reads).toMatchObject([{ mail: true }]);
        return result;
      };
      const reading: Reading = {
        ...claimAsExtraction(order),
        orderedAt: null,
        payments: order.payments,
        tender: "not_printed",
      };

      expect(
        await book({ ...reading, warnings: ["A doubt"], confidence: "low" }),
      ).toMatchObject({ reason: "order_unclear" });
      expect(await book({ ...reading, total: null })).toMatchObject({
        reason: "readings_disagree",
        field: "total",
      });
      const receipt = applied(await book(reading));
      const booked = await lines(target.id);
      expect(booked.map(({ name, cost }) => [name, cost])).toEqual([
        ...items.map(({ title, amount }) => [title, moneyToMinor(amount)]),
        ["Shipping", 599n],
      ]);
      await undo(target.id, receipt.receiptRef);
      expect(await stateOf(target.id)).toEqual(before);
    });

    describe("for a sole item without a price", () => {
      const tax = { kind: "tax" as const, label: "Road tax", amount: 0.5 };
      const RIDE =
        "Thanks for riding with Synthetic Cars!\nFebruary 3, 2026 at 9:09 PM\nDistance 1.3 miles\nRoad tax $0.50\nCREDIT_CARD ••••\nTotal\n$11.00";
      const SHOP = `Order date: February 3, 2026\nPine mug\nPCS: 2 PCS X1\nTotal: US$11.00`;
      const TWO = SHOP.replace("Pine mug", "Pine mug\nOak tray");
      const none = { payments: [], tender: "not_printed" as const };
      it.each<[string, string, string, Partial<Claim>, Reading, bigint[]]>([
        ["applied", "an item with its shipping", SHOP, {}, {}, [1100n]],
        [
          "applied",
          "a ride with a tax",
          RIDE,
          { lines: [line("Synthetic Cars", null)], charges: [tax] },
          {},
          [1050n, 50n],
        ],
        [
          "readings_disagree",
          "a price that only one reading gives",
          SHOP,
          {},
          { lines: [{ ...claimAsExtraction(claim).lines[0]!, amount: 9 }] },
          [],
        ],
        [
          "readings_disagree",
          "a tax that only one reading gives",
          RIDE,
          { lines: [line("Synthetic Cars", null)], charges: [tax] },
          { charges: [] },
          [],
        ],
        [
          "order_unclear",
          "a mail that counts more items",
          SHOP.replace("Total", "and 2 more items\nTotal"),
          {},
          {},
          [],
        ],
        [
          "order_unclear",
          "a priced item that both readings drop",
          SHOP.replace("PCS: 2 PCS X1", "$5.00\nOak tray\n$6.00"),
          {},
          {},
          [],
        ],
        [
          "readings_disagree",
          "two items without prices",
          TWO,
          { lines: [line("Pine mug", null), line("Oak tray", null)] },
          {},
          [],
        ],
      ])(
        "answers %s for %s",
        async (answer, _what, text, claimed, read, costs) => {
          const home = await household();
          const target = await bankPurchase(home, { amount: 11 });
          const mail = await receive(home, target, {
            text: `Order number ${ORDER}\n${text}`,
          });
          const order: Claim = {
            ...plan,
            subtotal: null,
            lines: [line("Pine mug", null)],
            ...none,
            ...claimed,
          };
          const reading = {
            ...claimAsExtraction(order),
            // As the reader gives them, before Cubby fills the price.
            lines: claimAsExtraction(order).lines.map((own) => ({
              ...own,
              amount: null,
            })),
            ...read,
          };
          const { itemize } = await repairRun(home, target, { reading });
          const before = await stateOf(target.id);
          const result = await itemize({ ...mail.cite, order });
          expect("reason" in result ? result.reason : result.status).toBe(
            answer,
          );
          const isBooked = "receiptRef" in result;
          const booked = isBooked ? await lines(target.id) : [];
          expect(new Set(booked.map(({ cost }) => cost))).toEqual(
            new Set(costs),
          );
          if (isBooked) await undo(target.id, result.receiptRef);
          expect(await stateOf(target.id)).toEqual(before);
        },
      );

      const markup = JSON.stringify({
        "@type": "Order",
        orderNumber: ORDER,
        orderedItem: ["Pine mug", "Oak tray"].map((name) => ({ name })),
      });
      it.each([
        ["applied", "nothing else", {}],
        [
          "order_unclear",
          "a folded item",
          { collapsedItems: ["Oak tray $6.00"] },
        ],
        ["order_unclear", "two items in its markup", { jsonLdSummary: markup }],
      ])(
        "answers %s for an order page with %s",
        async (answer, _what, page) => {
          const home = await household();
          const target = await bankPurchase(home, { amount: 11 });
          const order: Claim = {
            ...plan,
            subtotal: null,
            lines: [line("Pine mug", null)],
          };
          const { itemize } = await repairRun(home, target, {
            page: {
              text: `Order # ${ORDER}\nOrder placed February 3, 2026\nPine mug\nGrand total $11.00\nVisa ending in 4242 $11.00`,
              ...page,
            },
            reading: {
              ...claimAsExtraction(order),
              lines: [{ ...claimAsExtraction(order).lines[0]!, amount: null }],
            },
          });
          const result = await itemize({ order });
          expect("reason" in result ? result.reason : result.status).toBe(
            answer,
          );
        },
      );
    });

    describe("when the readers' own words on the payment are in doubt", () => {
      type Bank = {
        status?: BankStatus;
        /** The whole charge, where only part of it paid this purchase. */
        charge?: number;
        cards?: string[];
        paid?: number;
        /** What a second charge paid of it. */
        second?: number;
        kind?: "fee";
        postedDate?: string;
      };
      const idle = { tenderNotes: ["Bought with Shop", "You saved $3.00"] };
      const unlabelled = { tender: "not_printed" as const };
      const unpriced = { payments: [{ ...claim.payments[0]!, amount: null }] };
      const wordless = {
        payments: [
          { ...claim.payments[0]!, label: "Visa", cardLastFour: null },
        ],
      };
      const none = { payments: [] };
      const unread = { ...none, ...unlabelled };
      const giftCard = {
        payments: [
          {
            tender: "gift_card" as const,
            label: "Gift card",
            amount: 5,
            cardLastFour: null,
          },
        ],
      };
      it.each<[string, string, Partial<Claim>, Reading, Bank?, string?]>([
        ["applied", "no payment in the claim", none, {}],
        ["applied", "no payment in the reading", {}, unread],
        ["applied", "no payment in either", none, unread],
        [
          "total_differs",
          "no payment and a charge below the total",
          none,
          unread,
          { paid: 15 },
        ],
        ...[none, {}].flatMap(
          (given): [string, string, Partial<Claim>, Reading, Bank][] =>
            (
              [
                ["a pending charge", { status: "pending" }],
                ["part of a larger charge", { charge: 30 }],
                ["two charges", { paid: 12, second: 8 }],
                ["a fee", { kind: "fee" }],
                [
                  "a charge that only just posted",
                  { status: "observed", postedDate: householdLocalDate() },
                ],
              ] as const
            ).map(([what, bank]) => [
              "needs_member",
              `${"payments" in given ? "no payment" : "one payment"} and ${what}`,
              given,
              unread,
              bank,
            ]),
        ),
        [
          "total_differs",
          "one payment and a charge below the total",
          {},
          unread,
          { paid: 15 },
        ],
        ["order_unclear", "a gift card only the reader gives", none, giftCard],
        ["not_printed", "a gift card only the claim gives", giftCard, unread],
        [
          "readings_disagree",
          "two payments only the reader gives",
          none,
          { payments: [...claim.payments, ...giftCard.payments] },
        ],
        [
          "order_unclear",
          "no payment but a gift card note",
          none,
          { ...unread, tenderNotes: ["Gift card applied"] },
        ],
        [
          "order_unclear",
          "no payment but a split label",
          none,
          { ...none, tender: "split_or_stored_value" },
        ],
        ["applied", "idle notes in the claim", idle, {}],
        ["applied", "idle notes in the reading", {}, idle],
        ["applied", "a listed card called not printed", {}, unlabelled],
        [
          "applied",
          "both, without its amount",
          idle,
          { ...unlabelled, ...unpriced },
        ],
        [
          "applied",
          "an old charge the bank never posted",
          idle,
          {},
          { status: "observed" },
        ],
        [
          "order_unclear",
          "a gift card note",
          { tenderNotes: ["Gift card applied"] },
          {},
        ],
        [
          "order_unclear",
          "a part payment note",
          {},
          { tenderNotes: ["Paid partly by card"] },
        ],
        [
          "order_unclear",
          "a split note",
          { tenderNotes: ["Split between two cards"] },
          {},
        ],
        [
          "order_unclear",
          "a cash balance note",
          { tenderNotes: ["Rest from Shop Cash"] },
          {},
        ],
        [
          "order_unclear",
          "a split label",
          {},
          { tender: "split_or_stored_value" },
        ],
        ["order_unclear", "a pending charge", idle, {}, { status: "pending" }],
        [
          "order_unclear",
          "a charge for more than this",
          idle,
          {},
          { charge: 30 },
        ],
        [
          "order_unclear",
          "two printed cards",
          idle,
          {},
          { cards: ["4242", "1111"] },
          `${pageText()}\nVisa ending in 1111`,
        ],
        [
          "order_unclear",
          "a card Cubby does not know",
          idle,
          {},
          { cards: [] },
        ],
        [
          "order_unclear",
          "no printed digits",
          { ...idle, ...wordless },
          wordless,
          {},
          pageText().replace(" ending in 4242", ""),
        ],
        [
          "order_unclear",
          "a printed gift card",
          idle,
          {},
          {},
          `${pageText()}\nGift card applied`,
        ],
        ["total_differs", "a charge below the total", idle, {}, { paid: 15 }],
      ])(
        "answers %s for %s",
        async (
          answer,
          _what,
          claimed,
          reading,
          bank = {},
          text = pageText(),
        ) => {
          const home = await household();
          const target = await bankPurchase(home, {
            orderId: ORDER,
            status: bank.status,
            amount: bank.paid,
          });
          const { charge, kind, postedDate } = bank;
          if (charge ?? kind ?? postedDate)
            await q()
              .update(financialTransaction)
              .set({
                amount: charge ? moneyToMinor(charge) : undefined,
                kind,
                postedDate,
              });
          if (bank.second) {
            const more = await seedBankTransaction(ctx.db, {
              accountId: home.card.id,
              kind: "purchase",
              status: "posted",
              amount: moneyToMinor(bank.second),
              transactionDate: DAY,
              postedDate: DAY,
              merchant: home.vendor.name,
            });
            await q()
              .insert(financialTransactionAllocation)
              .values({
                transactionId: more.id,
                purchaseId: target.id,
                amountMinor: moneyToMinor(bank.second),
              });
            await q()
              .update(expense)
              .set({ cost: 2000n })
              .where(eq(expense.purchaseId, target.id));
            await q()
              .update(purchase)
              .set({ statedTotal: null })
              .where(eq(purchase.id, target.id));
          }
          if (bank.cards)
            await q()
              .update(financialAccount)
              .set({
                cardNumbers: bank.cards.map((last4) => ({
                  last4,
                  kind: "primary",
                  validFrom: null,
                  validTo: null,
                  note: null,
                })),
              });
          const mail = await receive(home, target, { text });
          const before = await stateOf(target.id);
          const { itemize } = await repairRun(home, target, { reading });
          const result = await itemize({
            ...mail.cite,
            order: { ...claim, ...claimed },
          });
          expect("reason" in result ? result.reason : result.status).toBe(
            answer,
          );
          expect(await lines(target.id)).toMatchObject(
            answer === "applied" ? ITEMS : [{}],
          );
          if ("receiptRef" in result) await undo(target.id, result.receiptRef);
          expect(await stateOf(target.id)).toEqual(before);
        },
      );
    });

    it("dates an order without a printed day by the day its mail came", async () => {
      const home = await household();
      const target = await bankPurchase(home);
      const mail = await receive(home, target, {
        text: pageText().replace("Order placed February 3, 2026\n", ""),
        receivedAt: new Date("2026-02-04T00:30:00Z"),
      });
      const { itemize } = await repairRun(home, target, {
        reading: { orderedAt: null },
      });
      const order = { ...claim, orderedAt: "2026-02-04" };
      expect(await itemize({ ...mail.cite, order })).toMatchObject({
        reason: "not_printed",
        field: "orderedAt",
        detail: expect.stringContaining(DAY),
      });
      applied(await itemize({ ...mail.cite, requestKey: "second" }));
    });

    it.each([
      [
        "needs_member",
        "came long after the payment",
        "2026-02-14",
        "Thank you",
      ],
      ["not_printed", "prints a short order date", DAY, "Order placed 1/20/26"],
      ["not_printed", "prints a short date", DAY, "Date\n2026-1-20"],
      ["applied", "prints when to expect it", DAY, "Expected by February 9"],
      ["applied", "prints a short date to expect", DAY, "Arrives 2/9/26"],
      ["not_printed", "prints another order day", DAY, "Order date: 2/1"],
      ["not_printed", "prints it without dashes", DAY, "Order date 20260201"],
      ["not_printed", "prints a day long past", DAY, "Order placed 1/2"],
      ["not_printed", "prints the day first", DAY, "Order date: 31/1"],
      ["applied", "prints its own day as 2/3", DAY, "Order date\n2/3"],
      ["applied", "prints a number like a date", DAY, "Item 20260201"],
      ["applied", "prints a fraction", DAY, "You ordered 1/2 cup"],
      ["applied", "prints a short day to expect", DAY, "Expected by 2/9"],
      ["applied", "prints a later event", DAY, "Sun • Oct 11 2026 • 7:30 PM"],
      ["applied", "prints a later event as 2026-10-11", DAY, "Show 2026-10-11"],
      ["not_printed", "prints an earlier event", DAY, "Sun • Jan 11 2026"],
      ["not_printed", "prints an event without a year", DAY, "Sun • Oct 11"],
      ["not_printed", "prints an event day first", DAY, "Show 5/1/2026"],
      ["not_printed", "is of a later order", DAY, "Order date: Oct 11, 2026"],
      [
        "not_printed",
        "prints a later event and its own day",
        DAY,
        "Sun • Oct 11 2026\nFebruary 2, 2026",
      ],
    ])(
      "answers %s for an undated mail that %s",
      async (answer, _what, day, line) => {
        const home = await household();
        const target = await bankPurchase(home);
        const mail = await receive(home, target, {
          text: pageText().replace("Order placed February 3, 2026", line),
          receivedAt: new Date(`${day}T20:00:00Z`),
        });
        const { itemize } = await repairRun(home, target, {
          reading: { orderedAt: null },
        });
        const result = await itemize({
          ...mail.cite,
          order: { ...claim, orderedAt: day },
        });
        expect("reason" in result ? result.reason : result.status).toBe(answer);
      },
    );

    it.each([
      ["applied", "Order date: 2/1", "2026-02-01"],
      ["applied", "Placed on 20260201", "2026-02-01"],
      ["not_printed", "Order date: 2/1", "2025-02-01"],
      ["not_printed", "Order date: 1/2", "2026-01-02"],
      ["not_printed", "Order placed 20260102", "2026-01-02"],
      ["not_printed", "Order date: 1/2", "2026-02-01"],
      ["not_printed", "Order date: 2/1\nPlaced on 2/2", "2026-02-01"],
      ["not_printed", "Order date: 2/1\nOrdered on 2/2/26", "2026-02-01"],
      ["not_printed", "Item 20260201", "2026-02-01"],
    ])(
      "answers %s for a mail that prints %j when the claim says %s",
      async (answer, line, orderedAt) => {
        const home = await household();
        const target = await bankPurchase(home);
        const mail = await receive(home, target, {
          text: pageText().replace("Order placed February 3, 2026", line),
        });
        const { itemize } = await repairRun(home, target, {
          reading: { orderedAt: null },
        });
        const result = await itemize({
          ...mail.cite,
          order: { ...claim, orderedAt },
        });
        expect("reason" in result ? result.reason : result.status).toBe(answer);
      },
    );

    it.each([
      ["Receipt\nFebruary 2, 2026\nNext Billing Date: March 3, 2026", true],
      ["Receipt\nFebruary 2, 2026\nOrder date: February 1, 2026", false],
      ["Receipt\nFebruary 2, 2026\nOrdered on 2/1/26", false],
    ])(
      "names the day a mail prints, unless it labels the order's: %j",
      async (printed, isNamed) => {
        const home = await household();
        const target = await bankPurchase(home);
        const mail = await receive(home, target, {
          text: pageText().replace("Order placed February 3, 2026", printed),
        });
        const { itemize } = await repairRun(home, target, {
          reading: { orderedAt: "2026-02-02" },
        });
        const refused = await itemize({ ...mail.cite, order: claim });
        expect(refused).toMatchObject({
          reason: "not_printed",
          field: "orderedAt",
        });
        const detail = "detail" in refused ? refused.detail : "";
        expect(detail.match(/\d{4}-\d\d-\d\d/gu)).toEqual(
          isNamed ? ["2026-02-02"] : null,
        );
        if (!isNamed) return;
        const order = { ...claim, orderedAt: "2026-02-02" };
        applied(await itemize({ ...mail.cite, order, requestKey: "second" }));
      },
    );

    it("does not name a day from long before the mail came", async () => {
      const home = await household();
      const target = await bankPurchase(home);
      const mail = await receive(home, target, {
        text: pageText().replace("Order placed February 3", "Since January 2"),
      });
      const { itemize } = await repairRun(home, target, {
        reading: { orderedAt: null },
      });
      expect(await itemize({ ...mail.cite, order: claim })).toMatchObject({
        reason: "not_printed",
        detail: "The stored page does not print this order date.",
      });
    });

    it("books a name with its option on one line, and undoes it exactly", async () => {
      const home = await household();
      const target = await bankPurchase(home, { orderId: ORDER });
      const mail = await receive(home, target, {
        text: pageText().replace(
          "Pine mug\nQty: 2",
          "Qty: 2\nPine mug  GLAZED   No handle",
        ),
      });
      const order: Claim = {
        ...claim,
        lines: claim.lines.map((line, at) =>
          at ? line : { ...line, title: "Pine mug GLAZED No handle" },
        ),
      };
      const { itemize } = await repairRun(home, target);
      const before = await stateOf(target.id);
      expect(await itemize(mail.cite)).toMatchObject({
        reason: "not_printed",
        field: "lines",
      });
      const { receiptRef } = applied(await itemize({ ...mail.cite, order }));
      expect(await lines(target.id)).toMatchObject([
        ITEMS[0],
        { ...ITEMS[1], name: "Pine mug GLAZED No handle" },
      ]);
      await undo(target.id, receiptRef);
      expect(await stateOf(target.id)).toEqual(before);
    });
  });
});
