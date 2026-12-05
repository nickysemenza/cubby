import type { ExtractOptions } from "@cubby/recipebridge/cookbook";

/** Estimate and extraction share the deployment's OpenAI-first model order. */
export const extractOptions = (label: string): ExtractOptions => ({
  label,
  concurrency: 8,
  ladder: ["gpt-6-luna", "gemini-2.5-flash", "claude-haiku-4-5"],
  second_opinion: true,
  whole_book_escalation: true,
  max_output_tokens: 16000,
});
