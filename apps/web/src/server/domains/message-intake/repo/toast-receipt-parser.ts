import type {
  ToastDiningOption,
  ToastReceiptExtraction,
} from "@cubby/schemas/message-intake";
import { validateExternalHttpUrl } from "@cubby/shared/external-fetch";

import { formatCurrency } from "~/lib/number-format";

/**
 * A receipt link is `/receipts/<restaurant>/<check>`: the restaurant segment
 * alone is a 404 and repeats across visits, so the token keeps both.
 */
const TOAST_RECEIPT =
  /https:\/\/(?:www\.)?toasttab\.com\/receipts\/([A-Za-z0-9_-]{6,200}(?:\/[A-Za-z0-9_-]{4,200})?)(?![A-Za-z0-9_/-])/u;
const TOAST_HOSTS = new Set(["toasttab.com", "www.toasttab.com"]);

/** The Toast digital receipt a text links to, on Toast's own host only. */
export function extractToastReceiptUrl(
  content: string,
): { url: string; token: string } | null {
  const match = TOAST_RECEIPT.exec(content);
  if (!match) return null;
  try {
    const url = validateExternalHttpUrl(match[0]);
    if (url.protocol !== "https:" || !TOAST_HOSTS.has(url.hostname))
      return null;
    return { url: url.toString(), token: match[1]! };
  } catch {
    // SILENT: a link the fetch policy refuses is not a receipt to read.
    return null;
  }
}

// "$4.00", "-$4.00", "- $4.00" (Toast's discount rows), "$-4.00", "($4.00)".
const AMOUNT = String.raw`\(?-?\s?\$?\s?-?\d{1,5}(?:,\d{3})*\.\d{2}\)?`;
const AMOUNT_AT_END = new RegExp(`(${AMOUNT})\\s*$`, "u");
const BARE_AMOUNT = new RegExp(`^${AMOUNT}$`, "u");

