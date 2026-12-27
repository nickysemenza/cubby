import { z } from "zod";

import {
  browserPageRef,
  itemizationRef,
  repairRequestKey,
} from "./browser-repair";
import {
  emailShortcode,
  expenseShortcode,
  purchaseShortcode,
  runShortcode,
} from "./identifier-fields";

/**
 * One order as an agent read it from a page or mail Cubby already stored. The
 * names follow the clip extraction (`browserExtractedOrderSchema`). Every
 * value is a claim: the server accepts it only when the stored page prints it
 * and a second reading of that page, made without the claim, says the same.
 */
const printedText = z.string().trim().min(1).max(500);
const dollars = z.number().finite().min(-1_000_000).max(1_000_000);

/** Said to both readers of an order, so they give one quantity. */
export const WEIGHED_ITEM_RULE =
  "For a weighed or measured item (produce, deli, meat), such as '2 / 1.50 lb ($4.00/lb) / $6.00', set quantity to the printed weight/measure (1.5), unit to its printed unit (lb, kg, oz — never 'each') and unitPrice to the printed price per unit (4); amount is the final printed charge for that line (6). Leave out a count of pieces printed beside the weight (the 2). An estimated weight or charge is never the quantity or amount. A weight adjusted from an estimate is final and needs no warning. Only a weight, a volume or a length is a unit: for a month, a night or a room it is null.";

/** Said to both readers of a receipt mail, which need not date its order. A day
 * they give must fit the charge, and the day of the mail need not. */
export const MAIL_DATE_RULE =
  "Only for a mail: when it prints no day for the order, give null as its date, never the day the mail came. That is not a warning.";

/** Said to both readers of a receipt mail: a clumsy name is still a name. */
export const CUT_NAME_RULE =
  "Only for a mail: give an item's name that the mail itself cuts off as printed. That is not a warning and does not lower confidence. A template code in a name, such as '@@plan@@', is a warning and does.";

/** Said to both readers of an order, so a title says what was bought. */
export const SUBSCRIPTION_TITLE_RULE =
  "When a subscription, app or membership prints its name and its plan or term on separate lines above one price, the title is the first printed line of the name, then the plan: 'Acorn - Day Planner', 'Acorn', 'Plus (Yearly)' is 'Acorn - Day Planner Plus (Yearly)'. Never give only the plan or term. Every other title is the item's own name line: never add a color, size, seller or heading line to it.";

/** Said to both readers of an order page of an item's `color` and `size`. */
export const ITEM_OPTION_RULE =
  "Only for a page, never a mail: the selection printed beside this item, without its label. Keep a size label when the size equals the count. Null when absent. Leave the title unchanged.";

/** Leaves the key out when nothing is printed, so that null, an omission and a
 * claim from before this field all have one digest. */
const itemOption = (max: number) =>
  printedText
    .max(max)
    .nullish()
    .overwrite((value) => value?.replace(/\s+/gu, " "))
    .describe(ITEM_OPTION_RULE);

const receiptAnswer = z.enum(["yes", "no", "unsure"]);
/** Asked of both readers of a page or a mail. Unless both say yes to all three,
 * nothing is booked. */
