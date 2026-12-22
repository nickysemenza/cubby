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

/**
 * The server's own reading of an itemization claim against the page Chrome
 * sent. An agent's order is accepted only when every value it states is
 * printed on the stored page, so nothing here trusts the agent or repairs
 * its reading.
 */

export type PrintedOrderRefusal = {
  reason: ItemizationRefusal;
  detail: string;
};

type Page = Pick<
  BrowserCommandObservation,
  | "kind"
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
>;

const clean = (value: string) =>
  value
    .normalize("NFKC")
    .replace(/[\u2018\u2019]/gu, "'")
    .replace(/[\u201C\u201D]/gu, '"')
    .replace(/[\u2010-\u2015\u2212]/gu, "-")
    .toLowerCase();

const phrase = (value: string) =>
  new RegExp(
    `(?<![\\p{L}\\p{N}])${escapeRegExp(clean(value).trim()).replaceAll(/\s+/gu, "\\s+")}(?![\\p{L}\\p{N}])`,
    "gu",
  );

const has = (text: string, pattern: RegExp) => {
  pattern.lastIndex = 0;
  return pattern.test(text);
};

/** An amount as a store prints it: `1,234.50`, or `$5` for whole dollars. */
function money(value: number) {
  const [whole = "0", fraction = ""] = Math.abs(value).toString().split(".");
  const digits = whole.replace(/\B(?=(\d{3})+(?!\d))/gu, ",?");
  const end = "(?!\\d|[.,]\\d|\\s?%)";
  const exact = `(?<![\\d.,])${digits}\\.${fraction.padEnd(2, "0")}${end}`;
  return new RegExp(fraction ? exact : `${exact}|\\$\\s?${digits}${end}`, "gu");
}

const tableRows = (page: Page) =>
  page.tables.flatMap((table) => {
    const header = table.rows[0]?.map(clean) ?? [];
    const quantityColumn = header.findIndex((cell) =>
      /^\s*(?:qty|quantity)\.?\s*$/u.test(cell),
    );
    return table.rows.map((row, index) => ({
      text: row.map(clean).join("\n"),
      quantity:
        index > 0 && quantityColumn >= 0
          ? Number.parseFloat(row[quantityColumn] ?? "")
          : null,
    }));
  });

const REGION_CHARS = 400;

type Region = { text: string; quantity: number | null };

/**
 * Where the page prints each stated label: its own table row or item card, or
 * the text between it and the next stated label. `after` and `before` are the
 * two ways a store lays an amount beside its label in plain text. One page
 * uses one of them, so amounts cannot be swapped between neighbouring items.
 */
function labelRegions(page: Page, labels: readonly string[]) {
  const wanted = [...new Set(labels.map((label) => clean(label).trim()))];
  const text = clean(page.text);
  const found = wanted
    .flatMap((label) =>
      [...text.matchAll(phrase(label))].map((match) => ({
        label,
        start: match.index,
        end: match.index + match[0].length,
      })),
    )
    .toSorted((a, b) => a.start - b.start || b.end - a.end);
  // "Milk" inside a stated "Milk chocolate" prints only the longer label.
  const spots: typeof found = [];
  for (const spot of found)
    if (spot.end > (spots.at(-1)?.end ?? 0)) spots.push(spot);
  const structured = [
    ...tableRows(page),
    ...(page.collapsedItems ?? []).map((card) => ({
      text: clean(card),
      quantity: null,
    })),
  ];
  return (label: string, side: "after" | "before"): Region[] => {
    const own = clean(label).trim();
    const longer = wanted.filter(
      (other) => other !== own && has(other, phrase(own)),
    );
    const inText = spots.flatMap((spot, index) =>
      spot.label === own
        ? [
            {
              text:
                side === "after"
                  ? text.slice(
                      spot.end,
                      Math.min(
                        spots[index + 1]?.start ?? text.length,
                        spot.end + REGION_CHARS,
                      ),
                    )
                  : text.slice(
                      Math.max(
                        spots[index - 1]?.end ?? 0,
                        spot.start - REGION_CHARS,
                      ),
                      spot.start,
                    ),
              quantity: null,
            },
          ]
        : [],
    );
    const inRows = structured.flatMap((row) => {
      const rest = longer.reduce(
        (value, other) => value.replaceAll(phrase(other), "\n"),
        row.text,
      );
      return has(rest, phrase(own))
        ? [{ ...row, text: rest.replaceAll(phrase(own), "\n") }]
        : [];
    });
    return [...inRows, ...inText];
  };
}

