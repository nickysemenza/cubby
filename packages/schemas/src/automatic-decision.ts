import { z } from "zod";
import { suggestionFamily } from "./suggestion";
import { SUGGESTION_RECORD_IDS_MAX } from "./suggestion-list";

const automaticDecisionFilters = z.object({
  family: suggestionFamily.optional(),
  recordIds: z
    .array(z.string().min(1))
    .max(SUGGESTION_RECORD_IDS_MAX)
    .optional(),
  reviewStatus: z
    .enum(["all", "unreviewed", "reviewed", "wrong"])
    .default("all"),
});
export const automaticDecisionListInput = automaticDecisionFilters.extend({
  offset: z.number().int().min(0).default(0),
  limit: z.number().int().min(1).max(200).default(50),
});
