import type {
  BrowserCommandObservation,
  PurchaseRepairRunInput,
  RepairAdmission,
} from "@cubby/schemas/browser-repair";
import { runTrigger } from "@cubby/schemas/run-fields";
import { decodedForms } from "@cubby/schemas/values/safe-page-url";
import { sha256Hex } from "@cubby/schemas/values/sha256";

import { normalizeOrderKey } from "~/domains/purchase-money/server/policy/order-identity";

import { documentOrder } from "./order-finding";
import { foldTitle } from "./order-item-evidence";

/**
 * A repair Run nobody asked for. It opens its one order page, then the listings
 * its saved items lack a photo of, and changes
 * nothing but its own purchase. The stored trigger is the only mark, so resuming a Run cannot
 * widen it. A member's restart makes a manual Run. Nothing has shown yet whose
 * login the browser has. Only an order page that matches the recorded payment in
 * full does, or before any payment the mail in which its store confirmed the
 * order to the member. Nothing is saved before.
 */
export const isUnattended = (run: { trigger: string | null }) =>
  run.trigger === runTrigger.enum.scheduled;

/** Whether an unattended Run's page is an item's listing. It is the only page
 * whose pictures leave the browser. */
export const isUnattendedListing = (
  run: { trigger: string | null },
  input: PurchaseRepairRunInput,
  url: string,
) => isUnattended(run) && "purchaseId" in input && url !== input.initialUrl;

/** An address in one spelling, or null when its encoding could be read in
 * more than one way. */
