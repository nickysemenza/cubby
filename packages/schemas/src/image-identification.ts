import { z } from "zod";
import { productShortcode } from "./identifier-fields";
import {
  RETIRED_VISION_DECISION_MODEL,
  VISION_DECISION_MODEL,
} from "./values/ai/models";

export const IMAGE_IDENTIFICATION_MODEL = VISION_DECISION_MODEL;
/** Models whose stored suggestions stay readable. New work runs the current one. */
export const READABLE_IMAGE_IDENTIFICATION_MODELS = [
  IMAGE_IDENTIFICATION_MODEL,
  RETIRED_VISION_DECISION_MODEL,
] as const;
export const IMAGE_IDENTIFICATION_PROMPT_REVISION = 3;
export const IMAGE_IDENTIFICATION_RESULT_SCHEMA_REVISION = 3;

/**
 * Why a bounded Product search ended without a suggestion. The three stay
 * distinct because each asks for a different next step:
 * - `not_retrieved`: the bounded search returned no Product candidates.
 * - `no_independent_reference`: candidates were retrieved, but none has a
 *   reference image other than the source itself, so nothing was compared.
 * - `compared_but_rejected`: candidates were compared and none was supported.
 */
const imageIdentificationCoverageState = z.enum([
  "not_retrieved",
  "no_independent_reference",
  "compared_but_rejected",
]);
type ImageIdentificationCoverageState = z.infer<
  typeof imageIdentificationCoverageState
>;

/**
 * What the bounded search covered. Absent on observations retained before
 * coverage was recorded; those keep their outcome and are never rewritten.
 */
const imageIdentificationCoverage = z.object({
  /** Product candidates the bounded search retrieved. */
  retrieved: z.int().nonnegative(),
  /** Retrieved candidates with an independent reference image to compare. */
  referenced: z.int().nonnegative(),
  /** Set only when no suggestion survived the search. */
  state: imageIdentificationCoverageState.optional(),
});
export type ImageIdentificationCoverage = z.infer<
  typeof imageIdentificationCoverage
>;

export const imageIdentificationResult = z.object({
  subject: z.enum([
    "single_object",
    "multiple_objects",
    "document",
    "scene",
    "unclear",
  ]),
  identityScope: z
    .enum(["single_identity", "multiple_identities", "unclear"])
    .default("unclear"),
  hasLegibleNutritionFactsPanel: z.boolean().default(false),
  isRecipePage: z.boolean().default(false),
  category: z.string().nullable(),
  outcome: z.enum([
    "suggestions",
    "no_match",
    "not_single_identity",
    "no_candidates",
  ]),
  candidates: z
    .array(
      z.object({
        productId: productShortcode,
        name: z.string(),
        probability: z.number().min(0).max(1),
      }),
    )
    .max(3),
  considered: z.int().nonnegative(),
  truncated: z.boolean(),
  coverage: imageIdentificationCoverage.optional(),
});
export type ImageIdentificationResult = z.infer<
  typeof imageIdentificationResult
>;

const coverageReasons: Record<ImageIdentificationCoverageState, string> = {
  not_retrieved: "The bounded search retrieved no Product candidates.",
  no_independent_reference:
    "Product candidates were retrieved, but none has an independent reference image to compare.",
  compared_but_rejected:
    "Product candidates were compared, and none was a supported match.",
};

/**
 * The readable explanation of a retained identification's search, shared by
 * the image panel and generic reports so both say what the retained coverage
 * says: `reason` for an abstention the coverage explains (null otherwise), and
 * `facts` naming the category hint, candidates retrieved and how many had an
 * independent reference. Never implies the search was exhaustive.
 */
export function describeImageIdentificationCoverage(
  result: ImageIdentificationResult,
): { reason: string | null; facts: string | null } {
  const { coverage } = result;
  const facts = [
    result.category ? `Category hint: ${result.category}` : null,
    coverage
      ? `${coverage.retrieved} ${coverage.retrieved === 1 ? "candidate" : "candidates"} retrieved`
      : null,
    coverage ? `${coverage.referenced} with an independent reference` : null,
  ].filter((fact) => fact !== null);
  return {
    reason:
      coverage?.state && result.outcome !== "suggestions"
        ? coverageReasons[coverage.state]
        : null,
    facts: facts.length ? facts.join(" · ") : null,
  };
}

/**
 * Condensed on-device/cloud analysis for one Image: top classifications, OCR
 * text, cloud description, and retained unconfirmed Product identification,
 * so an agent can decide whether to view the full image. This declaration-safe owner avoids importing the canonical Image module into entity definitions.
 * `null` means no analysis exists yet for the image; a present object's own
 * fields are independently nullable/empty depending on which analyses ran.
 */
export const imageAnalysisSummarySchema = z.object({
  description: z.string().nullable(),
  classifications: z.array(z.string()),
  recognizedText: z.string().nullable(),
  /** Suggestions are observations; identity and inventory still require confirmation. */
  identification: imageIdentificationResult.optional(),
});
export type ImageAnalysisSummary = z.infer<typeof imageAnalysisSummarySchema>;
