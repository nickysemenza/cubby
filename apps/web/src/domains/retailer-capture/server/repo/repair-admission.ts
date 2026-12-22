import {
  browserEvidenceRefusal,
  browserEvidenceRunInput,
  historyOrderNumber,
  type RepairAdmission,
} from "@cubby/schemas/browser-repair";
import {
  parseEntityId,
  parseShortcodeFor,
  type PurchaseId,
  type RunId,
} from "@cubby/schemas/identifiers";
import { runPurpose, runTrigger } from "@cubby/schemas/run-fields";
import { verifiedPageUrl } from "@cubby/schemas/values/safe-page-url";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { purchaseOrderUrl } from "@cubby/schemas/vendor";
import {
  and,
  asc,
  eq,
  inArray,
  isNotNull,
  isNull,
  or,
  sql,
  type SQL,
} from "drizzle-orm";

import {
  normalizeOrderKey,
  vendorOrderIdsSql,
} from "~/domains/purchase-money/server/repo/order-identity";
import {
  dateBeforeItemizing,
  itemizationNeverUndone,
  itemizedByRun,
} from "~/domains/purchase-money/server/repo/purchase-itemization";
import { purchaseMissesItems } from "~/domains/purchase/server/repo/work-sources";
import type { Database } from "~/server/db";
import {
  browserCompanionGrant,
  browserOrderLocator,
} from "~/server/db/browser-companion-schema";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { outer } from "~/server/db/helpers/related";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  financialTransactionAllocation,
  purchase,
  run,
  vendorAccount,
} from "~/server/db/schema";

import type { loadRepairRun } from "../operations/browser-command-lifecycle";
import {
  isAllowedBrowserHost,
  isForbiddenBrowserHost,
} from "../policy/browser-policy";
import {
  isUnattended,
  namesOrder,
  sameAddress,
} from "../policy/unattended-repair";
import {
  evidenceRuns,
  orderCheckBinding,
  orderDiscoveries,
  signedInSince,
} from "./browser-evidence";
import { memberAccounts, type AccountRow, type CaptureMember } from "./grants";
import { orderLeads, searchFacts, searchInput } from "./history-walk";
import { unattendedEnabled, unattendedSwitchHint } from "./itemization-switch";
import { memberOwnsPurchase } from "./purchase-scope";
import { readMemberSettings } from "./settings";
import { resolveStoreVendor } from "./store-resolver";

const WINDOW_DAYS = 30;
export const CANDIDATE_LIMIT = 50;

export const openRun = inArray(run.status, [
  "running",
  "paused",
  "paused_auth",
  "paused_offline",
  "needs_review",
]);

export type Browser = { grantId: string; member: CaptureMember };

/** This browser's own history checks that found their order, while it is
 * still connected. A later check of an order takes over its client key. The
 * binding names the account, login, history and purchase each was made for.
 * One from before this browser met another login there is stale, whatever ended
 * that stop: it says nothing now, but its order was looked for already. */
async function foundChecks(db: Database, { grantId, member }: Browser) {
  const rows = await repositoryQueries(db)
    .select({
      input: run.input,
      endedAt: run.endedAt,
      stale: sql<boolean>`EXISTS (SELECT 1 FROM ${run} other
        WHERE ${notDeleted("other")} AND other."ledgerPartyId" = ${member.ledgerPartyId}
          AND other.input->>'grantId' = ${grantId}
          AND other.input->'approval'->>'vendorAccount' = ${run.input}->'approval'->>'vendorAccount'
          AND (other.input->>'otherLoginAt' IS NOT NULL
            OR other.input->'result'->>'reason' = ${browserEvidenceRefusal.enum.identity})
          AND coalesce((other.input->>'otherLoginAt')::timestamptz AT TIME ZONE 'UTC',
            other."endedAt") >= ${run.endedAt})`,
    })
    .from(run)
    .innerJoin(
      browserCompanionGrant,
      and(
        sql`${browserCompanionGrant.id}::text = ${run.input}->>'grantId'`,
        isNull(browserCompanionGrant.revokedAt),
      ),
    )
    .where(
      and(
        evidenceRuns,
        isNotNull(run.clientKey),
        eq(run.status, "completed"),
        eq(run.actorUserId, member.userId),
        eq(run.ledgerPartyId, member.ledgerPartyId),
        sql`${run.input}->>'grantId' = ${grantId}`,
        sql`${run.input}->'result'->>'orderFound' = 'true'`,
        // A check runs only for a recent order, so an older one has expired.
        sql`${run.createdAt} >= current_date - ${WINDOW_DAYS}::int`,
      ),
    )
    .orderBy(asc(run.endedAt), asc(run.id));
  return new Map(
    rows.flatMap(({ input, endedAt, stale }) => {
      const check = browserEvidenceRunInput.safeParse(input).data;
      return check?.approval.kind === "missing_order"
        ? [
            [
              check.binding,
              { orderNumber: check.approval.orderNumber, endedAt, stale },
            ] as const,
          ]
        : [];
    }),
  );
}

