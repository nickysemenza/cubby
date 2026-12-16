/** The saved Answer shape shared by field producers and review readers. */
import { z } from "zod";

import { jsonSnapshot, sha256CanonicalJson } from "~/server/lib/canonical-json";

/** A Member session's researched field Answer (ADR 0031). */
export const FIELD_RESEARCH_FEATURE = "field-research";
export const FIELD_RESEARCH_PROMPT_VERSION = "1";

export const fieldAnswerHash = (
  feature: string,
  promptVersion: string,
  input: unknown,
) => sha256CanonicalJson(jsonSnapshot.parse({ feature, promptVersion, input }));

/** A recorded research answer stays eligible only on the same field basis. */
export const fieldResearchHash = (input: {
  entity: string;
  field: string;
  recordId: string;
  row: Record<string, unknown>;
}) =>
  fieldAnswerHash(FIELD_RESEARCH_FEATURE, FIELD_RESEARCH_PROMPT_VERSION, {
    entity: input.entity,
    field: input.field,
    recordId: input.recordId,
    row: Object.fromEntries(
      Object.entries(input.row).filter(([key]) => key !== input.field),
    ),
  });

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
