import {
  browserCommandStatus,
  type OrderSearch,
} from "@cubby/schemas/browser-repair";
import {
  parseEntityId,
  parseShortcodeFor,
  type VendorAccountShortcode,
} from "@cubby/schemas/identifiers";
import { runStatus } from "@cubby/schemas/run-fields";
import { minorToMoney } from "@cubby/schemas/values/money";
import { and, eq, gte, isNull, ne, or, sql, type SQL } from "drizzle-orm";

import type { Database } from "~/server/db";
import { browserAgentCommand } from "~/server/db/browser-companion-schema";
import { outer } from "~/server/db/helpers/related";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { purchase, run } from "~/server/db/schema";
import { createLogger } from "~/server/observability/log";

import { isForbiddenBrowserHost } from "../policy/browser-policy";
import { memberAccounts } from "../repo/grants";
import { OTHER_LOGIN, provingOrder, searchFacts } from "../repo/history-walk";
import {
  compareRepairPicks,
  rankPurchaseRepairs,
  type PurchaseRepairPick,
  type PurchaseRepairWindow,
} from "../repo/purchase-repair-priority";
import { onAnothersCard, recordedPayments } from "../repo/recorded-payments";
import { isAccountInRedirectBackoff } from "../repo/redirect-backoff";
import {
  CANDIDATE_LIMIT,
  mayOpen,
  openRun,
  purchasesToRepair,
  type Browser,
} from "../repo/repair-admission";
import { historicalPick, paid } from "../repo/repair-retry";
import { resolveStoreVendor } from "../repo/store-resolver";
import { memberStartedSince } from "../repo/store-stops";
import { historyBookmark } from "./browser-command-lifecycle";

const logger = createLogger("order-search");
const WAIT_DAYS = 30;

/**
 * A store's order history to search, and the purchases there without an order
 * number. One history is searched once a day at most, and only where the vendor
 * has a bookmark of it and a known order can prove the login first. What a
 * search of this browser was given waits 30 days, or until the member starts a
 * repair at that store. An unfinished older search only holds up older searches
 * after that day, unless the browser encountered another member's login.
 */
