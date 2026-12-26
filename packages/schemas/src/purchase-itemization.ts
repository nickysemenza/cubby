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
  "For a weighed or measured item (produce, deli, meat), such as '2 / 1.50 lb ($4.00/lb) / $6.00', set quantity to the printed weight/measure (1.5), unit to its printed unit (lb, kg, oz — never 'each') and unitPrice to the printed price per unit (4); amount is the final printed charge for that line (6). Leave out a count of pieces printed beside the weight (the 2). An estimated weight or charge is never the quantity or amount. A weight adjusted from an estimate is final and needs no warning.";

/** Said to both readers of a receipt mail, which need not date its order. */
export const MAIL_DATE_RULE =
  "Only for a mail, an order date that is not printed is never a warning: Cubby takes the day the member received it.";

/** Said to both readers of an order, so a title says what was bought. */
export const SUBSCRIPTION_TITLE_RULE =
  "When a subscription, app or membership prints its name and its plan or term on separate lines above one price, the title is the first printed line of the name, then the plan: 'Acorn - Day Planner', 'Acorn', 'Plus (Yearly)' is 'Acorn - Day Planner Plus (Yearly)'. Never give only the plan or term. Every other title is the item's own name line: never add a color, size, seller or heading line to it.";

const itemizedOrderClaim = z.strictObject({
  orderId: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .describe(
      "The printed order number. In a mail without one, the number that names this trip or receipt.",
    ),
  orderedAt: z.iso
    .date()
    .describe(
      "The printed order date as YYYY-MM-DD. When the page prints no year, the latest such day before the page was read. When a mail prints no order date, the day it was received.",
    ),
  currency: z
    .string()
    .trim()
    .length(3)
    .describe("ISO 4217 code of the printed currency."),
  total: dollars.describe(
    "The printed grand total. When a mail prints none, what its one card payment or this purchase's one final charge paid.",
  ),
  subtotal: dollars.nullable().default(null),
  lines: z
    .array(
      z.strictObject({
        title: printedText.min(3).describe("The item title as printed."),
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
});
export type ItemizedOrderClaim = z.output<typeof itemizedOrderClaim>;

export const itemizePurchaseRequest = z
  .strictObject({
    requestKey: repairRequestKey,
    purchaseShortcode,
    pageRef: browserPageRef
      .optional()
      .describe("The completed page this Run read that prints the order."),
    emailShortcode: emailShortcode
      .optional()
      .describe(
        "Instead of pageRef: a receipt mail listed for this purchase that prints every item of the order with its price.",
      ),
    order: itemizedOrderClaim,
  })
  .refine(
    ({ pageRef, emailShortcode }) => !pageRef !== !emailShortcode,
    "Give either pageRef or emailShortcode.",
  );
export type ItemizePurchaseRequest = z.output<typeof itemizePurchaseRequest>;

/** Why nothing was written. Every refusal leaves the Purchase as it was. */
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
