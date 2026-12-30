import type {
  PlotBucket,
  PlotGranularity,
  PlotSeriesOut,
} from "@cubby/schemas/plot";

export type RelationshipTransform = "levels" | "change";

export interface RelationshipPair {
  xBucketIndex: number;
  yBucketIndex: number;
  xBucket: PlotBucket;
  yBucket: PlotBucket;
  /** Plotted X value (observed level or bucket-to-bucket change). */
  x: number;
  /** Plotted Y value (observed level or bucket-to-bucket change). */
  y: number;
  /** Observed raw level at `xBucketIndex`. */
  rawX: number;
  /** Observed raw level at `yBucketIndex`. */
  rawY: number;
  isOutlier: boolean;
}

interface RelationshipExclusionSummary {
  totalAlignedCandidates: number;
  includedPairs: number;
  missingX: number;
  missingY: number;
  missingBoth: number;
  excludedPartial: number;
  excludedOutOfRangeLag: number;
  /** `includedPairs / totalAlignedCandidates` in `[0, 1]`, or `0` when no candidates exist. */
  coverageRatio: number;
}

type RelationshipCautionCode =
  | "member_mismatch"
  | "insufficient_pairs"
  | "constant_input"
  | "tiny_sample"
  | "outliers"
  | "time_dependence"
  | "low_coverage";

interface RelationshipCaution {
  code: RelationshipCautionCode;
  label: string;
  detail: string;
}

export interface OrdinaryLeastSquaresResult {
  slope: number;
  intercept: number;
  rSquared: number;
  xMin: number;
  xMax: number;
  predict: (x: number) => number;
}

interface MarginalSummary {
  n: number;
  min: number;
  p25: number;
  median: number;
  mean: number;
  p75: number;
  max: number;
  sd: number;
}

export interface RelationshipAnalysis {
  pairs: RelationshipPair[];
  exclusions: RelationshipExclusionSummary;
  pearsonR: number | null;
  spearmanRho: number | null;
  ols: OrdinaryLeastSquaresResult | null;
  xSummary: MarginalSummary | null;
  ySummary: MarginalSummary | null;
  cautions: RelationshipCaution[];
  lagDescription: string;
}

export interface AnalyzeRelationshipInput {
  buckets: readonly PlotBucket[];
  granularity: PlotGranularity;
  xSeries: Pick<PlotSeriesOut, "label" | "values" | "meta">;
  ySeries: Pick<PlotSeriesOut, "label" | "values" | "meta">;
  /** Optional query date bounds to detect historical partial boundary buckets (`bucket.start < dateFrom` or `bucket.end > dateTo`). */
  dateFrom?: string;
  dateTo?: string;
  /**
   * Optional resolved member identity for member-scoped series (`LedgerPartyShortcode`
   * when explicit, `null` when member-scoped using the unspecified default member,
   * or `undefined` when household-scoped / not applicable).
   * When both series are member-scoped and their identities differ, pairing is blocked.
   */
  xMember?: string | null;
  yMember?: string | null;
  /** Integer bucket offset: `yBucketIndex = xBucketIndex + lag`. */
  lag?: number;
  transform?: RelationshipTransform;
  /** Exclude aligned pairs where either input is partial (in-progress, clipped boundary, or series quality `"partial"`). Defaults to true. */
  excludePartial?: boolean;
}

/**
 * True when a bucket is incomplete: either marked `isPartial` (in-progress
 * period) or clipped by the query's historical `dateFrom`/`dateTo` bounds.
 */
function isPlotBucketPartial(
  bucket: PlotBucket,
  window?: { dateFrom?: string; dateTo?: string },
): boolean {
  if (bucket.isPartial) return true;
  if (window?.dateFrom && bucket.start < window.dateFrom) return true;
  if (window?.dateTo && bucket.end > window.dateTo) return true;
  return false;
}

/**
 * True when a series observation at `bucketIndex` is partial: either the bucket
 * itself is incomplete/clipped or `series.meta?.quality?.[bucketIndex] === "partial"`.
 */
export function isSeriesObservationPartial(
  series: Pick<PlotSeriesOut, "meta">,
  bucket: PlotBucket,
  bucketIndex: number,
  window?: { dateFrom?: string; dateTo?: string },
): boolean {
  if (isPlotBucketPartial(bucket, window)) return true;
  return series.meta?.quality?.[bucketIndex] === "partial";
}

