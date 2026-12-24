import {
  parseShortcodeFor,
  type RunShortcode,
} from "@cubby/schemas/identifiers";
import { runStatus } from "@cubby/schemas/run-fields";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { eq, isNull, sql } from "drizzle-orm";

import { householdDateTime, householdLocalDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import { advisoryXactLock } from "~/server/db/advisory-lock";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { run } from "~/server/db/schema";
import { quietHoursEndAt } from "~/server/machinery/cron-gate/policy";

import { fenceGrant, GrantFenceError } from "../repo/grants";
import { unattendedEnabled } from "../repo/itemization-switch";
import { isSentByStore, type OrderConfirmation } from "../repo/order-mail";
import { repairableOrders } from "../repo/repair-admission";
import {
  DAILY_LIMIT,
  KEY_PREFIX,
  sampleRuns,
  TOTAL_LIMIT,
} from "../repo/repair-retry";
import { resolveGrantParty, startPurchaseRepairRun } from "./browser-repair";
import type { ActiveGrant } from "./capture-endpoint";
import { nextOrderSearch } from "./order-search";

/** Raise it to let purchases that were already tried run once more, after a
 * fix to the reader. */
const EVIDENCE_VERSION = 1;
const TURN_MS = 15 * 60_000;

type Start = NonNullable<Parameters<typeof startPurchaseRepairRun>[4]>;
type Candidate = {
  target: Parameters<typeof startPurchaseRepairRun>[3];
  scheduled: NonNullable<Start["scheduled"]>;
};

class RepairNotAdmitted extends Error {}

/**
 * Start a private repair Run for the newest purchase that lacks its required
 * items. The Run saves nothing until the order page itself matches the
 * recorded payment or, before that, the store's own mail confirming the order.
 * Nothing else about the browser is taken as proof.
 * Failing that, start a search for the order numbers purchases still lack.
 */
export async function admitPurchaseGap(
  db: Database,
  grant: ActiveGrant,
  now = new Date(),
): Promise<RunShortcode | null> {
  // Leave time to finish before the quiet hours, when its reads would stop.
  if (
    quietHoursEndAt(now.getTime()) !== null ||
    quietHoursEndAt(now.getTime() + TURN_MS) !== null ||
    (await closed(db, grant, now))
  )
    return null;
  // Its stored original is read here, outside the transaction.
  const sent = new Set<string>();
  const candidate = await nextCandidate(db, grant, now, async (mail) => {
    if (await isSentByStore(mail)) sent.add(mail.digest);
    return sent.has(mail.digest);
  });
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
          const locked = (await closed(tx, grant, now))
            ? null
            : await nextCandidate(tx, grant, now, ({ digest }) =>
                sent.has(digest),
              );
          if (locked?.scheduled.clientKey !== candidate.scheduled.clientKey)
            throw new RepairNotAdmitted();
          // Saved as it was verified here, not as it was first read.
          candidate.scheduled.admission = locked.scheduled.admission;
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
    .where(sampleRuns);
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
  now: Date,
  isSent: (mail: OrderConfirmation) => boolean | Promise<boolean>,
): Promise<Candidate | null> {
  for await (const order of repairableOrders(db, grant)) {
    const { id, key, admission, url, money, askedAt, lost, confirmation } =
      order;
    // A member already had this repaired or looked at, or no browser came.
    if (order.open || (lost === null ? askedAt : !lost)) continue;
    const evidence = [EVIDENCE_VERSION, id, key, admission.binding, url, money];
    // Each lost Run frees one more key.
    if (lost) evidence.push(lost);
    const clientKey = KEY_PREFIX + (await sha256Hex(JSON.stringify(evidence)));
    const [spent] = await repositoryQueries(db)
      .select({ id: run.id })
      .from(run)
      .where(eq(run.clientKey, clientKey));
    if (spent || (confirmation && !(await isSent(confirmation)))) continue;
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
