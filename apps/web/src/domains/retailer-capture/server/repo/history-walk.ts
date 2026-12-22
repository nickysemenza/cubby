import type {
  BrowserCommandObservation,
  OrderLead,
  OrderSearch,
  PurchaseRepairRunInput,
} from "@cubby/schemas/browser-repair";
import { parseEntityId, type RunId } from "@cubby/schemas/identifiers";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { and, asc, desc, eq, gte, inArray, max, sql } from "drizzle-orm";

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
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { purchase, run, vendorAccount } from "~/server/db/schema";

import { supportsOrderFinding } from "../policy/order-finding";
import {
  claimedDayIsInferred,
  ItemizationRefused,
  provenCard,
} from "../policy/printed-order";
import {
  isHistoryPage,
  type KeptPage,
  unattendedList,
  unattendedPage,
} from "../policy/unattended-repair";
import type { AccountRow, CaptureMember } from "./grants";
import { purchaseOrderKey } from "./purchase-scope";
import {
  checkRecordedPayment,
  PROOF_LAG_DAYS,
  recordedPayments,
} from "./recorded-payments";

/** A search's history page showed an order of another member's account. */
const OTHER_LOGIN = "other_login";
/** How long no search starts there in that browser. */
const OTHER_LOGIN_DAYS = 30;
/** Raise it to search again for every purchase already searched for. */
const SEARCH_VERSION = 1;

type Walk = {
  run: { id: RunId };
  input: PurchaseRepairRunInput;
  member: CaptureMember;
};

/** The input of a search for order numbers, and of no other Run. */
export const searchInput = (input: PurchaseRepairRunInput) =>
  input.targetKind === "vendor_account" && input.search
    ? { ...input, search: input.search }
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
      owner: vendorAccount.ledgerPartyId,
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

/** Whether a history page shows a number that another member's account holds,
 * linked or only printed. A short number could be a year or a price. */
async function showsOtherLogin(
  db: Database,
  { vendorId }: NonNullable<ReturnType<typeof searchInput>>,
  { ledgerPartyId }: CaptureMember,
  page: BrowserCommandObservation,
) {
  const printed = [page.text, ...page.tables.flatMap(({ rows }) => rows.flat())]
    .join("\n")
    .toUpperCase()
    .split(/[^A-Z0-9_.-]+/u)
    .filter((token) => token.length > 5 && /\d/u.test(token));
  const linked = (page.visibleOrders ?? []).map(({ orderId }) =>
    normalizeOrderKey(orderId),
  );
  const held = await heldNumbers(db, vendorId, [
    ...new Set([...linked, ...printed]),
  ]);
  return held.some(({ owner }) => owner !== null && owner !== ledgerPartyId);
}

/** When a search in this browser last met another member's login at each of
 * these accounts, if it did. */
export async function otherLogins(
  db: Database,
  grantId: string,
  accounts: readonly AccountRow[],
) {
  const rows = await repositoryQueries(db)
    .select({
      id: run.vendorAccountId,
      at: max(browserAgentCommand.completedAt),
    })
    .from(browserAgentCommand)
    .innerJoin(run, eq(run.id, browserAgentCommand.runId))
    .where(
      and(
        inArray(
          run.vendorAccountId,
          accounts.map(({ vendorAccountId }) =>
            parseEntityId("vendorAccount", vendorAccountId),
          ),
        ),
        eq(browserAgentCommand.errorCode, OTHER_LOGIN),
        eq(browserAgentCommand.targetGrantId, grantId),
        gte(
          browserAgentCommand.completedAt,
          new Date(Date.now() - OTHER_LOGIN_DAYS * 86_400_000),
        ),
      ),
    )
    .groupBy(run.vendorAccountId);
  return new Map(rows.map(({ id, at }) => [String(id), at]));
}

/**
 * The page of a known order of this account, if it proves by itself whose login
 * shows it, as a repair without a history check has to: the order's number and
 * day, and its whole recorded payment by the one card that only this member uses.
 */
