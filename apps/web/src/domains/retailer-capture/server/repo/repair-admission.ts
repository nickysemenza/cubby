import {
  historyOrderNumber,
  productRepairKind,
  type RepairAdmission,
} from "@cubby/schemas/browser-repair";
import {
  parseEntityId,
  parseShortcodeFor,
  type PurchaseId,
  type RunId,
} from "@cubby/schemas/identifiers";
import { runPurpose, runStatus, runTrigger } from "@cubby/schemas/run-fields";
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
  ne,
  or,
  sql,
  type SQL,
} from "drizzle-orm";

import { emailLinkDecisionsForPurchasesSql } from "~/domains/email/server/repo/email-decision-sql";
import { scheduledProductResearchAllowed } from "~/domains/product/server/repo/unattended-product-research";
import { normalizeOrderKey } from "~/domains/purchase-money/server/repo/order-identity";
import {
  dateBeforeItemizing,
  itemizationNeverUndone,
  itemizedByRun,
} from "~/domains/purchase-money/server/repo/purchase-itemization";
import { purchaseMissesItems } from "~/domains/purchase/server/repo/work-sources";
import { boostedWorkRecordIdsSql } from "~/domains/work/server/repo/work-priority";
import { householdLocalDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import {
  browserCompanionGrant,
  browserOrderLocator,
} from "~/server/db/browser-companion-schema";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { outer } from "~/server/db/helpers/related";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  financialTransactionAllocation,
  purchase,
  run,
  sourceOrderObservation,
  vendorAccount,
} from "~/server/db/schema";

import type { loadRepairRun } from "../operations/browser-command-lifecycle";
import { isForbiddenBrowserHost } from "../policy/browser-policy";
import {
  isUnattended,
  namesOrder,
  sameAddress,
} from "../policy/unattended-repair";
import { signedInSince } from "./browser-evidence";
import { memberAccounts, type AccountRow, type CaptureMember } from "./grants";
import { orderLeads, searchFacts, searchInput } from "./history-walk";
import { unattendedEnabled, unattendedSwitchHint } from "./itemization-switch";
import { undoneBillingFillPurchaseIdsSql } from "./open-charges";
import { orderConfirmation } from "./order-mail";
import {
  rankPurchaseRepairs,
  type PurchaseRepairWindow,
} from "./purchase-repair-priority";
import {
  isUnclaimed,
  mailedOnlyTo,
  memberOwnsPurchase,
} from "./purchase-scope";
import { readAccountRedirectBackoff } from "./redirect-backoff";
import { repairReceiptSourcesSql } from "./repair-receipt";
import { lostRepairs, paid, recentPurchase } from "./repair-retry";
import { resolveStoreVendor } from "./store-resolver";

export const CANDIDATE_LIMIT = 50;
const SCAN_LIMIT = 100;
type PurchaseRepairScan = { window: PurchaseRepairWindow; now: Date };

const boostFirst = (member: CaptureMember) =>
  sql`(${purchase.shortcode} IN (${boostedWorkRecordIdsSql(member.ledgerPartyId)})) DESC`;

/** Whether the member's mail gave Cubby this order. `orderConfirmation` then
 * decides if it can stand in for a payment. */
const mailed = (member: CaptureMember) =>
  sql`EXISTS (SELECT 1 FROM ${sourceOrderObservation} mailed
    WHERE mailed."purchaseId" = ${outer(purchase.id)} AND mailed."sourceKind" = ${"mail_message"}
      AND mailed."ledgerPartyId" = ${member.ledgerPartyId})`;

export const openRun = inArray(run.status, [
  "running",
  "paused",
  "paused_auth",
  "paused_offline",
  "needs_review",
]);

export type Browser = { grantId: string; member: CaptureMember };

const connected = (grantId: string) =>
  sql`EXISTS (SELECT 1 FROM ${browserCompanionGrant}
    WHERE ${browserCompanionGrant.id} = ${grantId} AND ${browserCompanionGrant.revokedAt} IS NULL)`;

/** Whether this browser may still open the member's account, or the listings
 * its orders link, by itself. */