function isFiniteNumber(v: number | null | undefined): v is number {
  return v !== null && v !== undefined && Number.isFinite(v);
}

/** Quantile with linear interpolation (R-7 / standard spreadsheet convention). */
export function quantileSorted(sorted: readonly number[], p: number): number {
  const n = sorted.length;
  if (n === 0) return Number.NaN;
  if (n === 1) return sorted[0]!;
  const clamped = Math.max(0, Math.min(1, p));
  const idx = clamped * (n - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const weight = idx - lo;
  return sorted[lo]! * (1 - weight) + sorted[hi]! * weight;
}

function computeMarginalSummary(
  values: readonly number[],
): MarginalSummary | null {
  const finite = values.filter((v) => Number.isFinite(v));
  const n = finite.length;
  if (n === 0) return null;
  const sorted = [...finite].sort((a, b) => a - b);
  const mean = finite.reduce((sum, v) => sum + v, 0) / n;
  const variance =
    n > 1 ? finite.reduce((sum, v) => sum + (v - mean) ** 2, 0) / (n - 1) : 0;
  return {
    n,
    min: sorted[0]!,
    p25: quantileSorted(sorted, 0.25),
    median: quantileSorted(sorted, 0.5),
    mean,
    p75: quantileSorted(sorted, 0.75),
    max: sorted[n - 1]!,
    sd: Math.sqrt(variance),
  };
}

/**
 * Compute average midranks (1-based) so tied values share the exact mean of
 * their rank positions.
 */
export function computeMidranks(values: readonly number[]): number[] {
  const n = values.length;
  const indexed = values.map((value, index) => ({ value, index }));
  indexed.sort((a, b) => a.value - b.value);
  const ranks = Array<number>(n).fill(0);
  let i = 0;
  while (i < n) {
    let j = i;
    while (j + 1 < n && indexed[j + 1]!.value === indexed[i]!.value) {
      j += 1;
    }
    const avgRank = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) {
      ranks[indexed[k]!.index] = avgRank;
    }
    i = j + 1;
  }
  return ranks;
}

/** Pearson correlation on aligned numeric vectors. Returns null if `n < 3` or either vector is constant. */
export function computePearsonR(
  xs: readonly number[],
  ys: readonly number[],
): number | null {
  const n = Math.min(xs.length, ys.length);
  if (n < 3) return null;
  let sumX = 0;
  let sumY = 0;
  for (let i = 0; i < n; i++) {
    sumX += xs[i]!;
    sumY += ys[i]!;
  }
  const meanX = sumX / n;
  const meanY = sumY / n;
  let num = 0;
  let denX = 0;
  let denY = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i]! - meanX;
    const dy = ys[i]! - meanY;
    num += dx * dy;
    denX += dx * dx;
    denY += dy * dy;
  }
  if (denX === 0 || denY === 0) return null;
  const r = num / Math.sqrt(denX * denY);
  if (!Number.isFinite(r)) return null;
  return Math.max(-1, Math.min(1, r));
}

/** Spearman rank correlation with exact midrank tie handling. */
export function computeSpearmanRho(
  xs: readonly number[],
  ys: readonly number[],
): number | null {
  const n = Math.min(xs.length, ys.length);
  if (n < 3) return null;
  const rx = computeMidranks(xs.slice(0, n));
  const ry = computeMidranks(ys.slice(0, n));
  return computePearsonR(rx, ry);
}

/**
 * Ordinary least-squares fit with intercept (`y = intercept + slope * x`).
 * Returns null when fewer than 3 pairs exist or either input is constant
 * (slope or R² undefined).
 */