export const receiptAnswers = z.strictObject({
  isReceipt: receiptAnswer.describe(
    "Does this mail or page show one whole purchase, as a receipt, an order's own page, an order confirmation, a shipping notice or a paid invoice can, also an invoice for one billing period? Say no for an advert or a quote, for only a part of an order, and for several orders in one. A page, not a mail, must also itself give the day you give as the order's, with or without its year, as the day the order was placed or the purchase was made, or as the date of the receipt or paid invoice itself. A date that goes with a status, such as shipped, delivered or charged, is the day of that event: say no when that is the only day, and unsure when the page leaves open what its day is.",
  ),
  stands: receiptAnswer.describe(
    "Does that purchase stand as printed: nothing in it cancelled, returned or refunded, and no part of it paid with a gift card, points, store credit or a balance bought before? A deduction in the mail's sum is judged by its name. 'Gift card -$5.00', points, store credit or a prepaid balance is such a payment: say no. A promotion, a coupon or the credits of the seller's own membership ('Acorn One credits -$1.00') is a price cut and no store credit: say yes, and give it as a discount charge and never as a payment. It need not say how it was paid. 'Total paid today $0.00' beside the full total only means that the charge came later: say yes, and give no warning for it. Nor is it a no when the only total is labelled estimated, but always name that in `warnings` as 'Estimated total', whatever else matches the amount. A store's general terms about returns, a menu entry or a button, such as 'Returns & Orders' or 'Request item refund', and points earned do not count: only what happened to this purchase does.",
  ),
  listsEveryItem: receiptAnswer.describe(
    "Does it list every item bought, each with its name and a price of its own? Say no when it only says how many more there are, or when the one price near an item is the total of the order, the shipment or the payment. The one exception is a mail for a single service, such as a ride, a stay or a plan, that prints its total and no other price: say yes, and give one item with the name it gives the service and that total as its amount, and no charge for a tax inside it. Suggested products are not items bought. Free is a price. An item's own price may equal the total: when it prints both, as in 'Price $9.00' and 'Order total $9.00', the item has its price and the answer is yes.",
  ),
});
export type ReceiptAnswers = z.output<typeof receiptAnswers>;

const itemizedOrderClaim = z.strictObject({
  orderId: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .nullable()
    .describe(
      "The printed order number. In a mail without one, the printed number that names this trip or receipt. Null when a mail prints neither. A payment, transaction or authorization ID is no order number, nor is a code of Cubby's own.",
    ),
  orderedAt: z.iso
    .date()
    .nullable()
    .describe(
      "The printed order date as YYYY-MM-DD. When the page prints no year, the latest such day before the page was read. Null when a mail prints no day for the order, never the day it came.",
    ),
  currency: z
    .string()
    .trim()
    .length(3)
    .describe("ISO 4217 code of the printed currency."),
  total: dollars.describe("The printed grand total."),
  subtotal: dollars.nullable().default(null),
  lines: z
    .array(
      z.strictObject({
        title: printedText.min(3).describe("The item title as printed."),
        color: itemOption(200),
        size: itemOption(100),
        quantity: z
          .number()
          .positive()
          .max(100_000)
          .nullable()
          .describe("The printed count or weight. Null when none is printed."),
        unit: z.string().trim().min(1).max(20).nullable().default(null),
        unitPrice: dollars
          .nullable()
          .default(null)
          .describe(
            "The printed price of one. Stores often print this, not the line total, beside a count above one. The printed item subtotal shows which it is.",
          ),
        amount: dollars
          .nullable()
          .describe(
            "The printed total for the whole line, before any discount printed apart from it. Null when only a count and the price of one are printed: put that price in unitPrice.",
          ),
      }),
    )
    .min(1)
    .max(200),
  charges: z
    .array(
      z.strictObject({
        kind: z
          .enum(["shipping", "tax", "discount", "fee", "tip"])
          .describe("A shipping or delivery fee is `shipping`, never `fee`."),
        label: printedText.describe("The charge label as printed."),
        amount: dollars.describe(
          "Signed. A discount is negative, also when the page prints no minus sign.",
        ),
      }),
    )
    .max(30)
    .default([]),
  payments: z
    .array(
      z.strictObject({
        tender: z.enum([
          "card",
          "bank",
          "wallet",
          "gift_card",
          "store_credit",
          "points",
          "other",
        ]),
        label: printedText.describe("The payment label as printed."),
        amount: dollars
          .nullable()
          .describe("Null when the page names the payment without an amount."),
        cardLastFour: z
          .string()
          .regex(/^\d{4}$/u)
          .nullable()
          .default(null),
      }),
    )
    .max(10),
  refunds: z
    .array(z.strictObject({ label: printedText, amount: dollars }))
    .max(30)
    .default([])
    .describe("Every refund or return the page prints."),
  tenderNotes: z
    .array(printedText)
    .max(10)
    .default([])
    .describe(
      "Only what else the page says paid: a gift card, points, store credit, a split or a refund. Never a savings line, an app or how the order was placed.",
    ),
  tender: z.enum(["single_payment", "split_or_stored_value", "not_printed"]),
  confidence: z.enum(["high", "medium", "low"]),
  warnings: z
    .array(printedText)
    .max(20)
    .default([])
    .describe(
      `Problems printed on this page. Leave out what other emails or records say and report it as a finding: one shipping email can cover several orders. ${MAIL_DATE_RULE}`,
    ),
  answers: receiptAnswers
    .optional()
    .describe(
      "Required. Answer from the cited mail or page alone, and `stands` also from every other page of this order you read. Say unsure when they leave a doubt.",
    ),
});
export type ItemizedOrderClaim = z.output<typeof itemizedOrderClaim>;

