import {
  type BrowserCommandObservation,
  type OrderLead,
  type OrderSearch,
  PROOF_LAG_DAYS,
  type PurchaseRepairRunInput,
} from "@cubby/schemas/browser-repair";
import { parseEntityId, type RunId } from "@cubby/schemas/identifiers";
import { runTrigger } from "@cubby/schemas/run-fields";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { and, asc, desc, eq, gt, inArray, sql, type SQL } from "drizzle-orm";
import { sumBy, uniqBy } from "es-toolkit";

import {
  normalizeOrderKey,
  vendorOrderIdsSql,
} from "~/domains/purchase-money/server/repo/order-identity";
import { shiftPlainDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import {
  browserAgentCommand,
  browserOrderLocator,
  browserRepairProposal,
} from "~/server/db/browser-companion-schema";
import { notDeleted } from "~/server/db/helpers/predicates";
import { outer } from "~/server/db/helpers/related";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { purchase, run, vendorAccount } from "~/server/db/schema";

import { supportsOrderFinding } from "../policy/order-finding";
import {
  claimedDayIsInferred,
  ItemizationRefused,
  provenCard,
  timesPrinted,
} from "../policy/printed-order";
import {
  isHistoryPage,
  type KeptPage,
  unattendedList,
  unattendedPage,
} from "../policy/unattended-repair";
import type { AccountRow, CaptureMember } from "./grants";
import { purchaseOrderKey } from "./purchase-scope";
import { checkRecordedPayment, recordedPayments } from "./recorded-payments";

/** A search's history page showed an order of another member's account. */
export const OTHER_LOGIN = "other_login";
/** Raise it to search again for every purchase already searched for. */
const SEARCH_VERSION = 1;

type Walk = {
  run: { id: RunId };
  input: PurchaseRepairRunInput;
  member: CaptureMember;
};

/** The input of a search for order numbers, and of no other Run. */
export const searchInput = (
  input: PurchaseRepairRunInput,
):
  | (Extract<PurchaseRepairRunInput, { targetKind: "vendor_account" }> & {
      search: OrderSearch;
    })
  | null =>
  input.targetKind === "vendor_account" && input.search
    ? (input as Extract<
        PurchaseRepairRunInput,
        { targetKind: "vendor_account" }
      > & { search: OrderSearch })
    : null;

/** Another member's order ended this search. */
export const searchStopped = (db: Database, runId: RunId) =>
  repositoryQueries(db).$count(
    browserAgentCommand,
    and(
      eq(browserAgentCommand.runId, runId),
      eq(browserAgentCommand.errorCode, OTHER_LOGIN),
    ),
  );

const heldNumbers = (db: Database, vendorId: string, keys: string[]) =>
  repositoryQueries(db)
    .select({
      key: purchaseOrderKey,
      owner: sql<
        string | null
      >`coalesce(${purchase.purchaserOverrideId}, ${vendorAccount.ledgerPartyId})`,
      date: purchase.date,
    })
    .from(purchase)
    .leftJoin(
      vendorAccount,
      and(
        eq(vendorAccount.id, purchase.vendorAccountId),
        notDeleted(vendorAccount),
      ),
    )
    .where(
      and(
        eq(purchase.vendorId, parseEntityId("vendor", vendorId)),
        notDeleted(purchase),
        vendorOrderIdsSql(purchase.orderId, keys),
      ),
    );

/**
 * Verify that an observed order page proves the member's login against a
 * loaded Purchase's recorded payment (order number, day, and whole recorded
 * payment by the member's proving card).
 */
export async function proveOrderPaymentPage(
  db: Database,
  { ledgerPartyId }: CaptureMember,
  target: typeof purchase.$inferSelect,
  url: string,
  observed: BrowserCommandObservation,
  existingPayments?: Awaited<ReturnType<typeof recordedPayments>>,
) {
  if (!target.orderId || !target.date) return null;
  const { page } = unattendedPage(observed, url, target.orderId);
  if (!page) return null;
  const payments = existingPayments ?? (await recordedPayments(db, target.id));
  const totalMinor = payments.reduce((sum, one) => sum + one.amountMinor, 0n);
  const card = provenCard([page], totalMinor);
  if (!card) return null;
  const { date: orderedAt } = target;
  try {
    const reading = {
      cardEndings: [card],
      yearInferred: claimedDayIsInferred(page, { orderedAt }),
      tenderInferred: false,
      proof: { cardAgreed: true, ledgerPartyId },
    };
    const order = { orderedAt, totalMinor };
    return (await checkRecordedPayment(db, target, reading, order)).namesAccount
      ? page
      : null;
  } catch (error) {
    if (error instanceof ItemizationRefused) return null;
    throw error;
  }
}

/** Look up the live Purchase for the exact seller using the caller's ownership rule. */
export async function readOrderProofPurchase(
  db: Database,
  {
    purchaseId,
    vendorId,
    vendorAccountId,
  }: { purchaseId: string; vendorId: string; vendorAccountId?: string },
  ownership: SQL,
) {
  const [target] = await repositoryQueries(db)
    .select()
    .from(purchase)
    .where(
      and(
        eq(purchase.id, parseEntityId("purchase", purchaseId)),
        eq(purchase.vendorId, parseEntityId("vendor", vendorId)),
        vendorAccountId === undefined
          ? undefined
          : eq(
              purchase.vendorAccountId,
              parseEntityId("vendorAccount", vendorAccountId),
            ),
        ownership,
        notDeleted(purchase),
      ),
    );
  return target ?? null;
}

/**
 * The page of a known order of this account, if it proves by itself whose login
 * shows it, as a repair Cubby starts has to: the order's number and
 * day, and its whole recorded payment by the one card that only this member uses.
 */
export async function proveAccountOrderPage(
  db: Database,
  member: CaptureMember,
  {
    vendorAccountId,
    vendorId,
  }: Pick<AccountRow, "vendorAccountId" | "vendorId">,
  known: { purchaseId: string; url: string },
  observed: BrowserCommandObservation,
) {
  const target = await readOrderProofPurchase(
    db,
    { purchaseId: known.purchaseId, vendorId, vendorAccountId },
    sql`(${purchase.purchaserOverrideId} IS NULL OR ${purchase.purchaserOverrideId} = ${member.ledgerPartyId})`,
  );
  return target
    ? proveOrderPaymentPage(db, member, target, known.url, observed)
    : null;
}

/** What Cubby keeps of a page a search read. The first has to prove the login,
 * and no other may show another member's order. A failed proof stops only the
 * search, as the page may have changed and every repair proves itself. */
export async function searchedPage(
  db: Database,
  member: CaptureMember,
  walk: NonNullable<ReturnType<typeof searchInput>>,
  url: string,
  observed: BrowserCommandObservation,
): Promise<KeptPage> {
  if (url === walk.initialUrl && !observed.challenge.detected) {
    const known = { purchaseId: walk.search.knownPurchaseId, url };
    const page = await proveAccountOrderPage(db, member, walk, known, observed);
    return page
      ? { page }
      : {
          page: null,
          errorCode: "login_unproven",
          errorMessage:
            "The page of a known order does not prove that this is its member's login. Cubby did not keep the page and reads no order history.",
        };
  }
  return proveAccountHistoryPage(db, member, walk.vendorId, url, observed);
}

/** An account history cannot include a purchase held by another member. */
export async function proveAccountHistoryPage(
  db: Database,
  member: CaptureMember,
  vendorId: string,
  url: string,
  observed: BrowserCommandObservation,
): Promise<KeptPage> {
  const list = unattendedList(observed, url);
  const keys = (list.page?.visibleOrders ?? []).map(({ orderId }) =>
    normalizeOrderKey(orderId),
  );
  if (!keys.length) return list;
  const held = await heldNumbers(db, vendorId, keys);
  return held.some(({ owner }) => owner && owner !== member.ledgerPartyId)
    ? {
        page: null,
        errorCode: OTHER_LOGIN,
        errorMessage:
          "This order history shows an order of another member's account. Cubby did not keep the page and ended the search.",
      }
    : list;
}

/** An order of the account with a saved page that proves the login. The page
 * proves it again, unless the browser has another login now. */
export async function provingOrder(
  db: Database,
  member: CaptureMember,
  account: AccountRow,
  restoredAfter?: { grantId: string; at: Date },
) {
  const { observation } = browserAgentCommand;
  const rows = await repositoryQueries(db)
    .select({
      purchaseId: browserOrderLocator.purchaseId,
      url: sql<string>`${browserOrderLocator.detailUrl}`,
      page: observation,
      commandId: browserAgentCommand.id,
    })
    .from(browserAgentCommand)
    .innerJoin(
      browserOrderLocator,
      sql`${browserOrderLocator.detailUrl} = ${observation}->>'finalUrl'`,
    )
    .innerJoin(run, eq(run.id, browserAgentCommand.runId))
    .where(
      and(
        eq(browserAgentCommand.ledgerPartyId, member.ledgerPartyId),
        eq(browserAgentCommand.userId, member.userId),
        eq(browserAgentCommand.status, "completed"),
        eq(browserOrderLocator.ledgerPartyId, member.ledgerPartyId),
        eq(
          browserOrderLocator.vendorId,
          parseEntityId("vendor", account.vendorId),
        ),
        restoredAfter &&
          and(
            eq(browserAgentCommand.targetGrantId, restoredAfter.grantId),
            gt(browserAgentCommand.completedAt, restoredAfter.at),
            eq(run.trigger, runTrigger.enum.manual),
            notDeleted(run),
          ),
      ),
    )
    .orderBy(desc(browserAgentCommand.completedAt))
    .limit(10);
  for (const { purchaseId, url, page, commandId } of rows) {
    const known = purchaseId && { purchaseId, url };
    if (
      known &&
      page &&
      (await proveAccountOrderPage(db, member, account, known, page))
    )
      return { ...known, commandId };
  }
  return null;
}

/** One search answers for a purchase with these facts. */
export const searchFacts = (
  history: string,
  ...facts: (string | null)[]
): Promise<string> =>
  sha256Hex(JSON.stringify([SEARCH_VERSION, history, ...facts]));

/** The orders this browser's searches found, by purchase. A newer search of a
 * purchase replaces what an older one said, also when it found none. What was
 * found before this browser met another member's login there says nothing. Only
 * one that fits no other purchase is the purchase's `sole` lead. */
export async function orderLeads(
  db: Database,
  grantId: string,
  accounts: readonly AccountRow[],
) {
  const rows = accounts.length
    ? await repositoryQueries(db)
        .select({
          accountId: run.vendorAccountId,
          search: sql<OrderSearch>`${run.input}->'search'`,
          proposal: browserRepairProposal.proposal,
        })
        .from(browserRepairProposal)
        .innerJoin(run, eq(run.id, browserRepairProposal.runId))
        .where(
          and(
            inArray(
              run.vendorAccountId,
              accounts.map(({ vendorAccountId }) =>
                parseEntityId("vendorAccount", vendorAccountId),
              ),
            ),
            sql`${run.input}->'search' IS NOT NULL`,
            sql`${run.input}->>'targetGrantId' = ${grantId}`,
            sql`NOT EXISTS (SELECT 1 FROM ${browserAgentCommand} met
              JOIN ${run} other ON other.id = met."runId" AND ${notDeleted("other")}
              WHERE met."errorCode" = ${OTHER_LOGIN} AND met."targetGrantId" = ${grantId}
                AND other."vendorAccountId" = ${outer(run.vendorAccountId)}
                AND met."completedAt" >= ${outer(browserRepairProposal.createdAt)})`,
          ),
        )
        .orderBy(asc(browserRepairProposal.createdAt))
    : [];
  const found = new Map<
    string,
    { orders: (OrderLead & { fits: string })[]; history: string; facts: string }
  >();
  for (const { accountId, search, proposal } of rows)
    for (const { purchaseShortcode: code, facts } of search.wanted)
      found.set(code, {
        history: search.history,
        facts,
        orders: (proposal.leads ?? [])
          .filter((lead) => lead.purchaseShortcode === code)
          // An order is one however its page is addressed.
          .map((lead) => ({ ...lead, fits: `${accountId} ${lead.orderId}` })),
      });
  const fitsCount = new Map<string, number>();
  for (const { orders } of found.values()) {
    for (const { fits } of orders) {
      fitsCount.set(fits, (fitsCount.get(fits) ?? 0) + 1);
    }
  }
  return new Map(
    [...found].flatMap(([code, { orders, ...given }]) => {
      const [first] = orders;
      return first && orders.length === 1 && fitsCount.get(first.fits) === 1
        ? [[code, { ...given, ...first }] as const]
        : [];
    }),
  );
}

/** The history's pages from its start on, or none if one between them was not
 * read or one is cut off. */
function unbrokenList(
  history: string,
  pages: readonly BrowserCommandObservation[],
) {
  const number = (url: string) => Number(new URL(url).searchParams.get("page"));
  const lists = pages
    .filter(({ kind }) => kind === "order_list")
    .toSorted((a, b) => number(a.finalUrl) - number(b.finalUrl));
  const read = lists.map(({ finalUrl }) => number(finalUrl));
  // Page 1 is the start again, or the page after a start that links to it.
  const linksFirst = lists[0]?.links.some(
    ({ href }) => isHistoryPage(href, history) && number(href) === 1,
  );
  const unbroken = read.every((at, i) => {
    const before = read[i - 1] ?? at;
    return at - before <= 1 || (at === 2 && before === 0 && !linksFirst);
  });
  return unbroken && !lists.some(({ truncated }) => truncated) ? lists : [];
}

/**
 * The leads a search may leave: a wanted purchase, and an order its pages list
 * by number and link that Cubby does not hold yet. Another order there might
 * fit as well, so the list has to go on to a known order from before the days
 * that order can be of, and print the purchase's total once. Seeing another
 * member's order drops all leads.
 */
export async function provenLeads(
  db: Database,
  { run: { id }, input }: Walk,
  pages: readonly BrowserCommandObservation[],
  leads: readonly Omit<OrderLead, "url">[] = [],
): Promise<OrderLead[] | undefined> {
  const walk = searchInput(input);
  if (!walk) return undefined;
  if (!leads.length || (await searchStopped(db, id))) return [];
  const { history, wanted } = walk.search;
  const lists = unbrokenList(history, pages);
  const listed = lists.flatMap((page) =>
    (page.visibleOrders ?? []).flatMap(({ orderId, linkRef }) => {
      const link = page.links.find(({ ref }) => ref === linkRef);
      return link ? [{ key: normalizeOrderKey(orderId), url: link.href }] : [];
    }),
  );
  const held = await heldNumbers(
    db,
    walk.vendorId,
    listed.map(({ key }) => key),
  );
  // The start of a history can have a second address with the same orders.
  const distinct = uniqBy(
    lists,
    ({ visibleOrders, finalUrl }) =>
      visibleOrders?.map(({ orderId }) => orderId).join() || finalUrl,
  );
  const dropped = new Set(held.map(({ key }) => key));
  const kept = new Map<string, OrderLead>();
  for (const { purchaseShortcode, orderId } of leads) {
    const key = normalizeOrderKey(orderId);
    const at = listed.findLastIndex((order) => order.key === key);
    const one = wanted.find(
      (given) => given.purchaseShortcode === purchaseShortcode,
    );
    const url = listed[at]?.url;
    if (!one || !url) continue;
    const since = shiftPlainDate(one.date, -PROOF_LAG_DAYS);
    const older = held.filter(({ date }) => date !== null && date < since);
    // It may be this purchase's order, so it is no other's either.
    if (!listed.slice(at).some((row) => older.some((o) => o.key === row.key)))
      dropped.add(key);
    else if (
      sumBy(distinct, (page) => timesPrinted(page, one.total)) === 1 &&
      supportsOrderFinding(pages, url, { orderId })
    )
      kept.set(`${purchaseShortcode} ${key}`, {
        purchaseShortcode,
        orderId: key,
        url,
      });
  }
  return [...kept.values()].filter(({ orderId }) => !dropped.has(orderId));
}
