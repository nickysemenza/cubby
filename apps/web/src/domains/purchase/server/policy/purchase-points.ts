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

const hasPoints = (row: Points) =>
  row.pointsUsed != null || row.pointsAccountId != null;

/**
 * Why two Purchases cannot share one row's points: one is cancelled while
 * either has points (folding would spend returned points again or hide spent
 * ones), or both have points (even equal amounts, since one row holds only
 * one points payment).
 */
export const pointsConflict = (
  left: Spender,
  right: Spender,
): string | null => {
  const leftHas = hasPoints(left);
  const rightHas = hasPoints(right);
  if (!leftHas && !rightHas) return null;
  if (
    (left.lifecycleDisposition === "cancelled") !==
    (right.lifecycleDisposition === "cancelled")
  )
    return "Only one of these Purchases is cancelled, so its points cannot be folded with the other.";
  if (leftHas && rightHas)
    return "Both Purchases have points used. Clear the points on one before merging.";
  return null;
};

/** Program and number move together, and only onto a Purchase that has neither. */
export const carryPoints = (survivor: Points, dead: Points): Partial<Points> =>
  survivor.pointsUsed == null && dead.pointsUsed != null
    ? { pointsAccountId: dead.pointsAccountId, pointsUsed: dead.pointsUsed }
    : {};
