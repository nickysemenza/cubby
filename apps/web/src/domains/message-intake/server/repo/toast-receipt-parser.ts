import type {
  ToastDiningOption,
  ToastReceiptExtraction,
} from "@cubby/schemas/message-intake";

import { formatCurrency } from "~/lib/number-format";
import { validateExternalHttpUrl } from "~/server/external-fetch";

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
const AMOUNT = String.raw`\(?-?\s?\$?\s?-?(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}\)?`;
const AMOUNT_AT_END = new RegExp(`(?:^|\\s)(${AMOUNT})\\s*$`, "u");
const BARE_AMOUNT = new RegExp(`^${AMOUNT}$`, "u");

/** "$1,234.50", "-$2.00" and "($2.00)" as signed dollars. */
function amountOf(text: string): number {
  const negative = /-|\(/u.test(text);
  const value = Number(text.replace(/[^0-9.]/gu, ""));
  return negative ? -value : value;
}

const toCents = (amount: number) => Math.round(amount * 100);

const ENTITIES: Record<string, string> = {
  amp: "&",
  quot: '"',
  apos: "'",
  nbsp: " ",
  eacute: "é",
  egrave: "è",
  aacute: "á",
  iacute: "í",
  oacute: "ó",
  uacute: "ú",
  ntilde: "ñ",
};

/** Entities the page's Markdown left escaped ("Saut&eacute;"). */
const decodeEntities = (text: string) =>
  text.replace(/&(#\d+|[a-z]+);/giu, (whole, name: string) => {
    if (!name.startsWith("#")) return ENTITIES[name.toLowerCase()] ?? whole;
    const code = Number(name.slice(1));
    return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });

/**
 * Markdown table rows and list bullets read as plain lines, each row with its
 * amount. Toast's page reads as a label line then its amount line ("4 SALAD
 * DAYS $14" / "$56.00", or "2 NEGRONI $12.00" / "$24.00" where the label
 * prints a unit price): the amount line closes the row above it. A "+" opens
 * the card slip's "+ Tip:", never a bullet.
 */
function plainLines(markdown: string): string[] {
  const rows: string[] = [];
  let open = false;
  for (const raw of markdown.split(/\r?\n/u)) {
    const line = decodeEntities(raw)
      // A bullet or heading marker, never the minus of a bare "- $4.00".
      .replace(/^\s*(?:[-*]|#{1,6})\s+(?!\$?\s?[\d,]+\.\d{2}\s*\|?\s*$)/u, "")
      .replace(/\*\*|__/gu, "")
      .replace(/\s*\|\s*/gu, " ")
      .replace(/\s+/gu, " ")
      .trim();
    if (!line || /^[-:| ]+$/u.test(line)) continue;
    if (BARE_AMOUNT.test(line) && open) {
      rows[rows.length - 1] = `${rows.at(-1)} ${line}`;
      open = false;
      continue;
    }
    rows.push(line);
    open = !BARE_AMOUNT.test(line);
  }
  return rows;
}

const STREET =
  /^\d{1,6}\s+[\w .'-]+\b(?:st|street|ave|avenue|blvd|boulevard|rd|road|way|dr|drive|ln|lane|pl|place|ct|court|hwy|highway|pkwy|parkway|sq|square)\b\.?/iu;
const DATE_TIME =
  /\b(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})\b(?:[ ,]+(\d{1,2}):(\d{2})\s*([AP])M)?/giu;

const pad = (value: number) => String(value).padStart(2, "0");

function isValidCalendarDate(
  year: number,
  month: number,
  day: number,
): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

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

/**
 * Where a row sits: the dishes, the summary between the first subtotal and
 * the total, or below the total (payment, card slip, suggested tips).
 */
type ReceiptSection = "items" | "summary" | "after";

const SUBTOTAL = /\bsub ?total\b/u;
const TOTAL = /^(?:total|grand total|amount due|check total)\b/u;
const TAX =
  /^(?:sales |state |city |local )?tax(?:es)?(?:\s*\(\d+(?:\.\d+)?%\))?:?$/u;
const TIP = /^(?:tip|gratuity)\b/u;
const DISCOUNT_TOTAL = /^(?:discount total|total discounts?)\b/u;
const DISCOUNT = /^(?:discount|promo|coupon|comp|reward)\b/u;
/** A surcharge: "SF Mandate (6.50%)", "Large Party (20.00%)", a service charge. */
const FEE = /\(\d{1,2}(?:\.\d+)?%\)|\b(?:service charge|surcharge|fee)\b/u;
const PAYMENT =
  /\b(?:visa|mastercard|amex|american express|discover|card|cash|apple pay|google pay|payment|paid)\b/u;

/**
 * What one priced row is, from its label, sign and section. Labels match
 * from their start, so a dish named "Tri-Tip" or "Tax Day Special" stays a
 * dish; below the total only the card slip and payments count.
 */
function moneyRowKind(
  lower: string,
  amount: number,
  section: ReceiptSection,
): MoneyRowKind {
  // Suggested-tip tables print hypothetical amounts.
  if (/suggest/u.test(lower)) return "skip";
  if (section === "after") {
    if (/^amount:?$/u.test(lower)) return "slip_amount";
    if (/^\+\s*(?:tip|gratuity)\b/u.test(lower)) return "slip_tip";
    if (/^=\s*total\b/u.test(lower)) return "slip_total";
    return PAYMENT.test(lower) ? "payment" : "skip";
  }
  if (SUBTOTAL.test(lower)) return "subtotal";
  if (DISCOUNT_TOTAL.test(lower)) return "discount_total";
  if (TOTAL.test(lower)) return "total";
  if (TAX.test(lower)) return "tax";
  if (TIP.test(lower)) return "tip";
  if (amount < 0 || DISCOUNT.test(lower)) return "discount";
  if (amount === 0) return "skip";
  if (FEE.test(lower)) return "fee";
  // Between the subtotal and the total, every other charge is a surcharge.
  return section === "summary" ? "fee" : "item";
}

/** The section a row opens: sections only move down the page. */
const SECTION_AFTER: Partial<Record<MoneyRowKind, ReceiptSection>> = {
  subtotal: "summary",
  tax: "summary",
  tip: "summary",
  total: "after",
};

const RECEIPT_TITLE = /^your receipt for (.{1,200})$/iu;

/**
 * The restaurant: the location line under Toast's "Your Receipt for …" title
 * (a group's page names its account, "Flour+Water Pasta Shop", above the
 * location, "Penny Roma"), or the title's own name when the address follows
 * it directly ("ABV" over "3174 16th St"). Without a title, the first line
 * that is neither money, address nor boilerplate.
 */
function restaurantNameOf(lines: readonly string[]): string | null {
  const titleAt = lines.findIndex((line) => RECEIPT_TITLE.test(line));
  if (titleAt >= 0) {
    const titled = RECEIPT_TITLE.exec(lines[titleAt]!)![1]!.trim();
    const below = lines[titleAt + 1];
    return below &&
      !STREET.test(below) &&
      !/^\d/u.test(below) &&
      !AMOUNT_AT_END.test(below) &&
      !/receipt|toast|check #/iu.test(below) &&
      below.length <= 120
      ? below
      : titled;
  }
  return (
    lines.find(
      (line) =>
        !AMOUNT_AT_END.test(line) &&
        !STREET.test(line) &&
        !/receipt|toast|thank you|order|check/iu.test(line) &&
        line.length <= 120,
    ) ?? null
  );
}

function diningOptionOf(lines: readonly string[]): ToastDiningOption {
  const diningOptions = new Set<ToastDiningOption>();
  for (const line of lines) {
    const dining = line
      .toLowerCase()
      .replace(/^(?:dining option|order type|fulfillment)\s*:\s*/u, "");
    if (/^delivery$/u.test(dining)) diningOptions.add("delivery");
    if (/^(?:take[ -]?out|to go|pick[ -]?up|carry[ -]?out)$/u.test(dining))
      diningOptions.add("takeout");
    if (/^dine[ -]?in$/u.test(dining)) diningOptions.add("dine_in");
  }
  return diningOptions.size === 1 ? [...diningOptions][0]! : "unknown";
}

function parseToastClockTime(
  hourText: string,
  minuteText: string,
  meridiem: string,
): string | null {
  let hour = Number(hourText);
  const minute = Number(minuteText);
  if (hour < 1 || hour > 12 || minute < 0 || minute > 59) return null;
  const pm = meridiem.toUpperCase() === "P";
  if (pm && hour !== 12) hour += 12;
  if (!pm && hour === 12) hour = 0;
  return `${pad(hour)}:${pad(minute)}`;
}

function parseToastDateTimeMatch(
  match: RegExpMatchArray,
): { orderDate: string; orderTime: string | null } | null {
  const month = Number(match[1]);
  const day = Number(match[2]);
  const yearText = match[3]!;
  const year =
    yearText.length === 2 ? 2000 + Number(yearText) : Number(yearText);
  if (!isValidCalendarDate(year, month, day)) return null;
  let parsedTime: string | null = null;
  if (match[4]) {
    parsedTime = parseToastClockTime(match[4], match[5]!, match[6]!);
    if (!parsedTime) return null;
  }
  return {
    orderDate: `${year}-${pad(month)}-${pad(day)}`,
    orderTime: parsedTime,
  };
}

function parseToastOrderDateTime(lines: readonly string[]): {
  orderDate: string | null;
  orderTime: string | null;
} {
  for (const line of lines) {
    for (const match of line.matchAll(DATE_TIME)) {
      const parsed = parseToastDateTimeMatch(match);
      if (parsed) return parsed;
    }
  }
  return { orderDate: null, orderTime: null };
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
  const restaurantName = restaurantNameOf(lines);
  if (!restaurantName) return null;
  const streetAddress = lines.find((line) => STREET.test(line)) ?? null;
  const { orderDate, orderTime } = parseToastOrderDateTime(lines);
  const checkNumber =
    /\bcheck\s*#?\s*:?\s*(\d{1,8})\b/iu.exec(lines.join("\n"))?.[1] ?? null;
  const diningOption = diningOptionOf(lines);

  const items: ToastReceiptExtraction["lines"] = [];
  const fees: ToastReceiptExtraction["fees"] = [];
  const discounts: ToastReceiptExtraction["discounts"] = [];
  const payments: ToastReceiptExtraction["payments"] = [];
  let tax: number | null = null;
  let tip: number | null = null;
  let grandTotal: number | null = null;
  let section: ReceiptSection = "items";
  let discountTotal: number | null = null;
  const slip: { amount?: number; tip?: number; total?: number } = {};
  for (const line of lines) {
    const amountMatch = AMOUNT_AT_END.exec(line);
    if (!amountMatch) continue;
    const amount = amountOf(amountMatch[1]!);
    if (!Number.isSafeInteger(toCents(amount))) return null;
    const label = line.slice(0, amountMatch.index).trim();
    const kind = moneyRowKind(label.toLowerCase(), amount, section);
    const next = SECTION_AFTER[kind];
    if (next) section = next;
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

type CentConservation =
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
  if (tip! < 0 || amount! + tip! !== total)
    return {
      ok: false,
      detail: `The card slip's ${money(amount!)} plus ${money(tip!)} tip is not its ${money(total!)} total.`,
    };
  if (amount! <= 0 || amount! > printed)
    return {
      ok: false,
      detail: `The card slip's ${money(amount!)} is not a share of the ${money(printed)} check.`,
    };
  return { ok: true, totalCents: total };
}

const money = (cents: number) =>
  formatCurrency(cents / 100, 2, { fixedCents: true });

type ToastPurchaseLine = {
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
      : scaleToCents(lines, share, check)
          // A line too small to keep a cent of the share adds nothing.
          .filter((line) => line.amount !== 0)
          .map((line) => ({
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

type ReceiptMealType = "breakfast" | "brunch" | "lunch" | "snack" | "dinner";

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