const COUNT_PATTERNS = [
  /\b(?:qty|quantity)\.?\s*[:x\u00D7]?\s*(\d+(?:\.\d+)?)/gu,
  /(?<![\d.$])(\d+)\s*[x\u00D7@](?=\s|\$)/gu,
  /(?<![\p{L}\p{N}])[x\u00D7]\s?(\d+)(?![\d.])/gu,
  /^[^\S\n]*(\d{1,3})[^\S\n]*$/gmu,
];

function quantityPrinted(
  line: ItemizedOrderClaim["lines"][number],
  region: Region,
) {
  if (line.unit && line.quantity !== null)
    return (
      has(region.text, phrase(`${line.quantity} ${line.unit}`)) ||
      has(region.text, phrase(`${line.quantity}${line.unit}`))
    );
  const counts = new Set(
    region.quantity !== null
      ? [region.quantity]
      : COUNT_PATTERNS.flatMap((pattern) =>
          [...region.text.matchAll(pattern)].map((match) => Number(match[1])),
        ),
  );
  // An unprinted count is one. A printed count must be the stated one.
  const stated = line.quantity ?? 1;
  return stated === 1
    ? [...counts].every((count) => count === 1)
    : counts.has(stated);
}

function linePrinted(
  line: ItemizedOrderClaim["lines"][number],
  region: Region,
) {
  return (
    (line.amount !== null || line.unitPrice !== null) &&
    (line.amount === null || has(region.text, money(line.amount))) &&
    (line.unitPrice === null || has(region.text, money(line.unitPrice))) &&
    quantityPrinted(line, region)
  );
}

/** The first line or charge the page does not print, or null. */
function unprintedEntry(page: Page, order: ItemizedOrderClaim): string | null {
  const regions = labelRegions(page, [
    ...order.lines.map((line) => line.title),
    ...order.charges.map((charge) => charge.label),
  ]);
  const missing = (side: "after" | "before") =>
    order.lines.find(
      (line) =>
        !regions(line.title, side).some((region) => linePrinted(line, region)),
    )?.title ??
    order.charges.find(
      (charge) =>
        !regions(charge.label, side).some((region) =>
          has(region.text, money(charge.amount)),
        ),
    )?.label ??
    null;
  const after = missing("after");
  return after === null || missing("before") === null ? null : after;
}

const DATE_TOKENS =
  /\b\d{4}-\d{2}-\d{2}\b|\b[a-z]{3,9}\.?\s+\d{1,2},?\s+\d{4}\b|\b\d{1,2}\s+[a-z]{3,9}\.?,?\s+\d{4}\b|\b\d{1,2}\/\d{1,2}\/\d{4}\b/gu;

const datePrinted = (text: string, day: string) =>
  [...text.replace(/(\d)(?:st|nd|rd|th)\b/gu, "$1").matchAll(DATE_TOKENS)].some(
    ([token]) => normalizeExtractedDate(token) === day,
  );

/**
 * The whole number, not a piece of a longer one, stands beside words that
 * name it an order, never a parcel.
 */
function orderNumberPrinted(text: string, orderId: string) {
  const whole = new RegExp(
    `(?<![\\p{L}\\p{N}][-_/.]?)(?:${phrase(orderId.replace(/^#\s*/u, "")).source})(?![-_/.]?[\\p{L}\\p{N}])`,
    "gu",
  );
  return [...text.matchAll(whole)].some(({ index }) => {
    const [, ...named] = text
      .slice(Math.max(0, index - 80), index)
      .split(/\b(?:order|confirmation|receipt|transaction|invoice)\b/u);
    return named.length > 0 && !/\btracking\b/u.test(named.at(-1)!);
  });
}

const FOREIGN_CURRENCY =
  /[\u20AC\u00A3\u00A5\u20B9]|\b(?:cad|aud|nzd|sgd|hkd|mxn|eur|gbp|jpy)\b|(?:\bca|\bau|\bnz|\bhk|\bmx|(?<![\p{L}])[cas])\$/u;