const recorded = outer(purchase.id);
/** Whether a payment for the purchase is recorded. */
export const paid = sql<boolean>`EXISTS (SELECT 1 FROM ${financialTransactionAllocation} paid
  WHERE paid."purchaseId" = ${recorded} AND ${notDeleted("paid")})`;
const connected = (grantId: string) =>
  sql`EXISTS (SELECT 1 FROM ${browserCompanionGrant}
    WHERE ${browserCompanionGrant.id} = ${grantId} AND ${browserCompanionGrant.revokedAt} IS NULL)`;

/** Whether this browser may still open the member's account by itself. */
export const mayOpen = (
  db: Database,
  { grantId, member }: Browser,
  account: Pick<AccountRow, "vendorAccountId">,
) =>
  repositoryQueries(db).$count(
    vendorAccount,
    and(
      eq(
        vendorAccount.id,
        parseEntityId("vendorAccount", account.vendorAccountId),
      ),
      eq(vendorAccount.ledgerPartyId, member.ledgerPartyId),
      notDeleted(vendorAccount),
      connected(grantId),
      signedInSince(account),
    ),
  );

/** The member's recent purchases at these accounts that lack their items. */
export function purchasesToRepair(
  db: Database,
  { grantId, member }: Browser,
  accounts: readonly AccountRow[],
  which: SQL | undefined,
  own?: { runId: RunId; purchaseId: PurchaseId },
) {
  const purchaseId = outer(purchase.id);
  const repairs = sql`FROM ${run} WHERE ${run.purpose} = ${runPurpose.enum.purchase_repair}
    AND ${run.input}->>'purchaseId' = ${purchaseId}::text AND ${notDeleted(run)}`;
  return repositoryQueries(db)
    .select({
      id: purchase.id,
      shortcode: purchase.shortcode,
      orderId: purchase.orderId,
      vendorId: purchase.vendorId,
      vendorAccountId: purchase.vendorAccountId,
      // An allocation or a total that arrives later is new evidence.
      money: sql<string>`jsonb_build_array(${purchase.statedTotal},
        (SELECT sum(e."costMinor") FROM "Expense" e WHERE e."purchaseId" = ${purchaseId} AND ${notDeleted("e")}),
        (SELECT sum(a."amountMinor") FROM "FinancialTransactionAllocation" a WHERE a."purchaseId" = ${purchaseId} AND ${notDeleted("a")}))::text`,
      saved: sql<
        string | null
      >`(SELECT l."detailUrl" FROM ${browserOrderLocator} l
        WHERE l."purchaseId" = ${purchaseId} AND l."ledgerPartyId" = ${member.ledgerPartyId}
          AND l."vendorId" = ${outer(purchase.vendorId)} AND l."detailUrl" IS NOT NULL
        ORDER BY l."updatedAt" DESC, l."detailUrl" LIMIT 1)`,
      paid,
      // The order's day may replace the bank's once this Run itemized it.
      date: own
        ? sql<string>`coalesce(${dateBeforeItemizing(purchase.id, own.runId)}, ${purchase.date}::text)`
        : sql<string>`${purchase.date}::text`,
      open: sql<boolean>`EXISTS (SELECT 1 ${repairs} AND ${openRun} AND ${isNull(run.retiredAt)})`,
      askedAt:
        sql<Date | null>`(SELECT max(coalesce(${run.endedAt}, ${run.updatedAt})) ${repairs}
        AND ${run.trigger} <> ${runTrigger.enum.scheduled})`.mapWith(
          run.endedAt,
        ),
    })
    .from(purchase)
    .where(
      and(
        own && eq(purchase.id, own.purchaseId),
        purchaseMissesItems(own && itemizedByRun(purchase.id, own.runId)),
        memberOwnsPurchase(member),
        isNull(purchase.sourceCurrency),
        sql`${purchase.date} >= current_date - ${WINDOW_DAYS}::int`,
        which,
        itemizationNeverUndone(purchase.id),
        connected(grantId),
        or(
          inArray(
            purchase.vendorAccountId,
            accounts.map((account) =>
              parseEntityId("vendorAccount", account.vendorAccountId),
            ),
          ),
          and(
            unattendedSwitchHint(member.ledgerPartyId),
            isNull(purchase.vendorAccountId),
            inArray(
              purchase.vendorId,
              accounts.map(({ vendorId }) => parseEntityId("vendor", vendorId)),
            ),
          ),
        ),
      ),
    )
    .orderBy(sql`${purchase.date} DESC`, asc(purchase.id));
}

