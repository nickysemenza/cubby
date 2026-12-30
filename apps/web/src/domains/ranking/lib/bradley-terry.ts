/**
 * Regularized Bradley-Terry model, fit by minorization-maximization (MM).
 *
 * Ported from the personal-site concert ranker. With every outcome weight at 1
 * and every item at the default alpha of 2, this produces the same `theta`,
 * `se`, `wins` and `comparisons` as that implementation to floating-point
 * tolerance; the unit tests pin that with golden values.
 *
 * Why a global fit rather than incremental Elo: the inputs (seed priors plus the
 * full comparison log) are fixed, so the fit is order-independent, repeats and
 * contradictions resolve coherently, and per-item uncertainty is computable.
 *
 * THE PRIOR IS LOAD-BEARING. Each item gets `alpha` virtual comparisons against
 * a fixed pseudo-opponent at its own seed, split evenly into wins and losses.
 * Without it an undefeated item's strength diverges to +infinity. The prior
 * also fixes the scale and anchors each disconnected comparison component by
 * its own members' seeds.
 *
 * Two extensions over the legacy solver, both inert at their defaults:
 *
 * - `outcome.weight` scales an outcome's likelihood mass. Household consensus
 *   uses it so every member contributes the same total mass.
 * - `item.alpha` overrides the prior strength per item, so callers without a
 *   meaningful seed (an unrated Recipe) can use a looser prior.
 *
 * Pure: no I/O, no clock, no randomness.
 */

const DEFAULT_ALPHA = 2;
const DEFAULT_TOLERANCE = 1e-10;
const DEFAULT_MAX_ITERATIONS = 10_000;

export interface BradleyTerryItem {
  id: string;
  /**
   * Prior mean strength on the log scale. An item with no recorded comparisons
   * fits to exactly this value (see the fixed point noted on `fitBradleyTerry`).
   */
  seedTheta: number;
  /** Per-item prior strength in virtual comparisons. Defaults to `options.alpha`. Must be > 0. */
  alpha?: number;
}

export interface BradleyTerryOutcome {
  winnerId: string;
  loserId: string;
  /** A draw contributes half a win to each side; `winnerId`/`loserId` order is then irrelevant. */
  draw?: boolean;
  /** Likelihood mass of this outcome. Defaults to 1. Must be finite and > 0. */
  weight?: number;
}

interface BradleyTerryItemFit {
  /** Fitted strength on the log scale. */
  theta: number;
  /**
   * Standard error of `theta`, from the diagonal of the Fisher information.
   *
   * This holds every other item fixed, so it ignores the off-diagonal terms and
   * understates the true uncertainty. It is a cheap per-item signal, not a rank
   * confidence interval.
   */
  se: number;
  /** Weighted and fractional: a draw counts half its weight to each side. */
  wins: number;
  /** Number of recorded outcomes this item took part in, unweighted. */
  comparisons: number;
}

export interface BradleyTerryFit {
  converged: boolean;
  iterations: number;
  items: Map<string, BradleyTerryItemFit>;
}

export interface BradleyTerryOptions {
  /** Default strength of the seed prior, in virtual comparisons. Must be > 0. */
  alpha?: number;
  /** Stop when no strength moves by more than this fraction. */
  tolerance?: number;
  maxIterations?: number;
  /**
   * Called after every sweep. Computing the log-posterior is not free, so it
   * only happens when this is supplied. Used by tests to assert monotone ascent.
   */
  onIteration?: (snapshot: { iteration: number; logPosterior: number }) => void;
}

interface Model {
  ids: string[];
  /** Prior strengths, exp(seedTheta). */
  p: number[];
  /** Per-item prior strength in virtual comparisons. */
  alpha: number[];
  /** Weighted fractional wins per item. */
  wins: number[];
  /** Unweighted outcome count per item. */
  counts: number[];
  /** Distinct pairs sorted by (a, b); `n` is the summed outcome weight. */
  pairs: Pair[];
}

interface Pair {
  a: number;
  b: number;
  n: number;
}