/** The card endings the page prints, whatever the claim says about them. */
export function printedCardEndings(page: Page): string[] {
  const text = printedPage(page);
  return [
    ...new Set(
      [
        ...text.matchAll(
          /(?:\bending(?:\s+(?:in|with))?|\blast\s+(?:4|four)(?:\s+digits)?|[*\u2022x]{2,})\s*:?\s*(\d{4})(?!\d)/gu,
        ),
      ].map((match) => match[1]!),
    ),
  ];
}

const printedPage = (page: Page) =>
  clean(
    [
      page.title,
      ...page.headings,
      page.text,
      ...page.tables.flatMap((table) => [
        table.caption ?? "",
        ...table.rows.map((row) => row.join(" ")),
      ]),
      ...(page.collapsedItems ?? []),
    ].join("\n"),
  );

function documents(summary: string | undefined): unknown[] | null {
  if (!summary) return [];
  try {
    const parsed: unknown = JSON.parse(summary);
    if (
      parsed &&
      typeof parsed === "object" &&
      "orderEvidenceIncomplete" in parsed
    )
      return null;
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    // SILENT: The capture limit can cut JSON mid-token. The caller refuses.
    return null;
  }
}

const refuse = (
  reason: ItemizationRefusal,
  detail: string,
): PrintedOrderRefusal => ({ reason, detail });

/** Why the stored page does not prove this order, or null when it does. */
export function printedOrderRefusal(
  page: Page,
  order: ItemizedOrderClaim,
): PrintedOrderRefusal | null {
  if (page.challenge.detected || page.incomplete || page.truncated)
    return refuse(
      "page_unusable",
      "The stored page is a sign-in challenge, still loading or cut short. Read the order page again.",
    );
  if (page.kind === "order_list")
    return refuse("page_unusable", "Read the order's own page, not a list.");
  const jsonLd = documents(page.jsonLdSummary);
  if (!jsonLd)
    return refuse(
      "page_unusable",
      "The page's order markup was cut short, so it cannot be checked.",
    );
  const orderKey = normalizeOrderKey(order.orderId);
  const others = [
    ...jsonLdOrderIds(jsonLd),
    ...(page.visibleOrders ?? []).map((entry) => entry.orderId),
  ].filter((id) => normalizeOrderKey(id) !== orderKey);
  if (others.length)
    return refuse("order_unclear", "The page names more than one order.");
  if (
    pageConflictCues({
      title: page.title,
      compactText: [
        ...page.headings,
        page.text,
        ...(page.collapsedItems ?? []),
      ].join("\n"),
      tables: page.tables,
      jsonLd,
    }).length
  )
    return refuse(
      "order_unclear",
      "The page mentions a refund, cancellation, stored value or split payment.",
    );
  const text = printedPage(page);
  const missing = (what: string) =>
    refuse("not_printed", `The stored page does not print ${what}.`);
  if (!orderNumberPrinted(text, order.orderId))
    return missing("this order number as an order number");
  if (!datePrinted(text, order.orderedAt)) return missing("this order date");
  if (order.currency.toUpperCase() !== "USD" || FOREIGN_CURRENCY.test(text))
    return refuse(
      "order_unclear",
      "Only an order printed in US dollars is supported.",
    );
  if (!/\$|\busd\b/u.test(text)) return missing("a currency");
  if (!has(text, money(order.total))) return missing("this total");
  if (order.subtotal !== null && !has(text, money(order.subtotal)))
    return missing("this subtotal");
  const entry = unprintedEntry(page, order);
  if (entry !== null)
    return missing(`"${entry.slice(0, 120)}" with its stated amount and count`);
  for (const payment of order.payments)
    if (
      !has(text, phrase(payment.label)) ||
      (payment.amount !== null && !has(text, money(payment.amount))) ||
      (payment.cardLastFour &&
        !has(text, new RegExp(`(?<!\\d)${payment.cardLastFour}(?!\\d)`, "gu")))
    )
      return missing("this payment");
  return null;
}

/**
 * The claim in the clip extraction's shape, for the shared receipt gates and
 * intake. Merchant, SKU and link fields stay empty: nothing proved them.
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
  refunds: order.refunds.map((refund) => ({
    ...refund,
    toStoredValue: false,
    reference: null,
    creditedAt: null,
  })),
});
