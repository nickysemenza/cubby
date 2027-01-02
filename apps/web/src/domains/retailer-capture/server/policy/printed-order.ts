import type { BrowserCommandObservation } from "@cubby/schemas/browser-repair";
import type { CaptureRefusal } from "@cubby/schemas/capture-refusal";
import type { ExtractedOrderCandidate } from "@cubby/schemas/purchase-import";
import {
  receiptAnswers,
  type ItemizationField,
  type ItemizedOrderClaim,
  type ReceiptAnswers,
} from "@cubby/schemas/purchase-itemization";
import { readOrderMarkup } from "@cubby/schemas/values/browser-order";
import { cents as toCents } from "@cubby/schemas/values/money";
import { escapeRegExp, groupBy, uniqBy } from "es-toolkit";

import { isMeasureUnit } from "~/domains/product/server/policy/product-identity-variant-guards";
import { normalizeOrderKey } from "~/domains/purchase-money/server/policy/order-identity";
import { recommendationHeadingForTitle } from "~/lib/evidence-text";
import { formatDecimal } from "~/lib/number-format";
import { calendarDay, normalizeExtractedDate } from "~/lib/printed-date";
import type {
  BrowserExtractedOrder,
  ItemPairs,
} from "~/server/ai/policy/prompts/browser-clip";

import {
  claimAsExtraction,
  conservationRefusal,
  includedDiscount,
  jsonLdOrderIds,
  type LineLinks,
  type MarkupOrder,
  orderFromJsonLd,
  pageConflictCues,
  receiptMassUnit,
} from "./ai-receipt-extraction";
import { documentOrder } from "./order-finding";

/**
 * The proof behind an itemization. Text rules only refuse: a page that is not
 * one plain order, or a claim it does not print. What the values mean is
 * settled by a second reader that sees the page and nothing of the claim.
 * Both must give the same order. The claim is booked or nothing is.
 */

/** A refusal the agent can explain. Throwing it rolls the whole write back. */
export class ItemizationRefused extends Error {
  constructor(
    readonly reason: CaptureRefusal,
    readonly detail: string,
    readonly field?: ItemizationField,
  ) {
    super(detail);
  }
}
export function refuse(
  reason: CaptureRefusal,
  detail: string,
  field?: ItemizationField,
): never {
  throw new ItemizationRefused(reason, detail, field);
}
const missing = (field: ItemizationField, what: string) =>
  refuse("claim_mismatch", `The stored page does not print ${what}.`, field);

const plain = (value: string) =>
  value
    .normalize("NFKC")
    .replace(/[\u2018\u2019]/gu, "'")
    .replace(/[\u201C\u201D]/gu, '"')
    .replace(/[\u2010-\u2015\u2212]/gu, "-")
    // Prints nothing. Shop builders' mails have it after a price.
    .replaceAll("\u2060", "")
    .replace(/\s+/gu, " ")
    .trim();
const words = (value: string) => plain(value).toLowerCase();
const tokens = (value: string) =>
  words(value)
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .join(" ");

/** One of `values` on its own, not inside a longer word or number. */
const standing = (...values: string[]) =>
  new RegExp(
    `(?<![\\p{L}\\p{N}]|[\\p{L}\\p{N}][-_/.])(${values.map((value) => escapeRegExp(value).replaceAll(" ", "\\s")).join("|")})(?![-_/.]?[\\p{L}\\p{N}])`,
    "u",
  );
const prints = (text: string, value: string) =>
  value !== "" && standing(value).test(text);

/** Whether no word but a count's follows this title somewhere it is printed. */
const endsLine = (lines: readonly string[], title: string) =>
  new RegExp(
    `${standing(title).source}(?![^\\p{L}\\p{N}\\n]*(?!(?:qty|quantity|x)(?!\\p{L}))\\p{L})`,
    "u",
  ).test(lines.join("\n"));

const MONEY =
  /(?<![\d.,])(?:\$\s?(\d[\d,]*)(?:\.(\d{1,2}))?|(\d[\d,]*)\.(\d{2}))(?![\d%]|[.,]\d)/gu;
const MONTH = "(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?";
const FULL_DATE = new RegExp(
  `\\d{4}-\\d{2}-\\d{2}|(?:${MONTH}\\s\\d{1,2},?\\s|\\d{1,2}\\s${MONTH},?\\s|\\d{1,2}/\\d{1,2}/)(?:\\d{4}|\\d{2})(?!\\d|[.,]\\d)`,
  "gu",
);
const MONTH_DAY = new RegExp(
  `${MONTH}\\s\\d{1,2}(?!\\d)|\\d{1,2}\\s${MONTH}`,
  "gu",
);
export const FOREIGN_CURRENCY =
  /[\u20AC\u00A3\u00A5\u20B9]|\b(?:cad|aud|nzd|sgd|hkd|mxn|eur|gbp|jpy)\b|(?:\bca|\bau|\bnz|\bhk|\bmx|(?<![\p{L}])[cas])\$/u;
