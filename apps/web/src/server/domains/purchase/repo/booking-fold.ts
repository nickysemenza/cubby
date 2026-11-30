import type { ExpenseId, PurchaseId } from "@cubby/schemas/identifiers";
import {
  FIELDS_SCOPE,
  QUALITY_SCOPE,
  recordScopeKey,
} from "@cubby/schemas/kernel/capability";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { groupBy } from "es-toolkit";

import {
  expense,
  financialTransaction,
  financialTransactionAllocation,
  purchase,
} from "~/server/db/generated/entity-table-definitions.gen";
import { notDeleted } from "~/server/db/helpers/predicates";
import { drift, recordKey } from "~/server/db/kernel-schema";
import {
  repositoryQueries,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
import {
  readBookingLineFacts,
  planBookingLineRetirement,
  type BookingLine,
  type BookingLineCarry,
} from "~/server/domains/purchase/repo/booking-fold-lines";
import { createAppError } from "~/server/errors/app-error";

type PurchaseHeader = Pick<
  typeof purchase.$inferSelect,
  | "id"
  | "shortcode"
  | "statedTotal"
  | "itemizationExpectation"
  | "spendingCategoryId"
  | "purchaserOverrideId"
  | "defaultProjectId"
  | "defaultTrade"
  | "date"
>;
type Allocation = { transactionId: string; amountMinor: bigint };
type Booking = PurchaseHeader & {
  lines: BookingLine[];
  allocations: Allocation[];
  hasDrift: boolean;
  dates: string[];
  parties: { id: string; shortcode: string }[];
};

export async function readPurchaseBookings(
  db: RepositoryQueryInput,
  ids: PurchaseId[],
  foldIds = ids,
): Promise<Map<PurchaseId, Booking>> {
  if (!ids.length) return new Map();
  const q = repositoryQueries(db);
  const headers = await q
    .select({
      id: purchase.id,
      shortcode: purchase.shortcode,
      statedTotal: purchase.statedTotal,
      itemizationExpectation: purchase.itemizationExpectation,
      spendingCategoryId: purchase.spendingCategoryId,
      purchaserOverrideId: purchase.purchaserOverrideId,
      defaultProjectId: purchase.defaultProjectId,
      defaultTrade: purchase.defaultTrade,
      date: purchase.date,
    })
    .from(purchase)
    .where(and(inArray(purchase.id, ids), notDeleted(purchase)));
  const lines = groupBy(
    await q
      .select({
        purchaseId: expense.purchaseId,
        id: expense.id,
        cost: expense.cost,
        lineKind: expense.lineKind,
        future: expense.future,
        economicRole: expense.economicRole,
        lineBasis: expense.lineBasis,
        productId: expense.productId,
        productQuantity: expense.productQuantity,
        shortcode: expense.shortcode,
        name: expense.name,
        date: expense.date,
        costType: expense.costType,
        projectId: expense.projectId,
        spendingCategoryId: expense.spendingCategoryId,
        trade: expense.trade,
        bookingTransactionCode: expense.bookingTransactionCode,
        notes: expense.notes,
        url: expense.url,
      })
      .from(expense)
      .where(and(inArray(expense.purchaseId, ids), notDeleted(expense)))
      .orderBy(expense.shortcode),
    (row) => row.purchaseId ?? "",
  );
  const facts = await readBookingLineFacts(
    q,
    foldIds.flatMap((id) => (lines[id] ?? []).map((line) => line.id)),
    foldIds,
  );
  const allocations = groupBy(
    await q
      .select({
        purchaseId: financialTransactionAllocation.purchaseId,
        transactionId: financialTransaction.shortcode,
        amountMinor: financialTransactionAllocation.amountMinor,
      })
      .from(financialTransactionAllocation)
      .innerJoin(
        financialTransaction,
        and(
          eq(
            financialTransaction.id,
            financialTransactionAllocation.transactionId,
          ),
          notDeleted(financialTransaction),
        ),
      )
      .where(
        and(
          inArray(financialTransactionAllocation.purchaseId, ids),
          notDeleted(financialTransactionAllocation),
        ),
      )
      .orderBy(financialTransaction.shortcode),
    (row) => row.purchaseId,
  );
  const held = await q
    .selectDistinct({ id: recordKey.entityId })
    .from(recordKey)
    .innerJoin(
      drift,
      and(
        eq(drift.scopeKind, recordKey.scopeKind),
        eq(drift.scopeKey, recordKey.scopeKey),
      ),
    )
    .where(
      and(
        eq(recordKey.entity, "purchase"),
        inArray(recordKey.entityId, ids),
        isNull(recordKey.mergedAt),
        isNull(recordKey.rejectedAt),
      ),
    );
  const directHolds = await q
    .select({ key: drift.scopeKey })
    .from(drift)
    .where(
      and(
        inArray(drift.scopeKind, [FIELDS_SCOPE, QUALITY_SCOPE]),
        inArray(
          drift.scopeKey,
          ids.map((id) => recordScopeKey("purchase", id)),
        ),
      ),
    );
  const heldRecords = new Set(directHolds.map((row) => row.key));
  const heldIds = new Set(held.map((row) => row.id));

  return new Map(
    headers.map((row) => [
      row.id,
      {
        ...row,
        dates: row.date ? [row.date] : [],
        parties: facts.parties,
        lines: (lines[row.id] ?? []).map((line) => ({
          ...line,
          fallback: {
            projectId:
              line.lineKind === "principal" ? row.defaultProjectId : null,
            trade: line.lineKind === "principal" ? row.defaultTrade : null,
            spendingCategoryId:
              line.lineKind === "principal" ? row.spendingCategoryId : null,
          },
          shares: facts.shares[line.id] ?? [],
          decisions: facts.decisions[line.id] ?? [],
          retirementBlockers: facts.blockers[line.id] ?? [],
        })),
        allocations: allocations[row.id] ?? [],
        hasDrift:
          heldIds.has(row.id) ||
          heldRecords.has(recordScopeKey("purchase", row.id)),
      },
    ]),
  );
}

export const bookingSum = (lines: BookingLine[]): bigint =>
  lines.reduce((sum, line) => sum + (line.cost ?? 0n), 0n);

const differs = <T>(a: T | null, b: T | null) =>
  a !== null && b !== null && a !== b;

const isRefund = (line: BookingLine) =>
  line.cost !== null && line.cost < 0n && line.lineKind !== "discount";

function sameLineAmounts(a: BookingLine[], b: BookingLine[]): boolean {
  const amounts = (lines: BookingLine[]) =>
    lines
      .map((line) =>
        JSON.stringify([
          line.cost?.toString(),
          isRefund(line),
          line.economicRole,
          line.future,
        ]),
      )
      .sort();
  const other = amounts(b);
  return (
    a.length === b.length &&
    amounts(a).every((amount, i) => amount === other[i])
  );
}

function isLumpFor(lump: BookingLine[], items: BookingLine[]): boolean {
  const [line] = lump;
  return (
    lump.length === 1 &&
    line !== undefined &&
    items.length > 1 &&
    !isRefund(line) &&
    items.every(
      (item) =>
        !isRefund(item) &&
        item.future === line.future &&
        item.economicRole === line.economicRole &&
        item.lineBasis === "item_line",
    )
  );
}

export type BookingFold = {
  survivor: Booking;
  absorbed: Booking;
} & (
  | {
      rule: "a" | "b";
      after: Booking;
      carries: BookingLineCarry[];
      preservedInheritance: {
        expenseId: string;
        projectId?: string;
        trade?: string;
      }[];
    }
  | { rule: "c"; reasons: string[] }
);

export function planFold(
  survivor: Booking,
  absorbed: Booking,
  sourceBindings?: ReadonlyMap<ExpenseId, ExpenseId>,
): BookingFold {
  const reasons: string[] = [];
  if (absorbed.hasDrift || survivor.hasDrift)
    reasons.push("A Purchase has a pending Drift proposal.");
  if (differs(survivor.statedTotal, absorbed.statedTotal))
    reasons.push("The Purchases have different stated totals.");
  if (differs(survivor.itemizationExpectation, absorbed.itemizationExpectation))
    reasons.push("The Purchases have conflicting itemization expectations.");
  if (differs(survivor.spendingCategoryId, absorbed.spendingCategoryId))
    reasons.push("The Purchases have conflicting spending categories.");
  if (differs(survivor.purchaserOverrideId, absorbed.purchaserOverrideId))
    reasons.push("The Purchases have conflicting purchaser overrides.");
  const dates = [...survivor.dates, ...absorbed.dates];
  if (
    survivor.dates.some((left) =>
      absorbed.dates.some(
        (right) =>
          Math.abs(Date.parse(left) - Date.parse(right)) > 60 * 86_400_000,
      ),
    )
  )
    reasons.push(
      "The Purchases have the same order number on different dates.",
    );

  const survivorLines = survivor.lines;
  const absorbedLines = absorbed.lines;
  const emptySide = survivorLines.length === 0 || absorbedLines.length === 0;
  const statedTotal = survivor.statedTotal ?? absorbed.statedTotal;
  const matchingAmounts = sameLineAmounts(survivorLines, absorbedLines);
  const equivalent =
    !emptySide &&
    !(
      survivor.statedTotal === null ||
      absorbed.statedTotal === null ||
      bookingSum(survivorLines) !== statedTotal ||
      bookingSum(absorbedLines) !== statedTotal ||
      [...survivorLines, ...absorbedLines].some((line) => line.cost === null) ||
      !(
        matchingAmounts ||
        isLumpFor(survivorLines, absorbedLines) ||
        isLumpFor(absorbedLines, survivorLines)
      )
    );
  if (!emptySide && !equivalent)
    reasons.push(
      "The Expense lines do not book the same stated total with equivalent amounts and refunds.",
    );

  const itemization = (lines: BookingLine[]) =>
    lines.filter((line) => line.productId !== null).length;
  const itemizationDifference =
    itemization(absorbedLines) - itemization(survivorLines);
  const keepAbsorbedLines =
    !sourceBindings &&
    (absorbedLines.length > survivorLines.length ||
      (absorbedLines.length === survivorLines.length &&
        (itemizationDifference > 0 ||
          (itemizationDifference === 0 &&
            !survivor.allocations.length &&
            absorbed.allocations.length > 0))));
  const lines = keepAbsorbedLines ? absorbedLines : survivorLines;
  const dropped = keepAbsorbedLines ? survivorLines : absorbedLines;
  const allocations = new Map(
    survivor.allocations.map((row) => [row.transactionId, row.amountMinor]),
  );
  if (
    allocations.size &&
    absorbed.allocations.length &&
    (allocations.size !== absorbed.allocations.length ||
      absorbed.allocations.some((row) => !allocations.has(row.transactionId)))
  )
    reasons.push(
      "The Purchases are settled against different bank transactions.",
    );
  for (const row of absorbed.allocations)
    allocations.set(
      row.transactionId,
      (allocations.get(row.transactionId) ?? 0n) + row.amountMinor,
    );

  // Existing slices of a split bank transaction can collapse into one row
  // only if they still fit the charge. The transaction's allocation sum stays intact.
  const allocated = [...allocations.values()].reduce(
    (sum, amount) => sum + amount,
    0n,
  );
  const charge =
    statedTotal ?? bookingSum(lines.filter((line) => !line.future));
  const abs = (amount: bigint) => (amount < 0n ? -amount : amount);
  if (abs(allocated) > abs(charge))
    reasons.push("The combined bank allocations exceed the retained charge.");

  const retirement =
    !emptySide && (matchingAmounts || equivalent)
      ? planBookingLineRetirement(
          dropped,
          lines,
          survivor.parties,
          sourceBindings,
        )
      : { reasons: [], carries: [] };
  reasons.push(...retirement.reasons);
  if (reasons.length) return { survivor, absorbed, rule: "c", reasons };

  // The Purchase fold pins effective attribution when the source default
  // would otherwise be lost. Show that even when no retired line carries it.
  const preservedInheritance = keepAbsorbedLines
    ? lines.flatMap((line) => {
        const carry = retirement.carries.find(({ to }) => to.id === line.id);
        const projectId =
          !line.projectId &&
          !carry?.values.projectId &&
          absorbed.defaultProjectId !== survivor.defaultProjectId
            ? line.fallback.projectId
            : null;
        const trade =
          !line.trade &&
          !carry?.values.trade &&
          absorbed.defaultTrade !== survivor.defaultTrade
            ? line.fallback.trade
            : null;
        return projectId || trade
          ? [
              {
                expenseId: line.shortcode,
                ...(projectId && { projectId }),
                ...(trade && { trade }),
              },
            ]
          : [];
      })
    : [];
  return {
    survivor,
    absorbed,
    preservedInheritance,
    rule: emptySide ? "a" : "b",
    after: {
      ...survivor,
      statedTotal,
      itemizationExpectation:
        survivor.itemizationExpectation ?? absorbed.itemizationExpectation,
      spendingCategoryId:
        survivor.spendingCategoryId ?? absorbed.spendingCategoryId,
      purchaserOverrideId:
        survivor.purchaserOverrideId ?? absorbed.purchaserOverrideId,
      dates,
      lines: lines.map((line) => {
        const carry = retirement.carries.find(({ to }) => to.id === line.id);
        if (!carry) return line;
        return {
          ...line,
          ...carry.values,
          shares: [...line.shares, ...carry.shares],
          decisions: [
            ...line.decisions,
            ...Object.entries(carry.values).map(([field, value]) => ({
              channel: "assignment" as const,
              field,
              kind: value === null ? ("none" as const) : ("set" as const),
              value: typeof value === "bigint" ? value.toString() : value,
            })),
            ...carry.vetoes.map(({ field, value }) => ({
              channel: "veto" as const,
              kind: "veto" as const,
              field,
              value,
            })),
          ],
        };
      }),
      allocations: [...allocations].map(([transactionId, amountMinor]) => ({
        transactionId,
        amountMinor,
      })),
    },
    carries: retirement.carries,
  };
}

/** Plan in write order so later donors compare with the current predicted survivor. */
export function planBookingFolds(
  bookings: ReadonlyMap<PurchaseId, Booking>,
  pairs: readonly { survivorId: PurchaseId; deadId: PurchaseId }[],
): BookingFold[] {
  const current = new Map(bookings);
  return pairs.map(({ survivorId, deadId }) => {
    const survivor = current.get(survivorId);
    const absorbed = current.get(deadId);
    if (!survivor || !absorbed)
      throw new Error("Purchase fold requires two live records");
    const fold = planFold(survivor, absorbed);
    if (fold.rule !== "c") current.set(survivorId, fold.after);
    return fold;
  });
}

export function bookingFoldBlockers(folds: BookingFold[]): string[] {
  return folds.flatMap((fold) =>
    fold.rule === "c"
      ? fold.reasons.map(
          (reason) =>
            `${fold.survivor.shortcode} ← ${fold.absorbed.shortcode}: ${reason}`,
        )
      : [],
  );
}

export function assertBookingFolds(folds: BookingFold[]): void {
  const blockers = bookingFoldBlockers(folds);
  if (blockers.length)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `Purchase bookings require review before merging:\n${blockers.join("\n")}`,
    );
}
