import type { EmailTrackingKeys } from "@cubby/schemas/email-fields";
import type { MailReadContent } from "@cubby/schemas/mailbox-research";
import type { ExtractedOrderCandidate } from "@cubby/schemas/purchase-import";
import { shipmentTrackingComparisonKey } from "@cubby/schemas/shipment-fields";

import { normalizeOrderKey } from "~/domains/purchase-money/server/policy/order-identity";
import { printedAmounts } from "~/domains/retailer-capture/server/policy/printed-order";
import { carrierFromNumber } from "~/domains/shipment/server/repo/carrier-recognition";
import { vendorWebsiteDomain } from "~/lib/vendor/domains";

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

/** Every number at the word order in a link, also in `reorder/` or a sort. */
const NEAR_ORDER =
  /([/?&](?!orders?[-_]buy))?orders?(?:[-_][A-Z_-]*|id|no|num|number)?[=/#](?=[#/]*((?:[A-Z_-]+[=/])*)([A-Z0-9][A-Z0-9._-]*))/giu;
/** The one order number in all these links, if one of this domain names it. */
export function soleLinkedOrder(urls: readonly string[], domain: string) {
  const plain = urls
    .join(" ")
    .replace(/%(?:25)*(2F|3A|3F|26|3D|23)/giu, (_, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    );
  // A link inside a link counts for its own host.
  const found = plain.split(/(?=https?:\/\/)/iu).flatMap((url) => {
    const isOwn = vendorWebsiteDomain(url) === domain;
    return Array.from(url.matchAll(NEAR_ORDER), ([, edge, words, id]) => ({
      id: normalizeOrderKey(id!.replace(/[._-]+$/u, "")),
      names: isOwn && edge && /^(?:(?:details?|view)\/)?$/iu.test(words!),
    })).filter(({ id }) => /\d/u.test(id));
  });
  const order = found.find(({ id, names }) => names && /(?:\d.*){6}/u.test(id));
  return order && found.every(({ id }) => id === order.id) ? order.id : null;
}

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
  const amounts = [...printedAmounts(totalQuote)].join();
  if (currency !== "USD" || total === null) return false;
  if (amounts !== String(Math.round(total * 100))) return false;
  if (isPackageNumber(id, tracking)) return false;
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
