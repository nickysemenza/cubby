import type { ExpenseId, PurchaseId } from "@cubby/schemas/identifiers";
import { and, eq, inArray } from "drizzle-orm";
import { groupBy } from "es-toolkit";

import {
  carryPoints,
  pointsConflict,
} from "~/domains/purchase/server/policy/purchase-points";
import {
  readBookingLineFacts,
  readFoldLines,
  planBookingLineRetirement,
  type BookingLine,
  type BookingLineCarry,
} from "~/domains/purchase/server/repo/booking-fold-lines";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  repositoryQueries,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
import {
  financialTransaction,
  financialTransactionAllocation,
  purchase,
} from "~/server/db/retained-tables";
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
  | "defaultOutingId"
  | "defaultTrade"
  | "date"
  | "sourceCurrency"
  | "sourceStatedTotalMinor"
  | "fxStatus"
  | "fxRate"
  | "fxRateDate"
  | "pointsAccountId"
  | "pointsUsed"
  | "lifecycleDisposition"
>;
type Allocation = { transactionId: string; amountMinor: bigint };
export type Booking = PurchaseHeader & {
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
      defaultOutingId: purchase.defaultOutingId,
      defaultTrade: purchase.defaultTrade,
      date: purchase.date,
      sourceCurrency: purchase.sourceCurrency,
      sourceStatedTotalMinor: purchase.sourceStatedTotalMinor,
      fxStatus: purchase.fxStatus,
      fxRate: purchase.fxRate,
      fxRateDate: purchase.fxRateDate,
      pointsAccountId: purchase.pointsAccountId,
      pointsUsed: purchase.pointsUsed,
      lifecycleDisposition: purchase.lifecycleDisposition,
    })
    .from(purchase)
    .where(and(inArray(purchase.id, ids), notDeleted(purchase)));
  const lines = groupBy(
    await readFoldLines(q, ids, { orderByShortcode: true }),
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
        hasDrift: false,
      },
    ]),
  );
}

export const bookingSum = (lines: BookingLine[]): bigint =>
  lines.reduce((sum, line) => sum + (line.cost ?? 0n), 0n);

/** What the lines add to spend: planned ones add nothing. */
export const incurredSum = (lines: BookingLine[]): bigint =>
  bookingSum(lines.filter((line) => !line.future));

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

/** How far an estimated foreign total may sit from the settled USD charge. */
const FX_FOLD_TOLERANCE_PERCENT = 15n;

type FxHeader = Pick<
  PurchaseHeader,
  "sourceCurrency" | "sourceStatedTotalMinor" | "fxStatus" | "statedTotal"
>;

/** A foreign Purchase whose USD figure is only an estimate, or not known yet. */
const isUnsettledForeign = (side: FxHeader) =>
  side.sourceCurrency !== null &&
  (side.fxStatus === "estimated" || side.statedTotal === null);

/** A Purchase whose USD total is what the card actually charged. */
const isSettledUsd = (side: FxHeader) =>
  side.sourceCurrency === null ||
  side.fxStatus === "settled" ||
  side.fxStatus === "manual";

const withinFxBand = (estimate: bigint | null, settled: bigint | null) => {
  if (estimate === null || settled === null) return true;
  const gap = estimate > settled ? estimate - settled : settled - estimate;
  const base = settled < 0n ? -settled : settled;
  return gap * 100n <= base * FX_FOLD_TOLERANCE_PERCENT;
};

/**
 * The same foreign order booked twice: once from its invoice in the source
 * currency (an estimate, or an unpriced stub) and once from the settled USD
 * charge. Their USD totals legitimately differ by the FX spread, so the pair
 * folds when the estimate sits within the band of the settled charge, or
 * when both name the same source currency and source total. Returns the side
 * whose USD total is settled, or undefined when this is no FX fold.
 */
export function fxFoldSettledSide<T extends FxHeader>(
  survivor: T,
  absorbed: T,
): T | undefined {
  if (
    survivor.sourceCurrency !== null &&
    absorbed.sourceCurrency !== null &&
    (survivor.sourceCurrency !== absorbed.sourceCurrency ||
      differs(survivor.sourceStatedTotalMinor, absorbed.sourceStatedTotalMinor))
  )
    return undefined;
  for (const [foreign, settled] of [
    [survivor, absorbed],
    [absorbed, survivor],
  ] as const) {
    if (
      isUnsettledForeign(foreign) &&
      isSettledUsd(settled) &&
      (settled.sourceCurrency === null
        ? withinFxBand(foreign.statedTotal, settled.statedTotal)
        : settled.sourceStatedTotalMinor !== null &&
          settled.sourceStatedTotalMinor === foreign.sourceStatedTotalMinor)
    )
      return settled;
  }
  return undefined;
}

