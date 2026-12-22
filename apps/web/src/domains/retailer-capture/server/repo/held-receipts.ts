import type { ActorContext } from "@cubby/schemas/context";
import { parseEntityId } from "@cubby/schemas/identifiers";
import {
  importExtractionOutcome,
  isBrowserReviewHeld,
  withoutBrowserReviewHold,
} from "@cubby/schemas/purchase-import";
import { cents } from "@cubby/schemas/values/money";
import { and, eq, inArray, notInArray, or, sql } from "drizzle-orm";
import { sortBy } from "es-toolkit";

import { closeNeedsYouQuestions } from "~/domains/needs-you/server/repo/needs-you";
import { releaseHeldCaptureDecisions } from "~/domains/purchase-import/server/repo/capture-decisions";
import { printedOrderDate } from "~/domains/purchase-money/server/policy/order-booking";
import {
  normalizeOrderKey,
  vendorOrderIdsSql,
} from "~/domains/purchase-money/server/repo/order-identity";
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
import { browserHoldSql } from "./purchase-state";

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
): Promise<string[]> {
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
  const rows = await repositoryQueries(db)
    .select({ id: sourceOrderObservation.id })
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
    );
  return rows.map((row) => row.id);
}

export const findUnreleasedHold = async (
  ...input: Parameters<typeof findUnreleasedHolds>
): Promise<string | null> => (await findUnreleasedHolds(...input))[0] ?? null;

const MAX_HOLD_ALIASES = 100;

/** Combines aliases while preserving every `order:` key and the newest URLs. */
function combineAliases(
  existing: readonly string[],
  incoming: readonly string[],
): string[] {
  const unique = [...new Set([...existing, ...incoming])];
  if (unique.length <= MAX_HOLD_ALIASES) return unique;
  const orderKeys = unique.filter((alias) => alias.startsWith("order:"));
  const other = unique.filter((alias) => !alias.startsWith("order:"));
  const keepOther = Math.max(0, MAX_HOLD_ALIASES - orderKeys.length);
  return [
    ...orderKeys.slice(0, MAX_HOLD_ALIASES),
    ...(keepOther > 0 ? other.slice(-keepOther) : []),
  ];
}

/**
 * Merges newly observed replay aliases (e.g. a new URL where a numbered replay
 * matched an existing hold) onto a held observation under a row lock so
 * concurrent releases can never be reversed and concurrent merges never lose
 * aliases.
 */
export async function mergeHeldReceiptAliases(
  db: Database,
  member: CaptureMember,
  observationId: string,
  aliases: readonly string[],
): Promise<void> {
  if (!aliases.length) return;
  const q = repositoryQueries(db);
  const [row] = await q
    .select({
      id: sourceOrderObservation.id,
      extraction: sourceOrderObservation.extraction,
    })
    .from(sourceOrderObservation)
    .where(
      and(
        eq(sourceOrderObservation.id, observationId),
        eq(sourceOrderObservation.ledgerPartyId, member.ledgerPartyId),
        browserHoldSql(),
      ),
    )
    .for("update")
    .limit(1);
  if (!row || !isBrowserReviewHeld(row.extraction)) return;
  const existing = row.extraction.browserReviewHold;
  const existingAliases = existing?.aliases ?? [];
  const merged = combineAliases(existingAliases, aliases);
  if (
    existing &&
    merged.length === existingAliases.length &&
    merged.every((value, idx) => value === existingAliases[idx])
  )
    return;
  const detail =
    existing?.detail ??
    (row.extraction.status === "needs_review"
      ? row.extraction.detail
      : "Held by the Browser Companion.");
  const nextExtraction = importExtractionOutcome.parse({
    ...row.extraction,
    browserReviewHold: { detail, aliases: merged },
  });
  await q
    .update(sourceOrderObservation)
    .set({ extraction: nextExtraction })
    .where(and(eq(sourceOrderObservation.id, row.id), browserHoldSql()));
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

const HELD_BY = "Held by the Browser Companion: ";
export const holdDetail = (reasons: readonly string[]) =>
  `${HELD_BY}${reasons.join(", ")}.`;

/** What a proven order page answers. Any other reason is the member's. */
const PAGE_ANSWERS = new Set([
  "sum_mismatch",
  "ambiguous_tender",
  "uncorroborated",
  "page_conflict_cue",
  "extraction_warnings",
]);

/** Why a held copy still needs its member, whatever a page proves. */
export function memberReasons({ extraction }: Observation) {
  const detail =
    extraction.browserReviewHold?.detail ??
    ("detail" in extraction ? extraction.detail : "");
  return detail.startsWith(HELD_BY)
    ? detail
        .slice(HELD_BY.length, -1)
        .split(", ")
        .filter((reason) => !PAGE_ANSWERS.has(reason))
    : ["another reason"];
}

/** Settle a copy's hold, and close the question it left open. */
export async function settleHold(tx: Database, copy: Observation) {
  const freed = await dropHold(tx, copy);
  const key = `order:purchase:${copy.id}`;
  const [question = null] = await closeNeedsYouQuestions(tx, [key]);
  return { freed, settled: { copy, question } };
}
export type SettledCopy = Awaited<ReturnType<typeof settleHold>>["settled"];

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

/** Link held copies that agree with a booked order to it, as evidence only: one
 * that would settle otherwise or move money stays held. Returns the linked. */
export async function linkHeldCopies(
  tx: Database,
  actor: ActorContext,
  copies: readonly Observation[],
  purchaseId: string,
): Promise<SettledCopy[]> {
  const linked: SettledCopy[] = [];
  for (const copy of copies)
    await withTransactionDatabase(tx, async (savepoint) => {
      // What the copy itself was filed under decides nothing.
      const { freed, settled } = await settleHold(savepoint, copy);
      const money = await moneyVersion(savepoint);
      const [outcome] = await settleOrderEvidence(savepoint, [freed], {
        actor,
      });
      if (outcome?.status !== "settled" || outcome.purchaseId !== purchaseId)
        throw new Error(outcome?.error ?? "This copy settles elsewhere.");
      if (money !== (await moneyVersion(savepoint)))
        throw new Error("Linking this copy would move money.");
      return settled;
    }).then(
      (settled) => linked.push(settled),
      (error: unknown) =>
        log.warn("copy stays held", { observationId: copy.id, error }),
    );
  return linked;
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
      await linkHeldCopies(tx, actor, agreeing, purchaseId);
    });
  return { released: true, purchaseId };
}