/**
 * Bounds-checked read for the solver's dense arrays. Every index comes from
 * the model itself, so a miss is a programming error rather than bad input.
 */
function at(values: readonly number[], index: number): number {
  const value = values[index];
  if (value === undefined) {
    throw new Error(`ranking solver index out of range: ${index}`);
  }
  return value;
}

function assertAlpha(alpha: number, label: string): void {
  // Not a guard rail: the estimate does not exist without a positive prior,
  // because undefeated items would diverge.
  if (!(alpha > 0) || !Number.isFinite(alpha)) {
    throw new Error(`alpha must be finite and > 0 (got ${alpha} for ${label})`);
  }
}

/**
 * Build the internal representation.
 *
 * Items are sorted by id and pairs by index, so every float accumulation
 * happens in the same order no matter how the caller ordered its inputs. That
 * makes the fit bit-identical across runs and input orderings.
 */
function buildModel(
  items: readonly BradleyTerryItem[],
  outcomes: readonly BradleyTerryOutcome[],
  defaultAlpha: number,
): Model {
  const sorted = items.toSorted((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );
  const ids: string[] = [];
  const index = new Map<string, number>();
  const p: number[] = [];
  const alpha: number[] = [];
  for (const [i, item] of sorted.entries()) {
    const { id } = item;
    if (index.has(id)) {
      throw new Error(`duplicate item id: ${id}`);
    }
    index.set(id, i);
    ids.push(id);
    const itemAlpha = item.alpha ?? defaultAlpha;
    assertAlpha(itemAlpha, id);
    const strength = Math.exp(item.seedTheta);
    if (
      !(strength > 0) ||
      !Number.isFinite(strength * 2) ||
      !Number.isFinite(1 / strength)
    )
      throw new Error(`seedTheta must give a representable prior for ${id}`);
    p.push(strength);
    alpha.push(itemAlpha);
  }

  const wins = Array.from({ length: ids.length }, () => 0);
  const counts = Array.from({ length: ids.length }, () => 0);
  const pairWeights = new Map<number, number>();

  const resolve = (id: string, outcome: BradleyTerryOutcome): number => {
    const i = index.get(id);
    if (i === undefined) {
      // A silent drop would look exactly like "never compared", so fail loudly
      // and let the caller reconcile ids first.
      throw new Error(
        `outcome references unknown item id: ${id} (${outcome.winnerId} vs ${outcome.loserId})`,
      );
    }
    return i;
  };

  // Accumulate each pair and each item's wins in ascending weight order.
  for (const outcome of outcomes.toSorted(
    (a, b) => (a.weight ?? 1) - (b.weight ?? 1),
  )) {
    const a = resolve(outcome.winnerId, outcome);
    const b = resolve(outcome.loserId, outcome);
    if (a === b) {
      throw new Error(
        `outcome compares an item with itself: ${outcome.winnerId}`,
      );
    }
    const weight = outcome.weight ?? 1;
    if (!(weight > 0) || !Number.isFinite(weight)) {
      throw new Error(
        `outcome weight must be finite and > 0 (got ${weight} for ${outcome.winnerId} vs ${outcome.loserId})`,
      );
    }

    if (outcome.draw) {
      wins[a] = at(wins, a) + 0.5 * weight;
      wins[b] = at(wins, b) + 0.5 * weight;
    } else {
      wins[a] = at(wins, a) + weight;
    }
    counts[a] = at(counts, a) + 1;
    counts[b] = at(counts, b) + 1;

    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    const key = lo * ids.length + hi;
    pairWeights.set(key, (pairWeights.get(key) ?? 0) + weight);
  }

  const pairs = [...pairWeights.entries()]
    .toSorted(([x], [y]) => x - y)
    .map(([key, n]) => ({
      a: Math.floor(key / ids.length),
      b: key % ids.length,
      n,
    }));

  return { ids, p, alpha, wins, counts, pairs };
}

/**
 * Log of the (unnormalized) posterior being maximized:
 *
 *   sum_i W_i·ln(pi_i)
 *   − sum_{i<j} n_ij·ln(pi_i + pi_j)
 *   + sum_i [ (alpha_i/2)·ln(pi_i) − alpha_i·ln(pi_i + p_i) ]
 *
 * MM's ascent guarantee is exact in real arithmetic only; near convergence
 * individual steps can dip by ~1e-12 in floating point.
 */
function logPosterior(model: Model, pi: readonly number[]): number {
  let total = 0;
  for (let i = 0; i < pi.length; i++) {
    const alpha = at(model.alpha, i);
    total += (at(model.wins, i) + alpha / 2) * Math.log(at(pi, i));
    total -= alpha * Math.log(at(pi, i) + at(model.p, i));
  }
  for (const pair of model.pairs) {
    total -= pair.n * Math.log(at(pi, pair.a) + at(pi, pair.b));
  }
  return total;
}

/**
 * Fit strengths and their standard errors.
 *
 * The MM update, with `g` the previous iterate:
 *
 *   pi_i <- (W_i + alpha_i/2) / ( sum_j n_ij/(g_i + g_j) + alpha_i/(g_i + p_i) )
 *
 * - DO NOT normalize. The per-item prior anchors the scale, so the posterior
 *   is not scale-invariant and `pi /= sum(pi)` would destroy the seed fixed
 *   point.
 * - Jacobi, not Gauss-Seidel: every new value comes from the old vector.
 *   Updating in place breaks the ascent guarantee and makes the result depend
 *   on item order.
 * - With no comparisons the update collapses to `pi <- (pi + p)/2` for any
 *   alpha, a contraction toward `p`, so an uncompared item converges to its
 *   seed. The returned `theta` is `log(exp(seedTheta))`, which can differ from
 *   the input by an ULP.
 */
export function fitBradleyTerry(
  items: readonly BradleyTerryItem[],
  outcomes: readonly BradleyTerryOutcome[],
  options: BradleyTerryOptions = {},
): BradleyTerryFit {
  const {
    alpha = DEFAULT_ALPHA,
    tolerance = DEFAULT_TOLERANCE,
    maxIterations = DEFAULT_MAX_ITERATIONS,
    onIteration,
  } = options;
  assertAlpha(alpha, "options.alpha");

  const model = buildModel(items, outcomes, alpha);
  const n = model.ids.length;

  // Start at the prior. Any start converges; this one makes uncompared items
  // exact on the first sweep.
  let pi = model.p.slice();
  let next = Array.from({ length: n }, () => 0);
  const den = Array.from({ length: n }, () => 0);

  let iterations = 0;
  let converged = n === 0;

  while (iterations < maxIterations && !converged) {
    for (let i = 0; i < n; i++) {
      den[i] = at(model.alpha, i) / (at(pi, i) + at(model.p, i));
    }
    for (const { a, b, n: weight } of model.pairs) {
      const share = weight / (at(pi, a) + at(pi, b));
      den[a] = at(den, a) + share;
      den[b] = at(den, b) + share;
    }

    let maxRatioShift = 0;
    for (let i = 0; i < n; i++) {
      const value = (at(model.wins, i) + at(model.alpha, i) / 2) / at(den, i);
      if (!(value > 0) || !Number.isFinite(value))
        throw new Error(
          `ranking fit has an unrepresentable strength for ${model.ids[i]}`,
        );
      next[i] = value;
      // Ratio test rather than |log|: equivalent to first order near the
      // optimum, and it keeps the hot loop to + * /, which is bit-stable
      // across platforms in a way Math.log is not.
      const shift = Math.abs(value / at(pi, i) - 1);
      if (shift > maxRatioShift) maxRatioShift = shift;
    }

    const swap = pi;
    pi = next;
    next = swap;
    iterations++;

    if (onIteration) {
      onIteration({
        iteration: iterations,
        logPosterior: logPosterior(model, pi),
      });
    }
    if (maxRatioShift <= tolerance) converged = true;
  }

  return { converged, iterations, items: buildItemFits(model, pi) };
}

/**
 * Standard errors from the diagonal of the observed Fisher information:
 *
 *   I_ii = sum_j n_ij·p_ij·(1 − p_ij) + alpha_i·q_i·(1 − q_i)
 *
 * where p_ij = pi_i/(pi_i + pi_j) and q_i = pi_i/(pi_i + p_i). The prior term
 * is `alpha·q(1−q)`, not `alpha/4`; they coincide only when an item sits on its
 * seed, and the constant would overstate prior information for exactly the
 * items comparisons pulled furthest away.
 */
function buildItemFits(
  model: Model,
  pi: readonly number[],
): Map<string, BradleyTerryItemFit> {
  const info = Array.from({ length: pi.length }, () => 0);
  for (let i = 0; i < pi.length; i++) {
    const q = at(pi, i) / (at(pi, i) + at(model.p, i));
    info[i] = at(model.alpha, i) * q * (1 - q);
  }
  for (const { a, b, n } of model.pairs) {
    const pab = at(pi, a) / (at(pi, a) + at(pi, b));
    const share = n * pab * (1 - pab);
    info[a] = at(info, a) + share;
    info[b] = at(info, b) + share;
  }

  const items = new Map<string, BradleyTerryItemFit>();
  for (const [i, id] of model.ids.entries()) {
    items.set(id, {
      theta: Math.log(at(pi, i)),
      se: 1 / Math.sqrt(at(info, i)),
      wins: at(model.wins, i),
      comparisons: at(model.counts, i),
    });
  }
  return items;
}

/** Log-posterior at an explicit set of strengths. Exposed for tests and diagnostics. */
export function logPosteriorAt(
  items: readonly BradleyTerryItem[],
  outcomes: readonly BradleyTerryOutcome[],
  thetaById: ReadonlyMap<string, number>,
  alpha = DEFAULT_ALPHA,
): number {
  assertAlpha(alpha, "alpha");
  const model = buildModel(items, outcomes, alpha);
  const pi = model.ids.map((id) => {
    const theta = thetaById.get(id);
    if (theta === undefined) throw new Error(`missing theta for ${id}`);
    return Math.exp(theta);
  });
  return logPosterior(model, pi);
}

/**
 * One recorded judgement between two items. `winner` is null for a draw.
 * Skips are absence of information and must never be passed here.
 */
export interface RankingComparison {
  a: string;
  b: string;
  winner: string | null;
  /** Epoch milliseconds. Needed by session-aware insights; ignored by the fit. */
  timestamp?: number;
}

/** The fit outcome a comparison contributes. */
export function outcomeFromComparison(
  comparison: RankingComparison,
): BradleyTerryOutcome {
  if (comparison.winner === null) {
    return { winnerId: comparison.a, loserId: comparison.b, draw: true };
  }
  if (
    comparison.winner !== comparison.a &&
    comparison.winner !== comparison.b
  ) {
    throw new Error(
      `comparison winner ${comparison.winner} is neither ${comparison.a} nor ${comparison.b}`,
    );
  }
  return {
    winnerId: comparison.winner,
    loserId: comparison.winner === comparison.a ? comparison.b : comparison.a,
  };
}

/**
 * Convert comparisons to outcomes, dropping any that reference an id outside
 * `knownIds`. Dropped ids come back as `orphans`, sorted, so callers can
 * surface renamed or deleted items instead of silently losing their history.
 */
export function outcomesFromComparisons(
  comparisons: readonly RankingComparison[],
  knownIds: ReadonlySet<string>,
): { outcomes: BradleyTerryOutcome[]; orphans: string[] } {
  const orphans = new Set<string>();
  const outcomes: BradleyTerryOutcome[] = [];
  for (const comparison of comparisons) {
    let orphaned = false;
    for (const id of [comparison.a, comparison.b]) {
      if (!knownIds.has(id)) {
        orphans.add(id);
        orphaned = true;
      }
    }
    if (!orphaned) outcomes.push(outcomeFromComparison(comparison));
  }
  return { outcomes, orphans: [...orphans].toSorted() };
}