/**
 * The purchases a Run nobody asked for may itemize, newest first, each with
 * the page to start on and the check that found its order, if one did. Without
 * a check, its page has a recorded payment to match. A purchase without a number
 * also needs the one order a search found for it. Admission picks one. The
 * Run it starts goes on only while `own` still finds the same facts, or after
 * its own items took the purchase off the list.
 */
export async function* repairableOrders(
  db: Database,
  browser: Browser,
  histories: Parameters<typeof orderDiscoveries>[2]["histories"],
  own?: { runId: RunId; purchaseId: PurchaseId; url: string | null },
) {
  const { grantId, member } = browser;
  const accounts = await memberAccounts(db, member);
  if (!accounts.length) return;
  const profiles = await orderDiscoveries(db, member, { histories });
  const checks = await foundChecks(db, browser);
  const settings = await readMemberSettings(db, member);
  const orderNumbers = [...checks.values()].map((check) => check.orderNumber);
  const leads = await orderLeads(db, grantId, accounts);
  const rows = await purchasesToRepair(
    db,
    browser,
    accounts,
    or(
      and(
        isNotNull(purchase.orderId),
        or(vendorOrderIdsSql(purchase.orderId, orderNumbers), paid),
      ),
      and(
        isNull(purchase.orderId),
        paid,
        inArray(purchase.shortcode, [...leads.keys()]),
      ),
    ),
    own,
  );

  for (const row of rows.slice(0, CANDIDATE_LIMIT)) {
    // A member has at most one live account at a store.
    const account = accounts.find(({ vendorAccountId, vendorId }) =>
      row.vendorAccountId
        ? row.vendorAccountId === vendorAccountId
        : row.vendorId === vendorId,
    );
    if (!account) continue;
    const sole = leads.get(row.shortcode);
    // A lead holds for the facts it was found on, and for the number its own
    // Run saved.
    const lead =
      sole &&
      (row.orderId
        ? normalizeOrderKey(row.orderId) === sole.orderId
        : sole.facts ===
          (await searchFacts(
            sole.history,
            account.vendorAccountId,
            grantId,
            row.id,
            row.date,
            row.money,
          )))
        ? sole
        : undefined;
    const key = normalizeOrderKey(row.orderId ?? lead?.orderId ?? "");
    const vendorAccountCode = parseShortcodeFor(
      "vendorAccount",
      account.vendorAccountShortcode,
    );
    const profile = profiles.find(
      (one) => one.account.vendorAccountId === account.vendorAccountId,
    );
    const login = profile && {
      accountIdentityDigest: profile.digest,
      history: profile.history,
    };
    const checked =
      login && (await orderCheckBinding(account, login, [row.id]));
    const check = checked ? checks.get(checked) : undefined;
    const found =
      check && normalizeOrderKey(check.orderNumber) === key ? check : undefined;
    if (found?.stale) continue;
    let admission: RepairAdmission;
    if (found && checked)
      admission = {
        vendorAccount: vendorAccountCode,
        ...login,
        orderNumber: found.orderNumber,
        binding: checked,
      };
    else {
      const orderNumber = historyOrderNumber.safeParse(key).data;
      if (!row.paid || !orderNumber) continue;
      const index = URL.parse(account.historyBookmark ?? "");
      const facts = [
        account.vendorAccountId,
        account.vendorId,
        grantId,
        row.id,
        row.date,
      ];
      admission = {
        vendorAccount: vendorAccountCode,
        ...(index && {
          history: {
            origin: index.origin,
            key: await sha256Hex(index.origin + index.pathname),
          },
        }),
        orderNumber,
        binding: await sha256Hex(JSON.stringify(["order_page", ...facts])),
      };
    }
    if (!(await mayOpen(db, browser, account))) continue;
    let start: URL | undefined;
    for (const raw of [
      lead?.url,
      row.saved,
      purchaseOrderUrl({ ...account, ...row }),
    ]) {
      const page = URL.parse(verifiedPageUrl(raw ?? "") ?? "");
      if (
        !start &&
        page &&
        !isForbiddenBrowserHost(page.hostname) &&
        isAllowedBrowserHost(page.hostname, settings) &&
        (!own || sameAddress(page.href, own.url)) &&
        (await namesOrder(page, admission, account.historyBookmark))
      )
        start = page;
    }
    if (!start) continue;
    // The same store and account rule the write will apply to the page.
    const store = await resolveStoreVendor(db, member, start.hostname);
    if (
      store.kind === "resolved" &&
      store.account?.vendorAccountId === account.vendorAccountId
    )
      yield {
        ...row,
        key,
        admission,
        url: start.href,
        foundAt: found?.endedAt,
      };
  }
}

