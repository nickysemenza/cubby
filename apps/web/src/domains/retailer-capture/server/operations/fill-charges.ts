import {
  BILLING_PAGES,
  type BillingStop,
  type BrowserQuickActionInput,
  type BrowserQuickActionOut,
} from "@cubby/schemas/browser-companion";
import {
  SAVED_PAGE_TARGET_LIMIT,
  type BrowserCommandObservation,
} from "@cubby/schemas/browser-repair";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { and, inArray } from "drizzle-orm";

import { digestValue } from "~/domains/financial-transaction/server/policy/booking-fingerprint";
import { formatPlainDate } from "~/lib/date-format";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { vendorAccount } from "~/server/db/schema";

import { chargeMatcher, isChargeList } from "../policy/billing-row";
import { ClipRefusal } from "../policy/clip-refusal";
import { chargeLabel, memberCharges } from "../repo/open-charges";
import { resolveStoreVendor } from "../repo/store-resolver";
import { startSavedPageRun } from "./browser-repair";
import type { ActiveGrant } from "./capture-endpoint";
import type { PhaseLog } from "./phase-log";

const MONTHS_NAMED = 12;
// Saved browser observations and billing row references allow tables 0–11.
const MAX_BILLING_TABLES = 12;
const STOPPED: Record<BillingStop, string> = {
  no_button: "Cubby found no button to the next page.",
  no_rows: "The next page took too long to load.",
  same_rows: "The button to the next page brought no other rows.",
  address: "The page’s address changed on the way to the next page.",
  lost: "Cubby could not read the next page.",
};

/**
 * Have one Run fill in the member's charges at a store from the billing history
 * they have open. Until the history has a row for each of them this only asks
 * Capture for the next page. It asks no model: the Run says what a row means.
 */
export async function fillCharges(
  db: Database,
  grant: ActiveGrant,
  {
    url,
    tables,
    hasNext,
    after,
    stopped,
  }: Extract<BrowserQuickActionInput, { action: "fill_charges" }>,
  timing: PhaseLog,
): Promise<BrowserQuickActionOut> {
  const refuse = (message: string) => new ClipRefusal("conflict", message);
  const pages = (after?.page ?? 1) - (stopped ? 1 : 0);
  const lists = tables.filter(isChargeList);
  if (!lists.length)
    throw refuse(
      "This page has no list of charges Cubby can read. Open the store’s billing history, then try again.",
    );
  if (lists.length > MAX_BILLING_TABLES)
    throw refuse(
      "This billing history has too many tables to verify together. Open a shorter date range or start from a later page and try again.",
    );
  const { member } = grant;
  const { hostname, origin } = new URL(url);
  const page: BrowserCommandObservation = {
    url,
    finalUrl: url,
    origin,
    kind: "page",
    title: "Billing history",
    headings: [],
    text: "",
    tables: lists,
    identifiers: {},
    links: [],
    images: [],
    challenge: { detected: false },
    truncated: false,
    observedAt: new Date().toISOString(),
  };
  const store = await resolveStoreVendor(db, member, hostname);
  const charges =
    store.kind === "resolved"
      ? await memberCharges(db, member, store.vendor.vendorIds)
      : [];
  const matcher = chargeMatcher(page);
  // A member's undo sticks. One they have named since needs no word about it.
  const open = charges.filter(({ undoneName }) => undoneName === null);
  const undone = charges.filter(
    (charge) => charge.undoneName === charge.name && matcher.hasRowOf(charge),
  );
  if (store.kind !== "resolved" || (!open.length && !undone.length))
    throw refuse(
      "No charge of yours here needs details. If a charge has no purchaser, set who bought it in Cubby first.",
    );
  // A Run would refuse each of them, so none is spent on it.
  if (
    !store.account &&
    (await repositoryQueries(db).$count(
      vendorAccount,
      and(
        inArray(vendorAccount.vendorId, store.vendor.vendorIds),
        notDeleted(vendorAccount),
      ),
    ))
  )
    throw refuse("These purchases are not on your one account at this store.");
  timing.mark("chargesMs");

  const listed: typeof open = [];
  const absent: typeof open = [];
  for (const charge of open) {
    if (matcher.hasRowOf(charge)) listed.push(charge);
    else absent.push(charge);
  }
  const held = hasNext
    ? listed.filter((charge) => matcher.endsWith(charge))
    : [];
  const isMissing = absent.length + held.length > 0;
  // A Run keeps no more tables than this.
  const hasRoom = lists.length + lists.length / pages <= MAX_BILLING_TABLES;
  if (hasNext && isMissing && hasRoom && pages < BILLING_PAGES && !stopped)
    return {
      ok: true,
      summary: "Cubby has not read the next page.",
      next: { page: pages + 1 },
    };

  const ready = listed.filter((charge) => !held.includes(charge));
  const targets = ready.slice(0, SAVED_PAGE_TARGET_LIMIT);
  const later = ready.length - targets.length;
  const months = [
    ...new Set(
      absent.map(({ date }) => formatPlainDate(date).replace(/ \d+,/u, "")),
    ),
  ];
  const labels = (some: typeof charges) => some.map(chargeLabel).join("; ");
  const summary = [
    targets.length &&
      `Reading ${targets.length === 1 ? "1 charge" : `${targets.length} charges`} on ${pages === 1 ? "this page" : `${pages} pages`}.`,
    later && `Press the button again for the other ${later}.`,
    undone.length &&
      `Left alone: ${labels(undone)}. You undid ${undone.length === 1 ? "this before. Name it" : "these before. Name them"} in Cubby if you want details.`,
    held.length &&
      `Left alone: ${labels(held)}. The next page could have another row of that day and amount.`,
    stopped && STOPPED[stopped],
    months.length &&
      `Not on ${pages === 1 ? "this page" : "these pages"}: ${months.slice(0, MONTHS_NAMED).join(", ")}${months.length > MONTHS_NAMED ? " and older" : ""}.`,
    isMissing &&
      (hasNext || pages === 1) &&
      "If the history has more pages, go to the next one and press the button again.",
  ]
    .filter(Boolean)
    .join(" ");
  if (!targets.length) throw refuse(summary);
  const { runShortcode } = await startSavedPageRun(db, grant, {
    page: "billing",
    authority: "member",
    fingerprint: digestValue({ url, lists }),
    observation: page,
    purchaseShortcodes: targets.map(({ purchaseShortcode }) =>
      parseShortcodeFor("purchase", purchaseShortcode),
    ),
  });
  timing.mark("runMs");
  return { ok: true, summary, runShortcode };
}
