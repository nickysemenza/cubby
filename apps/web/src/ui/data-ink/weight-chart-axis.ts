import { formatCount } from "~/lib/number-format";

export function formatWeightAxisTick(value: number, interval?: number): string {
  if (interval !== undefined && interval < 1) {
    return formatCount(value, 1);
  }
  return formatCount(Math.round(value), 0);
}

export function buildWeightNiceBounds(
  values: readonly number[],
  options: {
    minSpan?: number;
    padFraction?: number;
    stepCandidates?: readonly number[];
  } = {},
): { min: number; max: number; interval: number } {
  const {
    minSpan = 4,
    padFraction = 0.12,
    stepCandidates = [1, 2, 5, 10, 20],
  } = options;
  if (values.length === 0) {
    return {
      min: 0,
      max: minSpan,
      interval: stepCandidates[0] ?? minSpan / 4,
    };
  }
  let rawMin = values[0]!;
  let rawMax = values[0]!;
  for (const v of values) {
    if (v < rawMin) rawMin = v;
    if (v > rawMax) rawMax = v;
  }
  const span = Math.max(minSpan, rawMax - rawMin);
  const pad = span * padFraction;
  const center = (rawMin + rawMax) / 2;
  const lo = Math.min(rawMin - pad, center - minSpan / 2);
  const hi = Math.max(rawMax + pad, center + minSpan / 2);
  const rawStep = Math.max((hi - lo) / 4, 1e-6);
  const step =
    stepCandidates.find((candidate) => candidate >= rawStep) ??
    stepCandidates.at(-1) ??
    Math.ceil(rawStep);

  const snappedMin = Math.round(Math.floor(lo / step) * step * 1000) / 1000;
  let snappedMax = Math.round(Math.ceil(hi / step) * step * 1000) / 1000;
  if (snappedMax <= snappedMin) snappedMax = snappedMin + step;

  return { min: snappedMin, max: snappedMax, interval: step };
}
