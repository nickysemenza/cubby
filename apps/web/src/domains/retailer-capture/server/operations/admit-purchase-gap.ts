import {
  parseShortcodeFor,
  type LedgerPartyId,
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
import { boostedWorkRecordIdsSql } from "~/domains/work/server/repo/work-priority";
import { householdDateTime, householdLocalDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import { advisoryXactLock } from "~/server/db/advisory-lock";
import { textArrayParam } from "~/server/db/helpers/array-param";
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
import {
  compareRepairPicks,
  rankPurchaseRepairs,
  type PurchaseRepairWindow,
} from "../repo/purchase-repair-priority";
import { soleCharge } from "../repo/recorded-payments";
import {
  openRun,
  receiptsToRead,
  repairableOrders,
} from "../repo/repair-admission";
import {
  hasHistoricalRepairTurn,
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
 * Start a private repair Run for a ranked purchase that lacks its required
 * items. The Run saves nothing until the order page itself matches the
 * recorded payment or, before that, the store's own mail confirming the order.
 * Nothing else about the browser is taken as proof.
 * An order history search can find an order number for a later repair.
 */
export async function admitPurchaseGap(
  db: Database,
  grant: ActiveGrant,
  now = new Date(),
  pass: "all" | "boosted" | "current" | "historical" = "all",
): Promise<RunShortcode | null> {
  if (nearQuietHours(now)) return null;
  if (pass === "boosted") {
    const { rows } = await repositoryQueries(db).execute<{ hasBoost: boolean }>(
      sql`SELECT EXISTS (${boostedWorkRecordIdsSql(grant.member.ledgerPartyId)}) AS "hasBoost"`,
    );
    if (!rows[0]?.hasBoost) return null;
  }
  if (await closed(db, grant)) return null;
  const member = grant.member.ledgerPartyId;
  if (
    pass === "historical" &&
    !(await hasHistoricalRepairTurn(db, member, now))
  )
    return null;
  // Its stored original is read here, outside the transaction.
  const sent = new Set<string>();
  const rejected = new Set<string>();
  const isSent = async (mail: OrderConfirmation) => {
    if (sent.has(mail.digest)) return true;
    if (rejected.has(mail.digest)) return false;
    if (await isSentByStore(mail)) sent.add(mail.digest);
    else rejected.add(mail.digest);
    return sent.has(mail.digest);
  };
  const recent = await nextCandidate(
    db,
    grant,
    now,
    isSent,
    "recent",
    pass === "boosted",
  );
  if (recent) {
    if (pass === "historical") return null;
    return start(db, grant, recent, async (tx) =>
      (await closed(tx, grant))
        ? null
        : nextCandidate(
            tx,
            grant,
            now,
            ({ digest }) => sent.has(digest),
            "recent",
            pass === "boosted",
          ),
    );
  }
  if (pass !== "historical") {
    const boostedOnly = pass === "boosted";
    const research = await nextResearch(db, grant, now, { boostedOnly });
    if (research)
      return start(db, grant, research, (tx) =>
        nextResearch(tx, grant, now, {
          only: boostedOnly ? undefined : research.productId,
          boostedOnly,
        }),
      );
    if (pass !== "all") return null;
  }
  if (
    pass !== "historical" &&
    !(await hasHistoricalRepairTurn(db, member, now))
  )
    return null;
  const historical = await nextCandidate(db, grant, now, isSent, "historical");
  if (!historical) return null;
  return start(db, grant, historical, async (tx) => {
    if (
      (await closed(tx, grant)) ||
      !(await hasHistoricalRepairTurn(tx, member, now)) ||
      (await nextCandidate(
        tx,
        grant,
        now,
        ({ digest }) => !rejected.has(digest),
        "recent",
      ))
    )
      return null;
    return nextCandidate(
      tx,
      grant,
      now,
      ({ digest }) => sent.has(digest),
      "historical",
    );
  });
}

async function nextResearch(
  db: Database,
  grant: ActiveGrant,
  now: Date,
  {
    only,
    boostedOnly,
  }: { only?: Candidate["productId"]; boostedOnly: boolean },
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
  const target = await nextUnattendedProductResearch(db, grant.member, only, {
    boostedOnly,
    advanceCursor: !boostedOnly,
    now,
  });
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

type AdmitReceiptsScope = {
  /** Restrict receipt lookup to these Purchases (indexed PK probe instead of full table scan). */
  purchaseIds?: readonly PurchaseId[];
  /** Restrict receipt lookup to these household members. */
  ledgerPartyIds?: readonly LedgerPartyId[];
};

/**
 * Start a private repair Run for each member's highest ranked purchase that a receipt in
 * their own mailbox may itemize, linked or not. It opens no page, so it needs no
 * browser and no order number. A member has one at a time. The same linked mails
 * and payment are tried once, and so is a payment without any. `afterFailure`,
 * two failed Runs in a row start no next one, so a spent allowance does not use
 * up every purchase.
 */
export const admitReceipts = (
  db: Database,
  afterFailure = false,
  scope?: AdmitReceiptsScope,
): Promise<number> =>
  startReceipts(db, afterFailure, scope).catch((error: unknown) => {
    // Its callers have finished work of their own. The next one tries again.
    log.warn("receipt admission failed", { error });
    return 0;
  });

async function startReceipts(
  db: Database,
  afterFailure: boolean,
  scope?: AdmitReceiptsScope,
): Promise<number> {
  if (scope?.purchaseIds && scope.purchaseIds.length === 0) return 0;
  if (scope?.ledgerPartyIds && scope.ledgerPartyIds.length === 0) return 0;
  const now = new Date();
  if (nearQuietHours(now)) return 0;
  const scopedPurchaseIds = scope?.purchaseIds
    ? [...new Set(scope.purchaseIds)]
    : undefined;
  const scopedPartyIds = scope?.ledgerPartyIds
    ? [...new Set(scope.ledgerPartyIds)]
    : undefined;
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
        scopedPartyIds ? inArray(ledgerParty.id, scopedPartyIds) : undefined,
        unattendedSwitchHint(sql`${outer(ledgerParty.id)}`),
      ),
    );
  let admitted = 0;
  for (const { ledgerPartyId, userId, memberName } of members) {
    if (!userId) continue;
    const member = { ledgerPartyId, userId };
    try {
      const receipt = await nextReceipt(db, member, {
        afterFailure,
        now,
        purchaseIds: scopedPurchaseIds,
      });
      if (receipt) {
        const started = await start(
          db,
          { member, memberName },
          receipt,
          async (tx) =>
            (await unattendedEnabled(tx, ledgerPartyId))
              ? nextReceipt(tx, member, {
                  afterFailure,
                  now,
                  only: {
                    clientKey: receipt.scheduled.clientKey,
                    purchaseId: receipt.purchaseId,
                  },
                })
              : null,
        );
        if (started) admitted += 1;
      }
    } catch (error) {
      log.warn("member receipt admission failed", { ledgerPartyId, error });
    }
  }
  return admitted;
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
          candidate.scheduled.pick = locked.scheduled.pick;
          if (locked.recent !== undefined)
            await recordProductResearchTurn(
              tx,
              by.member,
              "public",
              locked.recent,
            );
          // Mailbox itemization doesn't compete for a browser discovery turn.
          if ("grantId" in by && !locked.scheduled.pick?.historical)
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

/** The highest ranked purchase a member's mail may itemize, or the `only` one asked for,
 * unless such a Run of theirs is under way. */
async function nextReceipt(
  db: Database,
  member: ActiveGrant["member"],
  {
    only,
    purchaseIds,
    afterFailure,
    now,
  }: {
    only?: { clientKey: string; purchaseId: PurchaseId };
    purchaseIds?: readonly PurchaseId[];
    afterFailure?: boolean;
    now: Date;
  },
): Promise<ReceiptCandidate | null> {
  const q = repositoryQueries(db);
  const memberReceipts = and(
    eq(run.ledgerPartyId, member.ledgerPartyId),
    sql`starts_with(${run.clientKey}, ${RECEIPT_PREFIX})`,
  );
  if (
    await q.$count(
      run,
      and(
        memberReceipts,
        inArray(run.status, [...ACTIVE_RUN_STATUSES]),
        notDeleted(run),
        isNull(run.retiredAt),
      ),
    )
  )
    return null;
  if (afterFailure) {
    const past = await q
      .select({ status: run.status })
      .from(run)
      .where(memberReceipts)
      .orderBy(desc(run.createdAt), desc(run.id))
      .limit(2);
    if (past[0]?.status === "failed" && past[1]?.status === "failed")
      return null;
  }
  // Every lookup takes several reads, so one that found nothing waits a day.
  const snapshot = `receipt-lookups:${member.ledgerPartyId}`;
  const day = householdLocalDate(now);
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
    only
      ? { purchaseId: only.purchaseId }
      : purchaseIds
        ? { purchaseIds }
        : undefined,
  );
  const ranked = await rankPurchaseRepairs(
    db,
    member,
    rows.filter(({ taken, paid }) => !taken && paid),
    "receipt",
    "recent",
    now,
  );
  const candidates = (
    await Promise.all(
      ranked.map(async ({ row, pick }) => {
        const evidence = [EVIDENCE_VERSION, row.id, row.mails, row.paid];
        const clientKey =
          RECEIPT_PREFIX + (await sha256Hex(JSON.stringify(evidence)));
        return { row, pick, clientKey };
      }),
    )
  ).filter(({ clientKey }) =>
    only ? clientKey === only.clientKey : !without.has(clientKey),
  );
  if (!candidates.length) return null;
  // A purchase can change hands. Its key stays spent for everyone.
  const spent = new Set(
    (
      await q
        .select({ key: run.clientKey })
        .from(run)
        .where(
          sql`${run.clientKey} = ANY(${textArrayParam(candidates.map(({ clientKey }) => clientKey))})`,
        )
    ).map(({ key }) => key),
  );
  for (const { row, pick, clientKey } of candidates) {
    if (spent.has(clientKey)) continue;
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
      scheduled: { clientKey, pick },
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

/** The highest ranked untried repair or history search this browser can start. */
async function nextCandidate(
  db: Database,
  grant: ActiveGrant,
  now: Date,
  isSent: (mail: OrderConfirmation) => boolean | Promise<boolean>,
  window: PurchaseRepairWindow,
  boostedOnly = false,
): Promise<Candidate | null> {
  let direct: Candidate | null = null;
  for await (const order of repairableOrders(
    db,
    grant,
    undefined,
    now,
    window,
    boostedOnly,
  )) {
    const { id, key, admission, url, money, lost, confirmation, pick } = order;
    if (!pick) continue;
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
    direct = {
      target: { purchaseShortcode, mode: "repair", includedOnly: true, url },
      scheduled: { clientKey, admission, pick },
    };
    break;
  }
  const today = householdDateTime(householdLocalDate(now));
  const history = await nextOrderSearch(
    db,
    grant,
    today,
    now,
    window,
    boostedOnly,
  );
  if (
    !history ||
    (direct?.scheduled.pick &&
      compareRepairPicks(direct.scheduled.pick, history.pick) <= 0)
  )
    return direct;
  const { vendorAccount: vendorAccountShortcode, url, search, pick } = history;
  const given = [today, ...search.wanted.map(({ facts }) => facts)];
  const clientKey = KEY_PREFIX + (await sha256Hex(JSON.stringify(given)));
  return {
    target: {
      vendorAccountShortcode,
      mode: "investigate",
      includedOnly: true,
      url,
    },
    scheduled: { clientKey, search, pick },
  };
}
