import {
  browserEvidenceRunInput,
  type RepairAdmission,
} from "@cubby/schemas/browser-repair";
import {
  parseEntityId,
  parseShortcodeFor,
  type PurchaseId,
  type PurchaseShortcode,
  type RunShortcode,
} from "@cubby/schemas/identifiers";
import { runPurpose, runTrigger } from "@cubby/schemas/run-fields";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { purchaseOrderUrl } from "@cubby/schemas/vendor";
import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";

import { normalizeOrderKey } from "~/domains/purchase-money/server/policy/order-identity";
import { householdDateTime, householdLocalDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import { advisoryXactLock } from "~/server/db/advisory-lock";
import { browserOrderLocator } from "~/server/db/browser-companion-schema";
import { notDeleted } from "~/server/db/helpers/predicates";
import { outer } from "~/server/db/helpers/related";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { purchase, run } from "~/server/db/schema";
import { quietHoursEndAt } from "~/server/machinery/cron-gate/policy";

import { namesOrder } from "../policy/unattended-repair";
import {
  busyEvidenceScopes,
  evidenceRuns,
  orderCheckBinding,
  orderDiscoveries,
} from "../repo/browser-evidence";
import { fenceGrant, GrantFenceError } from "../repo/grants";
import { unattendedEnabled } from "../repo/itemization-switch";
import { admissiblePurchases } from "../repo/repair-admission";
import { resolveStoreVendor } from "../repo/store-resolver";
import { parseVerifiedBrowserUrl } from "./browser-command-lifecycle";
import { resolveGrantParty, startPurchaseRepairRun } from "./browser-repair";
import type { ActiveGrant, GapHistories } from "./capture-endpoint";

/** Raise it to let purchases that were already tried run once more, after a
 * fix to the reader. */
const EVIDENCE_VERSION = 1;
const KEY_PREFIX = "purchase-gap:";
/** The first sample, for the whole household. Read every Run before raising. */
const DAILY_LIMIT = 3;
const TOTAL_LIMIT = 10;
const WINDOW_DAYS = 30;
const CANDIDATE_LIMIT = 20;
const TURN_MS = 15 * 60_000;

type Candidate = {
  id: PurchaseId;
  shortcode: PurchaseShortcode;
  admission: RepairAdmission;
  url: string;
  clientKey: string;
};

class RepairNotAdmitted extends Error {}

/**
 * Start a private repair Run for the newest purchase that lacks its required
 * items, on the one browser whose login has already shown the order. The
 * permit is a completed history check: same grant, same account identity,
 * same order number. Nothing else about the browser is taken as proof.
 */
export async function admitPurchaseGap(
  db: Database,
  grant: ActiveGrant,
  histories: GapHistories,
  now = new Date(),
): Promise<RunShortcode | null> {
  // Leave time to finish before the quiet hours, when its reads would stop.
  if (
    quietHoursEndAt(now.getTime()) !== null ||
    quietHoursEndAt(now.getTime() + TURN_MS) !== null ||
    (await closed(db, grant, now))
  )
    return null;
  const candidate = await nextCandidate(db, grant, histories);
  if (!candidate) return null;
  try {
    const { runShortcode } = await startPurchaseRepairRun(
      db,
      { userId: grant.member.userId, name: grant.memberName, email: null },
      await resolveGrantParty(db, grant),
      {
        purchaseShortcode: candidate.shortcode,
        mode: "repair",
        includedOnly: true,
        url: candidate.url,
      },
      {
        targetGrantId: grant.grantId,
        scheduled: candidate,
        // Everything read outside the transaction is read again under lock.
        beforeWrite: async (tx) => {
          await fenceGrant(tx, grant);
          await advisoryXactLock(
            repositoryQueries(tx),
            "purchase-gap",
            "household",
          );
          const busy = await busyEvidenceScopes(tx, grant, now);
          if (
            (await closed(tx, grant, now)) ||
            busy.profile(candidate.admission.accountIdentityDigest) ||
            (await nextCandidate(tx, grant, histories, candidate.id))
              ?.clientKey !== candidate.clientKey
          )
            throw new RepairNotAdmitted();
        },
      },
    );
    return runShortcode;
  } catch (error) {
    if (error instanceof GrantFenceError || error instanceof RepairNotAdmitted)
      return null;
    throw error;
  }
}

/** The switch and the sample limits. */
async function closed(db: Database, { member }: ActiveGrant, now: Date) {
  if (!(await unattendedEnabled(db))) return true;
  const today = householdDateTime(householdLocalDate(now)).toISOString();
  const [used] = await repositoryQueries(db)
    .select({
      total: sql<number>`count(*)::int`,
      today: sql<number>`count(*) FILTER (WHERE ${run.createdAt} >= ${today}::timestamp)::int`,
      active: sql<number>`count(*) FILTER (WHERE ${run.ledgerPartyId} = ${member.ledgerPartyId}
        AND ${openRun} AND ${notDeleted(run)} AND ${isNull(run.retiredAt)})::int`,
    })
    .from(run)
    .where(
      and(
        eq(run.purpose, runPurpose.enum.purchase_repair),
        eq(run.trigger, runTrigger.enum.scheduled),
        sql`starts_with(${run.clientKey}, ${KEY_PREFIX})`,
      ),
    );
  return (
    !used ||
    used.active > 0 ||
    used.today >= DAILY_LIMIT ||
    used.total >= TOTAL_LIMIT
  );
}

const openRun = inArray(run.status, [
  "running",
  "paused",
  "paused_auth",
  "paused_offline",
  "needs_review",
]);

/** This grant's own history checks that found their order. The binding names
 * the account, login, history and purchase each was made for. */
async function foundChecks(db: Database, grant: ActiveGrant) {
  const rows = await repositoryQueries(db)
    .select({ input: run.input, endedAt: run.endedAt })
    .from(run)
    .where(
      and(
        evidenceRuns,
        eq(run.status, "completed"),
        eq(run.actorUserId, grant.member.userId),
        eq(run.ledgerPartyId, grant.member.ledgerPartyId),
        sql`${run.input}->>'grantId' = ${grant.grantId}`,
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

/** The newest purchase this grant may repair now and has not yet tried on the
 * same evidence. */
async function nextCandidate(
  db: Database,
  grant: ActiveGrant,
  histories: GapHistories,
  only?: PurchaseId,
): Promise<Candidate | null> {
  const profiles = await orderDiscoveries(db, grant.member, { histories });
  if (!profiles.length) return null;
  const checks = await foundChecks(db, grant);
  if (!checks.size) return null;
  const orderKeys = [...checks.values()].map(({ orderNumber }) =>
    normalizeOrderKey(orderNumber),
  );
  const q = repositoryQueries(db);
  const purchaseId = outer(purchase.id);
  const repairs = sql`FROM ${run} WHERE ${run.purpose} = ${runPurpose.enum.purchase_repair}
    AND ${run.input}->>'purchaseId' = ${purchaseId}::text AND ${notDeleted(run)}`;
  const rows = await q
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
        WHERE l."purchaseId" = ${purchaseId} AND l."ledgerPartyId" = ${grant.member.ledgerPartyId}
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
        only ? eq(purchase.id, only) : undefined,
        sql`${purchase.date} >= current_date - ${WINDOW_DAYS}::int`,
        or(
          ...profiles.map(({ account }) =>
            admissiblePurchases(grant.member, account, orderKeys),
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
    if (!profile || row.open) continue;
    const { account, history, digest } = profile;
    const binding = await orderCheckBinding(
      account,
      { accountIdentityDigest: digest, history },
      [row.id],
    );
    const check = checks.get(binding);
    const key = normalizeOrderKey(row.orderId ?? "");
    if (!check || normalizeOrderKey(check.orderNumber) !== key) continue;
    // A member already had this repaired or looked at since the check.
    if (row.askedAt && check.endedAt && row.askedAt > check.endedAt) continue;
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
    let url: string | undefined;
    for (const raw of [row.saved, purchaseOrderUrl({ ...account, ...row })]) {
      const page = parseVerifiedBrowserUrl(raw);
      if (!url && page && (await namesOrder(page, admission))) url = page.href;
    }
    if (!url) continue;
    const evidence = [EVIDENCE_VERSION, row.id, key, binding, url, row.money];
    const clientKey = KEY_PREFIX + (await sha256Hex(JSON.stringify(evidence)));
    const [spent] = await q
      .select({ id: run.id })
      .from(run)
      .where(eq(run.clientKey, clientKey));
    if (spent) continue;
    // The same store and account rule the write will apply to the page.
    const store = await resolveStoreVendor(
      db,
      grant.member,
      new URL(url).hostname,
    );
    if (
      store.kind === "resolved" &&
      store.account?.vendorAccountId === account.vendorAccountId
    )
      return {
        id: parseEntityId("purchase", row.id),
        shortcode: parseShortcodeFor("purchase", row.shortcode),
        admission,
        url,
        clientKey,
      };
  }
  return null;
}
