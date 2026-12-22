import type { BrowserCommandObservation } from "@cubby/schemas/browser-repair";
import type {
  ItemizationRefusal,
  ItemizedOrderClaim,
} from "@cubby/schemas/purchase-itemization";
import { escapeRegExp } from "es-toolkit";

import { normalizeOrderKey } from "~/domains/purchase-money/server/policy/order-identity";
import type { BrowserExtractedOrder } from "~/server/ai/policy/prompts/browser-clip";

import {
  jsonLdOrderIds,
  normalizeExtractedDate,
  pageConflictCues,
} from "./ai-receipt-extraction";
import {
  amountsIn,
  cleanText,
  labelRole,
  pagePayments,
  readPrintedPage,
  summaryAbove,
  type ChargeKind,
  type PageRow,
  type PrintedPage,
} from "./printed-page";

/**
 * The server's own reading of an itemization claim against the page Chrome
 * sent. The page's labelled summary is the anchor: each stated value must
 * stand beside its own label, the items must add up to that summary, and no
 * other printed price may be left unexplained. Nothing here trusts the agent
 * or repairs its reading.
 */

export type PrintedOrderRefusal = {
  reason: ItemizationRefusal;
  detail: string;
};

/** What the page proves, and what the recorded payment must still support. */
export type PrintedOrderProof = {
  /** The card endings the page labels as a payment. */
  cardEndings: string[];
  /** The page prints the order's month and day without a year. */
  yearInferred: boolean;
  /** The page names one payment but not its amount. */
  tenderInferred: boolean;
};

type Page = Pick<
  BrowserCommandObservation,
  | "title"
  | "headings"
  | "text"
  | "tables"
  | "collapsedItems"
  | "jsonLdSummary"
  | "visibleOrders"
  | "incomplete"
  | "challenge"
  | "truncated"
  | "observedAt"
>;

/** A refusal while proving a claim. `provePrintedOrder` returns it. */
class Unproven extends Error {
  constructor(
    readonly reason: ItemizationRefusal,
    readonly detail: string,
  ) {
    super(detail);
  }
}
const refuse = (reason: ItemizationRefusal, detail: string): never => {
  throw new Unproven(reason, detail);
};
const missing = (what: string) =>
  refuse("not_printed", `The stored page does not print ${what}.`);
const short = (value: string) => `"${value.slice(0, 120)}"`;
const dollars = (cents: number) =>
  `${cents < 0 ? "-" : ""}$${Math.floor(Math.abs(cents) / 100)}.${String(Math.abs(cents) % 100).padStart(2, "0")}`;
const toCents = (value: number) => Math.round(value * 100);
const words = (value: string) => cleanText(value).replace(/\s+/gu, " ").trim();

/**
 * Give each claim an option of its own. Returns the first claim that could
 * only have one by sharing it, or null when every claim got one.
 */
function unassigned<Claim, Option>(
  claims: readonly Claim[],
  options: readonly Option[],
  fits: (claim: Claim, option: Option) => boolean,
): Claim | null {
  const owner = new Map<number, number>();
  const place = (claim: number, tried: Set<number>): boolean =>
    options.some((option, index) => {
      if (tried.has(index) || !fits(claims[claim]!, option)) return false;
      tried.add(index);
      const current = owner.get(index);
      if (current !== undefined && !place(current, tried)) return false;
      owner.set(index, claim);
      return true;
    });
  return claims.find((_, index) => !place(index, new Set())) ?? null;
}

const ORDER_LABEL =
  "(?:order|confirmation|receipt|transaction|invoice)(?:\\s*(?:number|no\\.?|num|id|code|ref(?:erence)?))?";

