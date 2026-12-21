import type {
  FieldSuggestion,
  FieldSuggestionOutcome,
} from "@cubby/schemas/ai";
import type { ReactNode } from "react";

import { SuggestionReview, type SuggestionSurface } from "./suggestion-review";

/** A form field's actionable proposal; nothing renders once it is applied. */
export function FieldSuggestionHint({
  suggestion,
  applied,
  onApply,
  pending,
  currentValue = null,
  currentLabel,
  questionKey = "",
  outcome = null,
  surface = "line",
  renderValue,
}: {
  suggestion: FieldSuggestion | null;
  applied: boolean;
  onApply?: () => void | Promise<void>;
  pending?: boolean;
  currentValue?: string | null;
  currentLabel?: ReactNode;
  questionKey?: string;
  outcome?: FieldSuggestionOutcome | null;
  surface?: SuggestionSurface;
  renderValue?: Parameters<typeof SuggestionReview>[0]["renderValue"];
}) {
  // Keep unavailable results visible even when there is no proposal to apply.
  const explain =
    outcome?.kind === "failed" ||
    (outcome?.kind === "skipped" && outcome.reason === "evidence_limit");
  if (applied || (!onApply && !explain)) return null;
  return (
    <SuggestionReview
      suggestion={suggestion}
      currentValue={currentValue}
      currentLabel={currentLabel}
      questionKey={questionKey}
      pending={pending}
      onApply={onApply ?? (() => undefined)}
      outcome={outcome}
      surface={surface}
      renderValue={renderValue}
    />
  );
}