export const MAX_CITED_ORDER_MAILS = 12;

export const itemizePurchaseRequest = z
  .strictObject({
    requestKey: repairRequestKey,
    purchaseShortcode: purchaseShortcode
      .optional()
      .describe(
        "This Run's target purchase. Leave it out only when a saved order page names no purchase: Cubby then finds the one it paid for.",
      ),
    pageRef: browserPageRef
      .optional()
      .describe("The completed page this Run read that prints the order."),
    emailShortcode: emailShortcode
      .optional()
      .describe(
        "Instead of pageRef: a receipt mail listed for this purchase that prints the whole order.",
      ),
    emailShortcodes: z
      .array(emailShortcode)
      .min(2)
      .max(MAX_CITED_ORDER_MAILS)
      .optional()
      .describe(
        "Instead of pageRef or emailShortcode: 2–12 receipt or partial-fulfillment emails of this same order whose parcel lists together cover the complete order.",
      ),
    order: itemizedOrderClaim,
  })
  .refine(
    ({ pageRef, emailShortcode, emailShortcodes }) =>
      [pageRef, emailShortcode, emailShortcodes].filter(Boolean).length === 1,
    "Give exactly one of pageRef, emailShortcode, or emailShortcodes.",
  )
  .refine(
    ({ purchaseShortcode: target, emailShortcode, emailShortcodes }) =>
      target !== undefined || (!emailShortcode && !emailShortcodes),
    "Name the purchase a receipt mail belongs to.",
  )
  .refine(
    ({ emailShortcodes }) =>
      !emailShortcodes ||
      new Set(emailShortcodes).size === emailShortcodes.length,
    "Each shortcode in emailShortcodes must be unique.",
  );
export type ItemizePurchaseRequest = z.output<typeof itemizePurchaseRequest>;

/** Why nothing was booked. Every refusal leaves the Purchase as it was. */
const itemizationRefusal = z.enum([
  "stopped",
  "page_unusable",
  "wrong_store",
  "sender_unproven",
  "does_not_add_up",
  "not_printed",
  "already_answered",
  "readings_disagree",
  "reader_unavailable",
  "order_unclear",
  "held",
  "account_conflict",
  "total_differs",
  "several_matches",
  "different_purchase",
  "already_itemized",
  "needs_member",
]);
export type ItemizationRefusal = z.infer<typeof itemizationRefusal>;

/** The part of the order a refusal is about. */
const itemizationField = z.enum([
  "orderId",
  "orderedAt",
  "currency",
  "total",
  "subtotal",
  "lines",
  "charges",
  "payments",
  "answers",
]);
export type ItemizationField = z.infer<typeof itemizationField>;

const itemizationReceipt = z.object({
  status: z.literal("applied"),
  receiptRef: itemizationRef,
  purchaseShortcode,
  expenseShortcodes: z.array(expenseShortcode),
  /** True when this key already wrote and nothing was written again. */
  replayed: z.boolean(),
  /** True when the member has since undone this receipt. */
  undone: z.boolean(),
});
export const itemizePurchaseResult = z.discriminatedUnion("status", [
  itemizationReceipt,
  /** The member asked for the links and photos of an order booked before. */
  z.object({
    status: z.literal("enriched"),
    purchaseShortcode,
    linkedProducts: z.int().nonnegative(),
    enrichedProducts: z.int().nonnegative(),
  }),
  z.object({
    status: z.literal("refused"),
    reason: itemizationRefusal,
    field: itemizationField.optional(),
    detail: z.string(),
  }),
]);
export type ItemizePurchaseResult = z.infer<typeof itemizePurchaseResult>;

export const itemizePurchaseInput = itemizePurchaseRequest.safeExtend({
  runId: runShortcode.optional(),
});