/** "$1,234.50", "-$2.00" and "($2.00)" as signed dollars. */
function amountOf(text: string): number {
  const negative = /-|\(/u.test(text);
  const value = Number(text.replace(/[^0-9.]/gu, ""));
  return negative ? -value : value;
}

const toCents = (amount: number) => Math.round(amount * 100);

/** Markdown table rows and list bullets read as plain lines, each row with its amount. */
function plainLines(markdown: string): string[] {
  return markdown
    .split(/\r?\n/u)
    .map((line) =>
      line
        // A bullet or heading marker, never the minus of a bare "- $4.00".
        .replace(
          /^\s*(?:[-*+]|#{1,6})\s+(?!\$?\s?[\d,]+\.\d{2}\s*\|?\s*$)/u,
          "",
        )
        .replace(/\*\*|__/gu, "")
        .replace(/\s*\|\s*/gu, " ")
        .replace(/\s+/gu, " ")
        .trim(),
    )
    .filter((line) => line.length > 0 && !/^[-:| ]+$/u.test(line))
    .reduce<string[]>((joined, line) => {
      // Toast's page reads as a label line then its amount line
      // ("4 SALAD DAYS $14" / "$56.00"): one row, as the table showed it.
      const previous = joined.at(-1);
      if (
        previous !== undefined &&
        BARE_AMOUNT.test(line) &&
        !AMOUNT_AT_END.test(previous)
      )
        joined[joined.length - 1] = `${previous} ${line}`;
      else joined.push(line);
      return joined;
    }, []);
}

const STREET =
  /^\d{1,6}\s+[\w .'-]+\b(?:st|street|ave|avenue|blvd|boulevard|rd|road|way|dr|drive|ln|lane|pl|place|ct|court|hwy|highway|pkwy|parkway|sq|square)\b\.?/iu;
const DATE_TIME =
  /\b(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})\b(?:[ ,]+(\d{1,2}):(\d{2})\s*([AP])M)?/iu;

const pad = (value: number) => String(value).padStart(2, "0");

type MoneyRowKind =
  | "skip"
  | "slip_amount"
  | "slip_tip"
  | "slip_total"
  | "subtotal"
  | "total"
  | "tax"
  | "tip"
  | "discount_total"
  | "discount"
  | "fee"
  | "payment"
  | "item";

/** Rows that mark the end of the itemized dishes. */
const TOTAL_ROWS = new Set<MoneyRowKind>(["subtotal", "total", "tax", "tip"]);

/** Label patterns in precedence order; the first match names the row. */
const MONEY_ROWS: readonly [RegExp, MoneyRowKind][] = [
  // Suggested-tip tables print hypothetical amounts.
  [/suggest/u, "skip"],
  // The card slip below the bill: "Amount", "+ Tip:", "= Total:".
  [/^\+\s*(?:tip|gratuity)\b/u, "slip_tip"],
  [/^=\s*total\b/u, "slip_total"],
  // "Subtotal", "Pre-discount Subtotal": running totals, never lines.
  [/\bsub ?total\b/u, "subtotal"],
  [/^(?:total|grand total|amount due|check total)\b/u, "total"],
  [/\btax\b/u, "tax"],
  [/\b(?:tip|gratuity)\b/u, "tip"],
  // The sum of the per-item discounts above it; used only when none were itemized.
  [/^(?:discount total|total discounts?)\b/u, "discount_total"],
  [/\b(?:discount|promo|coupon|comp|reward)\b/u, "discount"],
  [/\b(?:service charge|fee|surcharge)\b/u, "fee"],
  [
    /\b(?:visa|mastercard|amex|american express|discover|card|cash|apple pay|google pay|payment|paid)\b/u,
    "payment",
  ],
  [/\b(?:balance|change|tendered)\b/u, "skip"],
];

/** What one priced receipt row is, from its label, sign and place on the page. */
function moneyRowKind(
  lower: string,
  amount: number,
  afterTotals: boolean,
): MoneyRowKind {
  if (afterTotals && /^amount:?$/u.test(lower)) return "slip_amount";
  const named = MONEY_ROWS.find(([pattern]) => pattern.test(lower))?.[1];
  if (named) return named;
  if (afterTotals || amount === 0) return "skip";
  // A negative item row ("Happy Hour -$4.00") is that item's discount.
  return amount < 0 ? "discount" : "item";
}

/**
 * Read a Toast receipt page (as Markdown) into restaurant, date, lines and
 * the printed totals. Returns null when the page has no grand total or no
 * priced item: such a page goes to the model reader instead.
 */
export function parseToastReceiptMarkdown(
  markdown: string,
): ToastReceiptExtraction | null {
  const lines = plainLines(markdown);
  if (!lines.length) return null;
  const restaurantName =
    lines.find(
      (line) =>
        !AMOUNT_AT_END.test(line) &&
        !/receipt|toast|thank you|order|check/iu.test(line) &&
        line.length <= 120,
    ) ?? null;
  if (!restaurantName) return null;
  const streetAddress = lines.find((line) => STREET.test(line)) ?? null;

  let orderDate: string | null = null;
  let orderTime: string | null = null;
  for (const line of lines) {
    const match = DATE_TIME.exec(line);
    if (!match) continue;
    const year =
      match[3]!.length === 2 ? 2000 + Number(match[3]) : Number(match[3]);
    orderDate = `${year}-${pad(Number(match[1]))}-${pad(Number(match[2]))}`;
    if (match[4]) {
      let hour = Number(match[4]);
      const pm = match[6]!.toUpperCase() === "P";
      if (pm && hour !== 12) hour += 12;
      if (!pm && hour === 12) hour = 0;
      orderTime = `${pad(hour)}:${match[5]}`;
    }
    break;
  }
  const checkNumber =
    /\bcheck\s*#?\s*:?\s*(\d{1,8})\b/iu.exec(lines.join("\n"))?.[1] ?? null;
  const dining = lines.join("\n").toLowerCase();
  const diningOption: ToastDiningOption = /\bdelivery\b/u.test(dining)
    ? "delivery"
    : /\b(?:take ?out|to go|pick ?up|carry ?out)\b/u.test(dining)
      ? "takeout"
      : /\bdine[ -]?in\b/u.test(dining)
        ? "dine_in"
        : "unknown";

  const items: ToastReceiptExtraction["lines"] = [];
  const fees: ToastReceiptExtraction["fees"] = [];
  const discounts: ToastReceiptExtraction["discounts"] = [];
  const payments: ToastReceiptExtraction["payments"] = [];
  let tax: number | null = null;
  let tip: number | null = null;
  let grandTotal: number | null = null;
  let totals = false;
  let discountTotal: number | null = null;
  const slip: { amount?: number; tip?: number; total?: number } = {};
  for (const line of lines) {
    const amountMatch = AMOUNT_AT_END.exec(line);
    if (!amountMatch) continue;
    const amount = amountOf(amountMatch[1]!);
    const label = line.slice(0, amountMatch.index).trim();
    const kind = moneyRowKind(label.toLowerCase(), amount, totals);
    if (TOTAL_ROWS.has(kind)) totals = true;
    switch (kind) {
      case "slip_amount":
        slip.amount = amount;
        break;
      case "slip_tip":
        slip.tip = amount;
        break;
      case "slip_total":
        slip.total = amount;
        break;
      case "total":
        grandTotal = amount;
        break;
      case "tax":
        tax = (tax ?? 0) + amount;
        break;
      case "tip":
        tip = (tip ?? 0) + amount;
        break;
      case "discount_total":
        discountTotal = Math.abs(amount);
        break;
      case "discount":
        discounts.push({
          title: label || "Discount",
          amount: Math.abs(amount),
        });
        break;
      case "fee":
        fees.push({ title: label, amount });
        break;
      case "payment":
        payments.push({
          amount: Math.abs(amount),
          cardLastFour: /(\d{4})\b(?!.*\d{4})/u.exec(label)?.[1] ?? null,
        });
        break;
      case "item": {
        if (!label) break;
        const quantity = /^(\d{1,3})\s*x?\s+(.+)$/iu.exec(label);
        items.push({
          title: (quantity?.[2] ?? label).trim().slice(0, 300),
          amount,
          quantity: quantity ? Number(quantity[1]) : null,
        });
        break;
      }
      case "subtotal":
      case "skip":
        break;
    }
  }
  if (grandTotal === null || items.length === 0) return null;
  if (discountTotal && discounts.length === 0)
    discounts.push({ title: "Discount", amount: discountTotal });
  return {
    restaurantName: restaurantName.slice(0, 200),
    streetAddress,
    orderDate,
    orderTime,
    checkNumber,
    diningOption,
    lines: items,
    tax,
    tip,
    fees,
    discounts,
    grandTotal,
    payments,
    cardSlip:
      slip.amount !== undefined && slip.total !== undefined
        ? { amount: slip.amount, tip: slip.tip ?? 0, total: slip.total }
        : null,
  };
}

export type CentConservation =
  | { ok: true; totalCents: number }
  | { ok: false; detail: string };

/**
 * Items, tax, tip and fees less discounts must equal the printed grand total
 * to the cent, and a card slip's Amount plus tip its Total; otherwise the
 * receipt is failed, never ingested as a mismatch. The conserved total is
 * what the member paid: the slip's Total when there is one.
 */
export function verifyCentConservation(
  receipt: ToastReceiptExtraction,
): CentConservation {
  if (receipt.grandTotal === null)
    return { ok: false, detail: "The receipt prints no grand total." };
  const sum =
    receipt.lines.reduce((total, line) => total + toCents(line.amount), 0) +
    toCents(receipt.tax ?? 0) +
    toCents(receipt.tip ?? 0) +
    receipt.fees.reduce((total, fee) => total + toCents(fee.amount), 0) -
    receipt.discounts.reduce(
      (total, discount) => total + toCents(Math.abs(discount.amount)),
      0,
    );
  const printed = toCents(receipt.grandTotal);
  if (sum !== printed)
    return {
      ok: false,
      detail: `Lines sum to ${money(sum)} but the receipt total is ${money(printed)}.`,
    };
  const slip = receipt.cardSlip;
  if (!slip) return { ok: true, totalCents: printed };
  const [amount, tip, total] = [slip.amount, slip.tip, slip.total].map(toCents);
  if (amount! + tip! !== total)
    return {
      ok: false,
      detail: `The card slip's ${money(amount!)} plus ${money(tip!)} tip is not its ${money(total!)} total.`,
    };
  if (amount! <= 0 || amount! > printed)
    return {
      ok: false,
      detail: `The card slip's ${money(amount!)} is not a share of the ${money(printed)} check.`,
    };
  return { ok: true, totalCents: total! };
}

const money = (cents: number) =>
  formatCurrency(cents / 100, 2, { fixedCents: true });

export type ToastPurchaseLine = {
  title: string;
  amount: number;
  lineKind: "principal" | "tax" | "tip" | "fee" | "discount";
  costType?: "services";
  quantity?: number;
};

/**
 * The Purchase lines for what the member paid: every printed money line, or,
 * when the card slip paid only part of the check, each line scaled to that
 * share (rounded so the cents sum to the slip's Amount exactly), plus the
 * slip's own tip. Dishes are services; discounts are negative.
 */
export function toastPurchaseLines(
  receipt: ToastReceiptExtraction,
): ToastPurchaseLine[] {
  const lines: ToastPurchaseLine[] = [
    ...receipt.lines.map((line) => ({
      title: line.title,
      amount: line.amount,
      lineKind: "principal" as const,
      costType: "services" as const,
      ...(line.quantity ? { quantity: line.quantity } : {}),
    })),
    ...(receipt.tax
      ? [{ title: "Tax", amount: receipt.tax, lineKind: "tax" as const }]
      : []),
    ...(receipt.tip
      ? [{ title: "Tip", amount: receipt.tip, lineKind: "tip" as const }]
      : []),
    ...receipt.fees.map((fee) => ({
      title: fee.title,
      amount: fee.amount,
      lineKind: "fee" as const,
    })),
    ...receipt.discounts.map((discount) => ({
      title: discount.title,
      amount: -Math.abs(discount.amount),
      lineKind: "discount" as const,
    })),
  ];
  const slip = receipt.cardSlip;
  if (!slip || receipt.grandTotal === null) return lines;
  const check = toCents(receipt.grandTotal);
  const share = toCents(slip.amount);
  const scaled =
    share === check
      ? lines
      : scaleToCents(lines, share, check).map((line) => ({
          ...line,
          title: `${line.title} (share)`.slice(0, 300),
        }));
  return slip.tip > 0
    ? [...scaled, { title: "Tip", amount: slip.tip, lineKind: "tip" }]
    : scaled;
}

/**
 * Each line times share/check in whole cents by largest remainder: floor
 * every line, then give the leftover cents to the largest fractions. The
 * lines sum to the check, so the result sums to the share exactly.
 */
function scaleToCents(
  lines: ToastPurchaseLine[],
  share: number,
  check: number,
): ToastPurchaseLine[] {
  const exact = lines.map((line) => (toCents(line.amount) * share) / check);
  const cents = exact.map(Math.floor);
  let leftover = share - cents.reduce((total, value) => total + value, 0);
  for (const index of exact
    .map((value, index) => ({ index, fraction: value - Math.floor(value) }))
    .sort((a, b) => b.fraction - a.fraction)
    .map(({ index }) => index)) {
    if (leftover <= 0) break;
    cents[index]! += 1;
    leftover -= 1;
  }
  return lines.map((line, index) => {
    const { quantity: _quantity, ...rest } = line;
    return { ...rest, amount: cents[index]! / 100 };
  });
}

export type ReceiptMealType =
  | "breakfast"
  | "brunch"
  | "lunch"
  | "snack"
  | "dinner";

const minutesOf = (time: string) => {
  const [hour, minute] = time.split(":").map(Number);
  return hour! * 60 + minute!;
};

/** The meal a local receipt time implies; weekend late mornings are brunch. */
export function mealTypeFor(
  date: string | null,
  time: string | null,
): ReceiptMealType | null {
  if (!time) return null;
  const minutes = minutesOf(time);
  const weekday: number | null = date
    ? new Date(`${date}T12:00:00Z`).getUTCDay()
    : null;
  const weekend = weekday === 0 || weekday === 6;
  if (minutes >= 5 * 60 && minutes < 10 * 60 + 30)
    return weekend && minutes >= 9 * 60 ? "brunch" : "breakfast";
  if (minutes >= 10 * 60 + 30 && minutes < 15 * 60)
    return weekend && minutes < 13 * 60 + 30 ? "brunch" : "lunch";
  if (minutes >= 15 * 60 && minutes < 17 * 60) return "snack";
  if (minutes >= 17 * 60 && minutes < 22 * 60) return "dinner";
  return "snack";
}

/** Eating at the restaurant is eating out; carrying it home is takeout. */
export function mealKindFor(
  option: ToastDiningOption,
): "eating_out" | "takeout" {
  return option === "takeout" || option === "delivery"
    ? "takeout"
    : "eating_out";
}
