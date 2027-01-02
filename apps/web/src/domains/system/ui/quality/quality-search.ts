import { z } from "zod";

// The route's `validateSearch` stays in the eager route tree, so the view enum
// lives here, free of React, rather than in the page module.
const qualityView = z.enum(["integrity", "external-ids", "lineage"]);
export type QualityView = z.infer<typeof qualityView>;

const retiredQualityView = z.enum(["scorecard", "rubric"]);
type RetiredQualityView = z.infer<typeof retiredQualityView>;

export const qualitySearchView = z.union([qualityView, retiredQualityView]);
type QualitySearchView = z.infer<typeof qualitySearchView>;

export function isRetiredQualityView(
  view: QualitySearchView | undefined,
): view is RetiredQualityView {
  return view === "scorecard" || view === "rubric";
}
