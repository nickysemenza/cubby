import { BASELINE_GUESS_PROBABILITY } from "@cubby/schemas/ai-evaluation";
import { z } from "zod";

/** Base weight of one itemized purchase (principal lines with a Product). */
export const HISTORY_ITEMIZED_ORDER_WEIGHT = 1;

/** Base weight of a non-product principal line with an explicit category override. */
export const HISTORY_SET_LINE_WEIGHT = 3;

const AMOUNT_LOG_SIGMA = 0.5;
const TIME_DECAY_DAYS = 365;
const KERNEL_FLOOR = 1e-6;
const PRIOR_PSEUDOCOUNT = 0.25;
const PROBABILITY_ROUNDING_STEPS = 20; // nearest 5% (1 / 0.05)

const MS_PER_DAY = 86_400_000;

export type HistoryEvidencePoint = {
  purchaseId: string;
  categoryId: string;
  /** Signed or unsigned minor units (cents); zero-amount points are skipped. */
  amountMinor: number;
  /** Purchase date (YYYY-MM-DD), or null when unknown. */
  date: string | null;
  weight: number;
};

export type HistorySuggestionTarget = {
  expenseId: string;
  purchaseId: string | null;
  /** Signed or unsigned minor units (cents); absolute value, min 1 cent. */
  amountMinor: number | null;
  /** Purchase date (YYYY-MM-DD), or null when unknown. */
  date: string | null;
  /** Canonical or pre-merge SpendingCategory ids vetoed for this Expense. */
  vetoedCategoryIds: ReadonlySet<string>;
};

export type HistorySuggestionScore =
  | {
      outcome: "guess";
      categoryId: string;
      confidence: number;
      runnerUp: { categoryId: string; confidence: number } | null;
      /** Distinct past orders behind the score. */
      evidenceCount: number;
    }
  | {
      outcome: "none";
      evidenceCount: number;
    };

export type HistoryAnswerOutput = {
  proposal: {
    value: string;
    label: null;
    confidence: number;
    runnerUp: {
      value: string;
      label: null;
      confidence: number;
    } | null;
  } | null;
  outcome: "guess" | "none";
  evidenceCount: number;
};

function parseIsoDateUtcMs(date: string | null): number | null {
  if (!date) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})/u.exec(date);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  return Date.UTC(year, month - 1, day);
}

/** Absolute calendar days between two YYYY-MM-DD dates; 0 if either is absent. */
export function daysBetweenIsoDates(
  left: string | null,
  right: string | null,
): number {
  const leftMs = parseIsoDateUtcMs(left);
  const rightMs = parseIsoDateUtcMs(right);
  if (leftMs === null || rightMs === null) return 0;
  return Math.abs(leftMs - rightMs) / MS_PER_DAY;
}

/** Kernel weight k for one evidence point against a target amount and date. */
export function historyPointKernelWeight(
  pointAmountMinor: number,
  targetAmountMinor: number,
  daysApart: number,
  baseWeight: number,
): number {
  const targetAbs = Math.max(Math.abs(targetAmountMinor), 1);
  const pointAbs = Math.abs(pointAmountMinor);
  const amountRatio = Math.log(pointAbs / targetAbs) / AMOUNT_LOG_SIGMA;
  return (
    baseWeight *
    (Math.exp(-(amountRatio * amountRatio) / 2) *
      Math.exp(-Math.abs(daysApart) / TIME_DECAY_DAYS) +
      KERNEL_FLOOR)
  );
}

const clampUnitProbability = (value: number): number =>
  Math.min(1, Math.max(0, value));

const compareCategoryIds = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

/**
 * Score one undecided Expense against all same-seller history points.
 *
 * - Excludes points from the target's own purchase and zero-amount points.
 * - Follows category merges before aggregating per-category weights.
 * - Retains vetoed, dead, and group-only categories in T and n, then removes
 *   them from eligible candidates so they can never be proposed or inflate a
 *   survivor's probability.
 */