export async function nextOrderSearch(
  db: Database,
  browser: Browser,
  today: Date,
  now = new Date(),
  window: PurchaseRepairWindow = "recent",
  boostedOnly = false,
) {
  const { grantId, member } = browser;
  const q = repositoryQueries(db);
  const page = (which: SQL) =>
    sql`EXISTS (SELECT 1 FROM ${browserAgentCommand} page
      WHERE page."runId" = ${outer(run.id)} AND ${which})`;
  const read = page(sql`page.status = ${browserCommandStatus.enum.completed}
    AND page.url = ${outer(run.input)}->'search'->>'history'`);
  const waits = sql<boolean>`(${run.input}->>'targetGrantId' = ${grantId}
    AND ${gte(run.createdAt, new Date(today.getTime() - WAIT_DAYS * 86_400_000))}
    AND NOT ${memberStartedSince(outer(run.createdAt), outer(run.ledgerPartyId), outer(run.vendorId))})`;
  const otherLogin = page(sql`page."errorCode" = ${OTHER_LOGIN}`);
  const failed = sql`(${ne(run.status, runStatus.enum.completed)} OR NOT ${read})`;
  const accountWait = sql`(${otherLogin} OR (${failed}
    ${window === "recent" ? sql`AND NOT ${historicalPick}` : sql``}))`;
  let best: {
    vendorAccount: VendorAccountShortcode;
    url: string;
    search: OrderSearch;
    pick: PurchaseRepairPick;
  } | null = null;
  for (const account of await memberAccounts(db, member)) {
    const start = historyBookmark({
      website: account.website,
      history: account.historyBookmark,
    });
    const host = start && new URL(start).hostname;
    if (
      !host ||
      isForbiddenBrowserHost(host) ||
      !(await mayOpen(db, browser, account)) ||
      (await isAccountInRedirectBackoff(
        db,
        {
          vendorAccountId: account.vendorAccountId,
          ledgerPartyId: member.ledgerPartyId,
        },
        now,
      ))
    )
      continue;
    const accountId = parseEntityId("vendorAccount", account.vendorAccountId);
    const runs = await q
      .select({
        search: sql<OrderSearch | null>`${run.input}->'search'`,
        waits,
        busy: sql<boolean>`${openRun} OR (${run.input}->'search' IS NOT NULL
          AND (${gte(run.createdAt, today)} OR (${waits} AND ${accountWait})))`,
      })
      .from(run)
      .where(
        and(
          eq(run.vendorAccountId, accountId),
          or(
            openRun,
            and(
              sql`${run.input}->'search' IS NOT NULL`,
              or(gte(run.createdAt, today), waits),
            ),
          ),
        ),
      );
    if (runs.some(({ busy }) => busy)) continue;
    const given = new Set(
      runs.flatMap(
        ({ search, waits }) =>
          (waits && search?.wanted.map(({ facts }) => facts)) || [],
      ),
    );
    const rows = await purchasesToRepair(
      db,
      browser,
      [account],
      and(isNull(purchase.orderId), paid),
      undefined,
      { window, now },
    );
    const wanted: OrderSearch["wanted"] = [];
    let pick: PurchaseRepairPick | undefined;
    let oldestEligibleDate: string | undefined;
    const ranked = await rankPurchaseRepairs(
      db,
      member,
      rows.filter(({ open, askedAt }) => !open && !askedAt),
      "search",
      window,
      now,
      window === "recent",
    );
    const incidental: PurchaseRepairPick["outcome"][] = [];
    for (const {
      row: { id, shortcode, date, money },
      pick: rankedPick,
      snoozed,
      boosted,
    } of ranked) {
      if (wanted.length === (window === "historical" ? 1 : CANDIDATE_LIMIT))
        break;
      // A snoozed purchase can use the history already in scope for the
      // eligible purchases. It cannot extend the search farther back.
      if (!pick && (snoozed || (boostedOnly && !boosted))) continue;
      if (!date) continue;
      if (snoozed && (!oldestEligibleDate || date < oldestEligibleDate))
        continue;
      const facts = await searchFacts(
        start,
        account.vendorAccountId,
        grantId,
        id,
        date,
        money,
      );
      if (given.has(facts)) continue;
      const payments = await recordedPayments(db, id);
      // Without its day a payment proves no order, nor who used the card.
      if (
        payments.some(({ paidAt }) => !paidAt) ||
        (await onAnothersCard(db, payments, member.ledgerPartyId))
      )
        continue;
      wanted.push({
        purchaseShortcode: parseShortcodeFor("purchase", shortcode),
        date,
        total: minorToMoney(
          payments.reduce((sum, { amountMinor }) => sum + amountMinor, 0n),
        ),
        cards: [...new Set(payments.flatMap(({ known: cards }) => cards))],
        facts,
      });
      pick ??= rankedPick;
      if (snoozed) incidental.push(rankedPick.outcome);
      else if (!oldestEligibleDate || date < oldestEligibleDate)
        oldestEligibleDate = date;
    }
    if (!pick || (best && compareRepairPicks(pick, best.pick) >= 0)) continue;
    const known = await provingOrder(db, member, account);
    if (!known) {
      logger.info("No known order proves this login, so nothing is searched", {
        vendorAccountId: accountId,
      });
      continue;
    }
    const store = await resolveStoreVendor(db, member, host);
    if (
      !isForbiddenBrowserHost(new URL(known.url).hostname) &&
      store.kind === "resolved" &&
      store.account?.vendorAccountId === account.vendorAccountId
    )
      best = {
        vendorAccount: parseShortcodeFor(
          "vendorAccount",
          account.vendorAccountShortcode,
        ),
        url: known.url,
        search: { history: start, knownPurchaseId: known.purchaseId, wanted },
        pick: incidental.length ? { ...pick, incidental } : pick,
      };
  }
  return best;
}
