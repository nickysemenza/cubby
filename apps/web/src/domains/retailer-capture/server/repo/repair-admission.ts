import {
  browserEvidenceRunInput,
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
import { purchaseOrderUrl } from "@cubby/schemas/vendor";
import { and, asc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";

import { normalizeOrderKey } from "~/domains/purchase-money/server/policy/order-identity";
import {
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
import { purchase, run } from "~/server/db/schema";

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
  atAccountStore,
  evidenceRuns,
  orderCheckBinding,
  orderDiscoveries,
  signedInSince,
} from "./browser-evidence";
import type { CaptureMember } from "./grants";
import { unattendedEnabled } from "./itemization-switch";
import { memberOwnsPurchase, purchaseOrderKey } from "./purchase-scope";
import { readMemberSettings } from "./settings";
import { resolveStoreVendor } from "./store-resolver";

const WINDOW_DAYS = 30;
const CANDIDATE_LIMIT = 20;

const openRun = inArray(run.status, [
  "running",
  "paused",
  "paused_auth",
  "paused_offline",
  "needs_review",
]);

type Browser = { grantId: string; member: CaptureMember };

/** This browser's own history checks that found their order, while it is
 * still connected. A later check of an order takes over its client key. The
 * binding names the account, login, history and purchase each was made for. */
async function foundChecks(db: Database, { grantId, member }: Browser) {
  const rows = await repositoryQueries(db)
    .select({ input: run.input, endedAt: run.endedAt })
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
    rows.flatMap(({ input, endedAt }) => {
      const check = browserEvidenceRunInput.safeParse(input).data;
      return check?.approval.kind === "missing_order"
        ? [
            [
              check.binding,
              { orderNumber: check.approval.orderNumber, endedAt },
            ] as const,
          ]
        : [];
    }),
  );
}

/**
 * The purchases a Run nobody asked for may itemize, newest first, each with
 * the check that found its order and the page to start on. Admission picks
 * one. The Run it starts goes on only while `own` still finds the same facts,
 * or after its own items took the purchase off the list.
 */
export async function* repairableOrders(
  db: Database,
  browser: Browser,
  histories: Parameters<typeof orderDiscoveries>[2]["histories"],
  own?: { runId: RunId; purchaseId: PurchaseId; url: string | null },
) {
  const { member } = browser;
  const profiles = await orderDiscoveries(db, member, { histories });
  if (!profiles.length) return;
  const checks = await foundChecks(db, browser);
  if (!checks.size) return;
  const settings = await readMemberSettings(db, member);
  const orderKeys = [...checks.values()].map(({ orderNumber }) =>
    normalizeOrderKey(orderNumber),
  );
  const purchaseId = outer(purchase.id);
  const repairs = sql`FROM ${run} WHERE ${run.purpose} = ${runPurpose.enum.purchase_repair}
    AND ${run.input}->>'purchaseId' = ${purchaseId}::text AND ${notDeleted(run)}`;
  const rows = await repositoryQueries(db)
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
        inArray(purchaseOrderKey, orderKeys),
        itemizationNeverUndone(purchase.id),
        // oxlint-disable-next-line cubby/sql-parameter-shape -- at most 20 accounts, each with its own sign-in rule, not a record set.
        or(
          ...profiles.map(({ account }) =>
            and(atAccountStore(account), signedInSince(member, account)),
          ),
        ),
      ),
    )
    .orderBy(sql`${purchase.date} DESC`, asc(purchase.id))
    .limit(CANDIDATE_LIMIT);

  for (const row of rows) {
    const profile = profiles.find(({ account }) =>
      row.vendorAccountId
        ? row.vendorAccountId === account.vendorAccountId
        : row.vendorId === account.vendorId,
    );
    if (!profile) continue;
    const { account, history, digest } = profile;
    const binding = await orderCheckBinding(
      account,
      { accountIdentityDigest: digest, history },
      [row.id],
    );
    const check = checks.get(binding);
    const key = normalizeOrderKey(row.orderId ?? "");
    if (!check || normalizeOrderKey(check.orderNumber) !== key) continue;
    const admission: RepairAdmission = {
      vendorAccount: parseShortcodeFor(
        "vendorAccount",
        account.vendorAccountShortcode,
      ),
      accountIdentityDigest: digest,
      history,
      orderNumber: check.orderNumber,
      binding,
    };
    let start: URL | undefined;
    for (const raw of [row.saved, purchaseOrderUrl({ ...account, ...row })]) {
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
      yield { ...row, key, admission, url: start.href, foundAt: check.endedAt };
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
  if (!("admission" in input && input.admission && input.targetGrantId))
    return false;
  const { admission, purchaseId, targetGrantId, initialUrl } = input;
  return withTransactionDatabase(db, async (tx) => {
    if (!(await unattendedEnabled(tx))) return false;
    const orders = repairableOrders(
      tx,
      { grantId: targetGrantId, member },
      [admission],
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
