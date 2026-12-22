import type {
  BrowserCommandObservation,
  RepairAdmission,
} from "@cubby/schemas/browser-repair";
import { runTrigger } from "@cubby/schemas/run-fields";
import { decodedForms } from "@cubby/schemas/values/safe-page-url";
import { sha256Hex } from "@cubby/schemas/values/sha256";

import { normalizeOrderKey } from "~/domains/purchase-money/server/policy/order-identity";

import { documentOrder } from "./order-finding";

/**
 * A repair Run nobody asked for. It opens its one order page, may itemize its
 * own purchase and leaves everything else as findings, or as a question where
 * only its member can decide. The stored trigger is the only mark, so resuming
 * a Run cannot widen it. A member's restart makes a manual Run.
 */
export const isUnattended = (run: { trigger: string | null }) =>
  run.trigger === runTrigger.enum.scheduled;

/** An address in one spelling, or null when its encoding could be read in
 * more than one way. */
function plainAddress(url: URL) {
  const path = url.pathname.replace(/^\/|\/$/gu, "").split("/");
  const parts = path.map((part) => {
    const forms = decodedForms(part);
    const plain = forms && forms.length < 3 ? forms.at(-1) : undefined;
    return plain && !/[/?#]/u.test(plain) ? plain : null;
  });
  const query = [...url.searchParams].toSorted(([a], [b]) => (a < b ? -1 : 1));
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
    (await Promise.all(digests)).includes(history.key)
  )
    return false;
  return (
    address.parts.some(named) ||
    (address.query.some(([, value]) => named(value)) &&
      index?.origin === url.origin &&
      (await sha256Hex(index.origin + index.pathname)) === history.key)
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
 * No member has approved unattended reads of an order list, so the page has to
 * be the one the Run was started for and show that order alone, also in the
 * parts that are not kept as text. Links and pictures are dropped: the Run
 * may open nothing else.
 */
export function unattendedPage(
  page: BrowserCommandObservation,
  start: string,
  orderNumber: string,
):
  | { page: BrowserCommandObservation }
  | { page: null; errorCode: string; errorMessage: string } {
  if (page.challenge.detected)
    return {
      page: null,
      errorCode: page.challenge.reason ?? "login_required",
      errorMessage: "The store asked for a sign-in or a check.",
    };
  const refuse = (errorCode: string, why: string) => ({
    page: null,
    errorCode,
    errorMessage: `${why} Cubby did not keep the page.`,
  });
  if (!sameAddress(page.finalUrl, start))
    return refuse("other_page", "The store led to another address.");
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
      url: start,
      finalUrl: start,
      origin: new URL(start).origin,
      title,
      kind: page.kind,
      headings,
      text,
      tables,
      ...(jsonLdSummary && { jsonLdSummary }),
      ...(collapsedItems && { collapsedItems }),
      identifiers: {},
      links: [],
      images: [],
      challenge: { detected: false },
      truncated: false,
      observedAt: page.observedAt,
    },
  };
}