export function computeOrdinaryLeastSquares(
  xs: readonly number[],
  ys: readonly number[],
): OrdinaryLeastSquaresResult | null {
  const n = Math.min(xs.length, ys.length);
  if (n < 3) return null;
  let sumX = 0;
  let sumY = 0;
  let xMin = Infinity;
  let xMax = -Infinity;
  for (let i = 0; i < n; i++) {
    const x = xs[i]!;
    const y = ys[i]!;
    sumX += x;
    sumY += y;
    if (x < xMin) xMin = x;
    if (x > xMax) xMax = x;
  }
  const meanX = sumX / n;
  const meanY = sumY / n;
  let sxx = 0;
  let syy = 0;
  let sxy = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i]! - meanX;
    const dy = ys[i]! - meanY;
    sxx += dx * dx;
    syy += dy * dy;
    sxy += dx * dy;
  }
  if (sxx === 0 || syy === 0) return null;
  const slope = sxy / sxx;
  const intercept = meanY - slope * meanX;
  let ssRes = 0;
  for (let i = 0; i < n; i++) {
    const residual = ys[i]! - (intercept + slope * xs[i]!);
    ssRes += residual * residual;
  }
  const rSquared = Math.max(0, Math.min(1, 1 - ssRes / syy));
  return {
    slope,
    intercept,
    rSquared,
    xMin,
    xMax,
    predict: (x: number) => intercept + slope * x,
  };
}

/** Compute bucket-to-bucket first differences (`v[i] - v[i - 1]`). */
export function computeSeriesChanges(
  values: readonly (number | null)[],
): Array<number | null> {
  return values.map((v, i) => {
    if (i === 0) return null;
    const prev = values[i - 1];
    if (!isFiniteNumber(v) || !isFiniteNumber(prev)) return null;
    return v - prev;
  });
}

function lagUnitNoun(granularity: PlotGranularity, count: number): string {
  const abs = Math.abs(count);
  if (granularity === "day") return abs === 1 ? "day" : "days";
  if (granularity === "week") return abs === 1 ? "week" : "weeks";
  return abs === 1 ? "month" : "months";
}

export function describeRelationshipLag(
  lag: number,
  granularity: PlotGranularity,
  xLabel: string,
  yLabel: string,
): string {
  const rounded = Math.trunc(lag);
  const singular = lagUnitNoun(granularity, 1);
  if (rounded === 0) {
    return `Same ${singular} (no lag)`;
  }
  const noun = lagUnitNoun(granularity, rounded);
  if (rounded > 0) {
    return `${xLabel} leads ${yLabel} by ${rounded} ${noun} (${xLabel} at t vs ${yLabel} at t + ${rounded})`;
  }
  const abs = Math.abs(rounded);
  return `${yLabel} leads ${xLabel} by ${abs} ${noun} (${xLabel} at t vs ${yLabel} at t − ${abs})`;
}

/** Lag-1 autocorrelation for consecutive observed values; returns null if < 6 consecutive pairs. */
function lagOneAutocorrelation(
  pairs: readonly RelationshipPair[],
  axis: "x" | "y",
): number | null {
  const before: number[] = [];
  const after: number[] = [];
  for (let i = 1; i < pairs.length; i++) {
    const previous = pairs[i - 1]!;
    const current = pairs[i]!;
    if (current.xBucketIndex !== previous.xBucketIndex + 1) continue;
    before.push(previous[axis]);
    after.push(current[axis]);
  }
  return before.length < 6 ? null : computePearsonR(before, after);
}

/**
 * Flag outliers using Tukey 1.5×IQR fences on X or Y plus standardized OLS
 * residual check (`|residual| > 2.5 * sd`) when `n >= 4`.
 */
function detectOutlierFlags(
  xs: readonly number[],
  ys: readonly number[],
  xSummary: MarginalSummary | null,
  ySummary: MarginalSummary | null,
  ols: OrdinaryLeastSquaresResult | null,
): boolean[] {
  const n = xs.length;
  const flags = Array<boolean>(n).fill(false);
  if (n < 4 || !xSummary || !ySummary) return flags;

  const xIqr = xSummary.p75 - xSummary.p25;
  const yIqr = ySummary.p75 - ySummary.p25;
  const xLow = xIqr > 0 ? xSummary.p25 - 1.5 * xIqr : -Infinity;
  const xHigh = xIqr > 0 ? xSummary.p75 + 1.5 * xIqr : Infinity;
  const yLow = yIqr > 0 ? ySummary.p25 - 1.5 * yIqr : -Infinity;
  const yHigh = yIqr > 0 ? ySummary.p75 + 1.5 * yIqr : Infinity;

  let residualSd = 0;
  let residuals: number[] = [];
  if (ols && n >= 5) {
    residuals = xs.map((x, i) => ys[i]! - ols.predict(x));
    const sumSq = residuals.reduce((s, r) => s + r * r, 0);
    residualSd = Math.sqrt(sumSq / (n - 2));
  }

  for (let i = 0; i < n; i++) {
    const x = xs[i]!;
    const y = ys[i]!;
    const marginOutlier = x < xLow || x > xHigh || y < yLow || y > yHigh;
    const residualOutlier =
      residualSd > 0 && Math.abs(residuals[i] ?? 0) > 2.5 * residualSd;
    flags[i] = marginOutlier || residualOutlier;
  }
  return flags;
}

