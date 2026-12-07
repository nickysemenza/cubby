import type { SuggestionListFamily } from "@cubby/schemas/suggestion-list";

import type { SuggestionFamilyPresentation } from "~/server/generic/suggestions/repo/suggestion-presentation";

export interface SuggestionFamilyDeclaration<
  F extends SuggestionListFamily,
> extends SuggestionFamilyPresentation<F> {
  family: F;
  kind: "proposal" | "automatic_decision";
  label: string;
}
