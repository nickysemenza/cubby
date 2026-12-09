/**
 * The Answer features whose `raw` payload has a reader: image job cost
 * attribution reads `raw.standardCostMicros` and `raw.includesJobCost`
 * (`ai-usage.ts`, `image-job/repo.ts`). Every other feature stores no `raw`.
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
