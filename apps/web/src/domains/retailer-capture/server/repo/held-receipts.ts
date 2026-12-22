import type { ActorContext } from "@cubby/schemas/context";
import { parseEntityId } from "@cubby/schemas/identifiers";
import {
  browserHoldDetail,
  browserHoldReasons,
  holdForReview,
  importExtractionOutcome,
  isBrowserReviewHeld,
  withoutBrowserReviewHold,
} from "@cubby/schemas/purchase-import";
import { cents } from "@cubby/schemas/values/money";
import { and, eq, inArray, notInArray, or, sql } from "drizzle-orm";
import { isEqual, sortBy, union } from "es-toolkit";

import { closeNeedsYouQuestions } from "~/domains/needs-you/server/repo/needs-you";
import { releaseHeldCaptureDecisions } from "~/domains/purchase-import/server/repo/capture-decisions";
import { printedOrderDate } from "~/domains/purchase-money/server/policy/order-booking";
import {
  normalizeOrderKey,
  vendorOrderIdsSql,
} from "~/domains/purchase-money/server/repo/order-identity";
import { browserHoldSql } from "~/domains/purchase-money/server/repo/order-observation-keys";
import { settleOrderEvidence } from "~/domains/purchase-money/server/repo/settle-order-evidence";
import { loadSiblingVendorIds } from "~/domains/purchase-money/server/repo/sibling-vendors";
import type { Database } from "~/server/db";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  expense,
  financialTransactionAllocation,
  sourceOrderObservation,
} from "~/server/db/schema";
import { createLogger } from "~/server/observability/log";

import type { CaptureMember } from "./grants";

const log = createLogger("held-receipts");

/**
 * The member's unreleased held observations of this receipt: those held
 * at the Vendor or any of its sibling retailers under one of the clip's keys,
 * under any durable replay alias the held observation recorded (its page,
 * canonical or locator URL, or an order key; see `replayAliases`), or for the
 * same order number compared as `normalizeOrderKey` compares it (`#AB123`,
 * `ab123` and `AB123` are one order, from any page URL or host). A receipt
 * held numberless at one URL is thus still found when it returns numbered at
 * its canonical or locator URL, or at a sibling. A re-clip of a held receipt
 * waits for the member's release however its gates read now: only
 * {@link releaseHeldReceipt} lifts a hold.
 */
export async function findUnreleasedHolds(
  db: Database,
  member: Pick<CaptureMember, "ledgerPartyId">,
  receipt: {
    vendorIds: readonly string[];
    externalKey: string | null;
    alternateExternalKeys?: readonly string[];
    orderId: string | null;
    aliases?: readonly string[];
    /** Holds the caller answers for itself, such as an undone itemization's. */
    exceptIds?: readonly string[];
  },
) {
  const externalKeys = [
    ...new Set(
      [receipt.externalKey, ...(receipt.alternateExternalKeys ?? [])].filter(
        (key): key is string => !!key,
      ),
    ),
  ];
  const aliases = [...new Set(receipt.aliases ?? [])];
  const vendorIds = [...new Set(receipt.vendorIds)].map((id) =>
    parseEntityId("vendor", id),
  );
  if (!vendorIds.length) return [];
  const orderKey = receipt.orderId ? normalizeOrderKey(receipt.orderId) : "";
  const orderSuffix = sql`substring(${sourceOrderObservation.orderKey} from position('/order/' in ${sourceOrderObservation.orderKey}) + 7)`;
  return repositoryQueries(db)
    .select()
    .from(sourceOrderObservation)
    .where(
      and(
        eq(sourceOrderObservation.ledgerPartyId, member.ledgerPartyId),
        inArray(sourceOrderObservation.vendorId, vendorIds),
        or(
          externalKeys.length
            ? inArray(sourceOrderObservation.sourceExternalKey, externalKeys)
            : undefined,
          aliases.length
            ? sql`jsonb_exists_any(coalesce(${sourceOrderObservation.extraction} -> 'browserReviewHold' -> 'aliases', '[]'::jsonb), ARRAY[${sql.join(
                aliases.map((alias) => sql`${alias}`),
                sql`, `,
              )}]::text[])`
            : undefined,
          orderKey
            ? and(
                sql`position('/order/' in ${sourceOrderObservation.orderKey}) > 0`,
                vendorOrderIdsSql(orderSuffix, [orderKey]),
              )
            : undefined,
          sql`false`,
        ),
        receipt.exceptIds?.length
          ? notInArray(sourceOrderObservation.id, [...receipt.exceptIds])
          : undefined,
        browserHoldSql(),
      ),
    )
    .orderBy(sourceOrderObservation.id);
}

