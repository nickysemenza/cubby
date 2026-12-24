import type { ActorContext } from "@cubby/schemas/context";
import {
  financialBookingBatchInput,
  financialBookingBatchPreview,
  financialBookingBatchPreviewInput,
  financialBookingBatchResult,
  financialBookingInput,
  type FinancialBookingBatchInput,
  type FinancialBookingBatchPreview,
  type FinancialBookingBatchPreviewInput,
  type FinancialBookingBatchResult,
  type FinancialBookingInput,
  type FinancialBookingPreview,
} from "@cubby/schemas/financial-booking";
import { and, desc, eq, inArray } from "drizzle-orm";
import { isEqual, sortBy } from "es-toolkit";

import {
  commitFinancialBooking,
  previewFinancialBooking,
  previewFinancialBookings,
} from "~/domains/purchase-money/server/repo/financial-booking";
import { openOrderRefusal } from "~/domains/purchase-money/server/repo/open-order-charge";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { withMoneyLock, type MoneyLockMetrics } from "~/server/db/money-lock";
import { decision } from "~/server/db/tables/field-provenance";
import { AppError } from "~/server/errors/app-error";
import { resolveAllOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { annotateActiveSpan } from "~/server/observability/tracing";

type Item = FinancialBookingBatchResult["items"][number];

/**
 * Items that would share state inside one batch: the same transaction twice,
 * or two bookings into the same existing Purchase. A later item's reviewed
 * snapshot cannot hold once an earlier one writes, so both are refused.
 */
function sharedStateReasons(
  items: readonly Pick<FinancialBookingInput, "transactionId" | "purchaseId">[],
): (string | null)[] {
  return items.map((item) => {
    if (
      items.filter((other) => other.transactionId === item.transactionId)
        .length > 1
    )
      return "This transaction appears more than once in the batch.";
    if (
      item.purchaseId &&
      items.filter((other) => other.purchaseId === item.purchaseId).length > 1
    )
      return "Another booking in this batch targets the same Purchase; book them in separate batches.";
    return null;
  });
}

const refusalReason = (error: unknown): string => {
  if (error instanceof AppError) return error.message;
  throw error;
};

/** Previews in one statement per read, isolating any item whose own check fails. */
async function previewEach(
  db: Database,
  inputs: readonly FinancialBookingInput[],
): Promise<({ preview: FinancialBookingPreview } | { reason: string })[]> {
  const outcomeOf = (preview: FinancialBookingPreview) =>
    preview.openOrders
      ? { reason: openOrderRefusal(preview.openOrders) }
      : { preview };
  if (!inputs.length) return [];
  try {
    return (await previewFinancialBookings(db, inputs)).map(outcomeOf);
  } catch (error) {
    refusalReason(error);
  }
  const results: ({ preview: FinancialBookingPreview } | { reason: string })[] =
    [];
  for (const input of inputs) {
    try {
      results.push(outcomeOf(await previewFinancialBooking(db, input)));
    } catch (error) {
      results.push({ reason: refusalReason(error) });
    }
  }
  return results;
}

/**
 * Read-only preview of up to 25 bookings (`FINANCIAL_BOOKING_BATCH_LIMIT`),
 * each with its own refusal. Commit the returned previews unchanged.
 */
export async function previewFinancialBookingBatch(
  db: Database,
  raw: FinancialBookingBatchPreviewInput,
): Promise<FinancialBookingBatchPreview> {
  const { items } = financialBookingBatchPreviewInput.parse(raw);
  const shared = sharedStateReasons(items);
  const open = items.flatMap((item, index) =>
    shared[index] ? [] : [{ item, index }],
  );
  const previews = await previewEach(
    db,
    open.map(({ item }) => item),
  );
  const byIndex = new Map(
    open.map(({ index }, position) => [index, previews[position]!]),
  );
  const outcomes = items.map((item, index) => {
    const reason = shared[index];
    const previewed = byIndex.get(index);
    if (reason || !previewed || "reason" in previewed)
      return {
        status: "refused" as const,
        index,
        transactionId: item.transactionId,
        reason:
          reason ??
          (previewed && "reason" in previewed
            ? previewed.reason
            : "Not previewed."),
      };
    return {
      status: "ready" as const,
      index,
      transactionId: item.transactionId,
      preview: previewed.preview,
    };
  });
  return financialBookingBatchPreview.parse({
    ready: outcomes.every((outcome) => outcome.status === "ready"),
    items: outcomes,
  });
}

/** Unwinds the batch transaction while carrying the per-item outcomes out. */
class BatchAbort extends Error {
  constructor(
    readonly status: "refused" | "rolled_back",
    readonly items: Item[],
  ) {
    super(`Booking batch ${status}`);
    this.name = "BatchAbort";
  }
}

/** The held reviewed booking per transaction, as `commitFinancialBooking` reads it. */
async function heldReviews(db: Database, ids: readonly string[]) {
  const subjects = ids.map((id) => `purchaseEvent:${id}`);
  const rows = await getDb(db)
    .select({ subject: decision.subject, value: decision.value })
    .from(decision)
    .where(
      and(
        inArray(decision.subject, subjects),
        eq(decision.field, "bookingReview"),
      ),
    )
    .orderBy(desc(decision.at));
  const held = new Map<string, unknown>();
  for (const row of rows)
    if (!held.has(row.subject)) held.set(row.subject, row.value);
  return subjects.map((subject) => held.get(subject));
}

const outcome = (
  item: FinancialBookingPreview,
  index: number,
  fields: Partial<Item> & Pick<Item, "outcome">,
): Item => ({
  index,
  transactionId: item.transactionId,
  purchaseId: null,
  expenseId: null,
  reason: null,
  ...fields,
});

/**
 * Commit reviewed bookings atomically under one money lock acquisition with
 * the queued write budget. Every item is validated under the lock before any
 * write; one refusal or failed write rolls the whole batch back and reports
 * each item's outcome. An identical resubmission replays.
 */
export async function commitFinancialBookingBatch(
  db: Database,
  raw: FinancialBookingBatchInput,
  actor: ActorContext,
): Promise<FinancialBookingBatchResult> {
  const { items } = financialBookingBatchInput.parse(raw);
  const shared = sharedStateReasons(items);
  if (shared.some(Boolean))
    return financialBookingBatchResult.parse({
      status: "refused",
      items: items.map((item, index) =>
        outcome(item, index, {
          outcome: shared[index] ? "refused" : "not_attempted",
          reason: shared[index],
        }),
      ),
      lock: null,
    });

  let metrics: MoneyLockMetrics | undefined;
  const settle = (
    status: FinancialBookingBatchResult["status"],
    results: Item[],
  ) => {
    const lock = metrics
      ? { waitMs: metrics.waitMs, holdMs: metrics.holdMs }
      : null;
    if (lock)
      annotateActiveSpan({
        "cubby.money_lock.wait_ms": lock.waitMs,
        "cubby.money_lock.hold_ms": lock.holdMs,
        "cubby.booking_batch.size": items.length,
        "cubby.booking_batch.status": status,
      });
    return financialBookingBatchResult.parse({
      status,
      items: sortBy(results, ["index"]),
      lock,
    });
  };

  try {
    const results = await withMoneyLock(
      db,
      async (tx) => {
        const ids = await resolveAllOrThrow(
          tx,
          "financialTransaction",
          items.map((item) => item.transactionId),
        );
        const held = await heldReviews(tx, ids);
        const replays = items.map((item, index) => isEqual(held[index], item));
        const toCheck = items.flatMap((item, index) =>
          replays[index] ? [] : [{ item, index }],
        );
        const fresh = await previewEach(
          tx,
          toCheck.map(({ item }) =>
            financialBookingInput.parse({
              ...item,
              spendingCategoryId: item.categoryOverride,
            }),
          ),
        );
        const refusals = new Map<number, string>();
        toCheck.forEach(({ item, index }, position) => {
          const checked = fresh[position]!;
          if ("reason" in checked) refusals.set(index, checked.reason);
          else if (checked.preview.snapshot !== item.snapshot)
            refusals.set(
              index,
              "Booking changed after review; preview it again",
            );
        });
        if (refusals.size)
          throw new BatchAbort(
            "refused",
            items.map((item, index) =>
              outcome(item, index, {
                outcome: refusals.has(index) ? "refused" : "not_attempted",
                reason: refusals.get(index) ?? null,
              }),
            ),
          );

        // Naming an order books the other charges that asked about it, so a
        // booking that rejects the order goes first.
        const queue = sortBy(
          items.map((item, index) => ({ item, index })),
          [({ item }) => (item.rejectedPurchaseIds?.length ? 0 : 1)],
        );
        const committed: Item[] = [];
        for (const [position, { item, index }] of queue.entries()) {
          try {
            const saved = await commitFinancialBooking(tx, item, actor);
            committed.push(
              outcome(item, index, {
                outcome: saved.replayed ? "replayed" : "booked",
                purchaseId: saved.purchaseId,
                expenseId: saved.expenseId,
              }),
            );
          } catch (error) {
            const reason = refusalReason(error);
            throw new BatchAbort("rolled_back", [
              ...committed.map((done) => ({
                ...done,
                outcome:
                  done.outcome === "replayed"
                    ? ("replayed" as const)
                    : ("rolled_back" as const),
                purchaseId:
                  done.outcome === "replayed" ? done.purchaseId : null,
                expenseId: done.outcome === "replayed" ? done.expenseId : null,
              })),
              outcome(item, index, { outcome: "refused", reason }),
              ...queue
                .slice(position + 1)
                .map((rest) =>
                  outcome(rest.item, rest.index, { outcome: "not_attempted" }),
                ),
            ]);
          }
        }
        return committed;
      },
      {
        limits: "queued",
        onMetrics: (measured) => {
          metrics = measured;
        },
      },
    );
    return settle("committed", results);
  } catch (error) {
    if (error instanceof BatchAbort) return settle(error.status, error.items);
    throw error;
  }
}
