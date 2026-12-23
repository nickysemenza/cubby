import type { ExtractOptions } from "@cubby/recipebridge/cookbook";
import { FAST_MODEL, STANDARD_MODEL } from "@cubby/schemas/values/ai/models";

/**
 * Estimate and extraction share the deployment's structured-extraction ladder.
 * The server treats any model but its fast tier as an escalation, so both steps
 * must be the server's own tiers.
 */
export const extractOptions = (label: string): ExtractOptions => ({
  label,
  concurrency: 4,
  ladder: [FAST_MODEL, STANDARD_MODEL],
  second_opinion: true,
  whole_book_escalation: true,
  max_output_tokens: 16000,
});
