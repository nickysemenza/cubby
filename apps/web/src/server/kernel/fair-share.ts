/**
 * Pure weighted deficit round-robin (WDRR) scheduler shared across Cubby's
 * background work dispatchers (Ask claiming, ScopeDirty claiming, kernel loop
 * category turns, Drift checks, and HouseholdMachineryDO pass dispatch).
 *
 * Properties:
 * - Weighted fairness: buckets with weight `w` receive `w` times the share of
 *   weight-1 buckets over steady state.
 * - Starvation freedom: every active bucket with positive weight makes progress
 *   regardless of how large any sibling backlog grows.
 * - Work conservation: slots unused by buckets whose demand or capacity runs
 *   out redistribute immediately to remaining active buckets.
 * - Bounded bursts: deficits are capped so an idle bucket cannot accumulate
 *   unbounded credit and monopolize future batches.
 */

export interface FairShareBucket<T = string> {
  readonly id: string;
  readonly item: T;
  /** Relative share weight (>= 1). */
  readonly weight: number;
  /** Maximum slots this bucket can consume in the current turn (defaults to Infinity). */
  readonly maxSlots?: number;
}

export interface FairShareState {
  readonly deficits: Map<string, number>;
  cursor: number;
}

export interface FairShareAllocation<T = string> {
  readonly id: string;
  readonly item: T;
  readonly slots: number;
}

export function createFairShareState(initialCursor = 0): FairShareState {
  return {
    deficits: new Map(),
    cursor: Math.max(0, Math.floor(initialCursor)),
  };
}

/**
 * Clamp and normalize a weight to a finite positive integer >= 1.
 */
function normalizeWeight(weight: number): number {
  if (!Number.isFinite(weight) || weight < 1) return 1;
  return Math.max(1, Math.floor(weight));
}

function normalizeMaxSlots(maxSlots: number | undefined): number {
  if (maxSlots === undefined) return Number.POSITIVE_INFINITY;
  if (!Number.isFinite(maxSlots) || maxSlots <= 0) return 0;
  return Math.floor(maxSlots);
}

/**
 * Remove deficit entries for buckets that are no longer active so idle buckets
 * do not retain stale credit indefinitely.
 */
function pruneInactiveDeficits(
  state: FairShareState,
  activeIds: ReadonlySet<string>,
): void {
  for (const id of state.deficits.keys()) {
    if (!activeIds.has(id)) state.deficits.delete(id);
  }
}

/**
 * Distribute up to `capacity` discrete slots across `buckets` using weighted
 * deficit round-robin. Mutates `state` so unserved buckets keep their accrued
 * deficit for the next turn.
 *
 * Returns allocations in priority-served order (omitting zero-slot buckets).
 */
