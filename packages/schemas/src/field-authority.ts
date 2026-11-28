import { z } from "zod";

import { fieldSuggestionsInput } from "./ai";
import { anyShortcodeSchema, nonEmptyTuple } from "./identifier-fields";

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
   * `clear`: Cubby's value is wrong and nobody knows the right one; the field
   * empties, that value is ruled out, and Cubby may try again.
   * `release`: hand a person's value back to Cubby, which may replace it.
   */
  action: z.enum(["keep", "clear", "release"]),
  /** Audit entry cursor: refuse if the field has changed since the displayed change. */
  suggestionId: z.string().optional(),
});
export const fieldAuthorityActionOut = z.object({ holder: fieldHolder });

/** Cubby's current answer for an empty or offered field, shown first in its picker. */
const fieldGuess = z.object({
  /** The Answer's `inputHash`: which question this guess answers. */
  suggestionId: z.string(),
  /** The same `inputHash`; choosing the guess is an ordinary field edit. */
  fingerprint: z.string(),
  value: z.json(),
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

/** A Member session's researched value for one field Cubby fills (ADR 0031). */
export const fieldResearchInput = z.strictObject({
  entity: fieldSuggestionsInput.shape.entity,
  id: suggestableRecordId,
  field: z.string().min(1),
  /** The value as the entity's own update takes it: a reference's shortcode. */
  value: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]),
  /** At 0.85 or above Cubby saves it on its own; below, it waits for review. */
  confidence: z.number().min(0).max(1),
  sources: z.array(fieldResearchSource).min(1).max(10),
  /** The model the session runs on. */
  model: z.string().min(1).max(100),
});
export const fieldResearchOut = z.object({
  /** False when another session already answered this exact question. */
  recorded: z.boolean(),
  /** Cubby's own queued or unknown Asks for the field that were given up. */
  retiredAsks: z.number().int().nonnegative(),
});