/** The stated number stands right behind words that name it an order. */
function checkOrderNumber(text: string, page: Page, order: ItemizedOrderClaim) {
  const id = words(order.orderId).replace(/^#\s*/u, "");
  const own = new RegExp(
    `\\b${ORDER_LABEL}\\s*[:#]*\\s*${escapeRegExp(id)}(?![-_/.]?[\\p{L}\\p{N}])`,
    "u",
  );
  if (!/\d/u.test(id) || (id.length < 5 && !hasMarkedId(text, id)))
    return missing("this order number as an order number");
  if (!own.test(text)) missing("this order number as an order number");
  const key = normalizeOrderKey(order.orderId);
  const others = [
    ...(jsonLdOrderIds(documents(page.jsonLdSummary)) ?? []),
    ...(page.visibleOrders ?? []).map((entry) => entry.orderId),
    ...[
      ...text.matchAll(
        /(?<!purchase )\border\s*(?:(?:number|no\.?|num|id)\b\s*[:#]*|[:#]+)\s*([\p{L}\p{N}][-\p{L}\p{N}_/.]{2,})/gu,
      ),
    ].flatMap((match) =>
      /\d/u.test(match[1]!) ? [match[1]!.replace(/[-_/.]+$/u, "")] : [],
    ),
  ].filter((other) => normalizeOrderKey(other) !== key);
  if (others.length)
    refuse("order_unclear", "The page names more than one order.");
}

/** A short number counts only behind `#`, `:` or a word such as "number". */
const hasMarkedId = (text: string, id: string) =>
  new RegExp(
    `\\b(?:order|receipt|invoice)\\s*(?:(?:number|no\\.?|num|id)\\b\\s*[:#]*|[:#]+)\\s*${escapeRegExp(id)}(?![-_/.]?[\\p{L}\\p{N}])`,
    "u",
  ).test(text);

const MONTH = "(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?";
const FULL_DATE = `\\d{4}-\\d{2}-\\d{2}|${MONTH}\\s+\\d{1,2},?\\s+\\d{4}|\\d{1,2}\\s+${MONTH},?\\s+\\d{4}|\\d{1,2}/\\d{1,2}/\\d{4}`;
const MONTH_DAY = `${MONTH}\\s+\\d{1,2}(?!\\d|,?\\s+\\d{4})|\\d{1,2}\\s+${MONTH}(?!,?\\s+\\d{4})`;
const PLACED =
  "\\border(?:ed)?(?:\\s+(?:was\\s+)?(?:placed|date|time))|\\bordered|\\b(?:date|time)\\s+(?:ordered|placed|of\\s+(?:order|purchase))|\\bplaced|\\bpurchased?(?:\\s+date)?|\\btransaction\\s+date";
const CONFIRMED =
  "\\bconfirm(?:ed|ation)(?:\\s+date)?|\\b(?:receipt|invoice)\\s+date";
const JOINER =
  "\\s*[:-]?\\s*(?:(?:on|at)\\s+)?(?:(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*\\.?,?\\s+)?";

/**
 * The order date beside its own label. Returns true when the page prints no
 * year: then the claim must be the latest such day the page could mean, and
 * the caller must find the recorded payment in support of it.
 */
function checkOrderDate(
  text: string,
  page: Page,
  order: ItemizedOrderClaim,
): boolean {
  const plain = text.replace(/(\d)(?:st|nd|rd|th)\b/gu, "$1");
  const id = escapeRegExp(words(order.orderId).replace(/^#\s*/u, ""));
  const labels = [
    // A header prints the date on its own line right under the order number.
    `${PLACED}|\\border\\s*#?\\s*${id}(?=\\s+(?:${FULL_DATE}|${MONTH_DAY})(?:,?\\s+(?:at\\s+)?\\d{1,2}:\\d{2}\\s*(?:[ap]m)?)?\\s*\\n)`,
    CONFIRMED,
  ];
  const read = (label: string, date: string) =>
    [...plain.matchAll(new RegExp(`(?:${label})${JOINER}(${date})`, "gu"))].map(
      (match) => match[1]!,
    );
  for (const label of labels) {
    const days = new Set(
      read(label, FULL_DATE).map((day) => normalizeExtractedDate(day)),
    );
    if (!days.size) continue;
    if (days.size > 1 || !days.has(order.orderedAt)) missing("this order date");
    return false;
  }
  const [year = "", ...monthDay] = order.orderedAt.split("-");
  // 2000 is a leap year, so every printed month and day is a real one.
  const days = new Set(
    labels
      .flatMap((label) => read(label, MONTH_DAY))
      .map((day) => normalizeExtractedDate(`${day} 2000`)),
  );
  const following = `${Number(year) + 1}-${monthDay.join("-")}`;
  const readOn = page.observedAt.slice(0, 10);
  if (
    days.size !== 1 ||
    !days.has(`2000-${monthDay.join("-")}`) ||
    order.orderedAt > readOn ||
    following <= readOn
  )
    missing("this order date");
  return true;
}

type Block = {
  title: string;
  start: number;
  /** The title's last line, and what that line prints behind it. */
  titleEnd: number;
  rest: string;
  /** Prices printed together under this title, before any other text. */
  prices: readonly number[];
  /** The line behind the last of them. */
  priced: number;
  end: number;
  own: readonly number[];
};

/** Lines about an item or its order that stand where a title could. */
const NOT_A_TITLE =
  /^(?:(?:sold|fulfilled|shipped|ships) (?:by|to|from|on|and)\b|(?:shipping|delivery|return|billing) (?:address|method|speed|policy|window)\b|deliver(?:ed|y by)\b|arriv(?:es|ing|ed)\b|returns? (?:items?|or replace)\b|track (?:package|shipment|order)\b|buy (?:it )?again\b|get product support\b|order(?:s|ed)?(?: (?:date|details|id|info|items|number|placed|receipt|summary|totals?)\b|\s*[:#]|$)|confirmation (?:date|number)\b|item (?:number|ref|info|value)\b|(?:sku|lead time|condition|size|colou?r|shipping|delivery|returns?)\s*:|view (?:receipt|order|invoice|details)\b|your (?:package|order)\b|(?:qty|quantity|items?|products?|description|subtotal)$)/u;
/** The most lines a store prints between a title and its price. */
const PRICE_REACH = 8;

const TITLE_LEAD =
  /^(?:(\d{1,4})\s*[x\u00D7]\s+|[-*\u2022\u00B7]\s*|item:\s*)/u;
const TITLE_TAIL =
  /^(?:\s*$|\s*[,|:;([\u2022\u00B7/]|\s+-\s|\s+(?:qty|quantity)\b|\s+[x\u00D7]\s?\d|\s+(?:\d{1,4}\s+)?(?:usd\s*)?\$|\s+(?:\d{1,4}\s+)?\d[\d,]*\.\d{2}(?!\d))/u;

/** Where line `at` starts printing `title`, whole: its end and what follows. */
function titleAt(lines: readonly string[], at: number, title: string) {
  const lead = TITLE_LEAD.exec(lines[at]!);
  for (const [skip, count] of [
    [0, null],
    ...(lead ? [[lead[0].length, lead[1] ?? null] as const] : []),
  ] as const) {
    let printed = lines[at]!.slice(skip);
    let end = at;
    while (
      printed.length < title.length &&
      title.startsWith(`${printed} `) &&
      lines[end + 1]
    )
      printed += ` ${lines[++end]!}`;
    if (!printed.startsWith(title)) continue;
    const rest = printed.slice(title.length);
    if (TITLE_TAIL.test(rest))
      return { end, rest, count: count === null ? null : Number(count) };
  }
  return null;
}

const COUNTS = [
  /\b(?:qty|quantity)\.?\s*[:x\u00D7]?\s*(\d+(?:\.\d+)?)/gu,
  /^(\d{1,4})\s*[x\u00D7](?=\s*(?:\$|$))/gu,
  /(?:^|\s)[x\u00D7]\s?(\d{1,4})(?=\s*(?:$|\$|usd|\d+\.\d{2}))/gu,
  /(?:^|\s)(\d{1,4})\s*@\s*\$/gu,
  /\$[\d,.]+\s*[x\u00D7]\s*(\d{1,4})\s*$/gu,
];
const countsIn = (line: string, bare: boolean) => [
  ...COUNTS.flatMap((pattern) =>
    [...line.matchAll(pattern)].map((match) => Number(match[1])),
  ),
  ...(bare && /^\d{1,3}$/u.test(line) ? [Number(line)] : []),
];

/** Every place the page prints a claimed title as an item of the order. */
function itemBlocks(
  page: PrintedPage,
  order: ItemizedOrderClaim,
  summary: { start: number; end: number },
): (Block & { counts: readonly number[] | null })[] {
  const { lines, rows } = page;
  const titles = [...new Set(order.lines.map((line) => words(line.title)))]
    // "Milk" inside a stated "Milk, whole" prints only the longer title.
    .toSorted((a, b) => b.length - a.length);
  const spots = lines.flatMap((_, index) => {
    if (!page.inOrder(index)) return [];
    if (index >= summary.start && index <= summary.end) return [];
    for (const title of titles) {
      const found = titleAt(lines, index, title);
      if (found) return [{ title, start: index, ...found }];
    }
    return [];
  });
  const blocks = spots.map((spot, position) => {
    const isStop = (index: number) =>
      index === spots[position + 1]?.start ||
      (index >= summary.start && spot.start < summary.start) ||
      !page.inOrder(index) ||
      page.headings.has(lines[index]!);
    let end = spot.end + 1;
    while (end < lines.length && !isStop(end)) end++;
    const prices = amountsIn(spot.rest).map(({ cents }) => cents);
    const own = [
      ...(spot.count === null ? [] : [spot.count]),
      ...countsIn(spot.rest, false),
    ];
    let priced = spot.end + 1;
    // A count is surely this item's only when one of its prices follows it.
    const unplaced: number[] = [];
    let first: PageRow | null = null;
    for (let index = priced; index < end; index++) {
      if (!prices.length && index - spot.end > PRICE_REACH) break;
      const row = rows.find((entry) => entry.end >= index);
      const amounts = amountsIn(lines[index]!);
      // The first price may stand behind a variant or seller. After it, only
      // an unlabelled one or one with a price label is still this item's.
      const isPrice =
        row !== undefined &&
        row.start <= index &&
        (row.label === null ||
          row.role !== null ||
          row === first ||
          (!prices.length && amounts.length > 0));
      const counts = countsIn(lines[index]!, true);
      if (isPrice) {
        if (amounts.length) first ??= row;
        prices.push(...amounts.map(({ cents }) => cents));
        own.push(...unplaced.splice(0), ...counts);
        priced = index + 1;
      } else if (counts.length) unplaced.push(...counts);
      else if (prices.length) break;
    }
    return { ...spot, titleEnd: spot.end, prices, own, priced, end };
  });
  // An image caption or link can print a title again before its own row.
  const kept = blocks.filter(
    (block, index) =>
      !(!block.prices.length && blocks[index + 1]?.title === block.title),
  );
  return withCounts(lines, kept);
}

/**
 * A store prints a count before every title or after every price, never both.
 * A count between two items belongs to the side the page's edges show, and
 * to neither when they do not: null then, and the claim is refused.
 */
function withCounts<T extends Block>(
  lines: readonly string[],
  blocks: readonly T[],
) {
  const leading = blocks.map((block, index) => {
    const from = Math.max(block.start - 3, blocks[index - 1]?.priced ?? 0);
    return lines.slice(from, block.start).flatMap((line, offset) =>
      countsIn(line, from + offset === block.start - 1).map((count) => ({
        count,
        line: from + offset,
      })),
    );
  });
  const trailing = blocks.map((block) =>
    lines.slice(block.priced, block.end).flatMap((line, offset) =>
      countsIn(line, offset === 0).map((count) => ({
        count,
        line: block.priced + offset,
      })),
    ),
  );
  const before = Boolean(leading[0]?.length);
  const after = Boolean(trailing.at(-1)?.length);
  const between = blocks.map(
    (_, index) =>
      new Set(
        [...leading[index]!, ...trailing[index]!].map((entry) => entry.line),
      ).size,
  );
  const unclear =
    (before && after) || (!before && !after && between.some((n) => n > 0));
  return blocks.map((block, index) => {
    const side = before ? leading[index]! : after ? trailing[index]! : [];
    // Under a leading layout every trailing count must lead the next item.
    const stray =
      before &&
      trailing[index]!.some(
        (entry) =>
          !leading[index + 1]?.some((other) => other.line === entry.line),
      );
    return {
      ...block,
      counts:
        unclear || stray
          ? null
          : [...new Set([...block.own, ...side.map(({ count }) => count)])],
    };
  });
}

const lineCents = (line: ItemizedOrderClaim["lines"][number]) =>
  toCents(line.amount ?? (line.unitPrice ?? 0) * (line.quantity ?? 1));

function linePrinted(
  line: ItemizedOrderClaim["lines"][number],
  block: ReturnType<typeof itemBlocks>[number],
  lines: readonly string[],
) {
  if (words(line.title) !== block.title || !block.counts) return false;
  if (line.amount === null && line.unitPrice === null) return false;
  for (const amount of [line.amount, line.unitPrice])
    if (amount !== null && !block.prices.includes(toCents(amount)))
      return false;
  const stated = line.quantity ?? 1;
  if (line.unit) {
    const measure = new RegExp(
      `(?<![\\d.])${stated}\\s?${escapeRegExp(words(line.unit))}(?![\\p{L}\\p{N}])`,
      "u",
    );
    return (
      // The measure stands beside the title, not in it ("Soap 12 oz").
      [block.rest, ...lines.slice(block.titleEnd + 1, block.end)].some((row) =>
        measure.test(row),
      ) && block.counts.every((count) => count === 1 || count === stated)
    );
  }
  // An unprinted count is one. A printed count must be the stated one.
  return block.counts.length
    ? block.counts.length === 1 && block.counts[0] === stated
    : stated === 1;
}

const itemCount = (row: PageRow, lines: readonly string[]) =>
  [
    ...lines
      .slice(row.start, row.end + 1)
      .join(" ")
      .matchAll(/(\d+) (?:items?|products?)\b|\bitems? \((\d+)\)/gu),
  ].map((match) => Number(match[1] ?? match[2]));

/** The page's own total row, and the summary standing with it. */
function orderSummary(
  page: PrintedPage,
  order: ItemizedOrderClaim,
  isItem: (row: PageRow) => boolean,
) {
  const totals = page.rows.filter(
    (row) => row.role?.role === "total" && page.inOrder(row.start),
  );
  const ranked = (rank: 1 | 2) =>
    totals.filter(
      (row) => row.role?.role === "total" && row.role.rank === rank,
    );
  const strongest = ranked(1).length ? ranked(1) : ranked(2);
  const total = toCents(order.total);
  if (!strongest.length || strongest.some((row) => row.cents !== total))
    missing("this total as the order total");
  const [best] = totals
    .filter((row) => row.cents === total)
    .map((row) => ({ row, block: summaryAbove(page, row, isItem) }))
    .toSorted((a, b) => b.block.length - a.block.length);
  const { row, block } = best!;
  const all = [row, ...block];
  return {
    row,
    block,
    start: Math.min(...all.map((entry) => entry.start)),
    end: Math.max(...all.map((entry) => entry.end)),
  };
}

/**
 * Walk the summary from the items down to the total. Each sum the page
 * carries must be the one the claim reaches there, and every charge the page
 * labels must be claimed once with its own kind and sign.
 */
function checkSummary(
  page: PrintedPage,
  order: ItemizedOrderClaim,
  { row: total, block }: ReturnType<typeof orderSummary>,
) {
  const items = order.lines.reduce((sum, line) => sum + lineCents(line), 0);
  const left = [...order.charges];
  /** The claimed charge this row prints, taken out of the list. */
  const take = (row: PageRow) => {
    const known = row.role?.role === "charge" ? row.role.kinds : null;
    const index = left.findIndex((charge) => {
      const cents = toCents(charge.amount);
      const kinds: readonly ChargeKind[] =
        known ?? (row.cents < 0 ? ["discount"] : ["fee"]);
      return (
        kinds.includes(charge.kind) &&
        words(row.label ?? "").includes(
          words(charge.label).replace(/[:*\s]+$/u, ""),
        ) &&
        // Many stores print a discount without its minus sign.
        (charge.kind === "discount"
          ? cents <= 0 && -cents === Math.abs(row.cents)
          : cents === row.cents)
      );
    });
    return index < 0 ? null : left.splice(index, 1)[0]!;
  };
  let running = items;
  const subtotals = new Set<number>();
  for (const row of block) {
    const label = row.label ?? "";
    const role = row.role?.role;
    if (role === "charge") {
      const charge = take(row);
      if (charge) running += toCents(charge.amount);
      else if (row.cents !== 0)
        refuse(
          "not_printed",
          `The page prints ${short(label)} as ${dollars(row.cents)}. State it with that kind, label and sign.`,
        );
      continue;
    }
    const carried = row.cents === running;
    if (role === "subtotal") {
      subtotals.add(row.cents);
      if (!carried && row.cents !== items)
        refuse(
          "not_printed",
          `The page prints ${short(label)} as ${dollars(row.cents)}, and the stated items do not add up to it.`,
        );
    } else if (role === "running" || carried) {
      if (!carried)
        refuse(
          "not_printed",
          `The page prints ${short(label)} as ${dollars(row.cents)}, which the stated items and charges do not reach.`,
        );
    } else {
      const charge = take(row);
      if (!charge)
        return refuse(
          "not_printed",
          `The page prints ${short(label)} as ${dollars(row.cents)}, which the stated order leaves out.`,
        );
      running += toCents(charge.amount);
    }
  }
  const [unprinted] = left;
  if (unprinted) missing(`${short(unprinted.label)} with its stated amount`);
  if (running !== total.cents)
    refuse(
      "not_printed",
      "The stated items and charges do not add up to the printed total.",
    );
  if (order.subtotal !== null && !subtotals.has(toCents(order.subtotal)))
    missing("this subtotal");

  const units = order.lines.reduce(
    (sum, line) => sum + (line.quantity ?? 1),
    0,
  );
  const counts = [
    ...[total, ...block].flatMap((row) => itemCount(row, page.lines)),
    ...page.lines.flatMap((line) =>
      [...line.matchAll(/(\d+) items? in (?:this|your) order/gu)].map((match) =>
        Number(match[1]),
      ),
    ),
  ];
  if (counts.some((count) => count !== units && count !== order.lines.length))
    refuse(
      "not_printed",
      "The page prints another number of items than the stated order has.",
    );
}

/**
 * Every price between the order's first line and its last claimed item is a
 * claimed item's, a labelled sum or a payment. A price left over is an item
 * the claim leaves out or puts another in place of.
 */
function checkNoOtherPrice(
  page: PrintedPage,
  summary: ReturnType<typeof orderSummary>,
  blocks: ReturnType<typeof itemBlocks>,
  payments: ReturnType<typeof pagePayments>,
) {
  const first = Math.min(summary.start, ...blocks.map((block) => block.start));
  const named = page.lines.findIndex((line) =>
    /^(?:your )?order\b/u.test(line),
  );
  const from = named < 0 ? first : Math.min(first, named);
  const to = Math.max(summary.end, ...blocks.map((block) => block.end - 1));
  const within = (row: PageRow, start: number, end: number) =>
    row.start >= start && row.end <= end;
  const stray = page.rows.find(
    (row) =>
      row.cents > 0 &&
      row.role === null &&
      within(row, from, to) &&
      page.inOrder(row.start) &&
      !within(row, summary.start, summary.end) &&
      !blocks.some((block) => within(row, block.start, block.priced - 1)) &&
      !payments.some((payment) => within(row, payment.line, payment.end)),
  );
  if (stray)
    refuse(
      "not_printed",
      `The page also prints ${dollars(stray.cents)}${stray.label ? ` for ${short(stray.label)}` : ""}, which the stated order leaves out.`,
    );
}

/** The payment stands on its own line with its own amount and card. */
function checkPayments(
  order: ItemizedOrderClaim,
  page: PrintedPage,
  payments: ReturnType<typeof pagePayments>,
): Pick<PrintedOrderProof, "cardEndings" | "tenderInferred"> {
  const cardEndings = [...new Set(payments.flatMap((entry) => entry.endings))];
  if (cardEndings.length > 1)
    refuse("order_unclear", "The page prints more than one paying card.");
  const total = toCents(order.total);
  if (payments.some(({ cents }) => cents !== null && cents !== total))
    refuse("order_unclear", "A printed payment is not the whole total.");
  let tenderInferred = false;
  for (const payment of order.payments) {
    const label = words(payment.label);
    const printed = /[a-z]{3}|\d{4}/u.test(label)
      ? payments.filter((entry) => page.lines[entry.line]!.includes(label))
      : [];
    const match = printed.find(
      (entry) =>
        payment.amount === null || entry.cents === toCents(payment.amount),
    );
    if (
      !match ||
      (payment.cardLastFour && !match.endings.includes(payment.cardLastFour))
    )
      return missing("this payment with its stated amount and card");
    if (match.cents === null) tenderInferred = true;
  }
  return { cardEndings, tenderInferred };
}

const FOREIGN_CURRENCY =
  /[\u20AC\u00A3\u00A5\u20B9]|\b(?:cad|aud|nzd|sgd|hkd|mxn|eur|gbp|jpy)\b|(?:\bca|\bau|\bnz|\bhk|\bmx|(?<![\p{L}])[cas])\$/u;

/** The page's order markup, empty when it has none. */
function documents(summary: string | undefined): unknown[] {
  if (!summary) return [];
  const cut = () =>
    refuse(
      "page_unusable",
      "The page's order markup was cut short, so it cannot be checked.",
    );
  let parsed: unknown;
  try {
    parsed = JSON.parse(summary);
  } catch {
    // SILENT: The capture limit can cut JSON mid-token. The claim is refused.
    return cut();
  }
  if (
    parsed &&
    typeof parsed === "object" &&
    "orderEvidenceIncomplete" in parsed
  )
    return cut();
  return Array.isArray(parsed) ? parsed : [parsed];
}

const REFUND_POLICY =
  /\bif\b[^.]*\bfor a (?:full |partial )?refund\b|\b(?:must|can|may|should) (?:not )?be (?:returned|refunded|cancell?ed)\b/iu;
const REFUND_EVENT =
  /\b(?:was|were|has|have|had|been|being|is|are|will be|we)\s+(?:\w+\s+){0,2}(?:refunded|cancell?ed|returned)\b|\b(?:your|the|this|partial)\s+refund\b|\brefund(?:ed)?\s*(?:total|issued|processed|amount|date|of|on|:|\$)|[$]\s?\d/iu;

/**
 * Drop a sentence that only states the store's terms ("if it does not arrive,
 * contact us for a full refund", "items must be returned unused"). One that
 * says a refund, return or cancellation happened, or prints an amount, stays.
 */
const withoutRefundPolicy = (text: string) =>
  text.replace(/[^.!?\n]+[.!?]?/gu, (sentence) =>
    REFUND_POLICY.test(sentence) && !REFUND_EVENT.test(sentence)
      ? " "
      : sentence,
  );

/** What the stored page proves of this order, or why it proves nothing. */
export function provePrintedOrder(
  page: Page,
  order: ItemizedOrderClaim,
):
  | { refusal: PrintedOrderRefusal }
  | { refusal: null; proof: PrintedOrderProof } {
  try {
    return { refusal: null, proof: prove(page, order) };
  } catch (error) {
    if (!(error instanceof Unproven)) throw error;
    return { refusal: { reason: error.reason, detail: error.detail } };
  }
}

function prove(page: Page, order: ItemizedOrderClaim): PrintedOrderProof {
  if (page.challenge.detected || page.incomplete || page.truncated)
    refuse(
      "page_unusable",
      "The stored page is a sign-in challenge, still loading or cut short. Read the order page again.",
    );
  const jsonLd = documents(page.jsonLdSummary);
  if (
    pageConflictCues({
      title: page.title,
      compactText: withoutRefundPolicy(
        [...page.headings, page.text, ...(page.collapsedItems ?? [])].join(
          "\n",
        ),
      ),
      tables: page.tables,
      jsonLd,
    }).length
  )
    refuse(
      "order_unclear",
      "The page mentions a refund, cancellation, stored value or split payment.",
    );
  const printed = readPrintedPage(page);
  const text = `${[words(page.title), ...printed.headings, ...printed.lines].join("\n")}\n`;
  // The shared cues need a word's end. A page can glue the card's code to it.
  if (/\bgift ?card(?!s)|\bstore ?credit/u.test(text))
    refuse("order_unclear", "The page mentions stored value.");
  checkOrderNumber(text, page, order);
  const yearInferred = checkOrderDate(text, page, order);
  if (order.currency.toUpperCase() !== "USD" || FOREIGN_CURRENCY.test(text))
    refuse(
      "order_unclear",
      "Only an order printed in US dollars is supported.",
    );
  if (!/\$|\busd\b/u.test(text)) missing("a currency");

  const titles = order.lines.map((line) => words(line.title));
  const label = titles.find(
    (title) =>
      NOT_A_TITLE.test(title) ||
      // An item can be named after a charge ("Shipping boxes"), not a sum.
      !["charge", undefined].includes(labelRole(title)?.role),
  );
  if (label) missing(`${short(label)} as an item's title`);
  const isItem = (row: PageRow) =>
    titles.some((title) => titleAt(printed.lines, row.start, title));
  const summary = orderSummary(printed, order, isItem);
  const blocks = itemBlocks(printed, order, summary);
  const unmatched = unassigned(order.lines, blocks, (line, block) =>
    linePrinted(line, block, printed.lines),
  );
  if (unmatched) {
    const { title } = unmatched;
    const found = blocks.filter((block) => block.title === words(title));
    return refuse(
      "not_printed",
      `The stored page does not print ${short(title)} as its own item with its stated amount and count.${found
        .slice(0, 3)
        .map(
          ({ prices, counts }) =>
            ` It prints it once with ${prices.map(dollars).join(", ") || "no price"} and ${counts ? `count ${counts.join(" or ") || "none"}` : "a count that could belong to another item"}.`,
        )
        .join("")}`,
    );
  }
  checkSummary(printed, order, summary);
  const payments = pagePayments(printed, isItem);
  checkNoOtherPrice(printed, summary, blocks, payments);
  return { ...checkPayments(order, printed, payments), yearInferred };
}

/**
 * The claim in the clip extraction's shape, for the shared receipt gates and
 * intake. Merchant, SKU and link fields stay empty: nothing proved them. A
 * sole payment printed without an amount paid the whole printed total.
 */
export const claimAsExtraction = (
  order: ItemizedOrderClaim,
): BrowserExtractedOrder => ({
  ...order,
  currency: order.currency.toUpperCase(),
  merchantName: null,
  lines: order.lines.map((line) => ({
    ...line,
    sku: null,
    sourceBlockIds: [],
    productLinkId: null,
    imageId: null,
  })),
  payments:
    order.payments.length === 1
      ? order.payments.map((payment) => ({
          ...payment,
          amount: payment.amount ?? order.total,
        }))
      : order.payments,
  refunds: order.refunds.map((refund) => ({
    ...refund,
    toStoredValue: false,
    reference: null,
    creditedAt: null,
  })),
});