type RepairRun = Pick<
  NonNullable<Awaited<ReturnType<typeof loadRepairRun>>>,
  "input" | "member"
> & { run: { id: RunId; trigger: string | null } };

/**
 * Whether this Run may read, send, store or write anything more. One a member
 * asked for always may. One nobody asked for needs the switch on and every
 * fact it was admitted on. The switch then holds until the caller's transaction
 * ends, so a stop waits for the page or the write it protects.
 */
export async function mayContinue(
  db: Database,
  { run: { id, trigger }, input, member }: RepairRun,
): Promise<boolean> {
  if (!isUnattended({ trigger })) return true;
  const search = searchInput(input);
  if (search?.targetGrantId) {
    const browser = { grantId: search.targetGrantId, member };
    return withTransactionDatabase(
      db,
      async (tx) =>
        (await unattendedEnabled(tx, member.ledgerPartyId)) &&
        (await mayOpen(tx, browser, search)) > 0,
    );
  }
  if (!("admission" in input && input.admission && input.targetGrantId))
    return false;
  const { admission, purchaseId, targetGrantId, initialUrl } = input;
  const { vendorAccount: account, accountIdentityDigest, history } = admission;
  return withTransactionDatabase(db, async (tx) => {
    if (!(await unattendedEnabled(tx, member.ledgerPartyId))) return false;
    const orders = repairableOrders(
      tx,
      { grantId: targetGrantId, member },
      accountIdentityDigest && history
        ? [{ vendorAccount: account, accountIdentityDigest, history }]
        : [],
      {
        runId: id,
        purchaseId: parseEntityId("purchase", purchaseId),
        url: initialUrl,
      },
    );
    for await (const order of orders)
      return (
        order.admission.binding === admission.binding &&
        order.key === normalizeOrderKey(admission.orderNumber)
      );
    return false;
  });
}
