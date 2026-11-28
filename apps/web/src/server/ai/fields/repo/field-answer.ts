/** The saved Answer shape shared by field producers and review readers. */
import { z } from "zod";

import { FIELD_SUGGESTION_FEATURE } from "~/server/ai/policy/features";

/** A Member session's researched field Answer (ADR 0031). */
export const FIELD_RESEARCH_FEATURE = "field-research";
/** The Ask features whose Answers field review reads. */
export const FIELD_ANSWER_FEATURES = [
  FIELD_SUGGESTION_FEATURE.feature,
  FIELD_RESEARCH_FEATURE,
] as const;

const proposalValue = z.object({
  /** The value as the column stores it (a reference's id). */
  value: z.union([z.string(), z.array(z.string())]),
  label: z.string().nullable(),
  confidence: z.number().min(0).max(1),
});

export const fieldAnswer = z.object({
  proposal: proposalValue
    .extend({ runnerUp: proposalValue.nullable() })
    .nullable(),
  /** Why there is or is not a proposal: `pick`, `none`, or a skip reason. */
  outcome: z.string(),
});
export type FieldAnswer = z.infer<typeof fieldAnswer>;
