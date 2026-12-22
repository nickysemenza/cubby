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
 * own purchase and leaves everything else as findings. The stored trigger is
 * the only mark, so resuming a Run cannot widen it. A member's restart makes
 * a manual Run.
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
  const values = [...parts, ...query.map(([, value]) => value)];
  if (parts.includes(null) || values.some((value) => value?.includes("%")))
    return null;
  return { parts, values, key: JSON.stringify([url.origin, parts, query]) };
}

/** Whether an address names this order by a whole part or parameter, and is
 * not the enrolled history at any query. Cubby holds only a digest of that. */
export async function namesOrder(
  url: URL,
  { orderNumber, history }: Pick<RepairAdmission, "orderNumber" | "history">,
): Promise<boolean> {
  const address = plainAddress(url);
  const key = normalizeOrderKey(orderNumber);
  if (!address?.values.some((value) => normalizeOrderKey(value ?? "") === key))
    return false;
  const plain = new URL("/" + address.parts.join("/"), url).pathname;
  const digests = await Promise.all(
    [plain, url.pathname.replace(/\/$/u, "")]
      .flatMap((path) => [path, path + "/"])
      .map((path) => sha256Hex(history.origin + path)),
  );
  return !digests.includes(history.key);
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
 * Why a page must not be kept for an unattended Run, or null. No member has
 * approved unattended reads of an order list, so the page has to be the one
 * the Run was started for and show that order alone.
 */
export function unattendedPageRefusal(
  page: BrowserCommandObservation,
  start: string | null,
  orderNumber: string,
): { errorCode: string; errorMessage: string } | null {
  if (page.challenge.detected)
    return {
      errorCode: page.challenge.reason ?? "login_required",
      errorMessage: "The store asked for a sign-in or a check.",
    };
  const refuse = (errorCode: string, why: string) => ({
    errorCode,
    errorMessage: `${why} Cubby did not keep the page.`,
  });
  const [from, landed] = [start, page.finalUrl].map((value) => {
    const url = URL.parse(value ?? "");
    return url && plainAddress(url)?.key;
  });
  if (!landed || landed !== from)
    return refuse("other_page", "The store led to another address.");
  const key = normalizeOrderKey(orderNumber);
  if (
    page.kind !== "order" ||
    page.incomplete ||
    page.truncated ||
    documentOrder(page)?.key !== key
  )
    return refuse("other_page", "The page is not clearly this order's own.");
  const text = [
    page.title,
    ...page.headings,
    page.text,
    ...page.tables.flatMap((table) => table.rows.flat()),
    ...(page.visibleOrders ?? []).map((row) => row.orderId),
    ...page.links.flatMap(({ label, href }) => [
      label,
      decodedForms(href)?.at(-1) ?? href,
    ]),
  ].join("\n");
  return printsAnother(text, key)
    ? refuse("order_list", "The page may show other orders.")
    : null;
}
