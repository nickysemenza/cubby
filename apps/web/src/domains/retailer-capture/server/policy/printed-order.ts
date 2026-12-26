import type { BrowserCommandObservation } from "@cubby/schemas/browser-repair";
import { ORDER_BANK_MATCH_WINDOW_DAYS } from "@cubby/schemas/financial-transaction";
import type { ExtractedOrderCandidate } from "@cubby/schemas/purchase-import";
import {
  receiptAnswers,
  type ItemizationField,
  type ItemizationRefusal,
  type ItemizedOrderClaim,
  type ReceiptAnswers,
} from "@cubby/schemas/purchase-itemization";
import { escapeRegExp, groupBy, uniq } from "es-toolkit";

import { isMeasureUnit } from "~/domains/product/server/repo/product-identity-variant-guards";
import { normalizeOrderKey } from "~/domains/purchase-money/server/policy/order-identity";
import { shiftPlainDate } from "~/lib/household-date";
import { formatDecimal } from "~/lib/number-format";
import { normalizeExtractedDate } from "~/lib/printed-date";
import type {
  BrowserExtractedOrder,
  ItemPairs,
} from "~/server/ai/policy/prompts/browser-clip";

import {
  claimAsExtraction,
  conservationRefusal,
  includedDiscount,
  jsonLdConflicts,
  jsonLdOrderIds,
  orderFromJsonLd,
  pageConflictCues,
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
    readonly reason: ItemizationRefusal,
    readonly detail: string,
    readonly field?: ItemizationField,
  ) {
    super(detail);
  }
}
export function refuse(
  reason: ItemizationRefusal,
  detail: string,
  field?: ItemizationField,
): never {
  throw new ItemizationRefused(reason, detail, field);
}
const missing = (field: ItemizationField, what: string) =>
  refuse("not_printed", `The stored page does not print ${what}.`, field);

const toCents = (value: number) => Math.round(value * 100);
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
  `\\d{4}-\\d{2}-\\d{2}|${MONTH}\\s\\d{1,2},?\\s\\d{4}|\\d{1,2}\\s${MONTH},?\\s\\d{4}|\\d{1,2}/\\d{1,2}/\\d{4}`,
  "gu",
);
/** A date in any numeric spelling, also ones whose year is in doubt. */
const NUMERIC_DATE = /(?<![\d/-])\d{1,4}([/-])\d{1,2}\1\d{1,4}(?![\d/-])/gu;
const MONTH_DAY = new RegExp(
  `${MONTH}\\s\\d{1,2}(?!\\d|,?\\s\\d{4})|\\d{1,2}\\s${MONTH}(?!,?\\s\\d{4})`,
  "gu",
);
/** An order's day as 1/20 or 20260120, right after the words that say so. */
const SHORT_ORDER_DAY =
  /\b(?:order date|date ordered|order placed|(?:placed|ordered|purchased) on)[:\s]*(?:(\d{1,2}\/\d{1,2})|(\d{4})(\d{2})(\d{2}))(?!\d|[-/.,]\d)/gu;
export const FOREIGN_CURRENCY =
  /[\u20AC\u00A3\u00A5\u20B9]|\b(?:cad|aud|nzd|sgd|hkd|mxn|eur|gbp|jpy)\b|(?:\bca|\bau|\bnz|\bhk|\bmx|(?<![\p{L}])[cas])\$/u;
