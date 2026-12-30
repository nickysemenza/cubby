import { parseEntityId, type ExpenseId } from "@cubby/schemas/identifiers";
import { minorToMoney } from "@cubby/schemas/values/money";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import { itemizationBooked } from "~/domains/purchase-money/server/repo/purchase-itemization";
import { storedOrderReadingSchema } from "~/server/ai/policy/prompts/browser-clip";
import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  decision,
  expense,
  runOperation,
  sourceOrderObservation,
} from "~/server/db/schema";

import { withWholePayment } from "../policy/ai-receipt-extraction";

/** What the second reader of an order page answered, kept with its Run. */
export const ORDER_READING = "browser.order_reading";
const orderReading = z.object({ order: storedOrderReadingSchema });
const countTitle = (title: string) =>
  title.slice(0, 200).normalize("NFC").trim().replace(/\s+/gu, " ");

/**
 * How many of each item its order printed, for lines without a Product that a
 * Run booked and both readings gave that count. The order as booked calls an
 * unprinted count one and drops the unit, so the second reader's stored answer
 * has to print it. Nothing for a weight, a fraction, or a line whose name or
 * cost was edited since.
 */
export async function printedCounts(
  db: Database | DrizzleTransaction,
  expenseIds: readonly ExpenseId[],
): Promise<Map<ExpenseId, number>> {
  const counts = new Map<ExpenseId, number>();
  const q = unwrapDb(db);
  const lines = await q
    .select({
      id: expense.id,
      name: expense.name,
      cost: expense.cost,
      observationId: sql<string>`${decision.value}->>'observationId'`,
      runId: sql<string>`${decision.value}->>'runId'`,
    })
    .from(expense)
    .innerJoin(decision, itemizationBooked(expense))
    .where(
      and(
        inArray(expense.id, [...expenseIds]),
        isNull(expense.productId),
        notDeleted(expense),
      ),
    );
  if (!lines.length) return counts;
  const [orders, readings] = await Promise.all([
    q
      .select({
        id: sourceOrderObservation.id,
        extraction: sourceOrderObservation.extraction,
      })
      .from(sourceOrderObservation)
      .where(
        inArray(
          sourceOrderObservation.id,
          lines.map((line) => line.observationId),
        ),
      ),
    q
      .select({ runId: runOperation.runId, result: runOperation.result })
      .from(runOperation)
      .where(
        and(
          inArray(
            runOperation.runId,
            lines.map(({ runId }) => parseEntityId("run", runId)),
          ),
          eq(runOperation.kind, ORDER_READING),
          eq(runOperation.state, "completed"),
        ),
      ),
  ]);
  const readingsByRun = new Map<
    string,
    Array<ReturnType<typeof withWholePayment>>
  >();
  for (const reading of readings) {
    const { data } = orderReading.safeParse(reading.result);
    if (!data) continue;
    const normalized = withWholePayment(data.order);
    const list = readingsByRun.get(reading.runId);
    if (list) list.push(normalized);
    else readingsByRun.set(reading.runId, [normalized]);
  }
  for (const { id, name, cost, observationId, runId } of lines) {
    if (cost === null || cost < 0n) continue;
    // In dollars: a reader's own answer may print less than a cent.
    const costs = (amount: number | null) => amount === minorToMoney(cost);
    const booked = orders.find((order) => order.id === observationId);
    const own = (booked?.extraction.candidate?.lines ?? []).flatMap(
      ({ title, amount, quantity }) =>
        title.slice(0, 200) === name && costs(amount) ? [quantity] : [],
    );
    // One Run may have several readings. The one that agreed has this line.
    const printed = new Set(
      (readingsByRun.get(runId) ?? []).flatMap((order) =>
        order.lines.flatMap(({ title, amount, quantity, unit }) =>
          countTitle(title) === countTitle(name) &&
          costs(amount) &&
          own.includes(quantity ?? 1)
            ? [unit?.trim() ? null : quantity]
            : [],
        ),
      ),
    );
    const [count = null] = printed;
    if (printed.size === 1 && count && count > 0 && Number.isSafeInteger(count))
      counts.set(id, count);
  }
  return counts;
}
