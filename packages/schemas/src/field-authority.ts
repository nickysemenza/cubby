import { z } from "zod";

import { fieldSuggestionsInput } from "./ai";
import {
  anyShortcodeSchema,
  nonEmptyTuple,
  runShortcode,
} from "./identifier-fields";

/** A suggested field's record, by any suggestable entity's shortcode. */
const suggestableRecordId = anyShortcodeSchema(
  nonEmptyTuple(fieldSuggestionsInput.shape.entity.options),
);

/** Who holds a field: nobody, Cubby (it may revise), or a person (never overwritten). */
const fieldHolder = z.enum(["open", "cubby", "person"]);

export const fieldAuthorityActionInput = z.object({
  entity: fieldSuggestionsInput.shape.entity,
  id: suggestableRecordId,
  field: z.string().min(1),
  /**
   * `keep`: a member confirms Cubby's value, which then counts as theirs.
   * `clear`: veto Cubby's value and restore the audited prior value when
   * called from Activity. Without an audit cursor, clear the current value
   * on non-Product fields.
   * `release`: hand a person's value back to Cubby, which may replace it.
   */
  action: z.enum(["keep", "clear", "release"]),
  /** Audit entry cursor, required to keep or undo a Product fill. */
  suggestionId: z.string().optional(),
});
export const fieldAuthorityActionOut = z.object({ holder: fieldHolder });

/** An eligible answer, including an independent prediction under an override. */
const fieldGuess = z.object({
  /** The Answer's `inputHash`: which question this guess answers. */
  suggestionId: z.string(),
  /** The same `inputHash`; choosing the guess is an ordinary field edit. */
  fingerprint: z.string(),
  model: z.string().optional(),
  predictedAt: z.iso.datetime().optional(),
  run: runShortcode.optional(),
  value: z.json(),
  /** Omit the percentage when the answer supplied no numeric probability. */
  unscored: z.boolean().optional(),
  confidence: z.number().min(0).max(1),
  runnerUp: z
    .object({ value: z.json(), confidence: z.number().min(0).max(1) })
    .nullable(),
});
export type FieldGuess = z.infer<typeof fieldGuess>;

export const fieldGuessInput = z.object({
  entity: fieldAuthorityActionInput.shape.entity,
  id: suggestableRecordId,
  field: z.string().min(1),
});
export const fieldGuessOut = z.object({ guess: fieldGuess.nullable() });

/** Who set a field's value, for Why this value. */
export const fieldOrigin = z.object({
  holder: fieldHolder,
  at: z.iso.datetime().nullable(),
  /** Cubby's confidence when it set the value. */
  confidence: z.number().min(0).max(1).nullable(),
  keptAt: z.iso.datetime().nullable(),
  writer: z
    .object({
      kind: z.enum(["member", "agent", "import", "cubby"]),
      name: z.string().nullable(),
    })
    .nullable(),
  /** A member handed this value to Cubby; Keep takes it back. */
  released: z.boolean(),
  /** Who decides once Cubby is confident: Cubby, the queue, or the picker. */
  apply: z.enum(["auto", "review", "offer"]),
  /** Cubby fills it when empty but never revises it, so release is not offered. */
  fillOnly: z.boolean(),
  guess: fieldGuess.nullable(),
});
export type FieldOrigin = z.infer<typeof fieldOrigin>;

/** Where a Member session's researched fact came from. */
export const fieldResearchSource = z.strictObject({
  url: z.url().optional().describe("The page or document the fact came from."),
  note: z
    .string()
    .min(1)
    .max(1000)
    .describe("What the source says, quoted or paraphrased."),
});

/** One field of one record a Member session researches (ADR 0031). */
export const fieldResearchBasisInput = z.strictObject({
  entity: fieldSuggestionsInput.shape.entity,
  id: suggestableRecordId,
  field: z.string().min(1),
});
export const fieldResearchBasisOut = z.object({
  /** The field's question as stored now; `field_authority.research` refuses another. */
  basis: z.string(),
  /** The stored value, null when blank. */
  value: z.json(),
  /** Another record's value decides this field; research would override it. */
  inherited: z.boolean(),
});

/** A Member session's researched value for one field Cubby fills. */
export const fieldResearchInput = fieldResearchBasisInput.extend({
  /** Optional Member session that assigned this record. */
  run: runShortcode.optional(),
  /** `field_authority_read.research_basis` as read before researching. */
  basis: z.string().min(1),
  /** The value as the entity's own update takes it: a reference's shortcode. */
  value: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]),
  /** The producer's confidence. The field's policy decides whether it may be saved automatically. */
  confidence: z.number().min(0).max(1),
  sources: z.array(fieldResearchSource).min(1).max(10),
  /** The sourced finding, appended to the record's notes in the same write. */
  notes: z.string().min(1).max(4000).optional(),
  /** The model the session runs on. */
  model: z.string().min(1).max(100),
});
export const fieldResearchOut = z.object({
  /**
   * `recorded`; `already_answered` when a session answered this exact
   * question first; `in_progress` while another session's write holds it.
   */
  status: z.enum(["recorded", "already_answered", "in_progress"]),
  /** Cubby's own queued or unknown Asks for the same question, given up. */
  retiredAsks: z.number().int().nonnegative(),
});
