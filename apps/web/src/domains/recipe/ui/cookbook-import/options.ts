import type { ExtractOptions } from "@cubby/recipebridge/cookbook";

/** Estimate and extraction share the deployment's structured-extraction model ladder. */
export const extractOptions = (label: string): ExtractOptions => ({
  label,
  concurrency: 4,
  ladder: ["gpt-6-luna", "gpt-6.1-terra"],
  second_opinion: true,
  whole_book_escalation: true,
  max_output_tokens: 16000,
});