/** The foreign-currency fields from whichever side carries them, settled first. */
const foldedFx = (
  settled: PurchaseHeader,
  other: PurchaseHeader,
): Pick<
  PurchaseHeader,
  | "sourceCurrency"
  | "sourceStatedTotalMinor"
  | "fxStatus"
  | "fxRate"
  | "fxRateDate"
> => {
  const [first, second] =
    settled.sourceCurrency !== null ? [settled, other] : [other, settled];
  return {
    sourceCurrency: first.sourceCurrency ?? second.sourceCurrency,
    sourceStatedTotalMinor:
      first.sourceStatedTotalMinor ?? second.sourceStatedTotalMinor,
    fxStatus: first.fxStatus ?? second.fxStatus,
    fxRate: first.fxRate ?? second.fxRate,
    fxRateDate: first.fxRateDate ?? second.fxRateDate,
  };
};

/**
 * The FX half of a fold: whether the pair is one foreign order booked from
 * its invoice and from its settled charge, the USD total the fold keeps (the
 * settled one), the foreign fields it carries, and why it cannot fold.
 */
function fxFoldTerms(survivor: Booking, absorbed: Booking) {
  const settled = fxFoldSettledSide(survivor, absorbed);
  const other = settled === survivor ? absorbed : survivor;
  const reason =
    differs(survivor.sourceCurrency, absorbed.sourceCurrency) ||
    differs(survivor.sourceStatedTotalMinor, absorbed.sourceStatedTotalMinor)
      ? "The Purchases were stated in different currencies or source totals."
      : !settled && differs(survivor.statedTotal, absorbed.statedTotal)
        ? "The Purchases have different stated totals."
        : null;
  return {
    settled,
    reason,
    // An FX fold keeps the settled charge's USD total; the estimate yields.
    statedTotal: settled
      ? (settled.statedTotal ?? other.statedTotal)
      : (survivor.statedTotal ?? absorbed.statedTotal),
    after: settled ? foldedFx(settled, other) : {},
  };
}

/**
 * Whether two non-empty bookings book the same order. Ordinarily both sum to
 * the stated total with equivalent amounts (or one is a lump for the other's
 * items). Across an FX spread the USD lines cannot sum alike, so equivalent
 * amounts or a lump for the foreign items suffice.
 */
function bookingsEquivalent(
  survivor: Booking,
  absorbed: Booking,
  statedTotal: bigint | null,
  matchingAmounts: boolean,
  acrossFx: boolean,
): boolean {
  const survivorLines = survivor.lines;
  const absorbedLines = absorbed.lines;
  const sameShape =
    matchingAmounts ||
    isLumpFor(survivorLines, absorbedLines) ||
    isLumpFor(absorbedLines, survivorLines);
  const singleLineAcrossFx =
    acrossFx &&
    survivorLines.length === 1 &&
    absorbedLines.length === 1 &&
    survivorLines[0] !== undefined &&
    absorbedLines[0] !== undefined &&
    !isRefund(survivorLines[0]) &&
    !isRefund(absorbedLines[0]) &&
    survivorLines[0].future === absorbedLines[0].future &&
    survivorLines[0].economicRole === absorbedLines[0].economicRole;
  if (acrossFx && (sameShape || singleLineAcrossFx)) return true;
  return !(
    survivor.statedTotal === null ||
    absorbed.statedTotal === null ||
    bookingSum(survivorLines) !== statedTotal ||
    bookingSum(absorbedLines) !== statedTotal ||
    [...survivorLines, ...absorbedLines].some((line) => line.cost === null) ||
    !sameShape
  );
}

export type BookingFoldCarriedDefaults = {
  defaultProjectId?: PurchaseHeader["defaultProjectId"];
  defaultOutingId?: PurchaseHeader["defaultOutingId"];
  defaultTrade?: PurchaseHeader["defaultTrade"];
};

