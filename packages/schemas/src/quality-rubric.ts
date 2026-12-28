import { z } from "zod";

import { scoredEntities } from "./data-quality";
import { qualityBreakdown } from "./field-explanation";

/**
 * A quality rule in words, flat so a client prints the segments in order.
 * `join` carries `and`, `or` and brackets. `holds` is the fact's result on the
 * record asked about, null without one.
 */
const qualityRuleSegment = z.object({
  kind: z.enum(["fact", "join"]),
  text: z.string(),
  holds: z.boolean().nullable(),
});
export type QualityRuleSegment = z.infer<typeof qualityRuleSegment>;

export const qualityRubricInput = z.strictObject({
  entity: z.enum(scoredEntities),
  /** Shortcode of one record to evaluate against the rules. */
  record: z.string().optional(),
});

export const qualityRubric = z.object({
  rules: z.array(
    z.object({
      key: z.string(),
      /** Null: the check applies to every record of its type. */
      when: z.array(qualityRuleSegment).nullable(),
      pass: z.array(qualityRuleSegment),
    }),
  ),
  /**
   * The record's live result; its breakdown omits checks that do not apply.
   * Null without a record, or when the one asked about is not live.
   */
  record: qualityBreakdown.nullable(),
});
export type QualityRubric = z.infer<typeof qualityRubric>;
