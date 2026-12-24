import type { FinancialAccountId } from "@cubby/schemas/identifiers";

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

/** Two Purchases that spent different points cannot fold: a row holds one program. */
export const pointsConflict = (left: Points, right: Points): boolean =>
  left.pointsUsed !== null &&
  right.pointsUsed !== null &&
  (left.pointsUsed !== right.pointsUsed ||
    left.pointsAccountId !== right.pointsAccountId);

/** Program and number move together, and only onto a Purchase that has neither. */
export const carryPoints = (survivor: Points, dead: Points): Partial<Points> =>
  survivor.pointsUsed === null && dead.pointsUsed !== null
    ? { pointsAccountId: dead.pointsAccountId, pointsUsed: dead.pointsUsed }
    : {};
