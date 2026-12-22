import {
  parseShortcodeFor,
  type RunShortcode,
} from "@cubby/schemas/identifiers";
import { runPurpose, runStatus, runTrigger } from "@cubby/schemas/run-fields";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { and, eq, isNull, sql } from "drizzle-orm";

import { householdDateTime, householdLocalDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import { advisoryXactLock } from "~/server/db/advisory-lock";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { run } from "~/server/db/schema";
import { quietHoursEndAt } from "~/server/machinery/cron-gate/policy";

import { busyEvidenceScopes } from "../repo/browser-evidence";
import { fenceGrant, GrantFenceError } from "../repo/grants";
import { unattendedEnabled } from "../repo/itemization-switch";
import { repairableOrders } from "../repo/repair-admission";
import { resolveGrantParty, startPurchaseRepairRun } from "./browser-repair";
import type { ActiveGrant, GapHistories } from "./capture-endpoint";
import { nextOrderSearch } from "./order-search";

/** Raise it to let purchases that were already tried run once more, after a
 * fix to the reader. */
const EVIDENCE_VERSION = 1;
const KEY_PREFIX = "purchase-gap:";
/** The first sample, for the whole household. Read every Run before raising. */
const DAILY_LIMIT = 3;
const TOTAL_LIMIT = 10;
const TURN_MS = 15 * 60_000;

type Start = NonNullable<Parameters<typeof startPurchaseRepairRun>[4]>;
type Candidate = {
  target: Parameters<typeof startPurchaseRepairRun>[3];
  scheduled: NonNullable<Start["scheduled"]>;
};

class RepairNotAdmitted extends Error {}

/**
 * Start a private repair Run for the newest purchase that lacks its required
 * items. Either a completed history check of this browser has shown the order
 * in this login, or the Run saves nothing until the order page itself matches
 * the recorded payment. Nothing else about the browser is taken as proof.
 * Failing that, start a search for the order numbers purchases still lack.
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
  const candidate = await nextCandidate(db, grant, histories, now);
  if (!candidate) return null;
  try {
    const { runShortcode } = await startPurchaseRepairRun(
      db,
      { userId: grant.member.userId, name: grant.memberName, email: null },
      await resolveGrantParty(db, grant),
      candidate.target,
      {
        targetGrantId: grant.grantId,
        scheduled: candidate.scheduled,
        // Everything read outside the transaction is read again under lock.
        beforeWrite: async (tx) => {
          await fenceGrant(tx, grant);
          await advisoryXactLock(
            repositoryQueries(tx),
            "purchase-gap",
            "household",
          );
          const busy = await busyEvidenceScopes(tx, grant, now);
          const digest = candidate.scheduled.admission?.accountIdentityDigest;
          if (
            (await closed(tx, grant, now)) ||
            (digest && busy.profile(digest)) ||
            (await nextCandidate(tx, grant, histories, now))?.scheduled
              .clientKey !== candidate.scheduled.clientKey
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
  if (!(await unattendedEnabled(db, member.ledgerPartyId))) return true;
  const today = householdDateTime(householdLocalDate(now)).toISOString();
  const [used] = await repositoryQueries(db)
    .select({
      total: sql<number>`count(*)::int`,
      today: sql<number>`count(*) FILTER (WHERE ${run.createdAt} >= ${today}::timestamp)::int`,
      active: sql<number>`count(*) FILTER (WHERE ${run.ledgerPartyId} = ${member.ledgerPartyId}
        AND ${run.status} = ${runStatus.enum.running} AND ${notDeleted(run)} AND ${isNull(run.retiredAt)})::int`,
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

/** The newest purchase this browser may repair now and has not yet tried on the
 * same evidence, or else an order history to search. */
async function nextCandidate(
  db: Database,
  grant: ActiveGrant,
  histories: GapHistories,
  now: Date,
): Promise<Candidate | null> {
  for await (const order of repairableOrders(db, grant, histories)) {
    const { id, key, admission, url, money, askedAt, foundAt } = order;
    // A member already had this repaired or looked at, and no check found it
    // since.
    if (order.open || (askedAt && !(foundAt && foundAt >= askedAt))) continue;
    const evidence = [EVIDENCE_VERSION, id, key, admission.binding, url, money];
    const clientKey = KEY_PREFIX + (await sha256Hex(JSON.stringify(evidence)));
    const [spent] = await repositoryQueries(db)
      .select({ id: run.id })
      .from(run)
      .where(eq(run.clientKey, clientKey));
    if (spent) continue;
    const purchaseShortcode = parseShortcodeFor("purchase", order.shortcode);
    return {
      target: { purchaseShortcode, mode: "repair", includedOnly: true, url },
      scheduled: { clientKey, admission },
    };
  }
  const today = householdDateTime(householdLocalDate(now));
  const history = await nextOrderSearch(db, grant, today);
  if (!history) return null;
  const { vendorAccount: vendorAccountShortcode, url, search } = history;
  const given = [today, ...search.wanted.map(({ facts }) => facts)];
  const clientKey = KEY_PREFIX + (await sha256Hex(JSON.stringify(given)));
  return {
    target: {
      vendorAccountShortcode,
      mode: "investigate",
      includedOnly: true,
      url,
    },
    scheduled: { clientKey, search },
  };
}