export const findUnreleasedHold = async (
  ...input: Parameters<typeof findUnreleasedHolds>
) => (await findUnreleasedHolds(...input))[0] ?? null;

/** Add what a later reading of a held receipt found, under a row lock. */
export async function addToHeldReceipt(
  db: Database,
  member: CaptureMember,
  observationId: string,
  reasons: readonly string[],
  aliases: readonly string[],
): Promise<void> {
  const q = repositoryQueries(db);
  const [row] = await q
    .select()
    .from(sourceOrderObservation)
    .where(
      and(
        eq(sourceOrderObservation.id, observationId),
        eq(sourceOrderObservation.ledgerPartyId, member.ledgerPartyId),
        browserHoldSql(),
      ),
    )
    .for("update");
  if (!row) return;
  const extraction = holdForReview(row.extraction, {
    ...(reasons.length ? { detail: browserHoldDetail(reasons) } : {}),
    aliases,
  });
  if (!isEqual(extraction, row.extraction))
    await q
      .update(sourceOrderObservation)
      .set({ extraction })
      .where(eq(sourceOrderObservation.id, row.id));
}

type Observation = typeof sourceOrderObservation.$inferSelect;

async function dropHold(tx: Database, observation: Observation) {
  const extraction = importExtractionOutcome.parse(
    withoutBrowserReviewHold(observation.extraction),
  );
  const [updated] = await repositoryQueries(tx)
    .update(sourceOrderObservation)
    .set({ extraction })
    .where(eq(sourceOrderObservation.id, observation.id))
    .returning();
  return updated!;
}

/** Drop a locked observation's hold and file its parked decisions. */
export async function releaseHold(
  tx: Database,
  actor: ActorContext,
  observation: Observation,
) {
  const updated = await dropHold(tx, observation);
  await releaseHeldCaptureDecisions(tx, actor, updated);
  return updated;
}

/** What a proven order page answers. Any other reason is the member's. */
const PAGE_ANSWERS = new Set([
  "sum_mismatch",
  "ambiguous_tender",
  "uncorroborated",
  "page_conflict_cue",
  "extraction_warnings",
]);

/** Why a held copy still needs its member, whatever a page proves. A refund
 * it records counts, also when its hold does not name it. */
export const memberReasons = ({ extraction }: Observation) =>
  union(
    browserHoldReasons(extraction),
    extraction.candidate?.storedValueRefunds?.length ? ["refund_present"] : [],
  ).filter((reason) => !PAGE_ANSWERS.has(reason));

/** Settle a copy's hold, and close the question it left open. */
export async function settleHold(tx: Database, copy: Observation) {
  const freed = await dropHold(tx, copy);
  const key = `order:purchase:${copy.id}`;
  const [question = null] = await closeNeedsYouQuestions(tx, [key]);
  return { freed, settled: { copy, question } };
}

type Printed = Pick<
  NonNullable<Observation["extraction"]["candidate"]>,
  "orderId" | "orderedAt" | "currency" | "printedGrandTotal" | "payments"
>;

/** Every payment the copy lists is one of the order's, by amount and by the
 * card it names, and none is left over. A copy that lists none agrees. */
function hasSamePayments(copy: Printed, order: Printed) {
  const listed = copy.payments;
  const open = [...order.payments];
  if (!listed.length) return true;
  return (
    listed.length === open.length &&
    sortBy(listed, [(payment) => !payment.cardLastFour]).every((payment) => {
      const match = open.findIndex(
        (paid) =>
          cents(paid.amount) === cents(payment.amount) &&
          (!payment.cardLastFour || paid.cardLastFour === payment.cardLastFour),
      );
      return match >= 0 && open.splice(match, 1).length === 1;
    })
  );
}

