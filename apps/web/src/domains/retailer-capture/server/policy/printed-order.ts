import type { BrowserCommandObservation } from "@cubby/schemas/browser-repair";
import type {
  ItemizationField,
  ItemizationRefusal,
  ItemizedOrderClaim,
} from "@cubby/schemas/purchase-itemization";
import { escapeRegExp } from "es-toolkit";

import { normalizeOrderKey } from "~/domains/purchase-money/server/policy/order-identity";
import type { BrowserExtractedOrder } from "~/server/ai/policy/prompts/browser-clip";

import {
  claimAsExtraction,
  jsonLdConflicts,
  jsonLdOrderIds,
  normalizeExtractedDate,
  orderFromJsonLd,
  pageConflictCues,
} from "./ai-receipt-extraction";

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
const words = (value: string) =>
  value
    .normalize("NFKC")
    .replace(/[\u2018\u2019]/gu, "'")
    .replace(/[\u201C\u201D]/gu, '"')
    .replace(/[\u2010-\u2015\u2212]/gu, "-")
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .trim();
const tokens = (value: string) =>
  words(value)
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .join(" ");

/** `value` stands in `text` on its own, not inside a longer word or number. */
const prints = (text: string, value: string) =>
  value !== "" &&
  new RegExp(
    `(?<![\\p{L}\\p{N}]|[\\p{L}\\p{N}][-_/.])${escapeRegExp(value)}(?![-_/.]?[\\p{L}\\p{N}])`,
    "u",
  ).test(text);

const MONEY =
  /(?<![\d.,])(?:\$\s?(\d[\d,]*)(?:\.(\d{1,2}))?|(\d[\d,]*)\.(\d{2}))(?![\d%]|[.,]\d)/gu;
const MONTH = "(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?";
const FULL_DATE = new RegExp(
  `\\d{4}-\\d{2}-\\d{2}|${MONTH}\\s\\d{1,2},?\\s\\d{4}|\\d{1,2}\\s${MONTH},?\\s\\d{4}|\\d{1,2}/\\d{1,2}/\\d{4}`,
  "gu",
);
const MONTH_DAY = new RegExp(
  `${MONTH}\\s\\d{1,2}(?!\\d|,?\\s\\d{4})|\\d{1,2}\\s${MONTH}(?!,?\\s\\d{4})`,
  "gu",
);
const FOREIGN_CURRENCY =
  /[\u20AC\u00A3\u00A5\u20B9]|\b(?:cad|aud|nzd|sgd|hkd|mxn|eur|gbp|jpy)\b|(?:\bca|\bau|\bnz|\bhk|\bmx|(?<![\p{L}])[cas])\$/u;