function buildMemberMismatchAnalysis(
  xLabel: string,
  yLabel: string,
  xMember: string | null,
  yMember: string | null,
  lagDescription: string,
): RelationshipAnalysis {
  const xWho = xMember ?? "default member";
  const yWho = yMember ?? "default member";
  return {
    pairs: [],
    exclusions: {
      totalAlignedCandidates: 0,
      includedPairs: 0,
      missingX: 0,
      missingY: 0,
      missingBoth: 0,
      excludedPartial: 0,
      excludedOutOfRangeLag: 0,
      coverageRatio: 0,
    },
    pearsonR: null,
    spearmanRho: null,
    ols: null,
    xSummary: null,
    ySummary: null,
    cautions: [
      {
        code: "member_mismatch",
        label: "Mismatched member scope",
        detail: `${xLabel} (${xWho}) and ${yLabel} (${yWho}) do not target the same member, so their buckets cannot be paired.`,
      },
    ],
    lagDescription,
  };
}

function isAlignedObservationPartial(
  series: Pick<PlotSeriesOut, "meta">,
  buckets: readonly PlotBucket[],
  index: number,
  transform: RelationshipTransform,
  window: { dateFrom?: string; dateTo?: string } | undefined,
): boolean {
  if (isSeriesObservationPartial(series, buckets[index]!, index, window)) {
    return true;
  }
  return (
    transform === "change" &&
    index > 0 &&
    isSeriesObservationPartial(series, buckets[index - 1]!, index - 1, window)
  );
}

/**
 * Align two series jointly by bucket index with optional lag, change transform,
 * and partial-period exclusion, then compute correlation, OLS fit, marginals,
 * coverage exclusions, and methodological cautions on the exact same pairs.
 */
