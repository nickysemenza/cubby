import {
  browserCommandStatus,
  type OrderSearch,
} from "@cubby/schemas/browser-repair";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { minorToMoney } from "@cubby/schemas/values/money";
import { and, eq, gte, isNull, or, sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import { browserAgentCommand } from "~/server/db/browser-companion-schema";
import { outer } from "~/server/db/helpers/related";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { purchase, run } from "~/server/db/schema";
import { createLogger } from "~/server/observability/log";

import { isAllowedBrowserHost } from "../policy/browser-policy";
import { memberAccounts } from "../repo/grants";
import { otherLogins, provingOrder, searchFacts } from "../repo/history-walk";
import { onAnothersCard, recordedPayments } from "../repo/recorded-payments";
import {
  CANDIDATE_LIMIT,
  mayOpen,
  openRun,
  paid,
  purchasesToRepair,
  type Browser,
} from "../repo/repair-admission";
import { readMemberSettings } from "../repo/settings";
import { resolveStoreVendor } from "../repo/store-resolver";
import { historyBookmark } from "./browser-command-lifecycle";

const logger = createLogger("order-search");

/**
 * A store's order history to search, and the purchases there without an order
 * number that no search was given with these facts. One history is searched
 * once a day at most, and only where the vendor has a bookmark of it and a known
 * order can prove the login first, and not where this browser met another
 * member's login. One that never read the history counts for that day only.
 */
export async function nextOrderSearch(
  db: Database,
  browser: Browser,
  today: Date,
) {
  const { grantId, member } = browser;
  const settings = await readMemberSettings(db, member);
  const q = repositoryQueries(db);
  const accounts = await memberAccounts(db, member);
  const others = await otherLogins(db, grantId, accounts);
  for (const account of accounts) {
    const start = historyBookmark({
      website: account.website,
      history: account.historyBookmark,
    });
    const host = start && new URL(start).hostname;
    if (
      !host ||
      others.has(account.vendorAccountId) ||
      !isAllowedBrowserHost(host, settings) ||
      !(await mayOpen(db, browser, account))
    )
      continue;
    const accountId = parseEntityId("vendorAccount", account.vendorAccountId);
    const runs = await q
      .select({
        search: sql<OrderSearch | null>`${run.input}->'search'`,
        read: sql<boolean>`EXISTS (SELECT 1 FROM ${browserAgentCommand} page
          WHERE page."runId" = ${outer(run.id)} AND page.status = ${browserCommandStatus.enum.completed}
            AND page.url = ${outer(run.input)}->'search'->>'history')`,
        busy: sql<boolean>`${openRun} OR (${run.input}->'search' IS NOT NULL AND ${gte(run.createdAt, today)})`,
      })
      .from(run)
      .where(
        and(
          eq(run.vendorAccountId, accountId),
          or(openRun, sql`${run.input}->'search' IS NOT NULL`),
        ),
      );
    if (runs.some(({ busy }) => busy)) continue;
    const given = new Set(
      runs.flatMap(
        ({ search, read }) =>
          (read && search?.wanted.map(({ facts }) => facts)) || [],
      ),
    );
    const rows = await purchasesToRepair(
      db,
      browser,
      [account],
      and(isNull(purchase.orderId), paid),
    );
    const wanted: OrderSearch["wanted"] = [];
    for (const { id, shortcode, date, money, open, askedAt } of rows) {
      if (wanted.length === CANDIDATE_LIMIT) break;
      const facts = await searchFacts(
        start,
        account.vendorAccountId,
        grantId,
        id,
        date,
        money,
      );
      if (open || askedAt || !date || given.has(facts)) continue;
      const payments = await recordedPayments(db, id);
      if (await onAnothersCard(db, payments, member.ledgerPartyId)) continue;
      wanted.push({
        purchaseShortcode: parseShortcodeFor("purchase", shortcode),
        date,
        total: minorToMoney(
          payments.reduce((sum, { amountMinor }) => sum + amountMinor, 0n),
        ),
        cards: [...new Set(payments.flatMap(({ known: cards }) => cards))],
        facts,
      });
    }
    if (!wanted.length) continue;
    const known = await provingOrder(db, member, account);
    if (!known) {
      logger.info("No known order proves this login, so nothing is searched", {
        vendorAccountId: accountId,
      });
      continue;
    }
    const store = await resolveStoreVendor(db, member, host);
    if (
      isAllowedBrowserHost(new URL(known.url).hostname, settings) &&
      store.kind === "resolved" &&
      store.account?.vendorAccountId === account.vendorAccountId
    )
      return {
        vendorAccount: parseShortcodeFor(
          "vendorAccount",
          account.vendorAccountShortcode,
        ),
        url: known.url,
        search: { history: start, knownPurchaseId: known.purchaseId, wanted },
      };
  }
  return null;
}