export function allocateFairSlots<T>(
  buckets: readonly FairShareBucket<T>[],
  capacity: number,
  state: FairShareState,
): FairShareAllocation<T>[] {
  const limit = Math.max(0, Math.floor(capacity));
  if (limit === 0 || buckets.length === 0) return [];

  const active = buckets
    .map((bucket) => ({
      id: bucket.id,
      item: bucket.item,
      weight: normalizeWeight(bucket.weight),
      remaining: normalizeMaxSlots(bucket.maxSlots),
      allocated: 0,
    }))
    .filter((entry) => entry.remaining > 0);

  if (active.length === 0) return [];

  const activeIds = new Set(active.map((entry) => entry.id));
  pruneInactiveDeficits(state, activeIds);

  // Rotate starting view so ties break fairly across turns rather than
  // consistently favoring index 0.
  const start = state.cursor % active.length;
  const ordered = [...active.slice(start), ...active.slice(0, start)];

  // Clamp surviving deficits to [-initialTotalWeight, initialTotalWeight] so
  // membership changes cannot leave unbounded credit or debt from prior turns.
  const initialTotalWeight = ordered.reduce(
    (sum, entry) => sum + entry.weight,
    0,
  );
  for (const entry of ordered) {
    const prev = state.deficits.get(entry.id) ?? 0;
    if (prev > initialTotalWeight) {
      state.deficits.set(entry.id, initialTotalWeight);
    } else if (prev < -initialTotalWeight) {
      state.deficits.set(entry.id, -initialTotalWeight);
    }
  }

  let left = limit;
  let lastServedIndex = -1;

  // Smooth weighted round-robin (SWRR): on each slot, credit every remaining
  // active bucket by its weight, pick the highest deficit (breaking ties in
  // rotation order), and debit the winner by the active total weight. This
  // maintains exact weighted proportions and zero starvation at any capacity
  // (including capacity 1 and 2).
  while (left > 0) {
    let totalWeight = 0;
    for (const entry of ordered) {
      if (entry.remaining > 0) totalWeight += entry.weight;
    }
    if (totalWeight === 0) break;

    for (const entry of ordered) {
      if (entry.remaining <= 0) continue;
      const prev = state.deficits.get(entry.id) ?? 0;
      state.deficits.set(entry.id, prev + entry.weight);
    }

    let bestIndex = -1;
    let bestDeficit = -Infinity;

    for (let offset = 0; offset < ordered.length; offset++) {
      const idx = (lastServedIndex + 1 + offset) % ordered.length;
      const entry = ordered[idx]!;
      if (entry.remaining <= 0) continue;
      const deficit = state.deficits.get(entry.id) ?? 0;
      if (deficit > bestDeficit) {
        bestDeficit = deficit;
        bestIndex = idx;
      }
    }

    if (bestIndex === -1) break;

    const chosen = ordered[bestIndex]!;
    chosen.allocated += 1;
    chosen.remaining -= 1;
    if (chosen.remaining === 0) {
      state.deficits.delete(chosen.id);
    } else {
      state.deficits.set(chosen.id, bestDeficit - totalWeight);
    }
    left -= 1;
    lastServedIndex = bestIndex;
  }

  // Advance cursor past the last served bucket in the original active order.
  if (lastServedIndex >= 0) {
    const lastId = ordered[lastServedIndex]!.id;
    const originalIdx = active.findIndex((entry) => entry.id === lastId);
    state.cursor = originalIdx >= 0 ? (originalIdx + 1) % active.length : 0;
  }

  return ordered
    .filter((entry) => entry.allocated > 0)
    .map((entry) => ({
      id: entry.id,
      item: entry.item,
      slots: entry.allocated,
    }));
}

/**
 * Pick a single winner's priority order over `buckets` for a turn-based
 * claimer (such as `claimScopeBatch`, where one kind is claimed per batch and
 * SQL falls through to the next kind in order when earlier kinds are empty).
 *
 * Returns `buckets` ordered with the highest-deficit bucket first. Call
 * `recordFairTurn(state, servedId, buckets)` once the actual served bucket is
 * known so skipped empty buckets are not penalized.
 */
export function orderFairTurn<T>(
  buckets: readonly FairShareBucket<T>[],
  state: FairShareState,
): FairShareBucket<T>[] {
  if (buckets.length <= 1) return [...buckets];

  const start = state.cursor % buckets.length;
  const rotated = [...buckets.slice(start), ...buckets.slice(0, start)];

  return rotated
    .map((bucket, idx) => ({
      bucket,
      idx,
      score:
        (state.deficits.get(bucket.id) ?? 0) + normalizeWeight(bucket.weight),
    }))
    .sort((a, b) => b.score - a.score || a.idx - b.idx)
    .map((entry) => entry.bucket);
}

/**
 * Record which bucket actually ran work in a turn-based scheduler.
 *
 * Credits all buckets in `buckets` by their weight (capped), debits the served
 * bucket by the total weight unit of one turn, and advances the rotation
 * cursor past `servedId`.
 */
export function recordFairTurn<T>(
  buckets: readonly FairShareBucket<T>[],
  servedId: string,
  state: FairShareState,
): void {
  if (buckets.length === 0) return;

  const activeIds = new Set(buckets.map((bucket) => bucket.id));
  pruneInactiveDeficits(state, activeIds);

  const servedIndex = buckets.findIndex((bucket) => bucket.id === servedId);
  if (servedIndex === -1) return;

  const totalWeight = buckets.reduce(
    (sum, bucket) => sum + normalizeWeight(bucket.weight),
    0,
  );

  for (const bucket of buckets) {
    const w = normalizeWeight(bucket.weight);
    const prev = state.deficits.get(bucket.id) ?? 0;
    const cap = Math.max(totalWeight, w * 2);
    const next = Math.min(cap, prev + w);
    state.deficits.set(bucket.id, next);
  }

  const servedDeficit = state.deficits.get(servedId) ?? 0;
  state.deficits.set(servedId, servedDeficit - totalWeight);
  state.cursor = (servedIndex + 1) % buckets.length;
}
