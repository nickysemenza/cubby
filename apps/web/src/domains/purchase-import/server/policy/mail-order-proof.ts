import type { EmailTrackingKeys } from "@cubby/schemas/email-fields";
import type { MailReadContent } from "@cubby/schemas/mailbox-research";
import { settledMoney } from "@cubby/schemas/money";
import type { ExtractedOrderCandidate } from "@cubby/schemas/purchase-import";
import { shipmentTrackingComparisonKey } from "@cubby/schemas/shipment-fields";
import { moneyToMinor } from "@cubby/schemas/values/money";

import { normalizeOrderKey } from "~/domains/purchase-money/server/policy/order-identity";
import { sumMinor } from "~/domains/purchase-money/server/policy/order-match";
import {
  CARD_BRANDS,
  cardEndingsIn,
  FOREIGN_CURRENCY,
  NON_CARD_PAYMENT_PROVIDERS,
  printedAmountRowLabel,
  printedAmounts,
  printedOrderTotalRows,
  printedOrderTotals,
  printedPaymentConflict,
  printedTenderLabel,
} from "~/domains/retailer-capture/server/policy/printed-order";
import { carrierFromNumber } from "~/domains/shipment/server/policy/carrier-recognition";
import { normalizeEvidenceText } from "~/lib/evidence-text";
import { printedOrderDate } from "~/lib/printed-date";
import { htmlWasm } from "~/server/wasm-html";

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9_/-]{2,39}$/u;
/** A whole button phrase, as in `T12-ADD-TO-CALENDAR`; `T12-VIEW-WEST` has none. */
const BUTTON =
  /[-_/](?:(?:add[-_/]to|track[-_/]your)[-_/][a-z]+|view[-_/](?:your[-_/])?(?:order(?:[-_/]details)?|receipt|invoice|details|booking|reservation|tickets|itinerary))$/iu;
export const isMailIdentifier = (value: string) =>
  IDENTIFIER.test(value) && /\d/u.test(value) && !BUTTON.test(value);

/** An order number in a link's query or path, or in a link a redirect wraps. */
const LINKED_ORDER =
  /orders?(?:[-_]?(?:id|no|num|number))?(?:[=/]|%(?:25)*(?:3D|2F))([A-Z0-9][A-Z0-9_-]*)/giu;
const orderShape = (key: string) =>
  key.replace(/\d/gu, "0").replace(/[A-Z]/gu, "A");
export const isOtherOrder = (number: string, orderKey: string) =>
  number !== orderKey && orderShape(number) === orderShape(orderKey);

/** Whether a link names an order other than this one, by a number of its form. */
export const linksNameAnotherOrder = (
  links: readonly { href: string }[],
  orderKey: string,
) =>
  links.some(({ href }) =>
    [...href.matchAll(LINKED_ORDER)].some(([, id]) =>
      isOtherOrder(normalizeOrderKey(id!), orderKey),
    ),
  );

/** The whole words with six digits or more. Fewer can be a price or a year. */
export const printedNumbers = (text: string) => [
  ...new Set(
    text
      .replace(/\p{Cf}/gu, "")
      .split(/[\s()[\]<>|]+/u)
      .map(bareWord)
      .filter((word) => /^(?:\D*\d){6}/u.test(word) && word.length <= 40)
      .map(normalizeOrderKey),
  ),
];

