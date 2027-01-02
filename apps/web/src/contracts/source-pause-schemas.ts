import { z } from "zod";

export const sourcePauseReviewRevision = z.string().regex(/^[a-f0-9]{64}$/u);

const sourcePauseEffect = z.strictObject({
  id: z.string().nullable(),
  label: z.string(),
  status: z.string(),
  retryAt: z.iso.datetime().nullable(),
});

export const sourcePauseReview = z.strictObject({
  revision: sourcePauseReviewRevision,
  scans: z.array(sourcePauseEffect),
  records: z.array(sourcePauseEffect),
  recordCount: z.int().nonnegative(),
  effects: z.array(z.string()),
  resumeEffects: z.array(z.string()),
});

export type SourcePauseReview = z.output<typeof sourcePauseReview>;
