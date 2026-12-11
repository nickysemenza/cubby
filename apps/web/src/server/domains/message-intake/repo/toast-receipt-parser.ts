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

const AMOUNT = String.raw`\(?-?\$?\s?-?\d{1,5}(?:,\d{3})*\.\d{2}\)?`;
const AMOUNT_AT_END = new RegExp(`(${AMOUNT})\\s*$`, "u");

/** "$1,234.50", "-$2.00" and "($2.00)" as signed dollars. */
function amountOf(text: string): number {
  const negative = /-|\(/u.test(text);
  const value = Number(text.replace(/[^0-9.]/gu, ""));
  return negative ? -value : value;
}

const toCents = (amount: number) => Math.round(amount * 100);

/** Markdown table rows and list bullets read as plain lines. */
function plainLines(markdown: string): string[] {
  return markdown
    .split(/\r?\n/u)
    .map((line) =>
      line
        .replace(/^\s*(?:[-*+]|#{1,6})\s+/u, "")
        .replace(/\*\*|__/gu, "")
        .replace(/\s*\|\s*/gu, " ")
        .replace(/\s+/gu, " ")
        .trim(),
    )
    .filter((line) => line.length > 0 && !/^[-:| ]+$/u.test(line));
}

const STREET =
  /^\d{1,6}\s+[\w .'-]+\b(?:st|street|ave|avenue|blvd|boulevard|rd|road|way|dr|drive|ln|lane|pl|place|ct|court|hwy|highway|pkwy|parkway|sq|square)\b\.?/iu;
const DATE_TIME =
  /\b(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})\b(?:[ ,]+(\d{1,2}):(\d{2})\s*([AP])M)?/iu;

const pad = (value: number) => String(value).padStart(2, "0");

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
  for (const line of lines) {
    const amountMatch = AMOUNT_AT_END.exec(line);
    if (!amountMatch) continue;
    const amount = amountOf(amountMatch[1]!);
    const label = line.slice(0, amountMatch.index).trim();
    const lower = label.toLowerCase();
    // Suggested-tip tables print hypothetical amounts.
    if (/suggest/u.test(lower)) continue;
    if (/^sub ?total\b/u.test(lower)) {
      totals = true;
      continue;
    }
    if (/^(?:total|grand total|amount due|check total)\b/u.test(lower)) {
      grandTotal = amount;
      totals = true;
      continue;
    }
    if (/\btax\b/u.test(lower)) {
      tax = (tax ?? 0) + amount;
      totals = true;
      continue;
    }
    if (/\b(?:tip|gratuity)\b/u.test(lower)) {
      tip = (tip ?? 0) + amount;
      totals = true;
      continue;
    }
    if (/\b(?:discount|promo|coupon|comp|reward)\b/u.test(lower)) {
      discounts.push({ title: label || "Discount", amount: Math.abs(amount) });
      continue;
    }
    if (/\b(?:service charge|fee|surcharge)\b/u.test(lower)) {
      fees.push({ title: label, amount });
      continue;
    }
    if (
      /\b(?:visa|mastercard|amex|american express|discover|card|cash|apple pay|google pay|payment|paid)\b/u.test(
        lower,
      )
    ) {
      payments.push({
        amount: Math.abs(amount),
        cardLastFour: /(\d{4})\b(?!.*\d{4})/u.exec(label)?.[1] ?? null,
      });
      continue;
    }
    if (/\b(?:balance|change|tendered)\b/u.test(lower)) continue;
    if (totals || amount === 0 || !label) continue;
    const quantity = /^(\d{1,3})\s*x?\s+(.+)$/iu.exec(label);
    items.push({
      title: (quantity?.[2] ?? label).trim().slice(0, 300),
      amount,
      quantity: quantity ? Number(quantity[1]) : null,
    });
  }
  if (grandTotal === null || items.length === 0) return null;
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
  };
}

export type CentConservation =
  | { ok: true; totalCents: number }
  | { ok: false; detail: string };

/**
 * Items, tax, tip and fees less discounts must equal the printed grand total
 * to the cent; otherwise the receipt is failed, never ingested as a mismatch.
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
  return sum === printed
    ? { ok: true, totalCents: printed }
    : {
        ok: false,
        detail: `Lines sum to ${formatCurrency(sum / 100, 2, { fixedCents: true })} but the receipt total is ${formatCurrency(printed / 100, 2, { fixedCents: true })}.`,
      };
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