export const mayOpen = (
  db: Database,
  { grantId, member }: Browser,
  account: Pick<AccountRow, "vendorAccountId">,
  forListings = false,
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
      signedInSince(
        {
          vendorAccountId: account.vendorAccountId,
          ledgerPartyId: member.ledgerPartyId,
        },
        forListings,
      ),
    ),
  );

/** Purchases at these accounts that lack their items. Current purchases are
 * date-bounded. The older scan samples a different set each day. */
export function purchasesToRepair(
  db: Database,
  { grantId, member }: Browser,
  accounts: readonly AccountRow[],
  which: SQL | undefined,
  own?: { runId: RunId; purchaseId: PurchaseId },
  scan?: PurchaseRepairScan,
) {
  const older = scan?.window === "historical";
  const purchaseId = outer(purchase.id);
  const repairs = sql`FROM ${run} WHERE ${run.purpose} = ${runPurpose.enum.purchase_repair}
    AND ${run.input}->>'purchaseId' = ${purchaseId}::text AND ${notDeleted(run)}`;
  const query = repositoryQueries(db)
    .select({
      id: purchase.id,
      shortcode: purchase.shortcode,
      orderId: purchase.orderId,
      vendorId: purchase.vendorId,
      vendorAccountId: purchase.vendorAccountId,
      statedTotal: purchase.statedTotal,
      createdMs: sql<number>`(extract(epoch from ${purchase.createdAt}) * 1000)::float8`,
      amount: sql<number | null>`(coalesce(${purchase.statedTotal},
        (SELECT sum(a."amountMinor") FROM ${financialTransactionAllocation} a
          WHERE a."purchaseId" = ${purchaseId} AND ${notDeleted("a")})) / 100.0)::float8`,
      paid,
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
      // How often no browser took its page: 0 while nothing may try it again.
      lost: sql<number | null>`(SELECT CASE WHEN tried.due AND NOT tried.over
          AND tried.browsers <@ ARRAY[${grantId}::text] THEN tried.runs ELSE 0 END
        FROM ${lostRepairs} tried WHERE tried."purchaseId" = ${purchaseId}::text)`,
    })
    .from(purchase)
    .where(
      and(
        own && eq(purchase.id, own.purchaseId),
        purchaseMissesItems(own && itemizedByRun(purchase.id, own.runId)),
        memberOwnsPurchase(member),
        isNull(purchase.sourceCurrency),
        own
          ? isNotNull(purchase.date)
          : older
            ? sql`NOT (${recentPurchase})`
            : recentPurchase,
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
    .orderBy(
      ...(older
        ? [
            boostFirst(member),
            // Rotate the bounded older scan so spent evidence cannot pin its first page.
            sql`md5(${purchase.shortcode} || ${householdLocalDate(scan.now)})`,
          ]
        : [sql`${purchase.date} DESC`]),
      asc(purchase.id),
    );
  return older ? query.limit(SCAN_LIMIT) : query;
}

/** One or more Purchases, and optionally the Run whose own items they may already hold. */
type ReceiptScope =
  | { purchaseId: PurchaseId; runId?: RunId }
  | { purchaseIds: readonly PurchaseId[]; runId?: RunId };

type ReceiptToReadRow = {
  id: PurchaseId;
  shortcode: string;
  date: string | null;
  createdMs: number;
  amount: number | null;
  mails: string[] | null;
  /** Its charge and the cents, or null when it was paid in parts. */
  paid: string | null;
  taken: boolean;
};

/** SQL for {@link receiptsToRead}. Evaluates lacking purchases once in a
 * MATERIALIZED CTE, reads billing undos and repair Runs once as sets, and checks
 * receipt-only ownership once for unowned purchases that have a receipt. */
function receiptsToReadSql(member: CaptureMember, scope?: ReceiptScope): SQL {
  const manualRepair = and(
    ne(run.trigger, runTrigger.enum.scheduled),
    sql`${run.input}->>'mode' = ${"repair"}`,
    eq(run.status, runStatus.enum.completed),
  );
  const scopeWhere = (match: {
    one: (id: PurchaseId) => SQL;
    many: (ids: readonly PurchaseId[]) => SQL;
  }): SQL | undefined =>
    !scope
      ? undefined
      : "purchaseIds" in scope
        ? scope.purchaseIds.length > 0
          ? match.many(scope.purchaseIds)
          : sql`false`
        : match.one(scope.purchaseId);
  const scopeFilter = scopeWhere({
    one: (id) => eq(purchase.id, id),
    many: (ids) => inArray(purchase.id, [...ids]),
  });
  const runScopeFilter = scopeWhere({
    one: (id) => sql`${run.input}->>'purchaseId' = ${id}::text`,
    many: (ids) =>
      sql`${run.input}->>'purchaseId' = ANY(${textArrayParam([...ids])})`,
  });
  const lackingWhere = and(
    scopeFilter,
    purchaseMissesItems(
      scope?.runId ? itemizedByRun(purchase.id, scope.runId) : undefined,
    ),
    isNull(purchase.sourceCurrency),
    or(memberOwnsPurchase(member), isUnclaimed),
  );
  return sql`
    WITH base_lacking AS MATERIALIZED (
      SELECT ${purchase.id} AS id,
        ${purchase.shortcode} AS shortcode,
        ${purchase.date}::text AS date,
        (extract(epoch from ${purchase.createdAt}) * 1000)::float8 AS "createdMs",
        ${purchase.statedTotal} AS stated,
        (${memberOwnsPurchase(member)}) IS TRUE AS "isMemberOwned"
      FROM ${purchase}
      WHERE ${lackingWhere}
    ),
    paid_allocs AS MATERIALIZED (
      SELECT a."purchaseId",
        count(*) AS n,
        max(a."transactionId"::text) || ':' || max(a."amountMinor") AS paid,
        sum(a."amountMinor") AS amount,
        max(a."createdAt") AS "lastAt"
      FROM ${financialTransactionAllocation} a
      WHERE ${notDeleted("a")}
        AND a."purchaseId" IN (SELECT id FROM base_lacking)
      GROUP BY 1
    ),
    paid_lacking AS MATERIALIZED (
      SELECT b.*,
        alloc.n AS "allocCount",
        alloc.paid,
        (coalesce(b.stated, alloc.amount) / 100.0)::float8 AS amount,
        alloc."lastAt"
      FROM base_lacking b
      JOIN paid_allocs alloc ON alloc."purchaseId" = b.id
    ),
    undone_billing_fills AS MATERIALIZED (
      SELECT u."purchaseId"
      FROM (${undoneBillingFillPurchaseIdsSql}) u
      WHERE EXISTS (SELECT 1 FROM paid_lacking)
    ),
    lacking AS MATERIALIZED (
      SELECT b.*
      FROM paid_lacking b
      WHERE NOT EXISTS (SELECT 1 FROM undone_billing_fills u WHERE u."purchaseId" = b.id::text)
        AND ${itemizationNeverUndone(sql`b.id`)}
    ),
    receipt AS MATERIALIZED (
      SELECT source."purchaseId",
        array_agg(source.checksum ORDER BY source.checksum) AS checksums,
        max(source."emailCreatedAt") AS "cameAt"
      FROM (${repairReceiptSourcesSql(sql`SELECT id FROM lacking`, member, "navigate")}) source
      WHERE EXISTS (SELECT 1 FROM lacking)
      GROUP BY 1
    ),
    unowned_with_receipt AS MATERIALIZED (
      SELECT l.id
      FROM lacking l
      JOIN receipt r ON r."purchaseId" = l.id
      WHERE NOT l."isMemberOwned"
    ),
    receipt_owned AS MATERIALIZED (
      ${mailedOnlyTo(member, sql`SELECT id, NULL::timestamp AS "deletedAt" FROM unowned_with_receipt`)}
    ),
    repair_runs AS MATERIALIZED (
      SELECT ${run.input}->>'purchaseId' AS "purchaseId",
        bool_or(${openRun} AND ${isNull(run.retiredAt)}) AS "hasOpen",
        max(${run.createdAt}) FILTER (WHERE ${manualRepair}) AS "lastManualRepairAt"
      FROM ${run}
      WHERE ${notDeleted(run)}
        AND ${eq(run.purpose, runPurpose.enum.purchase_repair)}
        AND ${run.input}->>'purchaseId' IS NOT NULL
        AND EXISTS (SELECT 1 FROM lacking)
        ${runScopeFilter ? sql`AND ${runScopeFilter}` : sql``}
      GROUP BY 1
    )
    SELECT
      l.id,
      l.shortcode,
      l.date,
      l."createdMs",
      l.amount,
      receipt.checksums AS mails,
      CASE WHEN l."allocCount" = 1 THEN l.paid END AS paid,
      coalesce(
        CASE
          WHEN rr."hasOpen" THEN true
          WHEN rr."lastManualRepairAt" > greatest(receipt."cameAt", l."lastAt")
            THEN rr."lastManualRepairAt" > coalesce(
              (SELECT max(link."createdAt")
               FROM ${emailLinkDecisionsForPurchasesSql(sql`SELECT l.id AS id`)} link
               WHERE link.active),
              '-infinity'::timestamp
            )
          ELSE false
        END,
        false
      ) AS taken
    FROM lacking l
    LEFT JOIN receipt ON receipt."purchaseId" = l.id
    LEFT JOIN repair_runs rr ON rr."purchaseId" = l.id::text
    WHERE l."isMemberOwned"
      OR (receipt."purchaseId" IS NOT NULL AND EXISTS (SELECT 1 FROM receipt_owned ro WHERE ro."purchaseId" = l.id))
    ORDER BY l.date DESC NULLS LAST, l.id ASC
  `;
}

/**
 * The purchases a receipt in the member's own mailbox may itemize without a
 * browser, newest first. Nothing links a mail to one with null `mails`, which
 * is then the member's for certain, and `offeredMails` says if the store sent
 * any. The write checks the mail and the money. One is `taken` while a repair of
 * it is open, or once its member had it repaired after the same mails and
 * payment were there.
 */
export async function receiptsToRead(
  db: Database,
  member: CaptureMember,
  scope?: ReceiptScope,
): Promise<ReceiptToReadRow[]> {
  const { rows } = await repositoryQueries(db).execute<ReceiptToReadRow>(
    receiptsToReadSql(member, scope),
  );
  return rows;
}

/**
 * The purchases a Run nobody asked for may itemize, each with
 * the page to start on and a recorded payment for that page to match. Before
 * the payment, a mail that confirms the order takes its place, and the caller
 * has to see that its store sent it. A purchase without a number needs the
 * payment, and the one order a search found for it.
 * Admission picks one. The Run it starts goes on only while `own` still finds
 * the same facts, or after its own items took the purchase off the list.
 */
export async function* repairableOrders(
  db: Database,
  browser: Browser,
  own?: { runId: RunId; purchaseId: PurchaseId; url: string | null },
  now = new Date(),
  window: PurchaseRepairWindow = "recent",
  boostedOnly = false,
) {
  const { grantId, member } = browser;
  const accounts = await memberAccounts(db, member);
  if (!accounts.length) return;
  const leads = await orderLeads(db, grantId, accounts);
  const purchases = await purchasesToRepair(
    db,
    browser,
    accounts,
    or(
      and(isNotNull(purchase.orderId), or(paid, mailed(member))),
      and(paid, inArray(purchase.shortcode, [...leads.keys()])),
    ),
    own,
    own ? undefined : { window, now },
  );
  const rows = own
    ? purchases.map((row) => ({ row, pick: undefined }))
    : await rankPurchaseRepairs(
        db,
        member,
        purchases.filter(
          ({ open, lost, askedAt }) =>
            !open && (lost === null ? !askedAt : Boolean(lost)),
        ),
        "order",
        window,
        now,
      );

  const canOpen = new Map<string, boolean>();
  for (const ranked of rows) {
    const { row, pick } = ranked;
    if (boostedOnly && !("boosted" in ranked && ranked.boosted)) continue;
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
    const orderNumber = historyOrderNumber.safeParse(key).data;
    if (!orderNumber) continue;
    const index = URL.parse(account.historyBookmark ?? "");
    const facts = [
      account.vendorAccountId,
      account.vendorId,
      grantId,
      row.id,
      row.date,
    ];
    const admission: RepairAdmission = {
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
    if (!canOpen.has(account.vendorAccountId))
      canOpen.set(
        account.vendorAccountId,
        (await mayOpen(db, browser, account)) > 0 &&
          (Boolean(own) ||
            !(
              await readAccountRedirectBackoff(
                db,
                {
                  vendorAccountId: account.vendorAccountId,
                  ledgerPartyId: member.ledgerPartyId,
                },
                now,
              )
            ).active),
      );
    if (!canOpen.get(account.vendorAccountId)) continue;
    let start: URL | undefined;
    for (const raw of [
      lead?.url,
      row.saved,
      purchaseOrderUrl({ ...account, ...row }),
    ]) {
      const page = URL.parse(verifiedPageUrl(raw ?? "") ?? "");
      if (
        page &&
        !isForbiddenBrowserHost(page.hostname) &&
        (!own || sameAddress(page.href, own.url)) &&
        (await namesOrder(page, admission, account.historyBookmark))
      ) {
        start = page;
        break;
      }
    }
    if (!start) continue;
    // The same store and account rule the write will apply to the page.
    const store = await resolveStoreVendor(db, member, start.hostname);
    if (
      store.kind !== "resolved" ||
      store.account?.vendorAccountId !== account.vendorAccountId
    )
      continue;
    const confirmation = row.paid
      ? null
      : await orderConfirmation(db, member, row);
    if (row.paid || confirmation)
      yield {
        ...row,
        pick,
        key,
        confirmation,
        admission: {
          ...admission,
          ...(confirmation && {
            confirmation: confirmation.digest,
            confirmationEmailId: confirmation.mail.emailId,
          }),
        },
        url: start.href,
      };
  }
}

type LoadedRepairRun = NonNullable<Awaited<ReturnType<typeof loadRepairRun>>>;
type RepairRun = Pick<LoadedRepairRun, "input" | "member"> & {
  run: Pick<LoadedRepairRun["run"], "id" | "trigger"> &
    Partial<Pick<LoadedRepairRun["run"], "cause" | "clientKey">>;
};

/**
 * Whether this Run may read, send, store or write anything more. One a member
 * asked for always may. One that works from a saved page needs the browser that
 * saved it connected. One nobody asked for needs the switch on and every
 * fact it was admitted on. The switch then holds until the caller's transaction
 * ends, so a stop waits for the page or the write it protects.
 */
export async function mayContinue(
  db: Database,
  { run: { id, trigger, cause, clientKey }, input, member }: RepairRun,
): Promise<boolean> {
  if (input.targetKind === "saved_page")
    return (
      (await repositoryQueries(db).$count(
        browserCompanionGrant,
        and(
          eq(browserCompanionGrant.id, input.targetGrantId),
          isNull(browserCompanionGrant.revokedAt),
        ),
      )) > 0
    );
  if (!isUnattended({ trigger })) return true;
  if (input.kind === productRepairKind.enum.included_product_research)
    return (
      cause === "scheduled" &&
      !!input.researchGrantId &&
      (await scheduledProductResearchAllowed(db, member, {
        productId: parseEntityId("product", input.productId),
        grantId: input.researchGrantId,
        clientKey: clientKey ?? null,
      }))
    );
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
  if ("purchaseId" in input && !input.targetGrantId) {
    const own = {
      runId: id,
      purchaseId: parseEntityId("purchase", input.purchaseId),
    };
    return withTransactionDatabase(
      db,
      async (tx) =>
        (await unattendedEnabled(tx, member.ledgerPartyId)) &&
        (await receiptsToRead(tx, member, own)).length > 0,
    );
  }
  if (!("admission" in input && input.admission && input.targetGrantId))
    return false;
  const { admission, purchaseId, targetGrantId, initialUrl } = input;
  return withTransactionDatabase(db, async (tx) => {
    if (!(await unattendedEnabled(tx, member.ledgerPartyId))) return false;
    const orders = repairableOrders(
      tx,
      { grantId: targetGrantId, member },
      {
        runId: id,
        purchaseId: parseEntityId("purchase", purchaseId),
        url: initialUrl,
      },
    );
    for await (const order of orders)
      return (
        order.admission.binding === admission.binding &&
        // A payment that came since takes over from the mail.
        (order.paid ||
          order.admission.confirmation === admission.confirmation) &&
        order.key === normalizeOrderKey(admission.orderNumber)
      );
    return false;
  });
}
