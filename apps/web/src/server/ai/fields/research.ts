/**
 * A Member session's researched answer for one field (ADR 0031). It is a
 * field Answer under its own identity, never the decision model's: the input
 * is the field's basis as stored when the session recorded it, so research
 * that adds evidence (a sourced note) is a new question, and a later basis
 * change retires it. The `fields` reconciler reads it before asking the
 * decision model and applies it under the same rules (ADR 0028); it is
 * Cubby's value, never a member's decision. Recording it gives up Cubby's own
 * queued or unknown Asks for that field, which nothing reads any more.
 */
import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import { fieldResearchSource } from "@cubby/schemas/field-authority";
import { z } from "zod";

import {
  FIELD_RESEARCH_FEATURE,
  fieldAnswer,
} from "~/server/ai/fields/repo/field-answer";
import { fieldJson } from "~/server/ai/policy/field-rules";
import { defineAsk } from "~/server/kernel/api";

import type { FieldPlan, FieldsRow } from "./repo/plan";

const fieldResearchInput = z.object({
  entity: z.string(),
  field: z.string(),
  recordId: z.uuid(),
  /** The field's basis columns as stored, without the field itself. */
  row: z.record(z.string(), z.json()),
});
type FieldResearchInput = z.infer<typeof fieldResearchInput>;

const fieldResearchAnswer = fieldAnswer.extend({
  sources: z.array(fieldResearchSource).min(1).max(10),
});
export type FieldResearchAnswer = z.infer<typeof fieldResearchAnswer>;

/** Answered only by a Member session, through `suggestions.research`. */
export const fieldResearchAsk = defineAsk({
  feature: FIELD_RESEARCH_FEATURE,
  producer: "model",
  promptVersion: "1",
  input: fieldResearchInput,
  output: fieldResearchAnswer,
  // Each lapsed claim an interrupted session leaves spends one; no call is paid.
  maxAttempts: 5,
  label: "A member session's research",
});

/** The research question for a field over the record's current basis. */
export const fieldResearchQuestion = (
  entity: ShortcodeEntity,
  recordId: string,
  field: FieldPlan,
  row: FieldsRow,
): FieldResearchInput => ({
  entity,
  field: field.key,
  recordId,
  row: Object.fromEntries(
    field.basis
      .filter((key) => key !== field.key)
      .map((key) => [key, fieldJson(row[key])]),
  ),
});
