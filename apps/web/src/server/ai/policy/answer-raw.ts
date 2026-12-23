/**
 * The Answer features whose `raw` payload has a reader: an older image job's
 * cost reads `raw.standardCostMicros` (`image-job/repo.ts`). Nothing writes
 * these features now. Every other feature stores no `raw`.
 */
export const RAW_RETAINING_ANSWER_FEATURES = [
  "image.cloud",
  "image.device",
  "image.process",
  "image.process.lift",
] as const;

const retaining = new Set<string>(RAW_RETAINING_ANSWER_FEATURES);

/** `raw` as an Answer of `feature` stores it: null unless a reader needs it. */
export const retainedAnswerRaw = <T>(feature: string, raw: T | null) =>
  retaining.has(feature) ? raw : null;