export function scoreHistorySuggestion(
  target: HistorySuggestionTarget,
  points: readonly HistoryEvidencePoint[],
  assignableCategoryIds: ReadonlySet<string>,
  categoryMergeMap?: ReadonlyMap<string, string>,
): HistorySuggestionScore {
  const canonicalize = (categoryId: string) =>
    categoryMergeMap?.get(categoryId) ?? categoryId;

  const targetAmount = Math.max(Math.abs(target.amountMinor ?? 0), 1);
  const scores = new Map<string, number>();
  let totalWeight = 0;
  let pointCount = 0;
  const orders = new Set<string>();

  for (const point of points) {
    if (point.purchaseId === target.purchaseId) continue;
    const pointAmount = Math.abs(point.amountMinor);
    if (!Number.isFinite(pointAmount) || pointAmount <= 0) continue;
    if (!Number.isFinite(point.weight) || point.weight <= 0) continue;

    const days = daysBetweenIsoDates(point.date, target.date);
    const k = historyPointKernelWeight(
      pointAmount,
      targetAmount,
      days,
      point.weight,
    );
    const canonicalCategory = canonicalize(point.categoryId);
    scores.set(canonicalCategory, (scores.get(canonicalCategory) ?? 0) + k);
    totalWeight += k;
    pointCount += 1;
    orders.add(point.purchaseId);
  }

  if (pointCount === 0 || totalWeight <= 0) {
    return { outcome: "none", evidenceCount: 0 };
  }

  const vetoedCanonical = new Set<string>();
  for (const id of target.vetoedCategoryIds) {
    vetoedCanonical.add(canonicalize(id));
  }

  const candidates: { categoryId: string; score: number }[] = [];
  for (const [categoryId, score] of scores) {
    if (vetoedCanonical.has(categoryId)) continue;
    if (!assignableCategoryIds.has(categoryId)) continue;
    candidates.push({ categoryId, score });
  }

  if (candidates.length === 0) {
    return { outcome: "none", evidenceCount: orders.size };
  }

  candidates.sort(
    (left, right) =>
      right.score - left.score ||
      compareCategoryIds(left.categoryId, right.categoryId),
  );

  const scale = pointCount / (pointCount + PRIOR_PSEUDOCOUNT);
  const [winner, second] = candidates;
  if (!winner) return { outcome: "none", evidenceCount: orders.size };

  return {
    outcome: "guess",
    categoryId: winner.categoryId,
    confidence: clampUnitProbability((winner.score / totalWeight) * scale),
    runnerUp: second
      ? {
          categoryId: second.categoryId,
          confidence: clampUnitProbability(
            (second.score / totalWeight) * scale,
          ),
        }
      : null,
    evidenceCount: orders.size,
  };
}

/** Quantize a probability [0, 1] into 5% buckets (0..20). */
export function roundProbabilityToNearest5Percent(confidence: number): number {
  return Math.round(confidence * PROBABILITY_ROUNDING_STEPS);
}

const storedHistoryOutputSchema = z.object({
  outcome: z.string(),
  proposal: z
    .object({
      value: z.string(),
      confidence: z.number().min(0).max(1),
    })
    .nullable(),
});

/**
 * Only persist a new history Answer when the outcome materially changed:
 * - No previous guess and next is "none" => no change (write nothing).
 * - Previous guess retired to "none" => changed.
 * - Proposed category changed => changed.
 * - Probability rounded to the nearest 5% changed, or crossed the 10% baseline => changed.
 */
export function historySuggestionChanged(
  previousOutput: unknown,
  next: HistorySuggestionScore,
): boolean {
  const parsed = storedHistoryOutputSchema.safeParse(previousOutput);
  const previousGuess =
    parsed.success && parsed.data.outcome === "guess" && parsed.data.proposal
      ? parsed.data.proposal
      : null;

  if (!previousGuess) {
    return next.outcome === "guess";
  }

  if (next.outcome === "none") {
    return true;
  }

  if (previousGuess.value !== next.categoryId) {
    return true;
  }

  if (
    roundProbabilityToNearest5Percent(previousGuess.confidence) !==
    roundProbabilityToNearest5Percent(next.confidence)
  ) {
    return true;
  }

  if (
    previousGuess.confidence >= BASELINE_GUESS_PROBABILITY !==
    next.confidence >= BASELINE_GUESS_PROBABILITY
  ) {
    return true;
  }

  return false;
}

/** Build the persisted `Answer.output` payload matching `fieldAnswer`. */
export function buildHistoryAnswerOutput(
  score: HistorySuggestionScore,
): HistoryAnswerOutput {
  if (score.outcome === "none") {
    return {
      proposal: null,
      outcome: "none",
      evidenceCount: score.evidenceCount,
    };
  }
  return {
    proposal: {
      value: score.categoryId,
      label: null,
      confidence: score.confidence,
      runnerUp: score.runnerUp
        ? {
            value: score.runnerUp.categoryId,
            label: null,
            confidence: score.runnerUp.confidence,
          }
        : null,
    },
    outcome: "guess",
    evidenceCount: score.evidenceCount,
  };
}
