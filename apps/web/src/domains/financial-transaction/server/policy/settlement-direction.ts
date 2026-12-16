/**
 * Which way money moves for a Purchase, read from its incurred vendor lines.
 * A disposal (marketplace sale) books negative principal lines; an
 * acquisition books non-negative ones. A Purchase holding both, or no priced
 * lines yet, has no single direction.
 */
export type SettlementDirection = "buy" | "sale" | "mixed" | "unknown";

export function purchaseSettlementDirection(
  lines: readonly {
    costMinor: bigint | null;
    lineKind: string;
    future: boolean;
    economicRole: string;
  }[],
): SettlementDirection {
  const priced = lines.filter(
    (line) =>
      !line.future && line.economicRole === "vendor" && line.costMinor !== null,
  );
  if (!priced.length) return "unknown";
  const net = priced.reduce((sum, line) => sum + line.costMinor!, 0n);
  const principal = priced.filter((line) => line.lineKind === "principal");
  if (net < 0n && !principal.some((line) => line.costMinor! > 0n))
    return "sale";
  if (net > 0n && !principal.some((line) => line.costMinor! < 0n)) return "buy";
  return "mixed";
}

/**
 * Automatic settlement never binds a movement that runs against the
 * Purchase's own direction: a buying charge onto a sale, or a seller payout
 * onto an acquisition. A refund leg is the one negative movement an
 * acquisition legitimately receives, and a refund to a buyer or a selling fee
 * is how a positive movement reaches a sale.
 */
export function opposesSettlementDirection(
  direction: SettlementDirection,
  movement: { amountMinor: bigint; kind: string },
) {
  if (direction === "sale")
    return movement.amountMinor > 0n && movement.kind === "purchase";
  if (direction === "buy")
    return movement.amountMinor < 0n && movement.kind !== "refund";
  return false;
}
