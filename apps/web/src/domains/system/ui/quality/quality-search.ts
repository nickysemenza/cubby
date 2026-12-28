import { z } from "zod";

// The route's `validateSearch` stays in the eager route tree, so the view enum
// lives here, free of React, rather than in the page module.
export const qualityView = z.enum([
  "scorecard",
  "rubric",
  "external-ids",
  "lineage",
  "integrity",
]);
export type QualityView = z.infer<typeof qualityView>;
