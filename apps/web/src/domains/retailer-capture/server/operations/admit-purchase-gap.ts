import {
  parseShortcodeFor,
  type PurchaseId,
  type RunShortcode,
} from "@cubby/schemas/identifiers";
import { runStatus } from "@cubby/schemas/run-fields";
import { ACTIVE_RUN_STATUSES } from "@cubby/schemas/values/client-constants";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { and, desc, eq, gte, inArray, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";

import {
  nextUnattendedProductResearch,
  PRODUCT_RESEARCH_PREFIX,
  recordProductResearchTurn,
} from "~/domains/product/server/repo/unattended-product-research";
import { createSenderProofCache } from "~/domains/purchase-money/server/repo/sender-vendors";
import { findActivePurchaseAgentGrant } from "~/domains/run/server/repo/agent-auth";
import { householdDateTime, householdLocalDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import { advisoryXactLock } from "~/server/db/advisory-lock";
import { notDeleted } from "~/server/db/helpers/predicates";
import { outer } from "~/server/db/helpers/related";
import { observabilitySnapshot } from "~/server/db/observability-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { ledgerParty, run } from "~/server/db/schema";
import { quietHoursEndAt } from "~/server/machinery/cron-gate/policy";
import { createLogger } from "~/server/observability/log";

import { fenceGrant, GrantFenceError } from "../repo/grants";
import {
  unattendedEnabled,
  unattendedSwitchHint,
} from "../repo/itemization-switch";
import {
  isSentByStore,
  offeredMails,
  type OrderConfirmation,
} from "../repo/order-mail";
import { soleCharge } from "../repo/recorded-payments";
import { receiptsToRead, repairableOrders } from "../repo/repair-admission";
import { openRun } from "../repo/repair-admission";
import {
  KEY_PREFIX,
  repairsKeepStopping,
  startedRepairs,
} from "../repo/repair-retry";
import { resolveGrantParty, startPurchaseRepairRun } from "./browser-repair";
import type { ActiveGrant } from "./capture-endpoint";
import { nextOrderSearch } from "./order-search";

/** Raise it to let purchases that were already tried run once more, after a
 * fix to the reader. */
const EVIDENCE_VERSION = 4;
const log = createLogger("retailer-capture.admission");
const TURN_MS = 15 * 60_000;
const RECEIPT_PREFIX = "receipt-gap:";

type Start = NonNullable<Parameters<typeof startPurchaseRepairRun>[4]>;
type Candidate = {
  target: Parameters<typeof startPurchaseRepairRun>[3];
  scheduled: NonNullable<Start["scheduled"]>;
  productId?: Parameters<typeof nextUnattendedProductResearch>[2];
  recent?: boolean;
};

type ReceiptCandidate = Candidate & { purchaseId: PurchaseId };

class RepairNotAdmitted extends Error {}

/** Leave time to finish before the quiet hours, when its reads would stop. */
const nearQuietHours = (now: Date) =>
  [0, TURN_MS].some((ms) => quietHoursEndAt(now.getTime() + ms) !== null);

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
  if (nearQuietHours(now) || (await closed(db, grant))) return null;
  // Its stored original is read here, outside the transaction.
  const sent = new Set<string>();
  const candidate = await nextCandidate(db, grant, now, async (mail) => {
    if (await isSentByStore(mail)) sent.add(mail.digest);
    return sent.has(mail.digest);
  });
  if (candidate)
    return start(db, grant, candidate, async (tx) =>
      (await closed(tx, grant))
        ? null
        : nextCandidate(tx, grant, now, ({ digest }) => sent.has(digest)),
    );
  const research = await nextResearch(db, grant, now);
  if (!research) return null;
  return start(db, grant, research, (tx) =>
    nextResearch(tx, grant, now, research.productId),
  );
}

async function nextResearch(
  db: Database,
  grant: ActiveGrant,
  now: Date,
  only?: Candidate["productId"],
): Promise<Candidate | null> {
  if (
    nearQuietHours(now) ||
    !(await unattendedEnabled(db, grant.member.ledgerPartyId)) ||
    !(await findActivePurchaseAgentGrant(db, grant.member.userId))
  )
    return null;
  const q = repositoryQueries(db);
  if (
    await q.$count(
      run,
      and(
        sql`starts_with(${run.clientKey}, ${PRODUCT_RESEARCH_PREFIX})`,
        notDeleted(run),
        isNull(run.retiredAt),
        or(openRun, gte(run.createdAt, new Date(now.getTime() - TURN_MS))),
      ),
    )
  )
    return null;
  const target = await nextUnattendedProductResearch(db, grant.member, only);
  if (!target || (await q.$count(run, eq(run.clientKey, target.clientKey))))
    return null;
  return {
    productId: target.id,
    recent: target.recent,
    target: {
      productShortcode: parseShortcodeFor("product", target.shortcode),
      mode: "investigate",
      publicResearch: true,
      includedOnly: true,
    },
    scheduled: { clientKey: target.clientKey, researchGrantId: grant.grantId },
  };
}

/**
 * Start a private repair Run for each member's newest purchase that a receipt in
 * their own mailbox may itemize, linked or not. It opens no page, so it needs no
 * browser and no order number. A member has one at a time. The same linked mails
 * and payment are tried once, and so is a payment without any. `afterFailure`,
 * two failed Runs in a row start no next one, so a spent allowance does not use
 * up every purchase.
 */
export const admitReceipts = (db: Database, afterFailure = false) =>
  startReceipts(db, afterFailure).catch((error: unknown) =>
    // Its callers have finished work of their own. The next one tries again.
    log.warn("receipt admission failed", { error }),
  );

async function startReceipts(db: Database, afterFailure: boolean) {
  if (nearQuietHours(new Date())) return;
  const members = await repositoryQueries(db)
    .select({
      ledgerPartyId: ledgerParty.id,
      userId: ledgerParty.userId,
      memberName: ledgerParty.name,
    })
    .from(ledgerParty)
    .where(
      and(
        notDeleted(ledgerParty),
        unattendedSwitchHint(sql`${outer(ledgerParty.id)}`),
      ),
    );
  for (const { ledgerPartyId, userId, memberName } of members) {
    if (!userId) continue;
    const member = { ledgerPartyId, userId };
    try {
      const receipt = await nextReceipt(db, member, { afterFailure });
      if (receipt)
        await start(db, { member, memberName }, receipt, async (tx) =>
          (await unattendedEnabled(tx, ledgerPartyId))
            ? nextReceipt(tx, member, {
                only: {
                  clientKey: receipt.scheduled.clientKey,
                  purchaseId: receipt.purchaseId,
                },
              })
            : null,
        );
    } catch (error) {
      log.warn("member receipt admission failed", { ledgerPartyId, error });
    }
  }
}

/** Everything read outside the transaction is read `again` under lock. */
async function start(
  db: Database,
  by: ActiveGrant | Pick<ActiveGrant, "member" | "memberName">,
  candidate: Candidate,
  again: (tx: Database) => Promise<Candidate | null>,
) {
  try {
    const { runShortcode } = await startPurchaseRepairRun(
      db,
      { userId: by.member.userId, name: by.memberName, email: null },
      await resolveGrantParty(db, by),
      candidate.target,
      {
        ...("grantId" in by &&
          !candidate.scheduled.researchGrantId && {
            targetGrantId: by.grantId,
          }),
        scheduled: candidate.scheduled,
        beforeWrite: async (tx) => {
          if ("grantId" in by) await fenceGrant(tx, by);
          await advisoryXactLock(
            repositoryQueries(tx),
            "purchase-gap",
            "household",
          );
          const locked = await again(tx);
          if (locked?.scheduled.clientKey !== candidate.scheduled.clientKey)
            throw new RepairNotAdmitted();
          if (
            locked.scheduled.search?.knownPurchaseId !==
              candidate.scheduled.search?.knownPurchaseId ||
            (locked.scheduled.search &&
              (!("url" in locked.target) ||
                !("url" in candidate.target) ||
                locked.target.url !== candidate.target.url))
          )
            throw new RepairNotAdmitted();
          candidate.scheduled.search = locked.scheduled.search;
          // Saved as it was verified here, not as it was first read.
          candidate.scheduled.admission = locked.scheduled.admission;
          if (locked.recent !== undefined)
            await recordProductResearchTurn(
              tx,
              by.member,
              "public",
              locked.recent,
            );
          // Mailbox itemization doesn't compete for a browser discovery turn.
          if ("grantId" in by)
            await recordProductResearchTurn(tx, by.member, "capture", true);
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

/** What a member's mail gave no receipt for today, by the key of its Run. */
const lookedUp = z.object({ day: z.string(), keys: z.array(z.string()) });
/** So a step that is cut off goes on from there and not from the start. */
const LOOKUPS_PER_SAVE = 10;
/** So many in a row are no fault of the purchases. */
const FAILED_LOOKUPS = 3;

/** The newest purchase a member's mail may itemize, or the `only` one asked for,
 * unless such a Run of theirs is under way. */
async function nextReceipt(
  db: Database,
  member: ActiveGrant["member"],
  {
    only,
    afterFailure,
  }: {
    only?: { clientKey: string; purchaseId: PurchaseId };
    afterFailure?: boolean;
  },
): Promise<ReceiptCandidate | null> {
  // A purchase can change hands, and its key stays spent for everyone.
  const runs = await repositoryQueries(db)
    .select({
      key: run.clientKey,
      ledgerPartyId: run.ledgerPartyId,
      active: sql<boolean>`${inArray(run.status, [...ACTIVE_RUN_STATUSES])}
        AND ${notDeleted(run)} AND ${isNull(run.retiredAt)}`,
      status: run.status,
    })
    .from(run)
    .where(sql`starts_with(${run.clientKey}, ${RECEIPT_PREFIX})`)
    .orderBy(desc(run.createdAt));
  const spent = new Set(runs.map(({ key }) => key));
  const past = runs.filter(
    ({ ledgerPartyId }) => ledgerPartyId === member.ledgerPartyId,
  );
  if (past.some(({ active }) => active)) return null;
  if (
    afterFailure &&
    past[0]?.status === "failed" &&
    past[1]?.status === "failed"
  )
    return null;
  // Every lookup takes several reads, so one that found nothing waits a day.
  const snapshot = `receipt-lookups:${member.ledgerPartyId}`;
  const day = householdLocalDate();
  const stored = only
    ? undefined
    : (
        await repositoryQueries(db)
          .select({ payload: observabilitySnapshot.payload })
          .from(observabilitySnapshot)
          .where(eq(observabilitySnapshot.key, snapshot))
      )[0];
  const before = lookedUp.safeParse(stored?.payload).data;
  const without = new Set(before?.day === day ? before.keys : []);
  let unsaved = 0;
  const save = async () => {
    const set = { payload: { day, keys: [...without] } };
    await repositoryQueries(db)
      .insert(observabilitySnapshot)
      .values({ key: snapshot, ...set })
      .onConflictDoUpdate({ target: observabilitySnapshot.key, set });
    unsaved = 0;
  };
  let failures = 0;
  const senderProofs = only ? undefined : createSenderProofCache();
  let next: ReceiptCandidate | null = null;
  const rows = await receiptsToRead(
    db,
    member,
    only ? { purchaseId: only.purchaseId } : undefined,
  );
  for (const row of rows) {
    if (row.taken || !row.paid) continue;
    const evidence = [EVIDENCE_VERSION, row.id, row.mails, row.paid];
    const clientKey =
      RECEIPT_PREFIX + (await sha256Hex(JSON.stringify(evidence)));
    if (only && clientKey !== only.clientKey) continue;
    if (spent.has(clientKey) || (!only && without.has(clientKey))) continue;
    let isReadable = false;
    try {
      const charge = await soleCharge(db, row.id, member.ledgerPartyId);
      isReadable =
        `${charge?.transactionId}:${charge?.amountMinor}` === row.paid &&
        (!!row.mails ||
          (await offeredMails(db, { member }, row.id, senderProofs)).length >
            0);
      failures = 0;
    } catch (error) {
      if (only) throw error;
      failures++;
      log.warn("receipt lookup failed", { purchaseId: row.id, error });
    }
    if (!isReadable) {
      if (only) continue;
      without.add(clientKey);
      if (++unsaved === LOOKUPS_PER_SAVE) await save();
      if (failures === FAILED_LOOKUPS) break;
      continue;
    }
    const purchaseShortcode = parseShortcodeFor("purchase", row.shortcode);
    next = {
      purchaseId: row.id,
      target: { purchaseShortcode, mode: "repair", includedOnly: true },
      scheduled: { clientKey },
    };
    break;
  }
  if (unsaved) await save();
  return next;
}

/** The switch is off, one is under way, or the last ones kept stopping. */
async function closed(db: Database, { member }: ActiveGrant) {
  const { ledgerPartyId } = member;
  if (!(await unattendedEnabled(db, ledgerPartyId))) return true;
  const active = await repositoryQueries(db).$count(
    run,
    and(
      startedRepairs(ledgerPartyId),
      eq(run.status, runStatus.enum.running),
      isNull(run.retiredAt),
    ),
  );
  if (active) return true;
  const { rows } = await repositoryQueries(db).execute<{ stopping: boolean }>(
    sql`SELECT ${repairsKeepStopping(ledgerPartyId)} AS stopping`,
  );
  return rows[0]?.stopping !== false;
}

/** The newest purchase this browser may repair now and has not yet tried on the
 * same evidence, or else an order history to search. */
async function nextCandidate(
  db: Database,
  grant: ActiveGrant,
  now: Date,
  isSent: (mail: OrderConfirmation) => boolean | Promise<boolean>,
): Promise<Candidate | null> {
  for await (const order of repairableOrders(db, grant, undefined, now)) {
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
  const history = await nextOrderSearch(db, grant, today, now);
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