async function ownOrderPage(
  db: Database,
  { ledgerPartyId }: CaptureMember,
  { vendorAccountId }: Pick<AccountRow, "vendorAccountId">,
  known: { purchaseId: string; url: string },
  observed: BrowserCommandObservation,
) {
  const [target] = await repositoryQueries(db)
    .select()
    .from(purchase)
    .where(
      and(
        eq(purchase.id, parseEntityId("purchase", known.purchaseId)),
        eq(
          purchase.vendorAccountId,
          parseEntityId("vendorAccount", vendorAccountId),
        ),
        notDeleted(purchase),
      ),
    );
  if (!target?.orderId || !target.date) return null;
  const { page } = unattendedPage(observed, known.url, target.orderId);
  const payments = await recordedPayments(db, target.id);
  const totalMinor = payments.reduce((sum, one) => sum + one.amountMinor, 0n);
  const card = page && provenCard([page], totalMinor);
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
    return (await checkRecordedPayment(db, target, reading, order))
      ? page
      : null;
  } catch (error) {
    if (error instanceof ItemizationRefused) return null;
    throw error;
  }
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
    const page = await ownOrderPage(db, member, walk, known, observed);
    return page
      ? { page }
      : {
          page: null,
          errorCode: "login_unproven",
          errorMessage:
            "The page of a known order does not prove that this is its member's login. Cubby did not keep the page and reads no order history.",
        };
  }
  const list = unattendedList(observed, url);
  return list.page && (await showsOtherLogin(db, walk, member, observed))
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
) {
  const { observation } = browserAgentCommand;
  const rows = await repositoryQueries(db)
    .select({
      purchaseId: browserOrderLocator.purchaseId,
      url: sql<string>`${browserOrderLocator.detailUrl}`,
      page: observation,
    })
    .from(browserAgentCommand)
    .innerJoin(
      browserOrderLocator,
      sql`${browserOrderLocator.detailUrl} = ${observation}->>'finalUrl'`,
    )
    .where(
      and(
        eq(browserAgentCommand.ledgerPartyId, member.ledgerPartyId),
        eq(browserAgentCommand.status, "completed"),
        eq(browserOrderLocator.ledgerPartyId, member.ledgerPartyId),
        eq(
          browserOrderLocator.vendorId,
          parseEntityId("vendor", account.vendorId),
        ),
      ),
    )
    .orderBy(desc(browserAgentCommand.completedAt))
    .limit(10);
  for (const { purchaseId, url, page } of rows) {
    const known = purchaseId && { purchaseId, url };
    if (known && page && (await ownOrderPage(db, member, account, known, page)))
      return known;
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
 * purchase replaces what an older one said, also when it found none. Only one
 * that fits no other purchase is the purchase's `sole` lead. */
export async function orderLeads(
  db: Database,
  grantId: string,
  accounts: readonly AccountRow[],
) {
  const others = await otherLogins(db, grantId, accounts);
  const rows = accounts.length
    ? await repositoryQueries(db)
        .select({
          accountId: run.vendorAccountId,
          search: sql<OrderSearch>`${run.input}->'search'`,
          proposal: browserRepairProposal.proposal,
          at: browserRepairProposal.createdAt,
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
          ),
        )
        .orderBy(asc(browserRepairProposal.createdAt))
    : [];
  const found = new Map<
    string,
    { orders: (OrderLead & { fits: string })[]; history: string; facts: string }
  >();
  for (const { accountId, search, proposal, at } of rows) {
    const otherAt = others.get(String(accountId));
    if (otherAt && otherAt >= at) continue;
    for (const { purchaseShortcode: code, facts } of search.wanted)
      found.set(code, {
        history: search.history,
        facts,
        orders: (proposal.leads ?? [])
          .filter((lead) => lead.purchaseShortcode === code)
          // An order is one however its page is addressed.
          .map((lead) => ({ ...lead, fits: `${accountId} ${lead.orderId}` })),
      });
  }
  const all = [...found.values()].flatMap(({ orders }) => orders);
  return new Map(
    [...found].flatMap(([code, { orders, ...given }]) => {
      const [first] = orders;
      return first &&
        orders.length === 1 &&
        all.filter(({ fits }) => fits === first.fits).length === 1
        ? [[code, { ...given, ...first }] as const]
        : [];
    }),
  );
}

/** A list that goes on without a link to its next page. */
const GOES_ON =
  /^(?:next|older|(?:load|show|view|see) (?:more|older))\b.{0,20}$/imu;

/**
 * The day since when these pages surely list every order, or null. A list runs
 * from new to old, so it is the day of the oldest order there that Cubby knows.
 * Once no page is left to read, it is any day, which is "".
 */
function listedSince(
  history: string,
  pages: readonly BrowserCommandObservation[],
  known: readonly (string | null)[],
) {
  const lists = pages.filter(({ kind }) => kind === "order_list");
  if (lists.some(({ truncated }) => truncated)) return null;
  const number = (url: string) => Number(new URL(url).searchParams.get("page"));
  const linked = lists
    .flatMap(({ links }) => links.map(({ href }) => href))
    .filter((href) => isHistoryPage(href, history));
  // The start of the list has a number too.
  const first = linked.some((href) => number(href) === 0) ? 0 : 1;
  const unread = linked.filter(
    (href) =>
      number(href) !== first && !lists.some((page) => page.finalUrl === href),
  );
  if (
    !unread.length &&
    (linked.length || !lists.some(({ text }) => GOES_ON.test(text)))
  )
    return "";
  const last = Math.max(...lists.map(({ finalUrl }) => number(finalUrl)));
  if (!unread.length || !unread.every((href) => number(href) > last))
    return null;
  return known.filter((day) => day !== null).toSorted()[0] ?? null;
}

/**
 * The leads a search may leave: a wanted purchase, and an order its pages list
 * by number and link that Cubby does not hold yet. The pages have to cover the
 * days that order can be of, or another one there might fit as well. Seeing
 * another member's order drops them all.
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
  const listed = pages.flatMap((page) =>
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
  const since = listedSince(
    history,
    pages,
    held.map(({ date }) => date),
  );
  const dropped = new Set(held.map(({ key }) => key));
  const kept = new Map<string, OrderLead>();
  for (const { purchaseShortcode, orderId } of leads) {
    const key = normalizeOrderKey(orderId);
    const url = listed.find((order) => order.key === key)?.url;
    const date = wanted.find(
      (one) => one.purchaseShortcode === purchaseShortcode,
    )?.date;
    if (!date) continue;
    // It may be this purchase's order, so it is no other's either.
    if (since === null || since >= shiftPlainDate(date, -PROOF_LAG_DAYS))
      dropped.add(key);
    else if (url && supportsOrderFinding(pages, url, { orderId }))
      kept.set(`${purchaseShortcode} ${key}`, {
        purchaseShortcode,
        orderId: key,
        url,
      });
  }
  return [...kept.values()].filter(({ orderId }) => !dropped.has(orderId));
}