export function analyzeRelationship(
  input: AnalyzeRelationshipInput,
): RelationshipAnalysis {
  const { buckets, granularity, xSeries, ySeries, dateFrom, dateTo } = input;
  const lag = Math.trunc(input.lag ?? 0);
  const transform = input.transform ?? "levels";
  const excludePartial = input.excludePartial ?? true;
  const window = dateFrom || dateTo ? { dateFrom, dateTo } : undefined;
  const lagDescription = describeRelationshipLag(
    lag,
    granularity,
    xSeries.label,
    ySeries.label,
  );

  // Refuse to pair observations across mismatched or unverified member scopes.
  if (
    input.xMember !== undefined &&
    input.yMember !== undefined &&
    input.xMember !== input.yMember
  ) {
    return buildMemberMismatchAnalysis(
      xSeries.label,
      ySeries.label,
      input.xMember,
      input.yMember,
      lagDescription,
    );
  }

  const xSource =
    transform === "change"
      ? computeSeriesChanges(xSeries.values)
      : xSeries.values;
  const ySource =
    transform === "change"
      ? computeSeriesChanges(ySeries.values)
      : ySeries.values;

  let totalAlignedCandidates = 0;
  let missingX = 0;
  let missingY = 0;
  let missingBoth = 0;
  let excludedPartial = 0;
  let excludedOutOfRangeLag = 0;

  const rawPairs: Array<Omit<RelationshipPair, "isOutlier">> = [];

  for (let xIdx = 0; xIdx < buckets.length; xIdx++) {
    const yIdx = xIdx + lag;
    if (yIdx < 0 || yIdx >= buckets.length) {
      excludedOutOfRangeLag += 1;
      continue;
    }
    const xBucket = buckets[xIdx]!;
    const yBucket = buckets[yIdx]!;
    totalAlignedCandidates += 1;

    if (
      excludePartial &&
      (isAlignedObservationPartial(xSeries, buckets, xIdx, transform, window) ||
        isAlignedObservationPartial(ySeries, buckets, yIdx, transform, window))
    ) {
      excludedPartial += 1;
      continue;
    }

    const xVal = xSource[xIdx];
    const yVal = ySource[yIdx];
    const rawX = xSeries.values[xIdx];
    const rawY = ySeries.values[yIdx];
    const hasX = isFiniteNumber(xVal) && isFiniteNumber(rawX);
    const hasY = isFiniteNumber(yVal) && isFiniteNumber(rawY);

    if (!hasX && !hasY) {
      missingBoth += 1;
      continue;
    }
    if (!hasX) {
      missingX += 1;
      continue;
    }
    if (!hasY) {
      missingY += 1;
      continue;
    }

    rawPairs.push({
      xBucketIndex: xIdx,
      yBucketIndex: yIdx,
      xBucket,
      yBucket,
      x: xVal,
      y: yVal,
      rawX,
      rawY,
    });
  }

  const xs = rawPairs.map((p) => p.x);
  const ys = rawPairs.map((p) => p.y);
  const xSummary = computeMarginalSummary(xs);
  const ySummary = computeMarginalSummary(ys);
  const pearsonR = computePearsonR(xs, ys);
  const spearmanRho = computeSpearmanRho(xs, ys);
  const ols = computeOrdinaryLeastSquares(xs, ys);
  const outlierFlags = detectOutlierFlags(xs, ys, xSummary, ySummary, ols);

  const pairs: RelationshipPair[] = rawPairs.map((p, idx) => ({
    ...p,
    isOutlier: outlierFlags[idx] ?? false,
  }));

  const includedPairs = pairs.length;
  const coverageRatio =
    totalAlignedCandidates > 0 ? includedPairs / totalAlignedCandidates : 0;

  const exclusions: RelationshipExclusionSummary = {
    totalAlignedCandidates,
    includedPairs,
    missingX,
    missingY,
    missingBoth,
    excludedPartial,
    excludedOutOfRangeLag,
    coverageRatio,
  };

  const cautions: RelationshipCaution[] = [];
  if (includedPairs < 3) {
    cautions.push({
      code: "insufficient_pairs",
      label: "Too few paired observations",
      detail: `Only ${includedPairs} paired ${includedPairs === 1 ? "bucket" : "buckets"} available; at least 3 are needed for correlation or a linear fit.`,
    });
  } else {
    const xConstant = xSummary !== null && xSummary.min === xSummary.max;
    const yConstant = ySummary !== null && ySummary.min === ySummary.max;
    if (xConstant || yConstant) {
      const which =
        xConstant && yConstant
          ? "Both series are constant"
          : xConstant
            ? `${xSeries.label} is constant`
            : `${ySeries.label} is constant`;
      cautions.push({
        code: "constant_input",
        label: "Constant input",
        detail: `${which} across the included pairs, so correlation and linear fit are suppressed.`,
      });
    }
    if (includedPairs < 10) {
      cautions.push({
        code: "tiny_sample",
        label: "Small sample",
        detail: `Based on ${includedPairs} paired buckets; small samples can shift noticeably with one new reading.`,
      });
    }
    const outlierCount = pairs.filter((p) => p.isOutlier).length;
    if (outlierCount > 0) {
      cautions.push({
        code: "outliers",
        label: `${outlierCount} ${outlierCount === 1 ? "outlier" : "outliers"}`,
        detail:
          "Extreme values can pull Pearson r and the linear slope; compare with Spearman ρ.",
      });
    }
    if (transform === "levels") {
      const acX = lagOneAutocorrelation(pairs, "x");
      const acY = lagOneAutocorrelation(pairs, "y");
      if (
        (acX !== null && Math.abs(acX) >= 0.5) ||
        (acY !== null && Math.abs(acY) >= 0.5)
      ) {
        cautions.push({
          code: "time_dependence",
          label: "Time dependence",
          detail:
            "Readings track their previous bucket closely. Compare in Change vs change mode to separate shared drift from co-movement.",
        });
      }
    }
  }

  if (totalAlignedCandidates > 0 && coverageRatio < 0.7) {
    cautions.push({
      code: "low_coverage",
      label: "Low coverage",
      detail: `${includedPairs} of ${totalAlignedCandidates} aligned buckets have both readings.`,
    });
  }

  return {
    pairs,
    exclusions,
    pearsonR,
    spearmanRho,
    ols,
    xSummary,
    ySummary,
    cautions,
    lagDescription,
  };
}
