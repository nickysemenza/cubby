/** An outflow and an inflow that may form one transfer; at most one edge per pair. */
export type TransferEdge = {
  outflowId: string;
  inflowId: string;
  /** Whole days between the two legs, never negative. */
  dayGap: number;
};

/** The edges reachable from `legId` through shared legs. */
export function transferEdgesConnectedTo<Edge extends TransferEdge>(
  edges: readonly Edge[],
  legId: string,
): Edge[] {
  const reached = new Set([legId]);
  const connected = new Set<Edge>();
  let previousSize: number;
  do {
    previousSize = connected.size;
    for (const edge of edges) {
      if (!reached.has(edge.outflowId) && !reached.has(edge.inflowId)) continue;
      connected.add(edge);
      reached.add(edge.outflowId).add(edge.inflowId);
    }
  } while (connected.size > previousSize);
  return [...connected];
}

/**
 * The one canonical matching of a group of fungible legs: most pairs, then the
 * smallest total day gap, then the pair with the lowest outflow id and inflow
 * id wins the first difference.
 *
 * Each edge's cost carries its day gap in the high bits and its own tie-break
 * bit below, so a matching's cost is a plain sum and no two matchings tie.
 * Linking one canonical pair therefore leaves the canonical matching of the
 * remaining legs, and anchors reach the same pairs in any order.
 *
 * Grows the matching along the cheapest augmenting path until none is left,
 * which keeps it the cheapest matching of its size at every step.
 */
export function canonicalTransferMatching(
  edges: readonly TransferEdge[],
): TransferEdge[] {
  const tieBits = BigInt(edges.length);
  const priced = [...edges].sort(compareEdgeIds).map((edge, rank) => ({
    edge,
    cost:
      (BigInt(edge.dayGap) << tieBits) - (1n << (tieBits - 1n - BigInt(rank))),
  }));
  type Priced = (typeof priced)[number];
  const edgesByOutflow = new Map<string, Priced[]>();
  for (const entry of priced) {
    const siblings = edgesByOutflow.get(entry.edge.outflowId);
    if (siblings) siblings.push(entry);
    else edgesByOutflow.set(entry.edge.outflowId, [entry]);
  }
  const byOutflow = new Map<string, Priced>();
  const byInflow = new Map<string, Priced>();

  for (;;) {
    // Cheapest alternating path from any free outflow to each inflow, by its last edge.
    const paths = new Map<string, { cost: bigint; last: Priced }>();
    const pending = new Set(
      [...edgesByOutflow.keys()].filter((id) => !byOutflow.has(id)),
    );
    // A Set also visits ids added, or deleted and added again, while it is iterated.
    for (const outflowId of pending) {
      pending.delete(outflowId);
      const current = byOutflow.get(outflowId);
      // A matched outflow is only reached through its inflow, whose edge it gives up.
      const costSoFar = current
        ? paths.get(current.edge.inflowId)!.cost - current.cost
        : 0n;
      for (const last of edgesByOutflow.get(outflowId)!) {
        if (last === current) continue;
        const cost = costSoFar + last.cost;
        const known = paths.get(last.edge.inflowId);
        if (known && known.cost <= cost) continue;
        paths.set(last.edge.inflowId, { cost, last });
        const taken = byInflow.get(last.edge.inflowId);
        if (taken) pending.add(taken.edge.outflowId);
      }
    }

    let best: { cost: bigint; last: Priced } | undefined;
    for (const [inflowId, path] of paths) {
      if (byInflow.has(inflowId)) continue;
      if (!best || path.cost < best.cost) best = path;
    }
    if (!best) return [...byOutflow.values()].map(({ edge }) => edge);

    let next: Priced | undefined = best.last;
    while (next) {
      const displaced = byOutflow.get(next.edge.outflowId);
      byOutflow.set(next.edge.outflowId, next);
      byInflow.set(next.edge.inflowId, next);
      next = displaced && paths.get(displaced.edge.inflowId)?.last;
    }
  }
}

function compareEdgeIds(left: TransferEdge, right: TransferEdge): number {
  if (left.outflowId !== right.outflowId)
    return left.outflowId < right.outflowId ? -1 : 1;
  if (left.inflowId !== right.inflowId)
    return left.inflowId < right.inflowId ? -1 : 1;
  return 0;
}