/** Which printed facts of a held copy the order lacks or prints otherwise. */
export function heldCopyDifferences(copy: Observation, order: Printed) {
  const held = copy.extraction.candidate;
  if (!held) return ["order"];
  const facts = (from: Printed) => ({
    number: normalizeOrderKey(from.orderId ?? ""),
    total: from.printedGrandTotal,
    currency: from.currency,
    day: from.orderedAt && printedOrderDate(from.orderedAt),
  });
  const wanted = new Map(Object.entries(facts(order)));
  return [
    ...Object.entries(facts(held)).flatMap(([fact, value]) =>
      value && value === wanted.get(fact) ? [] : [fact],
    ),
    ...(hasSamePayments(held, order) ? [] : ["payments"]),
  ];
}

/** Every Expense and allocation row's version: any money write changes it. */
async function moneyVersion(tx: Database) {
  const { rows } = await repositoryQueries(tx).execute<{ version: string }>(sql`
    SELECT count(*) || ':' || coalesce(sum(hashtextextended(id::text || ctid::text, 0)), 0) AS version
    FROM (SELECT id, ctid FROM ${expense}
      UNION ALL SELECT id, ctid FROM ${financialTransactionAllocation}) money`);
  return rows[0]!.version;
}

/** Link a held copy that agrees with a booked order to it, as evidence only.
 * Null, for the caller to roll back, when it settles elsewhere or moves money. */
export async function linkHeldCopy(
  tx: Database,
  actor: ActorContext,
  copy: Observation,
  purchaseId: string,
) {
  // What the copy itself was filed under decides nothing.
  const { freed, settled } = await settleHold(tx, copy);
  const money = await moneyVersion(tx);
  const [outcome] = await settleOrderEvidence(tx, [freed], { actor });
  return outcome?.status === "settled" &&
    outcome.purchaseId === purchaseId &&
    money === (await moneyVersion(tx))
    ? settled
    : null;
}

/**
 * Release one of the member's held Browser Companion receipts, then settle it
 * like any other capture. The only path by which a held receipt books money:
 * reconcile, bank convergence and enrichment all skip it until then. The
 * release drops the hold (an order held only by it reads as ready again; any
 * arithmetic reason stays) and records the decisions, its VendorAccount
 * among them, the capture parked while held. The release speaks for the
 * order: once it books, the member's other held copies that print the same
 * total, day and payments are linked to it, which moves no money. False when
 * the observation is not the member's or is not held.
 */
export async function releaseHeldReceipt(
  db: Database,
  actor: ActorContext,
  member: CaptureMember,
  observationId: string,
): Promise<
  { released: false } | { released: true; purchaseId: string | null }
> {
  const released = await withMoneyLock(db, async (tx) => {
    const q = repositoryQueries(tx);
    const [row] = await q
      .select()
      .from(sourceOrderObservation)
      .where(
        and(
          eq(sourceOrderObservation.id, observationId),
          eq(sourceOrderObservation.ledgerPartyId, member.ledgerPartyId),
        ),
      )
      .for("update");
    if (!row || !isBrowserReviewHeld(row.extraction)) return null;
    return releaseHold(tx, actor, row);
  });
  if (!released) return { released: false };
  const [outcome] = await settleOrderEvidence(db, [released], { actor });
  const purchaseId = outcome?.purchaseId ?? null;
  const { candidate } = released.extraction;
  if (outcome?.status === "settled" && purchaseId && candidate)
    await withMoneyLock(db, async (tx) => {
      const { vendorId } = released;
      const stores = [vendorId, ...(await loadSiblingVendorIds(tx, vendorId))];
      const held = await repositoryQueries(tx)
        .select()
        .from(sourceOrderObservation)
        .where(
          and(
            eq(sourceOrderObservation.ledgerPartyId, member.ledgerPartyId),
            inArray(sourceOrderObservation.vendorId, stores),
            browserHoldSql(),
          ),
        );
      const agreeing = held.filter(
        (copy) =>
          !memberReasons(copy).length &&
          !heldCopyDifferences(copy, candidate).length,
      );
      for (const copy of agreeing)
        await withTransactionDatabase(tx, async (savepoint) => {
          if (!(await linkHeldCopy(savepoint, actor, copy, purchaseId)))
            throw new Error("This copy settles apart from the released one.");
        }).catch((error: unknown) =>
          log.warn("copy stays held", { observationId: copy.id, error }),
        );
    });
  return { released: true, purchaseId };
}