const OTHER_ORDER =
  /(?<!purchase )\border\s*(?:(?:number|no\.?|num|id)\b\s*[:#]*|[:#]+)\s*([\p{L}\p{N}][-\p{L}\p{N}_/.]{2,})/gu;
export const CARD_BRANDS = "visa|master ?card|amex|american express|discover";
export const NON_CARD_PAYMENT_PROVIDERS = "paypal|venmo|klarna|affirm|afterpay";
const CARD_NAME_OR_TYPE = `${CARD_BRANDS}|debit|credit|card`;
/** Four digits that the words before them call a card's. */
const NAMED_ENDINGS = [
  /\b(?:ending|ends|last (?:four|4)(?: digits)?)(?: (?:in|with|are|is))?[\s:#([*x\u2022\u00B7.-]*(\d{4})(?!\d)/gu,
  new RegExp(
    String.raw`\b(?:${CARD_NAME_OR_TYPE})(?: card)?(?: (?:number|no\.?))?[\s:#([*x\u2022\u00B7.-]*(?<!\d)(\d{4})(?!\d|[-/.,]\d)`,
    "gu",
  ),
  // A page can glue the name to the words: "Visaending in 4242".
  new RegExp(
    String.raw`\b(?:${CARD_NAME_OR_TYPE})ending in (\d{4})(?![\p{L}\p{N}]|[-/.,]\d)`,
    "gu",
  ),
];
/** Four digits a payment prints: named so, or after a mask alone. */
const CARD_ENDINGS = [
  ...NAMED_ENDINGS,
  /(?:[*\u2022\u00B7]{2,}|(?<![\p{L}\p{N}])x{3,}|\.{3})[\s-]*(\d{4})(?!\d)/gu,
];

export const cardEndingsIn = (text: string, patterns = CARD_ENDINGS) =>
  patterns.flatMap((pattern) =>
    [...text.matchAll(pattern)].map((match) => match[1]!),
  );
/** What a page prints above, or before, the card that paid. */
const PAYMENT_LABEL =
  /^(?:payments?(?: (?:method|summary|details|information))?|paid with|billed to)(?= |$)/u;
/** "Payment:" and then only "- 4242", there or on the next line. A second such
 * line would be another card. `provenCard` needs more than this. */
const UNNAMED_CARD =
  /^(?:payment(?: method)?|paid with|billed to)(?: ?: ?|(?: ?:)?\n)(?:- |[*\u2022\u00B7]+ ?|x{2,} ?)(\d{4})$(?!\n\W*\d{4}$)/gmu;
/** A card's name, a mask, or nothing before the digits but "ending in". */
const CARD_LINE = new RegExp(
  String.raw`^end|\b(?:${CARD_NAME_OR_TYPE})(?:\b|ending in )|[*\u2022\u00B7]{2}|x{3}|\.{3}`,
  "u",
);
const FAILED_PAYMENT = "declined|denied|failed";
/** Words of a line that is about something else than the card that paid. */
const NOT_PAID_WITH = new RegExp(
  `\\b(?:phone|mobile|tel|contact|cards|methods|saved|stored|default|on file|address|account|member(?:ship)?|loyalty|gift|add|${FAILED_PAYMENT}|expired)\\b`,
  "u",
);
/** A page that also lists cards kept for later does not say which one paid. */
const KEPT_CARDS =
  /\b(?:saved|stored|other|your)(?: \w+){0,2} (?:cards|payment methods)\b|\b(?:saved|stored)(?: \w+)? (?:card|payment method)\b/u;
/** What the order cost, whatever else its line says, but no other sum of it. */
const LABELED_TOTAL =
  "(?:(?:order|grand) total|(?:total|amount) (?:paid|charged))";
const TOTAL_LABEL = new RegExp(
  `\\b${LABELED_TOTAL}\\b(?! (?:before|sav|refund))|^total(?:$| usd$| incl)`,
  "u",
);
const ORDER_FOOTER = new RegExp(`^${LABELED_TOTAL}(?: usd)?$`, "u");
const WHOLE_TOTAL_LABEL = new RegExp(
  `^(?:${LABELED_TOTAL}|total)(?: usd)?$`,
  "u",
);

/** Every total a page labels. The amount can stand on the line after it. */
const totalRowsIn = (lines: readonly string[], label = TOTAL_LABEL) =>
  lines.flatMap((line, index) => {
    if (!label.test(tokens(line.replace(MONEY, " ")))) return [];
    const own = printedAmounts(line);
    let next = index + 1;
    while (lines[next] === "") next++;
    const amounts = own.size ? own : printedAmounts(lines[next] ?? "");
    return [...amounts].map((amount) => ({ index, amount }));
  });

const totalsIn = (lines: readonly string[], label?: RegExp) =>
  totalRowsIn(lines, label).map(({ amount }) => amount);

/** A bare Total may price the last item. Keep that amount, never the
 * payment below it. An explicit order total is outside the item. */
function orderFooter(lines: readonly string[]) {
  const row = totalRowsIn(lines.map(words), WHOLE_TOTAL_LABEL)[0];
  if (!row) return undefined;
  const label = words(lines[row.index]!);
  if (ORDER_FOOTER.test(tokens(label.replace(MONEY, " ")))) return row.index;
  let end = row.index;
  while (end < lines.length && !printedAmounts(lines[end]!).size) end++;
  return end + 1;
}

export function legacyItemText(lines: readonly string[]) {
  const payment = lines.findIndex(
    (line) =>
      PAYMENT_LABEL.test(tokens(line)) || cardEndingsIn(words(line)).length > 0,
  );
  const item = payment < 0 ? lines : lines.slice(0, payment);
  return item.slice(0, orderFooter(item)).join("\n");
}

export const printedOrderTotalRows = (lines: readonly string[]) =>
  totalRowsIn(lines.map(words));

export const printedOrderTotals = (
  text: string,
  options?: { wholeLabel?: boolean },
) =>
  totalsIn(
    text.split("\n").map(words),
    options?.wholeLabel ? WHOLE_TOTAL_LABEL : TOTAL_LABEL,
  );

/** Whether a text labels the order's total, but never as this one. */
export function contradictsTotal(text: string, total: number) {
  const printed = printedOrderTotals(text);
  return printed.length > 0 && !printed.includes(toCents(total));
}

/** What a free item would have cost: "was $40.00", "$5.00 value". */
const UNPAID_PRICE =
  /\b(?:was|worth|valued at):? ?\$ ?[\d,.]+|\$ ?[\d,.]+ value\b/gu;

/**
 * What a mail says its order still costs. A total of zero beside a price is
 * what is left after a gift card or points: no charge will come, and it does
 * not say what the order cost. An order without a price above zero is free.
 */
export function printedDue(text: string): "unstated" | "nothing" | "stated" {
  const lines = text
    .split("\n")
    .map((line) =>
      words(line).replace(
        /(?<![$\d.,])(\d[\d,]*(?:\.\d{1,2})?) usd\b/gu,
        (_usd, amount: string) => `$${amount}`,
      ),
    )
    .filter(Boolean);
  const totals = totalsIn(lines);
  if (!totals.length) return "unstated";
  const paid = lines.join("\n").replace(UNPAID_PRICE, " ");
  const priced = [...printedAmounts(paid)].some((one) => one > 0);
  return priced && totals.every((total) => total === 0) ? "nothing" : "stated";
}

/** The order's total and nothing else on its line, in unsigned US dollars. */
const STATED_TOTAL =
  /^(?:your )?(?:(?:order |grand )?total(?: (?:paid|charged))?|amount (?:paid|charged))(?: \((?:usd|\d+ items?)\))? ?:? ?(?:(?:us)?\$ ?[\d,]+(?:\.\d{2})?(?: usd)?|[\d,]+\.\d{2} usd)$/u;
/** Any sum a mail can name for the whole order or its payment. */
const SUM_NAME = /(?<!\bsub[- ]?)\btotals?\b|\b(?:due|owed|balance|sum)\b/u;
/** Names a sum too, unless its line has no figure but a card's: "Paid by Visa". */
const PAID = /\b(?:paid|charged|billed|amounts?|payments?|charges?)\b/u;
const PAID_LABEL = /\b(?:paid|charged|billed) ?:?$/u;
const anyWord = (...words: string[]) =>
  new RegExp(`\\b(?:${words.join("|")})\\b`, "u");
const NAMED_PAYMENT = `${CARD_BRANDS}|${NON_CARD_PAYMENT_PROVIDERS}|end(?:ing|s) in`;
const PAID_WITH = `${NAMED_PAYMENT}|cards?`;
/** What one payment was made with. "Total paid" is a sum of them instead. */
const PAYMENT = anyWord(PAID_WITH);
/** Any word for a payment or for what it was made with. */
const TENDER = anyWord(
  PAID_WITH,
  "pa(?:y|ys|id|ying|yable|yments?)|charge[sd]?|bill(?:s|ed|ing)?|debited|captured|amounts?|tender(?:s|ed)?|debit|credits?|refunds?|wallet|cash|che(?:ck|que)s?",
  "rewards?|points?|vouchers?|redemptions?|snap|ebt",
);
const UNSETTLED_PAYMENT =
  "unpaid|(?:awaiting|pending) payment|payment (?:is )?pending|temporary (?:hold|charge)";
const UNSETTLED_PAYMENT_ROW = anyWord(UNSETTLED_PAYMENT);
const OTHER_PAYMENT_STATUS = anyWord(
  FAILED_PAYMENT,
  "pending|saved|default|on file|expired|void(?:ed)?|reversed|unsuccessful",
);
const PAYMENT_STATUS = anyWord("authorizations?|transactions?|status");
const SPECIFIC_TENDER = anyWord(
  NAMED_PAYMENT,
  "(?:credit|debit|payment) cards?",
  "(?:digital|mobile|apple|google|samsung) wallet",
  "paid (?:by|via|using)|gift ?cards?|(?:store|shop|account|site|merchandise) credits?|(?:gift card|account|reward) balances?|reward points|stored value|cash|che(?:ck|que)|voucher|ebt",
);

/** Classify the printed label before considering any citation. */
export function printedTenderLabel(row: string) {
  const labelText = printedAmountRowLabel(row) ?? row;
  const label = tokens(labelText);
  if (
    PAYMENT_LABEL.test(label) ||
    SPECIFIC_TENDER.test(label) ||
    /^(?:tenders?(?:\s*:|$)|tendered\b|debited\b)/u.test(words(labelText)) ||
    cardEndingsIn(words(row)).length > 0
  )
    return "definite";
  const withoutGenericTender = label.replace(/\b(?:cards?|wallet)\b/gu, " ");
  if (withoutGenericTender === label) return "neither";
  return /^(?:cards?|wallet)$/u.test(label) ||
    TENDER.test(withoutGenericTender) ||
    SUM_NAME.test(label)
    ? "definite"
    : "ambiguous";
}

/** A receipt row describing an unsettled payment or a card kept for later. */
export function printedPaymentConflict(row: string) {
  const label = tokens(row);
  return (
    UNSETTLED_PAYMENT_ROW.test(label) ||
    KEPT_CARDS.test(label) ||
    (OTHER_PAYMENT_STATUS.test(label) && /^\w+$/u.test(label)) ||
    (OTHER_PAYMENT_STATUS.test(label) &&
      (TENDER.test(label) ||
        PAYMENT_STATUS.test(label) ||
        printedTenderLabel(row) !== "neither"))
  );
}

/** Says that no one charge paid the whole order, with or without a sum. */
const PART_PAID = anyWord(
  "gift ?(?:cards?|certificates?|vouchers?)",
  "(?:store|shop|account|site|merchandise) credits?",
  "(?:credits?|points?|rewards?|cash ?back|vouchers?)\\b.*\\b(?:applied|used|redeemed|spent)",
  "(?:applied|used|redeemed|spent)\\b.*\\b(?:credits?|points?|rewards?|cash ?back|vouchers?)",
  "deposits?|down ?payments?|instal?lments?|interest-free|pay (?:in \\d|later)|payment \\d+ of",
  "partial(?:ly)?|remaining|remainder|split|pre[- ]?order(?:s|ed)?|back[- ]?order(?:s|ed)?",
  "refunded|separate(?:ly)?|each shipment|(?:shipment|package) [2-9]",
  "charged (?:when|once|later|upon|after|at)|will be (?:charged|billed)|cash on delivery",
  UNSETTLED_PAYMENT,
  FAILED_PAYMENT,
  "(?:charges?|amounts?|totals?)\\b.*\\bmay (?:vary|change|differ)",
);
/** A sum that replaced another one. */
const REVISED = /\b(?:revis|amend|adjust|correct)(?:ed|ion|ment)s?\b/u;
/** Dollars that {@link MONEY} does not read, once what it reads is gone. */
const UNREAD_DOLLARS = /(?:\$|\busd) ?\d|\d ?usd\b|\bdollars\b/u;
const SIGNED =
  /[-+(] ?(?:us)?\$|\$ ?[-+(]|[-+(] ?\d[\d,]*\.\d{2}|\d ?(?:-$|\)|cr\b)/u;
/** Anything estimated but the day of a delivery. */
const ESTIMATED =
  /\b(?:estimat|approx|provisional|preliminary|pre-?authori)\w*\b(?! (?:delivery|arrival|dispatch|ship(?:ping|ment)?)(?: date| day|:|$))/u;

/**
 * Whether a text states the order's total as exactly this, in US dollars, and
 * says nothing that could mean another one. Unlike {@link contradictsTotal} it
 * lets a write happen without a question, so what it cannot place refuses:
 * each line that names a sum must read as this one, there or on the next line.
 * Nor may it show that one charge paid only a part: by its words, or by another
 * figure at a payment, also a price of the order or zero. Elsewhere a figure
 * that is not the order's own asks, unless one payment prints the whole total.
 */
export function statesTotal(
  text: string,
  total: number,
  order: readonly Pick<
    ExtractedOrderCandidate["lines"][number],
    "amount" | "quantity" | "lineKind"
  >[],
  paidPreorderQuotes?: readonly string[],
) {
  const lines = text.split("\n").map(words).filter(Boolean);
  const preorderTitles = new Set(
    paidPreorderQuotes?.map((quote) => words(quote.split("\n", 1)[0] ?? "")),
  );
  const cents = toCents(total);
  const rest = (line: string) => line.replace(MONEY, " ");
  const isThis = (line: string) =>
    !SIGNED.test(line) &&
    amountsIn(line).length > 0 &&
    amountsIn(line).every((amount) => amount === cents) &&
    !/\d/u.test(rest(line).replace(/\b\d+ items?\b/gu, ""));
  const namesSum = (line: string) =>
    SUM_NAME.test(line) ||
    (PAID.test(line) &&
      (PAID_LABEL.test(line) ||
        /\d/u.test(
          CARD_ENDINGS.reduce((text, card) => text.replace(card, " "), line),
        )));
  // Its own figure, else one that stands bare above it and the first of the two
  // lines below. Under a sentence, a figure with its own words is not its own.
  const bare = (line = "") => !/\p{L}/u.test(line.replace(/\busd\b/u, ""));
  const paidAt = (line: string, at: number) => {
    if (amountsIn(line).length) return amountsIn(line);
    const [above, below] = [
      lines[at - 1],
      lines.slice(at + 1, at + 3).find((next) => amountsIn(next).length),
    ];
    return [
      bare(above) ? above : "",
      bare(below) || line.split(" ").length <= 8 ? below : "",
    ].flatMap((near = "") => amountsIn(near));
  };
  // A masked number is a card as much as its name.
  const masked = (line: string) => cardEndingsIn(line).length > 0;
  // One payment of it all: its own figure, or a bare one up to two lines below.
  // "Total paid" sums payments, and a figure above can be the order's total.
  const paysTotal = (line: string, at: number) => {
    const near = lines.slice(at, at + 3);
    const read = near.slice(
      0,
      near.findIndex((next) => amountsIn(next).length) + 1,
    );
    const [figure = ""] = read.slice(-1);
    return (
      (PAYMENT.test(line) || masked(line)) &&
      !read.some((next) => SUM_NAME.test(next)) &&
      (figure === line || bare(figure)) &&
      amountsIn(figure).includes(cents)
    );
  };
  // The order prints its lines, the price of one, and sums such as a subtotal.
  let sums = [0];
  const own = new Set([cents]);
  for (const kind of Object.values(groupBy(order, (line) => line.lineKind))) {
    let sum = 0;
    for (const { amount, quantity } of kind) {
      const price = toCents(amount ?? 0);
      sum += price;
      own.add(Math.abs(price));
      own.add(Math.abs(Math.round(price / (quantity || 1))));
    }
    sums = sums.flatMap((other) => [other, other + sum]);
  }
  for (const sum of sums) own.add(Math.abs(sum));
  const others = lines
    .flatMap((line) => amountsIn(line))
    .filter((amount) => !own.has(amount));
  return (
    !FOREIGN_CURRENCY.test(lines.join("\n")) &&
    (!others.length || lines.some(paysTotal)) &&
    !lines.some(
      (line, at) =>
        PART_PAID.test(
          preorderTitles.has(line)
            ? line.replace(/^pre[- ]?order:\s*/u, "")
            : line,
        ) ||
        ((TENDER.test(line) || masked(line)) &&
          (/^\d{1,3}$/u.test(lines[at + 1] ?? "") ||
            paidAt(line, at).some((amount) => amount !== cents))) ||
        ESTIMATED.test(line) ||
        REVISED.test(line) ||
        UNREAD_DOLLARS.test(rest(line)),
    ) &&
    lines.every((line) => amountsIn(line).every((amount) => amount <= cents)) &&
    lines.every(
      (line, at) =>
        !namesSum(line) ||
        isThis(amountsIn(line).length ? line : (lines[at + 1] ?? "")),
    ) &&
    lines.some((line, at) =>
      [line, `${line} ${lines[at + 1] ?? ""}`].some(
        (stated) => STATED_TOTAL.test(stated) && amountsIn(stated).length === 1,
      ),
    )
  );
}

/**
 * The card lines a page prints as its payment, each with an amount right under
 * it. The card stands on the label's own line or within two lines of it. One
 * line may come between, such as a name, but no figure and no other label.
 */
function paymentEntry(page: BrowserCommandObservation) {
  const headings = new Set(page.headings.map(words));
  const lines = page.text.split("\n").map(words).filter(Boolean);
  return lines.flatMap((line, at) => {
    const label = tokens(line.replace(MONEY, " "));
    if (!PAYMENT_LABEL.test(label)) return [];
    const near = label.replace(PAYMENT_LABEL, "")
      ? [line]
      : lines.slice(at + 1, at + 3);
    const found = near.findIndex((own) => cardEndingsIn(own).length);
    const [card = "", ...between] = near.slice(0, found + 1).toReversed();
    if (
      !CARD_LINE.test(card) ||
      [card, ...between].some((own) => NOT_PAID_WITH.test(own)) ||
      between.some((own) => /\d|:$/u.test(own) || headings.has(own))
    )
      return [];
    const under = lines[lines.indexOf(card, at) + 1] ?? "";
    return tokens(under.replace(MONEY, "")) ? [card] : [card, under];
  });
}

/** Whether every read of an order page clearly prints this total, and no other. */
export const provesTotal = (
  pages: readonly BrowserCommandObservation[],
  totalMinor: bigint | null,
) =>
  pages.length > 0 &&
  pages.every((page) => {
    const totals = totalsIn(printedLines(page));
    const stated = toCents(documentOrder(page)?.total ?? Number.NaN);
    return (
      totals.length > 0 &&
      [stated, ...totals].every(
        (amount) => totalMinor !== null && amount === Number(totalMinor),
      )
    );
  });

/**
 * The one card every read of an order page proves this total was paid with, or
 * null. Each must print it in the payment itself, no other card anywhere, and
 * no other total. A page that leaves any of this open proves nothing.
 */
export function provenCard(
  pages: readonly BrowserCommandObservation[],
  totalMinor: bigint | null,
): string | null {
  if (!provesTotal(pages, totalMinor)) return null;
  const [card = null, ...others] = new Set(
    pages.map((page) => {
      const lines = printedLines(page);
      const entry = paymentEntry(page).join(" ");
      const [paid, ...more] = new Set(cardEndingsIn(lines.join(" ")));
      return paid &&
        !more.length &&
        !lines.some((line) => KEPT_CARDS.test(tokens(line))) &&
        cardEndingsIn(entry).includes(paid) &&
        [...printedAmounts(entry)].every(
          (amount) => amount === Number(totalMinor),
        )
        ? paid
        : null;
    }),
  );
  return others.length ? null : card;
}
/** Words just before a date that make it the order's day, or another day. */
const ORDER_DAY = /\b(?:order(?:ed)?|placed|purchased|confirmed)\b/u;
const OTHER_DAY =
  /\b(?:charged\b|deliver|ship|dispatch|arriv|return|refund|estimat|expect|due\b|expir|pick(?:ed)?[ -]?up|collect|appointment)/u;

/** What the page's text alone settles, for the checks that follow. */
export type PageFacts = {
  cardEndings: string[];
  /** The page prints the claimed day without its year. */
  yearInferred: boolean;
  lines: string[];
};

export const printedLines = (page: BrowserCommandObservation) =>
  [
    page.title,
    ...page.headings,
    page.text,
    ...page.tables.flatMap((table) => [
      table.caption ?? "",
      ...table.rows.map((row) => row.join(" ")),
    ]),
  ]
    .flatMap((text) => text.split("\n"))
    .map(words)
    .filter(Boolean);

/** Every amount in the text, in cents. */
const amountsIn = (text: string, signed = false, pattern = MONEY) =>
  [...text.matchAll(pattern)].map((match) => {
    const literal = match[0];
    const amount = Number(literal.replace(/USD|[$,\s]/giu, ""));
    const before = text.slice(0, match.index).trimEnd().at(-1);
    const negative =
      before === "-" ||
      before === "−" ||
      (before === "(" &&
        text
          .slice(match.index + literal.length)
          .trimStart()
          .startsWith(")"));
    return (signed && negative ? -1 : 1) * toCents(amount);
  });
export const printedAmounts = (text: string, options?: { signed?: boolean }) =>
  new Set(amountsIn(text, options?.signed));

// Match each price once in the original text so its sign and parentheses
// stay attached even when both a dollar sign and USD are printed.
// Keep bare whole dollars and grouped prices. An ungrouped single decimal
// beside USD can be a size or weight. MONEY handles ordinary cents and $.
const USD_NUMBER = String.raw`(?:\d+(?:,\d{3})+(?:\.\d{1,2})?|\d+)`;
const USD_SUFFIX = String.raw`\s+USD\b(?!\s+\d)`;
const ROW_PRICE = new RegExp(
  String.raw`(?:(?:\bUSD\s+)?${MONEY.source}(?:${USD_SUFFIX})?|(?<![\p{L}\p{N}.,-])${USD_NUMBER}${USD_SUFFIX}|\bUSD\s+${USD_NUMBER}(?![\p{L}\p{N}]|[.,]\d))(?!\s*%)`,
  "giu",
);

// A range identifies neither a single unit price nor a selected size.
const priceRange =
  /(?:\$|\bUSD\b)\s*\d[\d,.]*\s*-\s*(?:USD|\$)?\s*\d|\d\s*-\s*\d[\d,.]*\s+USD\b/iu;

/** Between two bare numbers USD alone does not identify the price. */
export function rowPrices(text: string, signed = false) {
  if (priceRange.test(plain(text))) return null;
  if (/\d\s+USD\s+\d[\d,]*(?![\d,.])/iu.test(text)) return null;
  return amountsIn(text, signed, ROW_PRICE);
}

const AMOUNT_CELL = new RegExp(
  `(?:^|[\\s:|])(?:usd\\s+)?(?:[-−]?\\s*${MONEY.source}|\\(\\s*${MONEY.source}\\s*\\))(?:\\s+usd)?$`,
  "iu",
);

/** The label to the left of a final price cell. Empty means the row is only a price. */
export function printedAmountRowLabel(row: string): string | null {
  const cell = AMOUNT_CELL.exec(row);
  if (!cell) return null;
  const label = row.slice(0, cell.index).replace(/[\s:|]+$/u, "");
  return printedAmounts(label).size === 0 ? label : null;
}

/** How often a page prints a total. Its tables can repeat its text. */
export const timesPrinted = (page: BrowserCommandObservation, total: number) =>
  Math.max(
    ...[
      page.text,
      page.tables.flatMap(({ rows }) => rows.flat()).join("\n"),
    ].map(
      (text) =>
        amountsIn(text).filter((amount) => amount === toCents(total)).length,
    ),
  );

/** What a mail or page about an order taken back, or paid otherwise, is named. */
const UNDONE_TITLE =
  /\b(?:cancel|refund|return)|\bcredit (?:memo|issued)\b|store\s?credit|gift\s?card/iu;
/** Refuse an order that a page's own markup calls cancelled, returned, one of
 * several or paid in parts. What a page's words mean, both readers answer. */
function refuseMarkup({ jsonLdSummary }: BrowserCommandObservation) {
  const jsonLd = readOrderMarkup(jsonLdSummary);
  if (!jsonLd)
    refuse("source_unusable", "The page's order markup was cut short.");
  if (pageConflictCues({ jsonLd }).length)
    refuse(
      "unclear_evidence",
      "The markup of a page of this order says that it does not stand as one paid order.",
    );
  return jsonLd;
}

/** Merchant order identifiers explicitly labeled in the visible text. */
export const printedOrderIds = (text: string) =>
  [...text.matchAll(OTHER_ORDER)].flatMap(([, id]) =>
    /\d/u.test(id!) ? [id!.replace(/[-_/.]+$/u, "")] : [],
  );
function urlNamesOrder(address: string, orderKey: string): boolean {
  try {
    const url = new URL(address);
    return (
      url.pathname.split("/").some((part) => {
        try {
          return normalizeOrderKey(decodeURIComponent(part)) === orderKey;
        } catch {
          return false;
        }
      }) ||
      [...url.searchParams.values()].some(
        (value) => normalizeOrderKey(value) === orderKey,
      )
    );
  } catch {
    return false;
  }
}

/** What a page says of one order. On a list, its rows up to the next order. */
function partAbout(page: BrowserCommandObservation, key: string) {
  if (!key) return null;
  const id = words(key);
  if (page.kind !== "order_list")
    return prints(
      words([...printedLines(page), page.jsonLdSummary ?? ""].join(" ")),
      id,
    ) || urlNamesOrder(page.finalUrl, key)
      ? page
      : null;
  let own = false;
  const visibleIds = (page.visibleOrders ?? []).map((entry) =>
    words(entry.orderId),
  );
  const text = page.text.split("\n").filter((line) => {
    const normalized = words(line);
    if (prints(normalized, id)) own = true;
    else if (
      printedOrderIds(normalized).some((other) => prints(normalized, other)) ||
      visibleIds.some((other) => prints(normalized, other))
    )
      own = false;
    return own;
  });
  const tables = page.tables.flatMap(({ rows, caption }) => {
    const matched = rows.filter((row) => prints(words(row.join(" ")), id));
    return matched.length ? [{ rows: matched, caption }] : [];
  });
  if (!text.length && !tables.length) return null;
  return {
    ...page,
    title: "",
    headings: [],
    text: text.join("\n"),
    tables,
    collapsedItems: [],
    jsonLdSummary: undefined,
  };
}

/** All that a page says. Its headings and folded rows can be missing from its
 * text. */
const wholeText = ({
  text,
  headings,
  collapsedItems = [],
}: BrowserCommandObservation) => {
  const own = new Set(text.split("\n").map(words));
  const rest = [...headings, ...collapsedItems];
  return [text, ...rest.filter((line) => !own.has(words(line)))].join("\n");
};
const forReader = (page: BrowserCommandObservation) => ({
  title: page.title,
  compactText: wholeText(page),
  tables: page.tables,
});
/** What the second reader is shown: the cited page, and what each other page
 * the Run read says of the same order. */
export const pagesForReader = (
  page: BrowserCommandObservation,
  pages: readonly BrowserCommandObservation[],
  orderId: string,
) => {
  const key = normalizeOrderKey(orderId);
  const parts = pages.flatMap((other) => partAbout(other, key) ?? []);
  const [own, ...others] = uniqBy([page, ...parts].map(forReader), (part) =>
    JSON.stringify(part),
  );
  return { own: own!, others };
};

/** A weight beside its price per weight. */
const WEIGHED =
  /(?<![\d.,])(\d*\.?\d+)\s?(lbs?|pounds?|k?g|(?:kilo)?grams?|oz|ounces?)\b[^\d$]*\$\s?[\d.,]+\s?(?:\/|per)\s?(?:lb|pound|k?g|gram|oz|ounce)\b/gu;

/** Every amount a mail prints, also one with one decimal, such as "40.0". */
const mailAmounts = (text: string) =>
  printedAmounts(
    text.replace(/(?<![\d.,])\d[\d,]*\.\d(?![\d%]|[.,]\d)/gu, "$&0"),
  );
export const printsNumber = (text: string, orderId: string) =>
  prints(text, words(orderId).replace(/^#\s*/u, ""));
/** Whether a page's text prints this number whole, whatever it is called. */
export const textPrintsNumber = (
  page: BrowserCommandObservation,
  orderId: string,
) => printsNumber(words(page.text), orderId);
/** Whether another mail is a copy of this receipt or prints its order number,
 * which has to be long enough to stand for nothing else. */
export const isSameReceipt = (
  other: BrowserCommandObservation,
  receipt: BrowserCommandObservation,
  orderId: string | null,
) =>
  (!other.truncated && other.text === receipt.text) ||
  (normalizeOrderKey(orderId ?? "").length > 3 &&
    !UNDONE_TITLE.test(other.title) &&
    printsNumber(printedLines(other).join(" "), orderId!));
/** Whether a mail prints this amount anywhere, also in its title. */
export const printsAmount = (mail: BrowserCommandObservation, amount: number) =>
  mailAmounts(printedLines(mail).join(" ")).has(toCents(amount));

const SUBTOTAL = /\bsub ?total\b/u;
const SAVED = /\b(?:sav(?:ed?|ings?)|discounts?|promo\w*|coupons?)\b/u;
const TAKEN_OFF = new RegExp(`-\\s?(?:${MONEY.source})`, "gu");

/**
 * The order without the discount its printed prices already contain. The page
 * must print this subtotal and no other. From there on it may print that amount
 * only where it is taken off or the order has it: a charge both readings miss
 * would make a real discount look included. A reading without a subtotal takes
 * the claim's, whose items it must have anyway.
 */
export function withoutIncluded(
  given: BrowserExtractedOrder,
  lines: readonly string[],
  claimed = given.subtotal,
) {
  const order = { ...given, subtotal: given.subtotal ?? claimed };
  const included = includedDiscount(order);
  const [subtotal, ...others] = new Set(totalsIn(lines, SUBTOTAL));
  if (!included || others.length || subtotal !== toCents(order.subtotal!))
    return { ...order, included: null };
  const off = -toCents(included.amount);
  const says = (line: string) =>
    tokens(line.replace(MONEY, " ")).replace(/ ?\busd\b/u, "");
  const named = [
    ...order.lines.map(({ title, amount }) => ({ label: title, amount })),
    ...order.charges,
  ].filter(({ amount }) => Math.abs(toCents(amount!)) === off);
  const takesOff = (line: string) =>
    printedAmounts(line.match(TAKEN_OFF)?.join(" ") ?? "").has(off);
  let label = "";
  const isStray = (line: string, index: number, rows: string[]) => {
    const rowLabel = says(line);
    label = rowLabel || label;
    // A row named by its price, "3.00 USD" and then "(-$3.00)". Under a name
    // that still waits for its amount it is a charge.
    const start = Math.max(index - 1, 0);
    const before = rows[start] ?? "";
    const next = rows[start + 2] ?? "";
    const isName =
      !rowLabel && printedAmounts(before).size && !says(next) && takesOff(next);
    return (
      printedAmounts(line).has(off) &&
      !takesOff(line) &&
      !isName &&
      !SAVED.test(label) &&
      !named.some((own) => says(own.label) === label)
    );
  };
  const from = lines.findIndex((line) => SUBTOTAL.test(tokens(line)));
  if (lines.slice(from).some(isStray)) return { ...order, included: null };
  const charges = order.charges.filter((charge) => charge !== included);
  return { ...order, charges, included };
}

const sumOf = (rows: readonly { amount: number | null }[]) =>
  rows.reduce((total, { amount }) => total + toCents(amount ?? 0), 0);

/**
 * The one discount the item prices already contain while the subtotal is from
 * before it: the two differ by exactly that, the page prints it only as a
 * saving, and the items and the other charges make the total. It only words a
 * refusal: a missed item can look the same, and the second reading settles it.
 */
function discountBeforeSubtotal(
  { subtotal, total, lines: items, charges: all }: BrowserExtractedOrder,
  lines: readonly string[],
) {
  const amount = toCents(subtotal ?? 0) - sumOf(items);
  const own = all.filter(
    (charge) =>
      charge.kind === "discount" && toCents(charge.amount) === -amount,
  );
  const charges = all.filter((charge) => !own.includes(charge));
  const says = (line = "") => tokens(line.replace(MONEY, " "));
  const rows = lines.flatMap((line, at) =>
    printedAmounts(line).has(amount) ? says(line) || says(lines[at - 1]) : [],
  );
  return amount > 0 &&
    own.length < 2 &&
    rows.length > 0 &&
    rows.every((row) => SAVED.test(row)) &&
    sumOf(items) + sumOf(charges) === toCents(total ?? 0)
    ? { amount, label: own[0]?.label }
    : null;
}

/**
 * Refuse a claim whose own amounts disagree, and say by how much. It tells the
 * agent nothing but its own numbers. A refund or a split tender can explain a
 * difference, so the gates before booking answer those.
 */
function checkOwnSums(
  claim: ItemizedOrderClaim,
  lines: string[],
  /** Null leaves the subtotal out: stores print one before or after savings. */
  subtotal = claim.subtotal,
) {
  const order = {
    ...withoutIncluded(claimAsExtraction(claim), lines),
    subtotal,
  };
  if (order.refunds.length || order.tender === "split_or_stored_value") return;
  const cents = (value: number | null) => toCents(value ?? 0);
  const money = (value: number) => formatDecimal(value / 100, 2);
  const wrong = (field: ItemizationField, what: string) =>
    refuse(
      "claim_mismatch",
      `The claim's own amounts disagree: ${what} Check them against the page and change only what you misread.`,
      field,
    );
  const items = sumOf(order.lines);
  const all = items + sumOf(order.charges);
  const off = all - cents(order.total);
  const early = discountBeforeSubtotal(order, lines);
  if (early)
    refuse(
      "claim_mismatch",
      `The item prices already include ${early.label ? `"${early.label}"` : "a discount"} (${money(-early.amount)}), and the subtotal of ${money(cents(order.subtotal))} is from before it. The items and the ${early.label ? "other " : ""}charges make the total of ${money(cents(order.total))}. Send this claim again without ${early.label ? "that discount and without " : ""}the subtotal, and change nothing else.`,
      "subtotal",
    );
  switch (conservationRefusal(order)) {
    case "sum_mismatch": {
      const extra = [
        ...order.lines.map((line) => ({ ...line, field: "lines" as const })),
        ...order.charges.map(({ label, amount }) => ({
          title: label,
          amount,
          field: "charges" as const,
        })),
      ].filter(({ amount }) => cents(amount) === off);
      return wrong(
        extra.at(-1)?.field ?? "total",
        `items of ${money(items)} and charges of ${money(all - items)} make ${money(all)}, which is ${money(Math.abs(off))} ${off > 0 ? "more" : "less"} than the total of ${money(cents(order.total))}.${extra.length ? ` Without ${extra.map(({ title }) => `"${title}"`).join(" or ")} (${money(off)}) the rest reaches the total.` : ""}`,
      );
    }
    case "subtotal_mismatch":
      return wrong(
        "subtotal",
        `the items make ${money(items)}, not the subtotal of ${money(cents(order.subtotal))}.`,
      );
    case "line_arithmetic":
      return wrong(
        "lines",
        "an item's count times its unit price is not its amount.",
      );
    default:
  }
}

const needsAmounts = (
  printed: ReadonlySet<number>,
  field: ItemizationField,
  ...values: (number | null)[]
) => {
  for (const value of values)
    if (value && !printed.has(Math.abs(toCents(value))))
      missing(field, "one of the stated amounts");
};

/** Refuse what needs no second reading: the page's state and unprinted values. */
export function checkStoredPage(
  page: BrowserCommandObservation,
  order: ItemizedOrderClaim,
  /** Every page the Run read. One of this order can say what this one omits. */
  pages: readonly BrowserCommandObservation[] = [],
): PageFacts {
  if (
    page.challenge.detected ||
    page.incomplete ||
    page.truncated ||
    page.kind === "order_list"
  )
    refuse(
      "source_unusable",
      "The stored page is a list, a sign-in challenge or incomplete. Read the order's own page.",
    );
  checkAnswers(order.answers, "The claim");
  if (order.orderId === null) missing("orderId", "an order number");
  return checkPrintedOrder(page, order, pages);
}

/** Whether a page's complete order markup states another currency, total or
 * count of items than a claim. Markup that leaves any part out proves nothing
 * here. Its order numbers and statuses are refused before, complete or not. */
function contradictsMarkup(
  markup: MarkupOrder | null,
  { currency, total, lines }: BrowserExtractedOrder,
) {
  if (
    !markup?.orderId ||
    !markup.orderedAt ||
    markup.total === null ||
    !markup.lines.length ||
    markup.lines.some(({ amount }) => amount === null)
  )
    return false;
  return (
    (!!markup.currency && !!currency && markup.currency !== currency) ||
    (total !== null && toCents(markup.total) !== toCents(total)) ||
    (lines.length > 0 && markup.lines.length !== lines.length)
  );
}

/** Independent text blocks for section checks: keeps page.headings out of page.text order. */
const pageEvidenceSources = (
  page: BrowserCommandObservation,
  splitGluedCells = false,
) =>
  [
    page.title,
    splitGluedCells
      ? page.text.replace(/(?<=[\p{Ll}\d])(?=\p{Lu}\p{Ll})/gu, " ")
      : page.text,
    ...page.tables.map((table) =>
      [table.caption ?? "", ...table.rows.map((row) => row.join(" "))]
        .filter(Boolean)
        .join("\n"),
    ),
    ...(page.collapsedItems ?? []),
  ].filter(Boolean);

function checkNotOnlyRecommended(sources: readonly string[], title: string) {
  const heading = recommendationHeadingForTitle(sources, title);
  if (heading)
    refuse(
      "claim_mismatch",
      `"${title}" appears only in a recommendation or promotional section (under "${heading}"), not in the order items. Drop recommended or advertised products that were not purchased and send the claim again.`,
      "lines",
    );
}

/** A refused claim can be kept for review only if the page prints it. One
 * without an order number can be only if the page names no order either. */
export function checkPrintedOrder(
  page: BrowserCommandObservation,
  order: ItemizedOrderClaim,
  pages: readonly BrowserCommandObservation[] = [],
): PageFacts {
  const { orderId } = order;
  const key = normalizeOrderKey(orderId ?? "");
  const jsonLd = refuseMarkup(page);
  for (const other of pages) {
    const part = partAbout(other, key);
    if (part) refuseMarkup(part);
  }
  const lines = printedLines(page);
  const text = lines.join(" ");
  if (FOREIGN_CURRENCY.test(text) || !/\$|\busd\b/u.test(text))
    refuse("unclear_evidence", "The page is not in US dollars.", "currency");
  const named = new Set(
    [
      ...jsonLdOrderIds(jsonLd),
      ...(page.visibleOrders ?? []).map((entry) => entry.orderId),
      ...printedOrderIds(text),
    ].map(normalizeOrderKey),
  );
  if (named.size > 1)
    refuse(
      "unclear_evidence",
      "The page names more than one order.",
      "orderId",
    );
  if (named.size === 1 && !named.has(key))
    refuse(
      "unclear_evidence",
      key
        ? "The page names a different order than the claim."
        : "The page names an order that the claim omits.",
      "orderId",
    );
  if (contradictsMarkup(orderFromJsonLd(jsonLd), claimAsExtraction(order)))
    refuse("unclear_evidence", "The page's own order markup says otherwise.");

  if (orderId !== null && !printsNumber(text, orderId))
    missing("orderId", "this order number");
  checkOwnSums(order, lines);
  const amounts = printedAmounts(text);
  needsAmounts(amounts, "total", order.total);
  needsAmounts(amounts, "subtotal", order.subtotal);
  needsAmounts(amounts, "payments", ...order.payments.map((one) => one.amount));
  // A charge and its reversal can print the very same amount and card.
  // Count distinct rows before the sets of amounts and card endings lose that.
  const cardRows = new Set(
    lines.filter(
      (line) => amountsIn(line).length && cardEndingsIn(line).length,
    ),
  );
  if (cardRows.size > Math.max(1, order.payments.length))
    refuse(
      "unclear_evidence",
      "The page shows additional card amounts.",
      "payments",
    );
  // Titles and, after each, what the page prints up to the next one.
  const rows = lines
    .join("\n")
    .split(
      standing(
        ...order.lines
          .map(({ title }) => words(title))
          .toSorted((a, b) => b.length - a.length),
      ),
    );
  const evidenceSources = pageEvidenceSources(page);
  for (const line of order.lines) {
    needsAmounts(amounts, "lines", line.amount, line.unitPrice);
    const title = words(line.title);
    if (/\b(?:qty|quantity)\b\.?\s*[:x]?\s*\d|\$\s?\d/u.test(title))
      missing("lines", "an item's title together with its count or price");
    if (!prints(text, title)) missing("lines", "one of the stated titles");
    if (!endsLine(lines, title))
      missing("lines", "one of the stated titles in full. Its line goes on");
    checkNotOnlyRecommended(evidenceSources, line.title);
    if (line.unit && line.quantity === null && isMeasureUnit(line.unit))
      missing("lines", "how much of a measured item was bought");
    const weights = rows.flatMap((row, at) =>
      words(rows[at - 1] ?? "") === title
        ? [...row.matchAll(WEIGHED)].map(({ 1: weight, 2: unit, index }) => {
            const start = row.lastIndexOf("\n", index) + 1;
            return /^.*(?<!from )\best(?:imated)?\b/u.test(row.slice(start))
              ? null
              : { weight: Number(weight), unit: receiptMassUnit(unit ?? null) };
          })
        : [],
    );
    if (
      weights.length &&
      !weights.some(
        (one) =>
          one?.weight === line.quantity &&
          one.unit === receiptMassUnit(line.unit),
      )
    )
      missing("lines", "this quantity and unit as an item's final weight");
  }
  for (const charge of order.charges) {
    needsAmounts(amounts, "charges", charge.amount);
    const label = words(charge.label).replace(/[:*\s]+$/u, "");
    if (!prints(text, label) || /\byou(?:'re| are) saving\b/u.test(label))
      missing("charges", "one of the stated charge labels");
    // "$9.95 $0.00" right after a label strikes the first price out. A next row
    // named by its price, "3.00 USD (-$3.00)", does not.
    const struck = `(?:^|[|])\\s*${escapeRegExp(label)}[:* \\t]*(${MONEY.source}) (?:${MONEY.source})(?! (?:usd )?\\(-)`;
    for (const [, price] of lines
      .join("\n")
      .matchAll(new RegExp(struck, "gmu")))
      if (printedAmounts(price!).has(Math.abs(toCents(charge.amount))))
        missing("charges", "one of the stated amounts as a charge");
  }
  // Cash paid at a store never reached the bank, whatever the claim calls it.
  if (order.payments.some(({ label }) => /\bcash\b(?! ?back)/iu.test(label)))
    refuse("unclear_evidence", "The order was paid in cash.", "payments");
  const unnamed = [...lines.join("\n").matchAll(UNNAMED_CARD)];
  return {
    lines,
    cardEndings: [
      ...new Set([...cardEndingsIn(text), ...unnamed.map((own) => own[1]!)]),
    ],
    yearInferred: claimedDayIsInferred(page, order),
  };
}

const QUESTIONS = {
  isReceipt: "whether this shows one whole purchase and the day it was made",
  stands: "whether nothing was cancelled, refunded or paid otherwise",
  listsEveryItem: "whether it lists every item with a price of its own",
} satisfies Record<keyof ReceiptAnswers, string>;

export const isAllYes = (answers: ReceiptAnswers | undefined) =>
  !!answers && Object.values(answers).every((answer) => answer === "yes");

/** Refuse unless this reader says yes to every question. */
export function checkAnswers(
  answers: ReceiptAnswers | undefined,
  reader: string,
) {
  if (!answers)
    return refuse(
      "claim_mismatch",
      `${reader} gives no \`answers\`.`,
      "answers",
    );
  for (const key of receiptAnswers.keyof().options)
    if (answers[key] !== "yes")
      refuse(
        "unclear_evidence",
        `${reader} says "${answers[key]}" on ${QUESTIONS[key]}.`,
        "answers",
      );
}

/** What a store's mail prints when it did not fill in a name. */
const TEMPLATE_CODE = /@@\w+@@|\{\s*\w+\s*\}/u;

/**
 * What to check in a mail's text, as one final charge of the claim's total has
 * to vouch for the rest and no other purchase may have the mail. Money: the
 * claim adds up, and the mail prints every amount in it, as two readers can
 * both work out the same missing tax. Which order: its number, if it has one. And
 * the booked names, which no other reading confirms, use the mail's own words.
 */
export function checkReceiptMail(
  page: BrowserCommandObservation,
  order: ItemizedOrderClaim,
): PageFacts {
  if (page.truncated)
    refuse("source_unusable", "The stored mail is empty or cut short.");
  checkAnswers(order.answers, "The claim");
  const lines = printedLines(page);
  const text = lines.join(" ");
  if (order.orderId !== null && !printsNumber(text, order.orderId))
    missing("orderId", "this order number");
  checkOwnSums(order, lines, null);
  const amounts = mailAmounts(text);
  needsAmounts(amounts, "total", order.total);
  // A PDF's text can run two cells together: "PriceOak tray", "$8.00Pine mug".
  const cells = page.text.replace(/(?<=[\p{Ll}\d])(?=\p{Lu}\p{Ll})/gu, " ");
  const printed = new Set(tokens(`${text} ${cells}`).split(" "));
  const needsWords = (field: "lines" | "charges", name: string) =>
    tokens(name)
      .split(" ")
      .every((word) => printed.has(word)) ||
    missing(field, "every word of one of the stated names");
  const evidenceSources = pageEvidenceSources(page, true);
  for (const { title, amount, unitPrice } of order.lines) {
    if (TEMPLATE_CODE.test(title))
      refuse(
        "unclear_evidence",
        "An item's name has a template code.",
        "lines",
      );
    needsAmounts(amounts, "lines", amount, unitPrice);
    needsWords("lines", title);
    checkNotOnlyRecommended(evidenceSources, title);
  }
  for (const { label, amount } of order.charges) {
    needsAmounts(amounts, "charges", amount);
    needsWords("charges", label);
  }
  return { lines, cardEndings: cardEndingsIn(text), yearInferred: false };
}

/**
 * Refuse a day that the page prints only as another event's, such as a shipment.
 * No charge can settle that, as it proves an amount and not when an order was
 * placed. What a day without such a label means, both readers answer.
 *
 * True when the page prints the claimed day as the order's, without a year.
 * The claim is then the latest such day before the page was read, and needs
 * the bank's support. A printed order year always wins.
 */
export function claimedDayIsInferred(
  page: BrowserCommandObservation,
  order: Pick<ItemizedOrderClaim, "orderedAt">,
): boolean {
  const orderedAt = order.orderedAt ?? missing("orderedAt", "an order date");
  const text = printedLines(page).join("\n");
  const plain = text.replace(/(\d)(?:st|nd|rd|th)\b/gu, "$1");
  const days = (text: string, pattern: RegExp, year = "") =>
    [...text.matchAll(pattern)].map((match) => {
      // A preceding amount or quantity may belong to the same label.
      // A new labelled field starts its own event, even on a flattened row.
      const label =
        plain
          .slice(Math.max(0, match.index - 40), match.index)
          .split(FULL_DATE)
          .at(-1)!
          .split(MONTH_DAY)
          .at(-1)!
          .split(/[\n|]|(?=\border (?:placed|date)\b)/u)
          .findLast((line) => ORDER_DAY.test(line) || OTHER_DAY.test(line)) ??
        "";
      const dateText = year
        ? `${match[0]}${year}`
        : match[0].replace(
            /([ /])(\d{2})$/u,
            (ending, separator: string, short: string) =>
              /\d{4}-\d{2}-\d{2}/u.test(match[0])
                ? ending
                : `${separator}${Number(short) >= 70 ? "19" : "20"}${short}`,
          );
      const day = normalizeExtractedDate(dateText) ?? "";
      return {
        day,
        isOrderDay: ORDER_DAY.test(label) && !OTHER_DAY.test(label),
        isOtherDay: OTHER_DAY.test(label),
      };
    });
  const dated = days(plain, FULL_DATE);
  const explicit = dated.filter(({ isOrderDay }) => isOrderDay);
  if (explicit.length) {
    if (explicit.some(({ day }) => day !== orderedAt))
      missing("orderedAt", "this day as the one the order was placed");
    return false;
  }
  if (dated.some(({ day, isOtherDay }) => day === orderedAt && !isOtherDay))
    return false;
  const yearless = days(
    plain.replace(FULL_DATE, (match) => " ".repeat(match.length)),
    MONTH_DAY,
    " 2000",
  );
  const [, printedMonth, printedDay] = orderedAt.split("-").map(Number);
  const readOn = page.observedAt.slice(0, 10);
  let inferred: string | null = null;
  for (let year = Number(readOn.slice(0, 4)); year >= 1970; year--) {
    const candidate = calendarDay(year, printedMonth!, printedDay!);
    if (candidate && candidate <= readOn) {
      inferred = candidate;
      break;
    }
  }
  if (
    dated.some(
      ({ day }) =>
        day && day !== orderedAt && day.slice(5) === orderedAt.slice(5),
    ) ||
    !yearless.some(
      ({ day, isOrderDay }) =>
        isOrderDay && day === `2000-${orderedAt.slice(5)}`,
    ) ||
    inferred !== orderedAt
  )
    missing("orderedAt", "this day as the one the order was placed");
  return true;
}

/** Find a complete one-to-one pairing, moving earlier matches when a
 * constrained entry needs their partner. */
function matchEntries<T>(
  left: readonly T[],
  right: readonly T[],
  same: (left: T, right: T) => boolean,
): T[] | null {
  if (left.length !== right.length) return null;
  const choices = left.map((entry) =>
    right.flatMap((other, index) => (same(entry, other) ? [index] : [])),
  );
  const owners = right.map(() => -1);
  const match = (index: number, seen: Set<number>): boolean => {
    for (const at of choices[index]!) {
      if (seen.has(at)) continue;
      seen.add(at);
      if (owners[at] === -1 || match(owners[at]!, seen)) {
        owners[at] = index;
        return true;
      }
    }
    return false;
  };
  for (const index of left.keys()) if (!match(index, new Set())) return null;
  const paired: T[] = [];
  owners.forEach((index, at) => {
    paired[index] = right[at]!;
  });
  return paired;
}

const sameEntries = <T>(
  left: readonly T[],
  right: readonly T[],
  same: (left: T, right: T) => boolean,
) => matchEntries(left, right, same) !== null;

/** Whether a line only repeats the opening words of another. */
const opens = (line: string, first: string) =>
  `${first} `.startsWith(`${line} `);
/** Both labels name one charge when one has every word of the other, as
 * "Shipping" and "Shipping & handling". An item's name is no charge's. */
const sameCharge = (
  left: string,
  right: string,
  itemTitles: ReadonlySet<string>,
) => {
  const [a, b] = [tokens(left), tokens(right)];
  if (a === b) return a !== "";
  if (!a || !b || itemTitles.has(a) || itemTitles.has(b)) return false;
  const [few, many] = [a.split(" "), b.split(" ")].toSorted(
    (one, other) => one.length - other.length,
  );
  return few!.every((word) => many!.includes(word));
};

type Line = BrowserExtractedOrder["lines"][number];
/** Whether the reader's title appears as a whole phrase in the claim. */
const isAlike = (claimed: Line, read: Line) => {
  const [own, other] = [tokens(claimed.title), tokens(read.title)];
  return (
    !!own && !!other && (` ${own} `.includes(` ${other} `) || opens(own, other))
  );
};

type Payment = BrowserExtractedOrder["payments"][number];
const endingsOf = ({ label, cardLastFour }: Payment) => [
  ...(cardLastFour ? [cardLastFour] : []),
  ...cardEndingsIn(words(label)),
  // Besides an expiry, a payment's label has no other use for four digits.
  ...[
    ...words(label)
      .replace(/\bexp[a-z]*[.:]?\s*\d{1,2}[\s/-]+\d{2,4}\b/gu, " ")
      .matchAll(/(?<![\d/.,$])\d{4}(?![\d/]|[.,]\d)/gu),
  ].map(([digits]) => digits),
];

/** Whether every payment of each reading gives this card, and no other. */
export const readingsGiveCard = (
  card: string,
  readings: readonly Pick<BrowserExtractedOrder, "payments">[],
) =>
  readings.length > 0 &&
  readings.every(
    ({ payments }) =>
      payments.length > 0 &&
      payments.every((payment) => {
        const given = endingsOf(payment);
        return given.length > 0 && given.every((ending) => ending === card);
      }),
  );

/** Masked numbers of something else, such as an item or a member: no words call
 * them a card's, and both readings give one other card that is printed. */
export function otherMasks(
  { lines, cardEndings }: PageFacts,
  readings: Parameters<typeof readingsGiveCard>[1],
) {
  const card = cardEndings.find((ending) => readingsGiveCard(ending, readings));
  const named = cardEndingsIn(lines.join(" "), NAMED_ENDINGS);
  return card
    ? cardEndings.filter((ending) => ending !== card && !named.includes(ending))
    : [];
}

const agree = (
  field: ItemizationField,
  same: boolean,
  where: () => string = () => field,
) =>
  same ||
  refuse(
    "unclear_evidence",
    `A second reading of the stored page does not agree on ${where()}. Check it against the page.`,
    field,
  );
const sameCents = (left: number | null, right: number | null) =>
  left !== null && right !== null && toCents(left) === toCents(right);
const sameOrderId = (left: string | null, right: string | null) => {
  const key = normalizeOrderKey(left ?? "");
  return key !== "" && key === normalizeOrderKey(right ?? "");
};
const unitOf = ({ unit }: Line) => unit?.trim().toLowerCase() || null;
/** Whether its unit says how much was bought. A month, a night or a room does
 * not, and neither does a measure without its number. */
const isMeasured = ({ unit, quantity }: Line) =>
  !!unit && quantity !== null && isMeasureUnit(unit);
const sameUnit = (left: Line, right: Line) =>
  unitOf(left) === unitOf(right) || !(isMeasured(left) || isMeasured(right));
/** An unprinted count is one. */
const countOf = ({ quantity }: Line) => quantity ?? 1;
const charged = ({ charges }: BrowserExtractedOrder) =>
  charges.filter((charge) => toCents(charge.amount) !== 0);

const sameLine = (left: Line, right: Line) =>
  countOf(left) === countOf(right) &&
  sameUnit(left, right) &&
  sameCents(left.amount, right.amount);

/** The unit to book: the claim's, if another reading gives it too. */
const sharedUnit = (line: Line, others: readonly Line[]) =>
  others.some(
    (other) => sameLine(line, other) && unitOf(line) === unitOf(other),
  )
    ? line.unit
    : null;

/**
 * Refuse unless both readings of a mail have the same items, each with
 * its count, unit and price. Names count as the same only to the letter, as
 * 1 mΩ is not 1 MΩ. Otherwise `pair` asks a model which item is which, and each
 * must have one of its own on the other side. Items of one name and price are the
 * same, and so is the one item of both by its price alone. Where their counts or
 * units differ, it has none.
 * Returns the claimed items as they are booked: with a unit only where both give
 * it, and with the claim's name, unless only the other reader's stands in the
 * mail's text as one phrase.
 */
export async function checkSameItems(
  claimed: Line[],
  read: Line[],
  text: string,
  pair: () => Promise<ItemPairs>,
): Promise<Line[]> {
  const isOnly = claimed.length === 1;
  let pairs: ItemPairs = isOnly ? [{ a: 1, b: 1 }] : [];
  const holds = () =>
    [pairs.map(({ a }) => a), pairs.map(({ b }) => b)].every(
      (side) =>
        side.length === claimed.length &&
        claimed.every((_, at) => side.includes(at + 1)),
    ) &&
    pairs.every(({ a, b }) => sameLine(claimed[a - 1]!, read[Number(b) - 1]!));
  const isNamed = (own: Line, other: Line) =>
    own.title === other.title && sameCents(own.amount, other.amount);
  const isSame = sameEntries(
    claimed,
    read,
    (own, other) => own.title === other.title && sameLine(own, other),
  );
  agree(
    "lines",
    isSame ||
      sameEntries(claimed, read, isNamed) ||
      (isOnly
        ? read.length === 1 && sameCents(claimed[0]!.amount, read[0]!.amount)
        : sameEntries(claimed, read, sameLine) &&
          ((pairs = await pair()), holds())),
    () => "the items and which has which price, count and unit",
  );
  const printed = plain(text);
  return claimed.map((line, at) => {
    const pair = pairs.find(({ a }) => a === at + 1);
    const named = read.filter((one) => isNamed(line, one));
    // Which of two alike has the count in dispute is unknown, so neither has one.
    const other = pair
      ? read[Number(pair.b) - 1]!
      : (named.find((one) => sameLine(line, one) === isSame) ?? named[0]!);
    const title = [line.title, other.title].find((name) =>
      prints(printed, plain(name)),
    );
    return {
      ...line,
      ...(!sameLine(line, other) && { quantity: null, unitPrice: null }),
      title: title ?? line.title,
      unit: sharedUnit(line, [other]),
    };
  });
}

/**
 * Refuse unless both readings of a mail are of one order with the same
 * total and charges. `checkSameItems` compares its items. A claim without an
 * order number books none, whatever number the other reading has.
 */
export function checkSameMoney(
  claimed: BrowserExtractedOrder,
  read: BrowserExtractedOrder,
  { lines }: PageFacts,
  /** Whether the purchase already has the claim's order number. */
  isNumberKnown: boolean,
) {
  const short = normalizeOrderKey(read.orderId ?? "");
  agree(
    "orderId",
    claimed.orderId === null ||
      sameOrderId(claimed.orderId, read.orderId) ||
      (isNumberKnown &&
        (!short ||
          // A mail can print the full number and also its opening alone.
          (short.length >= 8 &&
            normalizeOrderKey(claimed.orderId).startsWith(short) &&
            prints(lines.join("\n"), words(short))))),
    () =>
      isNumberKnown
        ? "orderId"
        : "the order number. If the mail does not name yours as the order's, send the same order again with a null orderId",
  );
  agree("total", sameCents(claimed.total, read.total));
  agree(
    "charges",
    sameEntries(
      charged(claimed),
      charged(read),
      (left, right) =>
        left.kind === right.kind && sameCents(left.amount, right.amount),
    ),
  );
}

/**
 * The color and size that both readings of one item quote exactly as its own
 * text prints them. One that a reading leaves out or the text does not print is
 * left out. Two different ones that the text prints are refused. A bare number
 * may be a price or the count. A price is no option, and neither is a number
 * that equals the count or that no count was read beside: a page can print its
 * count any number of times, so printing it again proves nothing.
 */
export function agreedOptions(claimed: Line, read: Line, text: string) {
  const agreed: Pick<LineLinks, "color" | "size"> = {};
  const original = plain(text);
  const hasRange = priceRange.test(original);
  // Keep a boundary so a size before a discount cannot join the next USD label.
  const printed = original
    .replace(/\d[\d,.]*\s*%/gu, " | ")
    .replace(ROW_PRICE, " ");
  const isPrinted = (value: string) => {
    if (!/^\$?\s?\d[\d.,]*$/u.test(value)) return prints(printed, value);
    const counts = [claimed.quantity, read.quantity];
    const mayBeCount =
      counts.every((count) => count == null) || counts.includes(Number(value));
    return (
      !hasRange &&
      !mayBeCount &&
      prints(original, value) &&
      prints(printed, value)
    );
  };
  for (const option of ["color", "size"] as const) {
    const own = plain(claimed[option] ?? "");
    const other = plain(read[option] ?? "");
    if (!isPrinted(own) || !isPrinted(other)) continue;
    if (own === other) agreed[option] = claimed[option]!;
    // "Navy" and "Navy blue" do not contradict each other.
    else
      agree(
        "lines",
        prints(own, other) || prints(other, own),
        () => `the ${option} of an item`,
      );
  }
  return agreed;
}

/**
 * Refuse unless both readings are one order, paid with a card on the page.
 * Returns whether one of them gives no payment, which only one final charge of
 * the whole total can stand for.
 */
export function checkReadingsAgree(
  claimed: BrowserExtractedOrder,
  read: BrowserExtractedOrder,
  { cardEndings }: PageFacts,
): { lacksPayment: boolean; units: (string | null)[] } {
  agree("orderId", sameOrderId(claimed.orderId, read.orderId));
  const day = normalizeExtractedDate(read.orderedAt)?.slice(0, 10);
  agree("orderedAt", day === claimed.orderedAt);
  agree("currency", claimed.currency === read.currency?.trim().toUpperCase());
  agree("total", sameCents(claimed.total, read.total));
  agree(
    "subtotal",
    claimed.subtotal === null ||
      read.subtotal === null ||
      sameCents(claimed.subtotal, read.subtotal),
  );
  const isSame = (left: Line, right: Line) =>
    tokens(left.title) !== "" && tokens(left.title) === tokens(right.title);
  const unpaired = (own: readonly Line[], others: readonly Line[]) =>
    own.filter((line) => !others.some((other) => isSame(line, other)));
  const ownTitles = unpaired(claimed.lines, read.lines);
  const readTitles = unpaired(read.lines, claimed.lines);
  // One title may be longer than the other. With a second one like it on either
  // side, two items could swap prices.
  const isOnlyMatch = (own: Line, line: Line) =>
    ownTitles.includes(own) &&
    readTitles.includes(line) &&
    isAlike(own, line) &&
    ownTitles.filter((other) => isAlike(other, line)).length === 1 &&
    readTitles.filter((other) => isAlike(own, other)).length === 1;
  // Of 1 MΩ and 1 mΩ at two prices, each needs its very name on the other side.
  const hasTwin = (line: Line, { lines: own }: BrowserExtractedOrder) =>
    own.some(
      (other) =>
        other.title !== line.title &&
        tokens(other.title) === tokens(line.title) &&
        !sameLine(line, other),
    );
  // In the order a refusal names them. The title alone finds the other line.
  const parts: [string, (left: Line, right: Line) => boolean][] = [
    [
      "title",
      (left, right) =>
        (isSame(left, right) || isOnlyMatch(left, right)) &&
        (left.title === right.title ||
          !(hasTwin(left, claimed) || hasTwin(right, read))),
    ],
    ["count", (left, right) => countOf(left) === countOf(right)],
    ["unit", sameUnit],
    ["price", (left, right) => sameCents(left.amount, right.amount)],
  ];
  // Names the part, never the other reading's value.
  const lineAtOdds = () => {
    if (claimed.lines.length !== read.lines.length)
      return "how many items there are";
    for (const [index, line] of claimed.lines.entries()) {
      let left = read.lines;
      for (const [part, same] of parts) {
        left = left.filter((other) => same(line, other));
        if (!left.length) return `the ${part} of line ${index + 1}`;
      }
    }
    return "lines";
  };
  const sameItem = (left: Line, right: Line) =>
    parts.every(([, same]) => same(left, right));
  const paired = matchEntries(claimed.lines, read.lines, sameItem);
  agree("lines", paired !== null, lineAtOdds);
  const itemTitles = new Set(
    [...claimed.lines, ...read.lines].map(({ title }) => tokens(title)),
  );
  agree(
    "charges",
    sameEntries(
      charged(claimed),
      charged(read),
      (left, right) =>
        left.kind === right.kind &&
        sameCharge(left.label, right.label, itemTitles) &&
        sameCents(left.amount, right.amount),
    ),
  );
  const tender = (value: string) => (value === "wallet" ? "card" : value);
  const isOneSided = !claimed.payments.length || !read.payments.length;
  agree(
    "payments",
    isOneSided
      ? claimed.payments.length + read.payments.length <= 1
      : sameEntries(
          claimed.payments,
          read.payments,
          (left, right) =>
            tender(left.tender) === tender(right.tender) &&
            sameCents(left.amount, right.amount) &&
            left.cardLastFour === right.cardLastFour &&
            new Set([...endingsOf(left), ...endingsOf(right)]).size <= 1,
        ),
  );
  for (const payment of [...claimed.payments, ...read.payments])
    if (endingsOf(payment).some((ending) => !cardEndings.includes(ending)))
      missing("payments", "the stated card's last digits");
  return {
    lacksPayment: isOneSided,
    units: claimed.lines.map((line, index) =>
      read.lines.every(
        (other) => !sameItem(line, other) || unitOf(line) === unitOf(other),
      )
        ? sharedUnit(line, [paired![index]!])
        : null,
    ),
  };
}