const AROUND = /^["'“”‘’«»([{<#*]+|["'“”‘’«»)\]}>.,:*]+$/gu;
export const bareWord = (word: string) =>
  word.toLowerCase().replace(AROUND, "");
/** Words without outer punctuation. A zero-width space is part of a word. */
const words = (text: string) =>
  text
    .split(/[^\S\uFEFF]+/u)
    .map(bareWord)
    .filter((word) => /[\p{L}\p{N}]/u.test(word));
/** Whether a number is a package's, which a carrier or the mail's tracking has. */
const isPackageNumber = (id: string, tracking: EmailTrackingKeys) => {
  const number = shipmentTrackingComparisonKey(id);
  return (
    carrierFromNumber(number) !== null ||
    tracking.some((key) =>
      shipmentTrackingComparisonKey(key.number).includes(number),
    )
  );
};
/** Whether a mail prints this number as a whole word, and not as a package's.
 * Enough to wait for the order that Pi named, but it proves no link. */
export const printsOrderNumber = (
  id: string,
  text: string,
  tracking: EmailTrackingKeys,
) => words(text).includes(bareWord(id)) && !isPackageNumber(id, tracking);

const quotedAmount = (quote: string, amount: number) => {
  const seen = printedAmounts(quote, { signed: true });
  return (
    settledMoney.safeParse(amount).success &&
    !FOREIGN_CURRENCY.test(quote.toLowerCase()) &&
    seen.size === 1 &&
    seen.has(Number(moneyToMinor(amount)))
  );
};

type Citation = { start: number; end: number; rows: string[] };

/** Resolve a whitespace-normalized citation to one sequence of whole original rows. */
function citedRows(
  source: readonly string[],
  quote: string | null | undefined,
) {
  if (!quote) return null;
  const text = normalizeEvidenceText(quote);
  let cited: Citation | null = null;
  for (const [start, row] of source.entries()) {
    let excerpt = row;
    let end = start + 1;
    while (excerpt.length < text.length && end < source.length)
      excerpt += ` ${source[end++]!}`;
    if (excerpt !== text) continue;
    if (cited) return null;
    cited = { start, end, rows: source.slice(start, end) };
  }
  return cited;
}

function occupyRows(occupied: Set<number>, citation: Citation) {
  for (let row = citation.start; row < citation.end; row++)
    if (occupied.has(row)) return false;
  for (let row = citation.start; row < citation.end; row++) occupied.add(row);
  return true;
}

function citedPriceRows(
  source: readonly string[],
  quote: string | null | undefined,
) {
  const citation = citedRows(source, quote);
  // A second unattached price leaves the selected row's price ambiguous.
  return citation && printedAmountRowLabel(source[citation.end] ?? "") !== ""
    ? citation
    : null;
}

/** A total or tender can print its price beside the label or immediately below. */
function pricedLabel(rows: readonly string[]) {
  if (rows.length === 1) return printedAmountRowLabel(rows[0]!);
  if (
    rows.length === 2 &&
    printedAmounts(rows[0]!).size === 0 &&
    printedAmountRowLabel(rows[1]!) === ""
  )
    return rows[0]!;
  return null;
}

const QUANTITY = "(?:qty|quantity)\\s*[:x|]?\\s*(\\d+(?:\\.\\d+)?)";
const QUANTITY_CELL = new RegExp(`^\\|?\\s*${QUANTITY}\\s*\\|?$`, "iu");
const QUANTITY_ROW = new RegExp(`^\\|?\\s*${QUANTITY}(?=$|[\\s|])`, "iu");
const QUANTITY_HEADING = /^\|?\s*(?:qty|quantity)\s*[:x|]?\s*\|?$/iu;
const QUANTITY_NUMBER = /^\d+(?:\.\d+)?$/u;
const ITEM_QUANTITY = new RegExp(`(?:^|[\\s|])${QUANTITY}$`, "iu");
const QUANTITY_MARKER = new RegExp(`(?:^|[\\s|])${QUANTITY}(?=$|[\\s|])`, "iu");
const ITEM_MULTIPLIER = /(?:^|[\s|])×\s*(\d+(?:\.\d+)?)$/u;
const ITEM_DETAIL =
  /^(?:(?:size|colou?r|sku|style|variant)\s*:?\s+\S+(?: |$))+$/iu;

function inlineMultiplier(label: string, hasPrintedQuantity: boolean) {
  const multiplier = ITEM_MULTIPLIER.exec(label);
  if (!multiplier) return null;
  const title = label.slice(0, multiplier.index);
  // Treat a numeric pair as dimensions. A third number may state the
  // quantity when the receipt has not already stated it separately.
  if (!/(?:^|[\s×])\d+(?:\.\d+)?$/u.test(title)) return multiplier;
  return !hasPrintedQuantity &&
    /(?:^|\s)\d+(?:\.\d+)?\s*×\s*\d+(?:\.\d+)?$/u.test(title)
    ? multiplier
    : null;
}

function pricedItem(rows: readonly string[]) {
  const lastLabel = printedAmountRowLabel(rows.at(-1)!);
  if (lastLabel === null) return null;
  const labels = [...rows.slice(0, -1), ...(lastLabel ? [lastLabel] : [])];
  const quantities: number[] = [];
  // A wrapped label can end with the receipt's inline multiplication count.
  const countRow = labels.findLastIndex((row) => ITEM_MULTIPLIER.test(row));
  const titleRows = countRow < 0 ? 1 : countRow + 1;
  const title = labels.slice(0, titleRows);
  if (
    !title.length ||
    title
      .slice(0, -1)
      .some(
        (row) =>
          printedAmountRowLabel(row) !== null ||
          ITEM_DETAIL.test(row) ||
          QUANTITY_HEADING.test(row) ||
          QUANTITY_MARKER.test(row),
      )
  )
    return null;
  const details = labels.slice(titleRows);
  let label = title.join(" ").replace(/[\s:|]+$/u, "");
  for (
    let quantity = ITEM_QUANTITY.exec(label);
    quantity;
    quantity = ITEM_QUANTITY.exec(label)
  ) {
    quantities.push(Number(quantity[1]));
    label = label.slice(0, quantity.index).replace(/[\s:|]+$/u, "");
  }
  for (const [index, row] of details.entries()) {
    if (
      QUANTITY_HEADING.test(row) &&
      QUANTITY_NUMBER.test(details[index + 1] ?? "")
    ) {
      quantities.push(Number(details[index + 1]));
      continue;
    }
    if (
      QUANTITY_NUMBER.test(row) &&
      QUANTITY_HEADING.test(details[index - 1] ?? "")
    )
      continue;
    const quantity = QUANTITY_CELL.exec(row);
    if (quantity) quantities.push(Number(quantity[1]));
    else if (!ITEM_DETAIL.test(row) || QUANTITY_MARKER.test(row)) return null;
  }
  const multiplier = inlineMultiplier(label, quantities.length > 0);
  if (multiplier) {
    quantities.push(Number(multiplier[1]));
    label = label.slice(0, multiplier.index).replace(/[\s:|]+$/u, "");
  }
  return QUANTITY_HEADING.test(label) || QUANTITY_MARKER.test(label)
    ? null
    : { label, quantities };
}

/** Verify each printed receipt fact against its own rows in the original. */
export function receiptCitationError(
  candidate: ExtractedOrderCandidate,
  body: string,
) {
  const quotes = candidate.sourceReferences;
  const source = body
    .split(/\r\n?|\n/u)
    .map((row) => normalizeEvidenceText(row))
    .filter(Boolean);
  const totalMatches = printedOrderTotalRows(source);
  const totals = new Set(totalMatches.map(({ amount }) => amount));
  const total = candidate.printedGrandTotal;
  const totalRows = citedPriceRows(source, quotes?.printedGrandTotal);
  if (
    !quotes?.printedGrandTotal ||
    total === null ||
    !totalRows ||
    !pricedLabel(totalRows.rows) ||
    !quotedAmount(quotes.printedGrandTotal, total) ||
    !printedOrderTotals(totalRows.rows.join("\n"), {
      wholeLabel: true,
    }).includes(Math.round(total * 100)) ||
    totals.size !== 1 ||
    !totals.has(Math.round(total * 100))
  )
    return "Copy the receipt's labeled final order total and its exact amount.";
  // A repeated total cannot extend the part of the receipt that lists items.
  const firstTotalRow = totalMatches[0]!.index;

  const dates = new Set(
    source.flatMap((row, index) => {
      const date = printedOrderDate(row, source[index + 1]);
      return date === undefined ? [] : [date];
    }),
  );
  if (candidate.orderedAt !== null || quotes.orderedAt !== null || dates.size) {
    const dateRows = citedRows(source, quotes.orderedAt)?.rows ?? [];
    const date =
      dateRows.length === 1
        ? printedOrderDate(dateRows[0]!)
        : dateRows.length === 2 && !printedOrderDate(dateRows[0]!)
          ? printedOrderDate(dateRows[0]!, dateRows[1])
          : undefined;
    if (
      !date ||
      dates.size !== 1 ||
      !dates.has(date) ||
      date !== candidate.orderedAt
    )
      return "Copy the receipt's printed order date and submit that calendar day.";
  }

  const occupied = new Set<number>();
  occupyRows(occupied, totalRows);
  const itemTenderByRow = new Map<
    number,
    ReturnType<typeof printedTenderLabel>
  >();
  let nextItemRow = 0;
  const itemAmounts: bigint[] = [];
  for (const [index, line] of candidate.lines.entries()) {
    const quote = quotes.lines[index];
    const citation = citedPriceRows(source, quote);
    const item = citation && pricedItem(citation.rows);
    if (
      !quote ||
      !citation ||
      !item ||
      citation.start < nextItemRow ||
      citation.end > firstTotalRow ||
      line.amount === null ||
      item.label.toLowerCase() !==
        normalizeEvidenceText(line.title).toLowerCase() ||
      !quotedAmount(quote, line.amount) ||
      !occupyRows(occupied, citation)
    )
      return `Copy the printed amount and label for line ${index + 1} together.`;
    if (
      item.quantities.length
        ? item.quantities.some((quantity) => quantity !== line.quantity)
        : line.quantity !== undefined && line.quantity !== 1
    )
      return `Line ${index + 1} needs one unambiguous printed quantity that matches the submitted quantity.`;
    const itemTender = printedTenderLabel(item.label);
    for (let row = citation.start; row < citation.end; row++)
      itemTenderByRow.set(row, itemTender);
    nextItemRow = citation.end;
    itemAmounts.push(moneyToMinor(line.amount));
  }
  if (
    source.some(
      (row, index) =>
        (QUANTITY_ROW.test(row) || QUANTITY_HEADING.test(row)) &&
        !occupied.has(index),
    )
  )
    return "Include every standalone printed quantity with its item citation.";
  const totalMinor = moneyToMinor(total);
  if (sumMinor(itemAmounts) !== totalMinor)
    return "The printed line amounts must add up to the final order total.";
  return paymentCitationError(
    source,
    candidate.payments,
    quotes.payments,
    occupied,
    itemTenderByRow,
    totalMinor,
  );
}

const STORED_VALUE =
  /\b(?:gift card|store credit|reward (?:balance|points)|account balance|stored value)\b/u;
const CARD_TENDER = new RegExp(
  String.raw`\b(?:${CARD_BRANDS}|credit card|debit card)(?:\b|ending in )`,
  "u",
);
const CARD_ENDING_LABEL =
  /^(?:(?:payment(?: method)?|paid (?:with|by)|billed to)\s*:?\s*)?(?:card\b|end(?:ing|s)\b|[*x\u2022\u00B7]{2}|\.{3})/u;
const OTHER_TENDER = new RegExp(
  String.raw`\b(?:cash(?!\s?back)|che(?:ck|que)|${NON_CARD_PAYMENT_PROVIDERS})\b`,
  "u",
);

/** A printed Payment method heading can introduce the next priced tender. */
function pricedTender(rows: readonly string[]) {
  const [heading, divider] = rows;
  const underHeading = /^payment method:?$/iu.test(heading ?? "");
  return pricedLabel(
    underHeading ? rows.slice(/^-{3,}$/u.test(divider ?? "") ? 2 : 1) : rows,
  );
}

function paymentCitationError(
  source: readonly string[],
  payments: ExtractedOrderCandidate["payments"],
  quotes: readonly string[],
  occupied: Set<number>,
  itemTenderByRow: ReadonlyMap<number, ReturnType<typeof printedTenderLabel>>,
  totalMinor: bigint,
) {
  const citedPayments = new Set<number>();
  const citedEndings = new Set<string>();
  const paymentAmounts: bigint[] = [];
  for (const [index, payment] of payments.entries()) {
    if (payment.chargedAt !== undefined)
      return `Omit payment ${index + 1}'s charge time so the repair uses the order day.`;
    const quote = quotes[index] ?? "";
    const citation = citedPriceRows(source, quote);
    const label = citation && pricedTender(citation.rows)?.toLowerCase();
    if (!citation || !label)
      return `Copy payment ${index + 1}'s printed tender and amount together.`;
    if (!occupyRows(occupied, citation))
      return `Copy payment ${index + 1} from its own printed row.`;
    const [ending, ...otherEndings] = new Set(cardEndingsIn(label));
    const stored = STORED_VALUE.test(label);
    const namedCard = CARD_TENDER.test(label);
    if (
      payment.amount <= 0 ||
      !quotedAmount(quote, payment.amount) ||
      otherEndings.length ||
      OTHER_TENDER.test(label) ||
      (stored
        ? namedCard ||
          payment.tender !== "stored_value" ||
          payment.cardLastFour !== undefined
        : (!namedCard && !(ending && CARD_ENDING_LABEL.test(label))) ||
          payment.tender !== "card" ||
          payment.cardLastFour !== ending)
    )
      return `Copy payment ${index + 1}'s printed tender and amount together.`;
    if (ending) citedEndings.add(ending);
    for (let row = citation.start; row < citation.end; row++)
      citedPayments.add(row);
    paymentAmounts.push(moneyToMinor(payment.amount));
  }
  if (source.some(printedPaymentConflict))
    return "The receipt shows an unsettled payment or a card kept for later.";
  for (const [index, row] of source.entries()) {
    if (citedPayments.has(index)) continue;
    const tender = printedTenderLabel(row);
    const itemTender = itemTenderByRow.get(index);
    if (
      itemTender === "definite" ||
      ((tender === "definite" || (tender === "ambiguous" && !itemTender)) &&
        (printedAmounts(row).size ||
          printedAmountRowLabel(source[index + 1] ?? "") === ""))
    )
      return "Copy every priced tender from the receipt.";
  }
  if (
    cardEndingsIn(source.join(" ").toLowerCase()).some(
      (ending) => !citedEndings.has(ending),
    )
  )
    return "Copy the receipt's distinct payment rows so every competing card ending is explained.";
  if (payments.length && sumMinor(paymentAmounts) !== totalMinor)
    return "The printed payment amounts must add up to the final order total.";
  return null;
}

type CitedOrder = Pick<
  ExtractedOrderCandidate,
  "orderId" | "currency" | "printedGrandTotal" | "sourceReferences"
>;
/** Pi supplies the meaning. The number must be a whole word of the visible body
 * and of its quote, and the body must print each quote's words in a row. So a
 * link, or a longer number that contains it, is another word.
 * Limit: another whole number passes, so it never proves a second order. The
 * total then finds the first one, so its quote must print that amount alone. */
export function corroboratesOrderId(
  {
    orderId: id,
    currency,
    printedGrandTotal: total,
    sourceReferences: quotes,
  }: CitedOrder,
  content: Pick<MailReadContent, "bodyText">,
  tracking: EmailTrackingKeys,
) {
  if (!id || !quotes?.orderId || !content.bodyText || !isMailIdentifier(id))
    return false;
  const totalQuote = quotes.printedGrandTotal ?? "";
  if (currency !== "USD" || total === null || !quotedAmount(totalQuote, total))
    return false;
  if (isPackageNumber(id, tracking)) return false;
  if (
    htmlWasm.is_message_reference_id(quotes.orderId, id) ||
    htmlWasm.is_message_reference_id(content.bodyText, id)
  )
    return false;
  const printed = words(content.bodyText);
  const cited = [quotes.orderId, totalQuote].map(words);
  return (
    cited[0]!.includes(id.toLowerCase()) &&
    cited.every((quote) =>
      printed.some((_, at) => quote.every((own, i) => printed[at + i] === own)),
    )
  );
}

/** Match only this original's evidence. The claim is a hint to Pi. The
 * writer recomputes the same set with live links, ignoring any offered list. */
export function mailLinkTargets(
  linked: Iterable<string>,
  known?: {
    senderVendor?: { id: string } | null;
    orderIds?: string[];
    printedOrderId?: string;
    purchases?: {
      id: string;
      basis?: string;
      vendorId?: string;
      orderId?: string | null;
    }[];
    shipments?: { purchaseId?: string | null }[];
  } | null,
) {
  const allowed = new Set(linked);
  const orders = new Set(
    [...(known?.orderIds ?? []), known?.printedOrderId ?? ""]
      .map(normalizeOrderKey)
      .filter(Boolean),
  );
  const matches = known?.purchases?.filter(
    (p) =>
      (p.basis === undefined || p.basis === "order_id") &&
      !!p.vendorId &&
      p.vendorId === known.senderVendor?.id &&
      typeof p.orderId === "string" &&
      orders.has(normalizeOrderKey(p.orderId)),
  );
  if (matches?.length === 1) allowed.add(matches[0]!.id);
  const shipmentTargets = new Set(
    (known?.shipments ?? []).flatMap((row) =>
      row.purchaseId ? [row.purchaseId] : [],
    ),
  );
  if (shipmentTargets.size === 1)
    for (const code of shipmentTargets) allowed.add(code);
  return allowed;
}
