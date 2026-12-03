import type { SuggestionListFamily } from "@cubby/schemas/suggestion-list";
import type { SQL } from "drizzle-orm";

import type { SuggestionFamilyPresentation } from "~/server/generic/suggestions/repo/suggestion-presentation";
import type { AffectedRecordsSpec } from "~/server/generic/suggestions/repo/suggestion-record-discovery";

export interface SuggestionFamilyDeclaration<
  F extends SuggestionListFamily,
> extends SuggestionFamilyPresentation<F> {
  family: F;
  kind: "proposal" | "automatic_decision";
  label: string;
  affectedRecords: AffectedRecordsSpec;
  actionable: SQL;
}