const OTHER_ORDER =
  /(?<!purchase )\border\s*(?:(?:number|no\.?|num|id)\b\s*[:#]*|[:#]+)\s*([\p{L}\p{N}][-\p{L}\p{N}_/.]{2,})/gu;
/** Four digits a payment prints: after "ending in", a card's name or a mask. */
const CARD_ENDINGS = [
  /\b(?:ending|ends)(?: (?:in|with))?[\s:*x\u2022\u00B7.-]*(\d{4})(?!\d)/gu,
  /\b(?:visa|master ?card|amex|american express|discover|debit|credit|card)(?: card)?(?: (?:number|no\.?))?[\s:#([*x\u2022\u00B7.-]*(?<!\d)(\d{4})(?!\d|[-/.,]\d)/gu,
  /(?:[*\u2022\u00B7]{2,}|(?<![\p{L}\p{N}])x{3,}|\.{3})[\s-]*(\d{4})(?!\d)/gu,
];

const REFUND_POLICY =
  /\bif\b[^.]*\bfor a (?:full |partial )?refund\b|\b(?:must|can|may|should) (?:not )?be (?:returned|refunded|cancell?ed)\b/iu;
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
  /** The page prints the claimed day without its year. */
  yearInferred: boolean;
  lines: string[];
};

/** Refuse what needs no second reading: the page's state and unprinted values. */
export function checkStoredPage(
  page: BrowserCommandObservation,
  order: ItemizedOrderClaim,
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
  const printed = [page.title, ...page.headings, page.text];
  const cues = pageConflictCues({
    compactText: withoutRefundPolicy(
      [...printed, ...(page.collapsedItems ?? [])].join("\n"),
    ),
    tables: page.tables,
    jsonLd,
  });
  const lines = [
    ...printed,
    ...page.tables.flatMap((table) => [
      table.caption ?? "",
      ...table.rows.map((row) => row.join(" ")),
    ]),
  ]
    .flatMap((text) => text.split("\n"))
    .map(words)
    .filter(Boolean);
  const text = lines.join(" ");
  // The shared cues need a word's end. A page can glue the card's code to it.
  if (cues.length || /\bgift ?card(?!s)|\bstore ?credit/u.test(text))
    refuse(
      "order_unclear",
      "The page mentions a refund, cancellation, stored value or split payment.",
    );
  if (FOREIGN_CURRENCY.test(text) || !/\$|\busd\b/u.test(text))
    refuse("order_unclear", "The page is not in US dollars.", "currency");
  const key = normalizeOrderKey(order.orderId);
  const named = [
    ...jsonLdOrderIds(jsonLd),
    ...(page.visibleOrders ?? []).map((entry) => entry.orderId),
    ...[...text.matchAll(OTHER_ORDER)].flatMap(([, id]) =>
      /\d/u.test(id!) ? [id!.replace(/[-_/.]+$/u, "")] : [],
    ),
  ];
  if (named.some((id) => normalizeOrderKey(id) !== key))
    refuse("order_unclear", "The page names more than one order.", "orderId");
  const markup = orderFromJsonLd(jsonLd);
  if (markup && jsonLdConflicts(markup, claimAsExtraction(order)).length)
    refuse("order_unclear", "The page's own order markup says otherwise.");

  if (!prints(text, words(order.orderId).replace(/^#\s*/u, "")))
    missing("orderId", "this order number");
  const amounts = new Set(
    [...text.matchAll(MONEY)].map(([, whole, cents, plain, plainCents]) =>
      toCents(
        Number(
          `${(whole ?? plain)!.replaceAll(",", "")}.${cents ?? plainCents ?? 0}`,
        ),
      ),
    ),
  );
  const amount = (field: ItemizationField, ...values: (number | null)[]) => {
    for (const value of values)
      if (value && !amounts.has(Math.abs(toCents(value))))
        missing(field, "one of the stated amounts");
  };
  amount("total", order.total);
  amount("subtotal", order.subtotal);
  amount("payments", ...order.payments.map((payment) => payment.amount));
  for (const line of order.lines) {
    amount("lines", line.amount, line.unitPrice);
    const title = words(line.title);
    if (/\b(?:qty|quantity)\b\.?\s*[:x]?\s*\d|\$\s?\d/u.test(title))
      missing("lines", "an item's title together with its count or price");
    if (!prints(text, title)) missing("lines", "one of the stated titles");
  }
  for (const charge of order.charges) {
    amount("charges", charge.amount);
    if (!prints(text, words(charge.label).replace(/[:*\s]+$/u, "")))
      missing("charges", "one of the stated charge labels");
  }
  // Cash paid at a store never reached the bank, whatever the claim calls it.
  if (order.payments.some(({ label }) => /\bcash\b(?! ?back)/iu.test(label)))
    refuse("order_unclear", "The order was paid in cash.", "payments");
  return {
    lines,
    yearInferred: claimedYearIsInferred(text, page, order),
    cardEndings: CARD_ENDINGS.flatMap((pattern) =>
      [...text.matchAll(pattern)].map((match) => match[1]!),
    ),
  };
}

/**
 * True when the page prints the claimed day without a year. The claim is then
 * the latest such day before the page was read, and needs the bank's support.
 */
function claimedYearIsInferred(
  text: string,
  page: BrowserCommandObservation,
  { orderedAt }: ItemizedOrderClaim,
): boolean {
  const plain = text.replace(/(\d)(?:st|nd|rd|th)\b/gu, "$1");
  const days = (pattern: RegExp, year = "") =>
    [...plain.matchAll(pattern)].map(([day]) =>
      normalizeExtractedDate(`${day}${year}`),
    );
  if (days(FULL_DATE).includes(orderedAt)) return false;
  const [year = "", ...monthDay] = orderedAt.split("-");
  const readOn = page.observedAt.slice(0, 10);
  // 2000 is a leap year, so every printed month and day is a real one.
  if (
    !days(MONTH_DAY, " 2000").includes(`2000-${monthDay.join("-")}`) ||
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
 * One reading may add the variant the page prints on the two lines under the
 * item's name. The shorter title must then be that name on a line of its own:
 * "Navy / M" is not the shirt, and "Pine mug" is not the "Pine mug lid".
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
        `${tokens(lines.slice(index, index + 3).join(" "))} `.startsWith(
          `${long} `,
        ),
    )
  );
}

/** Refuse unless both readings are one order. Returns the cards they give. */
export function checkReadingsAgree(
  claimed: BrowserExtractedOrder,
  read: BrowserExtractedOrder,
  { lines, yearInferred }: PageFacts,
): string[] {
  const agree = (field: ItemizationField, same: boolean) =>
    same ||
    refuse(
      "readings_disagree",
      `A second reading of the stored page does not agree on ${field}. Check it against the page.`,
      field,
    );
  const cents = (left: number | null, right: number | null) =>
    left !== null && right !== null && toCents(left) === toCents(right);
  const key = normalizeOrderKey(claimed.orderId ?? "");
  agree("orderId", key !== "" && key === normalizeOrderKey(read.orderId ?? ""));
  const from = yearInferred ? 5 : 0;
  const day = normalizeExtractedDate(read.orderedAt)?.slice(from, 10);
  agree("orderedAt", day === claimed.orderedAt?.slice(from));
  agree("currency", claimed.currency === read.currency?.trim().toUpperCase());
  agree("total", cents(claimed.total, read.total));
  agree(
    "subtotal",
    claimed.subtotal === null ||
      read.subtotal === null ||
      cents(claimed.subtotal, read.subtotal),
  );
  const unit = (value: string | null) => value?.trim().toLowerCase() || null;
  agree(
    "lines",
    sameEntries(
      claimed.lines,
      read.lines,
      (left, right) =>
        sameTitle(lines, left.title, right.title) &&
        cents(left.amount, right.amount) &&
        (left.quantity ?? 1) === (right.quantity ?? 1) &&
        unit(left.unit) === unit(right.unit),
    ),
  );
  const charged = ({ charges }: BrowserExtractedOrder) =>
    charges.filter((charge) => toCents(charge.amount) !== 0);
  agree(
    "charges",
    sameEntries(
      charged(claimed),
      charged(read),
      (left, right) =>
        left.kind === right.kind && cents(left.amount, right.amount),
    ),
  );
  const tender = (value: string) => (value === "wallet" ? "card" : value);
  agree(
    "payments",
    claimed.payments.length > 0 &&
      sameEntries(
        claimed.payments,
        read.payments,
        (left, right) =>
          tender(left.tender) === tender(right.tender) &&
          cents(left.amount, right.amount) &&
          left.cardLastFour === right.cardLastFour,
      ),
  );
  return [...claimed.payments, ...read.payments].flatMap(({ cardLastFour }) =>
    cardLastFour ? [cardLastFour] : [],
  );
}