export type BookingFold = {
  survivor: Booking;
  absorbed: Booking;
} & (
  | {
      rule: "a" | "b";
      after: Booking;
      carries: BookingLineCarry[];
      carriedDefaults: BookingFoldCarriedDefaults;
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
  const fx = fxFoldTerms(survivor, absorbed);
  if (fx.reason) reasons.push(fx.reason);
  if (differs(survivor.itemizationExpectation, absorbed.itemizationExpectation))
    reasons.push("The Purchases have conflicting itemization expectations.");
  if (differs(survivor.spendingCategoryId, absorbed.spendingCategoryId))
    reasons.push("The Purchases have conflicting spending categories.");
  if (differs(survivor.purchaserOverrideId, absorbed.purchaserOverrideId))
    reasons.push("The Purchases have conflicting purchaser overrides.");
  const pointsReason = pointsConflict(survivor, absorbed);
  if (pointsReason) reasons.push(pointsReason);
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
  const statedTotal = fx.statedTotal;
  const matchingAmounts = sameLineAmounts(survivorLines, absorbedLines);
  const equivalent =
    !emptySide &&
    bookingsEquivalent(
      survivor,
      absorbed,
      statedTotal,
      matchingAmounts,
      fx.settled !== undefined,
    );
  if (!emptySide && !equivalent)
    reasons.push(
      "The Expense lines do not book the same stated total with equivalent amounts and refunds.",
    );

  const itemization = (lines: BookingLine[]) =>
    lines.filter((line) => line.productId !== null).length;
  const itemLineCount = (lines: BookingLine[]) =>
    lines.filter((line) => line.lineBasis === "item_line").length;
  const itemizationDifference =
    itemization(absorbedLines) - itemization(survivorLines);
  const itemLineDifference =
    itemLineCount(absorbedLines) - itemLineCount(survivorLines);
  const keepAbsorbedLines =
    !sourceBindings &&
    (absorbedLines.length > survivorLines.length ||
      (absorbedLines.length === survivorLines.length &&
        (itemizationDifference > 0 ||
          (itemizationDifference === 0 &&
            (itemLineDifference > 0 ||
              (itemLineDifference === 0 &&
                !survivor.allocations.length &&
                absorbed.allocations.length > 0))))));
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
  const charge = statedTotal ?? incurredSum(lines);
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
          fx.settled !== undefined,
        )
      : { reasons: [], carries: [] };
  reasons.push(...retirement.reasons);
  if (reasons.length) return { survivor, absorbed, rule: "c", reasons };

  const afterLines = lines.map((line) => {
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
  });

  // In a same-order fold, carry missing Purchase-level project/trade defaults
  // from the absorbed Purchase when every surviving principal line agrees.
  const canCarryDefault = (
    field: "projectId" | "trade",
    incoming: string | null,
  ) =>
    incoming !== null &&
    afterLines
      .filter((line) => line.lineKind === "principal")
      .every((line) => {
        const hasExplicitNone = line.decisions.some(
          (choice) =>
            choice.channel === "assignment" &&
            choice.field === field &&
            choice.kind === "none",
        );
        return (
          !hasExplicitNone && (line[field] === null || line[field] === incoming)
        );
      });
  const carriedDefaults: BookingFoldCarriedDefaults = {
    ...(survivor.defaultProjectId === null &&
    canCarryDefault("projectId", absorbed.defaultProjectId)
      ? { defaultProjectId: absorbed.defaultProjectId }
      : {}),
    ...(survivor.defaultOutingId === null && absorbed.defaultOutingId !== null
      ? { defaultOutingId: absorbed.defaultOutingId }
      : {}),
    ...(survivor.defaultTrade === null &&
    canCarryDefault("trade", absorbed.defaultTrade)
      ? { defaultTrade: absorbed.defaultTrade }
      : {}),
  };
  const nextDefaultProjectId =
    carriedDefaults.defaultProjectId ?? survivor.defaultProjectId;
  const nextDefaultOutingId =
    carriedDefaults.defaultOutingId ?? survivor.defaultOutingId;
  const nextDefaultTrade =
    carriedDefaults.defaultTrade ?? survivor.defaultTrade;

  // The Purchase fold preserves effective attribution whenever the source
  // default differs from the survivor's prior default (either by carrying the
  // default onto the survivor or pinning it on moving lines).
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
    carriedDefaults,
    rule: emptySide ? "a" : "b",
    after: {
      ...survivor,
      statedTotal,
      ...fx.after,
      ...carryPoints(survivor, absorbed),
      defaultProjectId: nextDefaultProjectId,
      defaultOutingId: nextDefaultOutingId,
      defaultTrade: nextDefaultTrade,
      itemizationExpectation:
        survivor.itemizationExpectation ?? absorbed.itemizationExpectation,
      spendingCategoryId:
        survivor.spendingCategoryId ?? absorbed.spendingCategoryId,
      purchaserOverrideId:
        survivor.purchaserOverrideId ?? absorbed.purchaserOverrideId,
      dates,
      lines: afterLines,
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

export function assertBookingFolds(
  folds: BookingFold[],
): asserts folds is Exclude<BookingFold, { rule: "c" }>[] {
  if (folds.some((fold) => fold.rule === "c"))
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `Purchase bookings require review before merging:\n${bookingFoldBlockers(folds).join("\n")}`,
    );
}
