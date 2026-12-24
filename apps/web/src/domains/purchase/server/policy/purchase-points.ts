import type { FinancialAccountId } from "@cubby/schemas/identifiers";
import type { purchaseLifecycleDisposition } from "@cubby/schemas/purchase-fields";
import type { z } from "zod";

type Points = {
  pointsAccountId: FinancialAccountId | null;
  pointsUsed: number | null;
};

/**
 * A stored Purchase as undo digests read it. Points join the digest only when
 * set, so a receipt written before the columns existed still matches its row.
 */
export const purchaseDigestRow = <T extends Points>({
  pointsAccountId,
  pointsUsed,
  ...row
}: T) => ({
  ...row,
  ...(pointsUsed === null ? {} : { pointsAccountId, pointsUsed }),
});

type Spender = Points & {
  lifecycleDisposition: z.infer<typeof purchaseLifecycleDisposition>;
};

/**
 * Two Purchases whose points cannot share one row: they spent different ones,
 * or one is cancelled, so folding would spend returned points again or hide
 * points that stayed spent.
 */
export const pointsConflict = (left: Spender, right: Spender): boolean => {
  if (left.pointsUsed === null && right.pointsUsed === null) return false;
  if (
    (left.lifecycleDisposition === "cancelled") !==
    (right.lifecycleDisposition === "cancelled")
  )
    return true;
  return (
    left.pointsUsed !== null &&
    right.pointsUsed !== null &&
    (left.pointsUsed !== right.pointsUsed ||
      left.pointsAccountId !== right.pointsAccountId)
  );
};

/**
 * An ordinary merge adds separate bookings into one, but a row holds a single
 * points payment. Only copies of one numbered order may repeat it.
 */
export const mergeWouldDropPoints = (
  rows: readonly { orderId: string | null; pointsUsed: number | null }[],
): boolean => {
  const spent = rows.filter((row) => row.pointsUsed !== null);
  return spent.length > 1 && spent.some((row) => row.orderId === null);
};

/** Program and number move together, and only onto a Purchase that has neither. */
export const carryPoints = (survivor: Points, dead: Points): Partial<Points> =>
  survivor.pointsUsed === null && dead.pointsUsed !== null
    ? { pointsAccountId: dead.pointsAccountId, pointsUsed: dead.pointsUsed }
    : {};