function plainAddress(url: URL) {
  const path = url.pathname.replace(/^\/|\/$/gu, "").split("/");
  const parts = path.map((part) => {
    const forms = decodedForms(part);
    const plain = forms && forms.length < 3 ? forms.at(-1) : undefined;
    return plain && !/[/?#]/u.test(plain) ? plain : null;
  });
  const query = [...url.searchParams].toSorted(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  if (parts.includes(null) || query.some(([, value]) => value.includes("%")))
    return null;
  return { parts, query, key: JSON.stringify([url.origin, parts, query]) };
}

/** Whether two addresses are one page, however each is spelled. */
export function sameAddress(left: string, right: string | null) {
  const [a, b] = [left, right].map((value) => {
    const url = URL.parse(value ?? "");
    return url && plainAddress(url)?.key;
  });
  return !!a && a === b;
}

/** Whether a whole part of this address's path, or a whole value of its query,
 * is this very number. */
export function carriesNumber(address: string, number: string) {
  const url = URL.parse(address);
  const own = url && plainAddress(url);
  return (
    !!own &&
    (own.parts.includes(number) ||
      own.query.some(([, value]) => value === number))
  );
}

/**
 * Whether a Run nobody asked for may start at this address. It is never the
 * order history, which Cubby knows by a digest or by the vendor's bookmark. A
 * part of its path has to be the order number. If only its query names the
 * order, the bookmark has to be that history, on the same site, to rule out
 * that this is the history in another spelling.
 */
export async function namesOrder(
  url: URL,
  { orderNumber, history }: Pick<RepairAdmission, "orderNumber" | "history">,
  bookmark: string | null,
): Promise<boolean> {
  const key = normalizeOrderKey(orderNumber);
  const named = (value: string | null) =>
    normalizeOrderKey(value ?? "") === key;
  const address = plainAddress(url);
  if (!address) return false;
  const index = URL.parse(bookmark ?? "");
  const listed = index && plainAddress(index)?.parts.join("/");
  const path = address.parts.join("/");
  const spelled = [url.pathname, `/${path}`, `/${path}/`];
  const digests = spelled.map((own) => sha256Hex(url.origin + own));
  if (
    listed?.toLowerCase() === path.toLowerCase() ||
    (history && (await Promise.all(digests)).includes(history.key))
  )
    return false;
  return (
    address.parts.some(named) ||
    (address.query.some(([, value]) => named(value)) &&
      index?.origin === url.origin &&
      (await sha256Hex(index.origin + index.pathname)) === history?.key)
  );
}

/**
 * Whether the text holds another number built like this one: the same runs of
 * digits and letters, the same separators. A number with more joined to it,
 * such as `X-1-2` for `X-1`, is another number.
 */
function printsAnother(text: string, key: string) {
  const shape = key.replace(/[A-Z0-9]+|[^A-Z0-9]/gu, (run) => {
    if (/^\d+$/u.test(run)) return `\\d{${run.length}}`;
    if (/^[A-Z]+$/u.test(run)) return `[A-Z]{${run.length}}`;
    return /^[A-Z0-9]/u.test(run)
      ? `(?=[A-Z]*\\d)[A-Z0-9]{${run.length}}`
      : `[${run}]`;
  });
  const alone = new RegExp(
    `(?<![A-Z0-9][-_]?)${key.replaceAll(".", "[.]")}(?![-_]?[A-Z0-9]|[./]\\d)`,
    "gu",
  );
  const rest = text
    .toUpperCase()
    .replaceAll(/\p{Pd}/gu, "-")
    .replaceAll(alone, " ");
  return new RegExp(`(?<![A-Z0-9])${shape}(?![A-Z0-9])`, "u").test(rest);
}

/**
 * What Cubby keeps of a page an unattended Run read, or why it keeps nothing.
 */
export type KeptPage =
  | { page: BrowserCommandObservation }
  | { page: null; errorCode: string; errorMessage: string };

const refuse = (errorCode: string, why: string) => ({
  page: null,
  errorCode,
  errorMessage: `${why} Cubby did not keep the page.`,
});

/** Why neither kind of page is kept, or null. */
function unusable(page: BrowserCommandObservation, address: string) {
  if (page.challenge.detected)
    return {
      page: null,
      errorCode: page.challenge.reason ?? "login_required",
      errorMessage: "The store asked for a sign-in or a check.",
    };
  return sameAddress(page.finalUrl, address)
    ? null
    : refuse("other_page", "The store led to another address.");
}

/** What a kept page says of itself. Everything else is added on purpose. */
export const bare = (page: BrowserCommandObservation, address: string) => ({
  url: address,
  finalUrl: address,
  origin: new URL(address).origin,
  title: page.title,
  headings: [],
  text: "",
  tables: [],
  identifiers: {},
  links: [],
  images: [],
  challenge: { detected: false },
  truncated: false,
  observedAt: page.observedAt,
});

/** Whether an address is another page of the same order history. */
export function isHistoryPage(url: string, start: string | null) {
  const [page, first] = [URL.parse(url), URL.parse(start ?? "")];
  return (
    !!page &&
    page.origin === first?.origin &&
    page.pathname === first.pathname &&
    page.searchParams.size === 1 &&
    page.searchParams.has("page")
  );
}

/** A page of the order history: its text and rows, the links of its orders and
 * those to its other pages. No pictures and no captions. */
export function unattendedList(
  page: BrowserCommandObservation,
  address: string,
): KeptPage {
  const refusal = unusable(page, address);
  if (refusal) return refusal;
  if (page.kind !== "order_list" || page.incomplete)
    return refuse("other_page", "The page is not a list of orders.");
  const { kind, headings, text, visibleOrders, truncated } = page;
  const orders = new Set(visibleOrders?.map(({ linkRef }) => linkRef));
  return {
    page: {
      ...bare(page, address),
      kind,
      headings,
      text,
      truncated,
      tables: page.tables.map(({ rows }) => ({ rows })),
      links: page.links.filter(
        ({ ref, href }) => orders.has(ref) || isHistoryPage(href, address),
      ),
      ...(visibleOrders && { visibleOrders }),
    },
  };
}

/** An item's listing: its title and pictures, for the Product's photo. */
export function unattendedListing(
  page: BrowserCommandObservation,
  address: string,
): KeptPage {
  const refusal = unusable(page, address);
  if (refusal) return refusal;
  const { kind, images } = page;
  if (kind === "order" || kind === "order_list" || page.incomplete)
    return refuse("other_page", "The page is not an item's listing.");
  return { page: { ...bare(page, address), kind, images } };
}

/**
 * The order page has to be the one the Run was started for and show that order
 * alone, also in the parts that are not kept as text. Of its links only those
 * named as one of the purchase's `items` stay, and no pictures.
 */
export function unattendedPage(
  page: BrowserCommandObservation,
  start: string,
  orderNumber: string,
  items: ReadonlySet<string> = new Set(),
): KeptPage {
  const refusal = unusable(page, start);
  if (refusal) return refusal;
  const key = normalizeOrderKey(orderNumber);
  if (
    page.kind !== "order" ||
    page.incomplete ||
    page.truncated ||
    documentOrder(page)?.key !== key
  )
    return refuse("other_page", "The page is not clearly this order's own.");
  const { title, headings, text, jsonLdSummary, collapsedItems } = page;
  const tables = page.tables.map(({ caption, rows }) => ({ caption, rows }));
  const printed = [
    title,
    ...headings,
    text,
    jsonLdSummary ?? "",
    ...(collapsedItems ?? []),
    ...tables.flatMap(({ caption, rows }) => [caption ?? "", ...rows.flat()]),
    ...(page.visibleOrders ?? []).map(({ orderId }) => orderId),
    ...page.links.flatMap(({ label, href }) => [
      label,
      decodedForms(href)?.at(-1) ?? href,
    ]),
  ];
  if (printsAnother(printed.join("\n"), key))
    return refuse("order_list", "The page may show other orders.");
  return {
    page: {
      ...bare(page, start),
      kind: page.kind,
      headings,
      text,
      tables,
      ...(jsonLdSummary && { jsonLdSummary }),
      ...(collapsedItems && { collapsedItems }),
      links: page.links.filter(({ label }) => items.has(foldTitle(label))),
    },
  };
}
