// Derived from the zod enum rather than restated: this union and
// `productMovementKind` are the same contract, and a local copy silently
// diverges the moment a kind is added on one side.
import type { ProductMovementKind } from "@cubby/schemas/product";

export type ProductMovementClassification = {
  kind: ProductMovementKind;
  signedQuantity: number | null;
};

export type ProductMovementMarker = {
  date: string | null;
  signedQuantity: number | null;
};

export type ProductOwnershipInterval = {
  start: string;
  end: string;
};

/** A line without its own date stays undated even on a dated Purchase; dated lines take their Purchase's date. */
export const effectiveProductMovementDate = (
  expenseDate: string | null,
  purchaseDate: string | null,
): string | null =>
  expenseDate === null ? null : (purchaseDate ?? expenseDate);

export const toProductMovementMarkers = (
  rows: ReadonlyArray<{
    expenseDate: string | null;
    purchaseDate: string | null;
    cost: number | null;
    quantity: number | null;
  }>,
): ProductMovementMarker[] =>
  rows.map((row) => ({
    date: effectiveProductMovementDate(row.expenseDate, row.purchaseDate),
    signedQuantity: classifyProductMovement(row.cost, row.quantity)
      .signedQuantity,
  }));

/** Keep only the proven part of each interval visible in a date window. */
export function clipOwnershipIntervals(
  intervals: readonly ProductOwnershipInterval[],
  from: string,
  to: string,
): ProductOwnershipInterval[] {
  return intervals.flatMap((interval) => {
    if (interval.end < from || interval.start > to) return [];
    return [
      {
        start: interval.start < from ? from : interval.start,
        end: interval.end > to ? to : interval.end,
      },
    ];
  });
}

/**
 * Interpret one product-linked Expense using the canonical quantity-ledger
 * rule. Money decides direction when present. A measured quantity can still
 * establish direction when the package count is unknown.
 */
export function classifyProductMovement(
  cost: number | null,
  productQuantity: number | null,
  quantityDirection = productQuantity,
): ProductMovementClassification {
  if (cost !== null && cost > 0) {
    return {
      kind: "acquired",
      signedQuantity:
        productQuantity === null ? null : Math.abs(productQuantity),
    };
  }
  if (cost !== null && cost < 0) {
    // Zero is the concession case — money back, item kept. Checked before the
    // exit branch because `-Math.abs(0)` is `-0`, which renders as "-0" and
    // compares false under `Object.is` against the 0 every consumer expects.
    if (productQuantity === 0) {
      return { kind: "adjusted", signedQuantity: 0 };
    }
    return {
      kind: "exited",
      signedQuantity:
        productQuantity === null ? null : -Math.abs(productQuantity),
    };
  }
  if (quantityDirection !== null && quantityDirection > 0) {
    return { kind: "acquired", signedQuantity: productQuantity };
  }
  if (quantityDirection !== null && quantityDirection < 0) {
    return {
      kind: cost === 0 ? "discarded" : "exited",
      signedQuantity: productQuantity,
    };
  }
  return { kind: "unknown", signedQuantity: null };
}

/**
 * Build only ownership spans that the recorded quantities prove. Once a
 * movement has no quantity, or the running balance would go negative, the
 * remaining history stays marker-only rather than inventing a balance.
 *
 * Undated quantified exits (a discard with no known date) keep the dated
 * history: ownership is proven up to the last dated movement and unknown
 * from there. Any other undated movement could fall anywhere in the balance
 * history, so it leaves no proven span.
 */
export function buildConfidentOwnershipIntervals(
  markers: readonly ProductMovementMarker[],
  today: string,
): ProductOwnershipEvidence {
  const undated = markers.filter((marker) => marker.date === null);
  if (
    undated.some(
      (marker) => marker.signedQuantity === null || marker.signedQuantity >= 0,
    )
  )
    return { intervals: [], confidenceLostAt: null, undatedExits: false };
  const dated = foldDatedOwnership(
    markers.flatMap((marker) =>
      marker.date === null
        ? []
        : [{ date: marker.date, signedQuantity: marker.signedQuantity }],
    ),
    today,
  );
  if (undated.length === 0 || dated.confidenceLostAt !== null)
    return {
      intervals: dated.intervals,
      confidenceLostAt: dated.confidenceLostAt,
      undatedExits: false,
    };
  if (dated.lastDate === null)
    return { intervals: [], confidenceLostAt: null, undatedExits: false };
  const lastDate = dated.lastDate;
  return {
    intervals: dated.intervals.map((interval) =>
      interval.end > lastDate ? { ...interval, end: lastDate } : interval,
    ),
    confidenceLostAt: lastDate,
    undatedExits: true,
  };
}

/** The fold over dated movements, with the last dated movement's date. */
interface DatedOwnershipFold {
  intervals: ProductOwnershipInterval[];
  confidenceLostAt: string | null;
  lastDate: string | null;
}

/** Preserve the decimal form of any finite quantity, down to 5e-324. */
function exactQuantity(value: number): bigint {
  const [coefficient, exponent = "0"] = String(value).split("e");
  const [whole, fraction = ""] = coefficient!.split(".");
  const scale = 324 + Number(exponent) - fraction.length;
  return BigInt(`${whole}${fraction}`) * 10n ** BigInt(scale);
}

function foldDatedOwnership(
  markers: readonly { date: string; signedQuantity: number | null }[],
  today: string,
): DatedOwnershipFold {
  const totalsByDate = new Map<string, bigint | null>();
  for (const marker of markers) {
    const current = totalsByDate.get(marker.date);
    if (
      marker.signedQuantity === null ||
      !Number.isFinite(marker.signedQuantity) ||
      current === null
    ) {
      totalsByDate.set(marker.date, null);
    } else {
      totalsByDate.set(
        marker.date,
        (current ?? 0n) + exactQuantity(marker.signedQuantity),
      );
    }
  }
  const ordered = [...totalsByDate]
    .map(([date, signedQuantity]) => ({ date, signedQuantity }))
    .sort((left, right) => left.date.localeCompare(right.date));
  const intervals: ProductOwnershipInterval[] = [];
  let balance = 0n;
  let openStart: string | null = null;

  const lastDate = ordered.at(-1)?.date ?? null;
  for (const marker of ordered) {
    if (
      marker.signedQuantity === null ||
      balance + marker.signedQuantity < 0n
    ) {
      if (openStart !== null) {
        intervals.push({ start: openStart, end: marker.date });
      }
      return { intervals, confidenceLostAt: marker.date, lastDate };
    }

    const previous = balance;
    balance += marker.signedQuantity;
    if (previous === 0n && balance > 0n) openStart = marker.date;
    if (previous > 0n && balance === 0n && openStart !== null) {
      intervals.push({ start: openStart, end: marker.date });
      openStart = null;
    }
  }

  if (openStart !== null) intervals.push({ start: openStart, end: today });
  return { intervals, confidenceLostAt: null, lastDate };
}

interface ProductOwnershipEvidence {
  intervals: ProductOwnershipInterval[];
  confidenceLostAt: string | null;
  /** Only undated quantified exits follow the proven history. */
  undatedExits: boolean;
}