const OTHER_ORDER =
  /(?<!purchase )\border\s*(?:(?:number|no\.?|num|id)\b\s*[:#]*|[:#]+)\s*([\p{L}\p{N}][-\p{L}\p{N}_/.]{2,})/gu;
/** Four digits a payment prints: after "ending in", a card's name or a mask. */
const CARD_ENDINGS = [
  /\b(?:ending|ends|last (?:four|4)(?: digits)?)(?: (?:in|with|are|is))?[\s:#([*x\u2022\u00B7.-]*(\d{4})(?!\d)/gu,
  /\b(?:visa|master ?card|amex|american express|discover|debit|credit|card)(?: card)?(?: (?:number|no\.?))?[\s:#([*x\u2022\u00B7.-]*(?<!\d)(\d{4})(?!\d|[-/.,]\d)/gu,
  // A page can glue the name to the words: "Visaending in 4242".
  /\b(?:visa|master ?card|amex|american express|discover|debit|credit|card)ending in (\d{4})(?![\p{L}\p{N}]|[-/.,]\d)/gu,
  /(?:[*\u2022\u00B7]{2,}|(?<![\p{L}\p{N}])x{3,}|\.{3})[\s-]*(\d{4})(?!\d)/gu,
];

export const cardEndingsIn = (text: string) =>
  CARD_ENDINGS.flatMap((pattern) =>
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
const CARD_LINE =
  /^end|\b(?:visa|master ?card|amex|american express|discover|debit|credit|card)(?:\b|ending in )|[*\u2022\u00B7]{2}|x{3}|\.{3}/u;
/** Words of a line that is about something else than the card that paid. */
const NOT_PAID_WITH =
  /\b(?:phone|mobile|tel|contact|cards|methods|saved|stored|default|on file|address|account|member(?:ship)?|loyalty|gift|add|declined|failed|expired)\b/u;
/** A page that also lists cards kept for later does not say which one paid. */
const KEPT_CARDS =
  /\b(?:saved|stored|other|your)(?: \w+){0,2} (?:cards|payment methods)\b|\b(?:saved|stored)(?: \w+)? (?:card|payment method)\b/u;
/** What the order cost, whatever else its line says, but no other sum of it. */
const TOTAL_LABEL =
  /\b(?:(?:order|grand) total|(?:total|amount) (?:paid|charged))\b(?! (?:before|sav|refund))|^total(?:$| usd$| incl)/u;

/** Every total a page labels. The amount can stand on the line after it. */
const totalsIn = (lines: readonly string[], label = TOTAL_LABEL) =>
  lines.flatMap((line, index) => {
    if (!label.test(tokens(line.replace(MONEY, " ")))) return [];
    const own = printedAmounts(line);
    return [...(own.size ? own : printedAmounts(lines[index + 1] ?? ""))];
  });

/** Whether a text labels the order's total, but never as this one. */
export function contradictsTotal(text: string, total: number) {
  const printed = totalsIn(text.split("\n").map(words).filter(Boolean));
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
const PAID_WITH =
  "visa|master ?card|amex|american express|discover|paypal|venmo|klarna|affirm|afterpay|cards?|end(?:ing|s) in";
/** What one payment was made with. "Total paid" is a sum of them instead. */
const PAYMENT = anyWord(PAID_WITH);
/** Any word for a payment or for what it was made with. */
const TENDER = anyWord(
  PAID_WITH,
  "pa(?:y|ys|id|ying|yable|yments?)|charge[sd]?|bill(?:s|ed|ing)?|debited|captured|amounts?|tender(?:s|ed)?|debit|credits?|refunds?|wallet|cash|che(?:ck|que)s?",
  "rewards?|points?|vouchers?|redemptions?|snap|ebt",
);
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
  "unpaid|declined|failed|(?:awaiting|pending) payment|payment (?:is )?pending|temporary (?:hold|charge)",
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
) {
  const lines = text.split("\n").map(words).filter(Boolean);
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
  const others = lines.flatMap(amountsIn).filter((amount) => !own.has(amount));
  return (
    !FOREIGN_CURRENCY.test(lines.join("\n")) &&
    (!others.length || lines.some(paysTotal)) &&
    !lines.some(
      (line, at) =>
        PART_PAID.test(line) ||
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

/** Whether a page prints this total, or names one in some other way. */
export function printsTotal({ lines }: PageFacts, total: number | null) {
  const printed = totalsIn(lines);
  return printed.length
    ? printed.includes(toCents(total ?? Number.NaN))
    : lines.some((line) => /(?<!sub[- ]?)totals?\b/u.test(line));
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
  /\b(?:deliver|ship|dispatch|arriv|return|refund|estimat|expect|due\b|expir|pick(?:ed)?[ -]?up|collect|appointment)/u;
/** A labelled size, color or option printed under an item's name. */
const VARIANT_LINE =
  /^(?:size|colou?r|style|variant|option|material|pack)\s*:/u;
/** The words store charges are named with. An item's name has others. */
const CHARGE_WORDS = new Set(
  "shipping handling delivery standard express ground free sales tax taxes estimated state local county city fee fees service discount discounts savings promo promotion coupon tip gratuity and".split(
    " ",
  ),
);

const REFUND_POLICY =
  /\bif\b[^.]*\bfor a (?:full |partial )?refund\b|\b(?:must|can|may|should) (?:not )?be (?:returned|refunded|cancell?ed)\b|^\s*(?:(?:full|partial) )?(?:refunds|cancellations) (?:are|may be) (?:only )?(?:available|accepted|offered) (?:where|if)\b(?!.*(?:refund|cancell?(?:ed|ation)|return|credit))/iu;
const REFUND_EVENT =
  /\b(?:was|were|has|have|had|been|being|is|are|will be|we)\s+(?:\w+\s+){0,2}(?:refunded|cancell?ed|returned)\b|\b(?:your|the|this|partial)\s+refund\b|\brefund(?:ed)?\s*(?:total|issued|processed|amount|date|of|on|:|\$)|[$]\s?\d/iu;
/** Drop a sentence of store terms, unless it says something was refunded. */
const withoutRefundPolicy = (text: string) =>
  text.replace(/[^.!?\n]+[.!?]?/gu, (sentence) =>
    REFUND_POLICY.test(sentence) && !REFUND_EVENT.test(sentence)
      ? " "
      : sentence,
  );

/** The page's order markup, empty when it has none. */
function documents(summary: string | undefined): unknown[] {
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(summary || "[]");
  } catch {
    // SILENT: The capture limit can cut JSON mid-token. The claim is refused.
  }
  if (
    typeof parsed !== "object" ||
    !parsed ||
    "orderEvidenceIncomplete" in parsed
  )
    refuse("page_unusable", "The page's order markup was cut short.");
  return Array.isArray(parsed) ? parsed : [parsed];
}

/** What the page's text alone settles, for the checks that follow. */
export type PageFacts = {
  cardEndings: string[];
  /** The page prints the claimed day without its year, or a mail none. */
  yearInferred: boolean;
  lines: string[];
};

const printedLines = (page: BrowserCommandObservation) =>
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
const amountsIn = (text: string) =>
  [...text.matchAll(MONEY)].map(([, whole, cents, plain, plainCents]) =>
    toCents(
      Number(
        `${(whole ?? plain)!.replaceAll(",", "")}.${cents ?? plainCents ?? 0}`,
      ),
    ),
  );
export const printedAmounts = (text: string) => new Set(amountsIn(text));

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

/** Plain nouns and nothing else, as in "Store Credit & Refunds". */
const MENU_ENTRY =
  /^(?=.*\b(?:refunds|returns|orders)\b)(?:(?:^|,? (?:&|and) |, )(?:store credits?|gift cards?|refunds|returns|rewards|orders)){2,}$/u;
/** A button to ask for a refund. An amount or a progress word on the next line
 * means that someone did ask. */
const REFUND_BUTTON = /^request (?:an? )?(?:item )?refund$/u;
const REFUND_STATE =
  /\d|\b(?:requested|submitted|received|pending|processing|progress|review|approved|accepted|denied|declined|sent|completed?|done)\b/u;
/** What a mail or page about an order taken back, or paid otherwise, is named. */
const UNDONE_TITLE =
  /\b(?:cancel|refund|return)|\bcredit (?:memo|issued)\b|store\s?credit|gift\s?card/iu;
/** Refuse a page that says more than a plain paid order, menu entries aside:
 * a link, or a line with nothing under it. Capture drops some links. Once one
 * final charge paid the whole order, only its title and markup count: a mail
 * about a refund can print that same total. `tenderClean` still refuses what
 * either reading takes for a refund or for other money. */
function refuseCues(page: BrowserCommandObservation, paidWhole: boolean) {
  const jsonLd = documents(page.jsonLdSummary);
  const { title } = page;
  const isUndone = paidWhole && UNDONE_TITLE.test(title);
  if (paidWhole && !isUndone && !pageConflictCues({ title, jsonLd }).length)
    return;
  const isMenu = (line: string, next?: string, afterNext = "") => {
    const own = page.links.filter(({ label }) => words(label) === words(line));
    const isLast = next === undefined ? !page.truncated : next.trim() === "---";
    return (
      MENU_ENTRY.test(words(line)) &&
      (own.length > 0 || (isLast && !printedAmounts(afterNext).size)) &&
      own.every(({ href }) => /^\w+:\/\/[^/]+[^?\d]*$/u.test(href)) &&
      !printedAmounts(next ?? "").size
    );
  };
  const body = page.text.split("\n").filter((line) => line.trim());
  const isButton = (line: string, next = "") =>
    REFUND_BUTTON.test(words(line)) && !REFUND_STATE.test(words(next));
  const text = body
    .filter(
      (line, at) =>
        !isMenu(line, body[at + 1], body[at + 2]) &&
        !isButton(line, body[at + 1]),
    )
    .join("\n");
  const printed = [
    ...printedLines({ ...page, text }),
    ...(page.collapsedItems ?? []),
  ].join("\n");
  const cues = pageConflictCues({
    compactText: withoutRefundPolicy(printed),
    tables: page.tables,
    jsonLd,
  });
  // The shared cues need a word's end. A page can glue the card's code to it.
  if (
    isUndone ||
    cues.length ||
    /\bgift\s?card(?!s)|\bstore\s?credit/iu.test(printed)
  )
    refuse(
      "order_unclear",
      "A page of this order mentions a refund, cancellation, stored value or split payment.",
    );
}

export const orderIdsIn = (text: string) =>
  [...text.matchAll(OTHER_ORDER)].flatMap(([, id]) =>
    /\d/u.test(id!) ? [id!.replace(/[-_/.]+$/u, "")] : [],
  );
/** What a page says of one order. On a list, its rows up to the next order. */
function partAbout(page: BrowserCommandObservation, key: string) {
  const id = words(key);
  if (page.kind !== "order_list")
    return prints(
      words([...printedLines(page), page.jsonLdSummary ?? ""].join(" ")),
      id,
    ) ||
      page.finalUrl
        .split(/[/?&=#]/u)
        .some((part) => normalizeOrderKey(part) === key)
      ? page
      : null;
  let own = false;
  const text = page.text.split("\n").filter((line) => {
    const others = [
      ...orderIdsIn(words(line)),
      ...(page.visibleOrders ?? []).map((entry) => words(entry.orderId)),
    ];
    if (prints(words(line), id)) own = true;
    else if (others.some((other) => prints(words(line), other))) own = false;
    return own;
  });
  const tables = page.tables.map(({ rows }) => ({
    rows: rows.filter((row) => prints(words(row.join(" ")), id)),
  }));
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

/** A weight beside its price per weight. */
const WEIGHED =
  /(?<![\d.,])(\d*\.?\d+)\s?(?:lbs?|pounds?|k?g|grams?|oz|ounces?)\b[^\d$]*\$\s?[\d.,]+\s?(?:\/|per)\s?(?:lb|pound|k?g|gram|oz|ounce)\b/gu;

/** Whether a page prints the order's subtotal on a line of its own, no other
 * sum or balance, and no money besides the order's own amounts. */
export function printsOnly({ lines }: PageFacts, order: BrowserExtractedOrder) {
  const text = lines.join("\n");
  const [own = ""] =
    /^sub[- ]?total:?[ \n]\$? ?[\d,]+\.\d\d$/mu.exec(text) ?? [];
  const known = [
    order.subtotal,
    order.total,
    ...order.lines.flatMap(({ amount, unitPrice }) => [amount, unitPrice]),
    ...order.charges.map(({ amount }) => amount),
  ].map((value) => toCents(value ?? Number.NaN));
  return (
    amountsIn(own)[0] === toCents(order.subtotal ?? Number.NaN) &&
    !/\b(?:(?:sub)?totals?|due|owed|charged|balance|paid)\b/u.test(
      text.replace(own, ""),
    ) &&
    amountsIn(text).every((amount) => known.includes(amount))
  );
}

/** A number right after its label. It may stand on the next line when the label
 * says that it is a number. */
const LABELLED_NUMBER =
  /\b(?:order|invoice|receipt|confirmation)\b(?:[ :#]*\b(?:order|invoice|receipt|confirmation|number|no|num|id|code|ref|reference)\b)*[ :#.()-]*(?:(?<=(?:[:#]|\b(?:number|no|num|id|code|ref|reference))[ .()-]*)\n[ #]*)?(?=[-\p{L}_/.]*\d)([\p{L}\p{N}](?:[-_/.]?[\p{L}\p{N}]){2,})/gu;

/** Whether a line starts with this order number's label, and no label on the
 * page has another number. */
export function isLabelled({ lines }: PageFacts, id: string) {
  const text = lines.join("\n");
  const found = [...text.matchAll(LABELLED_NUMBER)];
  const known = words(id).replace(/^#\s*/u, "");
  return (
    found.every(([, number]) => number === known) &&
    found.some(({ index }) => /(?:^|\n)(?:your )?$/u.test(text.slice(0, index)))
  );
}

/** Whether the page prints this amount anywhere, also in its title. */
export const printsAmount = (page: BrowserCommandObservation, amount: number) =>
  printedAmounts(printedLines(page).join(" ")).has(toCents(amount));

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
    label = says(line) || label;
    // A row named by its price, "3.00 USD" and then "(-$3.00)". Under a name
    // that still waits for its amount it is a charge.
    const [before = "", , next = ""] = rows.slice(Math.max(index - 1, 0));
    const isName =
      !says(line) &&
      printedAmounts(before).size &&
      !says(next) &&
      takesOff(next);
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
      "does_not_add_up",
      `The claim's own amounts disagree: ${what} Check them against the page and change only what you misread.`,
      field,
    );
  const items = sumOf(order.lines);
  const all = items + sumOf(order.charges);
  const off = all - cents(order.total);
  const early = discountBeforeSubtotal(order, lines);
  if (early)
    refuse(
      "does_not_add_up",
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
  /** The day a mail was received, which dates an order that prints no day. */
  receivedOn: string | null = null,
  /** Whether one final charge is all that was paid, and is this total. */
  paidWhole = false,
): PageFacts {
  if (
    page.challenge.detected ||
    page.incomplete ||
    page.truncated ||
    page.kind === "order_list"
  )
    refuse(
      "page_unusable",
      "The stored page is a list, a sign-in challenge or incomplete. Read the order's own page.",
    );
  const jsonLd = documents(page.jsonLdSummary);
  const orderId = order.orderId ?? missing("orderId", "an order number");
  const key = normalizeOrderKey(orderId);
  refuseCues(page, paidWhole);
  for (const other of pages) {
    const part = partAbout(other, key);
    if (part) refuseCues(part, paidWhole);
  }
  const lines = printedLines(page);
  const text = lines.join(" ");
  if (FOREIGN_CURRENCY.test(text) || !/\$|\busd\b/u.test(text))
    refuse("order_unclear", "The page is not in US dollars.", "currency");
  const named = [
    ...jsonLdOrderIds(jsonLd),
    ...(page.visibleOrders ?? []).map((entry) => entry.orderId),
    ...orderIdsIn(text),
  ];
  if (named.some((id) => normalizeOrderKey(id) !== key))
    refuse("order_unclear", "The page names more than one order.", "orderId");
  const markup = orderFromJsonLd(jsonLd);
  if (markup && jsonLdConflicts(markup, claimAsExtraction(order)).length)
    refuse("order_unclear", "The page's own order markup says otherwise.");

  if (!prints(text, words(orderId).replace(/^#\s*/u, "")))
    missing("orderId", "this order number");
  checkOwnSums(order, lines);
  const amounts = printedAmounts(text);
  needsAmounts(amounts, "total", order.total);
  needsAmounts(amounts, "subtotal", order.subtotal);
  needsAmounts(amounts, "payments", ...order.payments.map((one) => one.amount));
  const lone = receivedOn !== null && order.lines.length === 1;
  // A mail's one item can have its name over several lines. The first of them
  // then stands for a title that joins some.
  const printedAs = ({ title, amount: price }: (typeof order.lines)[number]) =>
    prints(text, words(title)) || !lone
      ? words(title)
      : (sameBlock(lines, [tokens(title)], price) ??
        besidePrice(lines, words(title), price) ??
        words(title));
  // Titles and, after each, what the page prints up to the next one.
  const rows = lines
    .join("\n")
    .split(
      standing(
        ...order.lines.map(printedAs).toSorted((a, b) => b.length - a.length),
      ),
    );
  for (const line of order.lines) {
    needsAmounts(amounts, "lines", line.amount, line.unitPrice);
    const title = printedAs(line);
    if (/\b(?:qty|quantity)\b\.?\s*[:x]?\s*\d|\$\s?\d/u.test(words(line.title)))
      missing("lines", "an item's title together with its count or price");
    if (!prints(text, title)) missing("lines", "one of the stated titles");
    if (!endsLine(lines, title))
      missing("lines", "one of the stated titles in full. Its line goes on");
    if (
      lone &&
      // A mail's subject is no line above its item.
      isBelowName(
        printedLines({ ...page, title: "" }),
        tokens(line.title),
        line.amount,
      )
    )
      missing("lines", "that title alone. The item's name stands above it");
    if (line.unit && line.quantity === null && isMeasureUnit(line.unit))
      missing("lines", "how much of a measured item was bought");
    const weights = rows.flatMap((row, at) =>
      words(rows[at - 1] ?? "") === title
        ? [...row.matchAll(WEIGHED)].map(({ 1: weight, index }) => {
            const start = row.lastIndexOf("\n", index) + 1;
            return /^.*(?<!from )\best(?:imated)?\b/u.test(row.slice(start))
              ? null
              : Number(weight);
          })
        : [],
    );
    if (weights.length && !weights.includes(line.quantity ?? Number.NaN))
      missing("lines", "this quantity as an item's final weight");
  }
  for (const charge of order.charges) {
    needsAmounts(amounts, "charges", charge.amount);
    const label = words(charge.label).replace(/[:*\s]+$/u, "");
    if (!prints(text, label) || /\byou(?:'re| are) saving\b/u.test(label))
      missing("charges", "one of the stated charge labels");
    // "$9.95 $0.00" right after a label strikes the first price out. A next row
    // named by its price, "3.00 USD (-$3.00)", does not.
    const struck = `${escapeRegExp(label)}[:*\\s]*(${MONEY.source}) (?:${MONEY.source})(?! (?:usd )?\\(-)`;
    for (const [, price] of text.matchAll(new RegExp(struck, "gu")))
      if (printedAmounts(price!).has(Math.abs(toCents(charge.amount))))
        missing("charges", "one of the stated amounts as a charge");
  }
  // Cash paid at a store never reached the bank, whatever the claim calls it.
  if (order.payments.some(({ label }) => /\bcash\b(?! ?back)/iu.test(label)))
    refuse("order_unclear", "The order was paid in cash.", "payments");
  const unnamed = [...lines.join("\n").matchAll(UNNAMED_CARD)];
  return {
    lines,
    cardEndings: [
      ...new Set([...cardEndingsIn(text), ...unnamed.map((own) => own[1]!)]),
    ],
    yearInferred: claimedDayIsInferred(page, order, receivedOn),
  };
}

const QUESTIONS = {
  isReceipt: "whether the mail shows one whole purchase",
  stands: "whether nothing was cancelled, refunded or paid otherwise",
  listsEveryItem: "whether it lists every item with a price of its own",
} satisfies Record<keyof ReceiptAnswers, string>;

export const isAllYes = (answers: ReceiptAnswers | undefined) =>
  !!answers && Object.values(answers).every((answer) => answer === "yes");

/** Refuse unless this reader of a linked mail says yes to every question. */
export function checkAnswers(
  answers: ReceiptAnswers | undefined,
  reader: string,
) {
  if (!answers)
    return refuse(
      "not_printed",
      "This receipt is linked, so the claim needs its `answers`.",
      "answers",
    );
  for (const key of receiptAnswers.keyof().options)
    if (answers[key] !== "yes")
      refuse(
        "order_unclear",
        `${reader} says "${answers[key]}" on ${QUESTIONS[key]}.`,
        "answers",
      );
}

/**
 * What is left to check in a mail's text once the bank shows one final charge
 * of the claim's total and the mail is linked to no other purchase. Money: the
 * claim adds up, and the mail prints every amount in it, as two readers can
 * both work out the same missing tax. Which order: its number, if it has one. And
 * the booked names, which no other reading confirms, use the mail's own words.
 */
export function checkLinkedMail(
  page: BrowserCommandObservation,
  order: ItemizedOrderClaim,
): PageFacts {
  if (page.truncated)
    refuse("page_unusable", "The stored mail is empty or cut short.");
  checkAnswers(order.answers, "The claim");
  refuseCues(page, true);
  const lines = printedLines(page);
  const text = lines.join(" ");
  if (
    order.orderId !== null &&
    !prints(text, words(order.orderId).replace(/^#\s*/u, ""))
  )
    missing("orderId", "this order number");
  checkOwnSums(order, lines, null);
  const amounts = printedAmounts(text);
  needsAmounts(amounts, "total", order.total);
  // A PDF's text can run two cells together: "PriceOak tray", "$8.00Pine mug".
  const cells = page.text.replace(/(?<=[\p{Ll}\d])(?=\p{Lu}\p{Ll})/gu, " ");
  const printed = new Set(tokens(`${text} ${cells}`).split(" "));
  const needsWords = (field: "lines" | "charges", name: string) =>
    tokens(name)
      .split(" ")
      .every((word) => printed.has(word)) ||
    missing(field, "every word of one of the stated names");
  for (const { title, amount, unitPrice } of order.lines) {
    needsAmounts(amounts, "lines", amount, unitPrice);
    needsWords("lines", title);
  }
  for (const { label, amount } of order.charges) {
    needsAmounts(amounts, "charges", amount);
    needsWords("charges", label);
  }
  return { lines, cardEndings: cardEndingsIn(text), yearInferred: false };
}

/** The days a mail gives its order in short, each null unless it falls in the
 * weeks before the mail came. As everywhere, the month comes first. */
const shortOrderDays = (text: string, receivedOn: string) =>
  [...text.matchAll(SHORT_ORDER_DAY)].map(([, monthDay, ...compact]) => {
    const year = Number(receivedOn.slice(0, 4));
    const read = monthDay
      ? [year, year - 1].map((each) => `${monthDay}/${each}`)
      : [compact.join("-")];
    const first = shiftPlainDate(receivedOn, -ORDER_BANK_MATCH_WINDOW_DAYS);
    return (
      read
        .map(normalizeExtractedDate)
        .find((day) => day && first <= day && day <= receivedOn) ?? null
    );
  });

/**
 * True when the page prints the claimed day as the order's, without a year.
 * The claim is then the latest such day before the page was read, and needs
 * the bank's support. A printed order year always wins.
 */
export function claimedDayIsInferred(
  page: BrowserCommandObservation,
  order: Pick<ItemizedOrderClaim, "orderedAt">,
  receivedOn: string | null = null,
): boolean {
  const orderedAt =
    order.orderedAt ?? receivedOn ?? missing("orderedAt", "an order date");
  const text = printedLines(page).join("\n");
  const plain = text.replace(/(\d)(?:st|nd|rd|th)\b/gu, "$1");
  const days = (pattern: RegExp, year = "") =>
    [...plain.matchAll(pattern)].map((match) => {
      // The nearest line that names a day, so a heading above says nothing.
      const label =
        plain
          .slice(Math.max(0, match.index - 40), match.index)
          .split(/\d/u)
          .at(-1)!
          .split("\n")
          .findLast((line) => ORDER_DAY.test(line) || OTHER_DAY.test(line)) ??
        "";
      const day = normalizeExtractedDate(`${match[0]}${year}`) ?? "";
      const isOther = OTHER_DAY.test(label);
      const isOrderDay = ORDER_DAY.test(label) && !isOther;
      // No order is placed after its mail came. 5/1/2026 can be in January.
      const isLater =
        !isOrderDay &&
        /^\d{4}|[a-z]/u.test(match[0]) &&
        day > (receivedOn ?? "9");
      return { day, isOrderDay, isOtherDay: isOther || isLater };
    });
  const dated = days(FULL_DATE);
  if (dated.some(({ day }) => day === orderedAt)) return false;
  const yearless = days(MONTH_DAY, " 2000");
  const others = [...dated, ...yearless, ...days(NUMERIC_DATE)];
  const short = receivedOn ? shortOrderDays(plain, receivedOn) : [];
  if (short.length && !others.some((day) => day.isOrderDay)) {
    if (short.every((day) => day === orderedAt)) return true;
    missing("orderedAt", "this order date");
  }
  if (receivedOn && others.every((day) => day.isOtherDay)) {
    if (orderedAt === receivedOn) return true;
    refuse(
      "not_printed",
      `The mail prints no such order date. It was received on ${receivedOn}.`,
      "orderedAt",
    );
  }
  const first =
    receivedOn && shiftPlainDate(receivedOn, -ORDER_BANK_MATCH_WINDOW_DAYS);
  const near = dated.flatMap(({ day, isOtherDay }) =>
    first && !isOtherDay && first <= day && day <= receivedOn ? [day] : [],
  );
  if (near.length && !others.some((day) => day.isOrderDay))
    missing("orderedAt", `this order date, but ${uniq(near).join(", ")}`);
  const [year = "", ...monthDay] = orderedAt.split("-");
  const readOn = page.observedAt.slice(0, 10);
  // 2000 is a leap year, so every printed month and day is a real one.
  if (
    dated.some(
      ({ day, isOrderDay }) =>
        isOrderDay || day?.slice(5) === monthDay.join("-"),
    ) ||
    !yearless.some(
      ({ day, isOrderDay }) =>
        isOrderDay && day === `2000-${monthDay.join("-")}`,
    ) ||
    orderedAt > readOn ||
    `${Number(year) + 1}-${monthDay.join("-")}` <= readOn
  )
    missing("orderedAt", "this order date");
  return true;
}

/** Pair every entry with one of its own on the other side, or fail. */
function sameEntries<T>(
  left: readonly T[],
  right: readonly T[],
  same: (left: T, right: T) => boolean,
) {
  const rest = [...right];
  return (
    left.length === right.length &&
    left.every((entry) => {
      const index = rest.findIndex((other) => same(entry, other));
      return index >= 0 && rest.splice(index, 1).length === 1;
    })
  );
}

/**
 * One reading may add the variant the page prints on the line under the item's
 * name. That line must label the variant: "Color: Navy" may follow the shirt,
 * but "Mug" above "Warmer / Coaster" is not the "Mug Warmer / Coaster".
 */
function sameTitle(lines: readonly string[], left: string, right: string) {
  const [short, long] = [tokens(left), tokens(right)].toSorted(
    (a, b) => a.length - b.length,
  );
  if (!short) return false;
  return (
    short === long ||
    lines.some(
      (line, index) =>
        tokens(line) === short &&
        VARIANT_LINE.test(lines[index + 1] ?? "") &&
        tokens(`${line} ${lines[index + 1]}`) === long,
    )
  );
}

/** The lines right above this price, for each line they can start at. */
const blocksAbove = (lines: readonly string[], price: number | null) => {
  const printed = lines.map(tokens);
  return printed.flatMap((first, start) => {
    const near = lines.slice(start, start + 5).map(printedAmounts);
    const end = near.findIndex((amounts) => amounts.size > 0);
    return first &&
      printed.indexOf(first) === start &&
      near[end]?.has(toCents(price ?? Number.NaN))
      ? [
          {
            line: lines[start]!,
            first,
            block: printed.slice(start, start + end),
          },
        ]
      : [];
  });
};
/** Whether a line only repeats the opening words of another. */
const opens = (line: string, first: string) =>
  `${first} `.startsWith(`${line} `);
/** Every title some of these lines make, in order, from one that `starts`. */
const titlesOf = (block: string[], starts: (line: string) => boolean) => {
  let titles: string[] = [];
  for (const line of block)
    titles = [
      ...titles.flatMap((title) => [title, `${title} ${line}`]),
      ...(starts(line) ? [line] : []),
    ];
  return titles;
};

/**
 * A mail can print its one item's name over several lines, right above the
 * price: up to three, and a renewal date. Both titles must be some of those
 * lines, in order, from the first one on, or from one that only repeats its
 * opening words. A longer title that is also printed on one line can be another
 * item. Returns that first line.
 */
const sameBlock = (
  lines: readonly string[],
  titles: string[],
  price: number | null,
) =>
  blocksAbove(lines, price).find(({ first, block }) => {
    const names = titlesOf(block, (line) => opens(line, first));
    return titles.every(
      (title) =>
        names.includes(title) &&
        (opens(title, first) || !lines.map(tokens).includes(title)),
    );
  })?.line;

/**
 * A mail can print its one item's price between the two lines of its name. The
 * title must be all of both. Returns the first, unless the second has a price,
 * on its line or alone under it, and so can be another item.
 */
const besidePrice = (
  lines: readonly string[],
  title: string,
  price: number | null,
) => {
  const names = lines.map((line) => line.replace(MONEY, "").trim());
  return names.find(
    (name, at) =>
      `${name} ${lines[at + 1] ?? ""}` === title &&
      [...printedAmounts(lines[at]!)].join() ===
        `${toCents(price ?? Number.NaN)}` &&
      !printedAmounts(lines[at + 1]!).size &&
      names[at + 2] !== "",
  );
};

/**
 * Whether a mail's one item has its name above this title: a line, and under it
 * a shorter one that repeats its opening words. Any other line above can be a
 * heading or the store.
 */
const isBelowName = (
  lines: readonly string[],
  title: string,
  price: number | null,
) =>
  blocksAbove(lines, price).some(
    ({ first, block: [, repeat = "", ...rest] }) =>
      repeat !== "" &&
      repeat !== first &&
      opens(repeat, first) &&
      titlesOf(rest, () => true).includes(title),
  );

/**
 * Both labels name one charge. They may differ only in the words of a charge:
 * "Shipping" is "Shipping & handling", and is not "Shipping boxes".
 */
const sameCharge = (left: string, right: string) => {
  const [a, b] = [tokens(left), tokens(right)];
  if (a === b) return a !== "";
  const [named, others] = [a.split(" "), b.split(" ")];
  return (
    // A state's code is a charge's word too: "CA sales tax".
    [...named, ...others].every(
      (word) => CHARGE_WORDS.has(word) || /^[a-z]{2}$/u.test(word),
    ) &&
    named.some(
      (word) =>
        word !== "and" && CHARGE_WORDS.has(word) && others.includes(word),
    )
  );
};

type Line = BrowserExtractedOrder["lines"][number];
/** Whether a claim has all words of the title read in a row, or is its opening
 * words. A variant alone is neither. */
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
  readings: readonly BrowserExtractedOrder[],
) =>
  readings.every(
    ({ payments }) =>
      payments.length > 0 &&
      payments.every((payment) => {
        const given = endingsOf(payment);
        return given.length > 0 && given.every((ending) => ending === card);
      }),
  );

const agree = (
  field: ItemizationField,
  same: boolean,
  where: () => string = () => field,
) =>
  same ||
  refuse(
    "readings_disagree",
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
export const sharedUnit = (line: Line, others: readonly Line[]) =>
  others.some(
    (other) => sameLine(line, other) && unitOf(line) === unitOf(other),
  )
    ? line.unit
    : null;

/**
 * Refuse unless both readings of a linked mail have the same items, each with
 * its count, unit and price. Names count as the same only to the letter, as
 * 1 mΩ is not 1 MΩ. Otherwise `pair` asks a model which item is which, and each
 * must have one of its own on the other side. The one item of both is the same
 * by its price and count, whatever its names. Returns the claimed items as they
 * are booked: with a unit only where both give it, and with the claim's name,
 * unless only the other reader's stands in the mail's text as one phrase.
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
  agree(
    "lines",
    sameEntries(
      claimed,
      read,
      (own, other) => own.title === other.title && sameLine(own, other),
    ) ||
      (sameEntries(claimed, read, sameLine) &&
        (isOnly || ((pairs = await pair()), holds()))),
    () => "the items and which has which price, count and unit",
  );
  const printed = plain(text);
  return claimed.map((line, at) => {
    const pair = pairs.find(({ a }) => a === at + 1);
    const other = pair
      ? read[Number(pair.b) - 1]!
      : read.find((one) => one.title === line.title && sameLine(line, one))!;
    const title = [line.title, other.title].find((name) =>
      prints(printed, plain(name)),
    );
    return {
      ...line,
      title: title ?? line.title,
      unit: sharedUnit(line, [other]),
    };
  });
}

/**
 * Refuse unless both readings of a linked mail are of one order with the same
 * total and charges. `checkSameItems` compares its items.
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
    claimed.orderId === null
      ? !short
      : sameOrderId(claimed.orderId, read.orderId) ||
          (isNumberKnown &&
            (!short ||
              // A mail can print the full number and also its opening alone.
              (short.length >= 8 &&
                normalizeOrderKey(claimed.orderId).startsWith(short) &&
                prints(lines.join("\n"), words(short))))),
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
 * Refuse unless both readings are one order, paid with a card on the page.
 * Returns whether one of them gives no payment, which only one final charge of
 * the whole total can stand for.
 */
export function checkReadingsAgree(
  claimed: BrowserExtractedOrder,
  read: BrowserExtractedOrder,
  { lines, cardEndings }: PageFacts,
  mailed = false,
): boolean {
  const lone = mailed && claimed.lines.length === 1;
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
    sameTitle(lines, left.title, right.title) ||
    (lone &&
      sameBlock(lines, [left.title, right.title].map(tokens), left.amount) !==
        undefined);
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
  agree(
    "lines",
    sameEntries(claimed.lines, read.lines, (left, right) =>
      parts.every(([, same]) => same(left, right)),
    ),
    lineAtOdds,
  );
  agree(
    "charges",
    sameEntries(
      charged(claimed),
      charged(read),
      (left, right) =>
        left.kind === right.kind &&
        sameCharge(left.label, right.label) &&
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
  return isOneSided;
}
