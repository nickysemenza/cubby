import type {
  NeedsYouActionWire,
  NeedsYouAiSuggestion,
  NeedsYouEntityRef,
  NeedsYouQuestionWire,
} from "@cubby/schemas/needs-you";
import { cn } from "cn";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { formatCount, formatPercent } from "~/lib/number-format";
import { Badge } from "~/ui/primitives/badge";

/** Compared records a card shows inline before collapsing to `+N more`. */
const SHOWN_CANDIDATES = 3;

/**
 * The records a duplicate or conflict card compares its primary record with:
 * its single `secondaryRef`, or its `candidateRefs` when it has several.
 * Other kinds compare nothing.
 */
export function comparedRefs(item: NeedsYouQuestionWire): NeedsYouEntityRef[] {
  if (item.kind !== "duplicate_or_conflict") return [];
  if (item.secondaryRef) return [item.secondaryRef];
  return item.candidateRefs ?? [];
}

/** `vs` and up to three compared-record pills, then `+N more`. */
export function ComparedRefs({ refs }: { refs: readonly NeedsYouEntityRef[] }) {
  if (refs.length === 0) return null;
  const shown = refs.slice(0, SHOWN_CANDIDATES);
  const hidden = refs.length - shown.length;
  return (
    <>
      <span aria-hidden="true" className="text-muted-foreground/80">
        vs
      </span>
      {shown.map((ref) => (
        <span key={`${ref.entity}:${ref.id}`} className="min-w-0">
          <EntityRefLink
            entity={ref.entity}
            id={ref.id}
            name={ref.label ?? undefined}
          />
        </span>
      ))}
      {hidden > 0 ? (
        <span className="text-muted-foreground">
          +{formatCount(hidden)} more
        </span>
      ) : null}
    </>
  );
}

/** Puts the AI-recommended action first; the rest keep their offered order. */
export function orderBySuggestion(
  actions: readonly NeedsYouActionWire[],
  suggestion: NeedsYouAiSuggestion | undefined,
): NeedsYouActionWire[] {
  const suggested = suggestion
    ? actions.find((action) => action.id === suggestion.actionId)
    : undefined;
  return suggested
    ? [suggested, ...actions.filter((action) => action !== suggested)]
    : [...actions];
}

/** `AI · 92%`: the recommendation's source and confidence. */
export function AiConfidenceBadge({
  confidence,
  className,
}: {
  confidence: number;
  className?: string;
}) {
  return (
    <Badge
      variant="plum"
      size="sm"
      radius="full"
      className={cn("font-mono tabular-nums", className)}
    >
      AI · {formatPercent(confidence, { maximumFractionDigits: 0 })}
    </Badge>
  );
}

/**
 * An AI recommendation on a Needs you card: the confidence badge, the action
 * it recommends, its rationale and, when answering would save one, the
 * proposed standing rule's label.
 */
export function AiSuggestionNote({
  suggestion,
  actions,
  labelFor = (action) => action.label,
  className,
}: {
  suggestion: NeedsYouAiSuggestion;
  actions: readonly NeedsYouActionWire[];
  /** The answer's label as its button shows it (`useActionLabels`). */
  labelFor?: (action: NeedsYouActionWire) => string;
  className?: string;
}) {
  const action = actions.find(
    (candidate) => candidate.id === suggestion.actionId,
  );
  return (
    <div
      data-testid="needs-you-ai-suggestion"
      className={cn(
        "flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1 text-xs text-muted-foreground",
        className,
      )}
    >
      <AiConfidenceBadge confidence={suggestion.confidence} />
      {action ? (
        <span className="font-medium text-foreground">
          Suggests {labelFor(action)}
        </span>
      ) : null}
      <span className="min-w-0 basis-full sm:basis-auto">
        {suggestion.rationale}
      </span>
      {suggestion.proposedRule ? (
        <span className="min-w-0">
          Rule:{" "}
          <span className="text-foreground">
            {suggestion.proposedRule.label}
          </span>
        </span>
      ) : null}
    </div>
  );
}

/** A standing rule's `RUL-…` code. Rules are not routed records, so no pill. */
export function RuleCode({
  code,
  className,
}: {
  code: string;
  className?: string;
}) {
  return (
    <Badge
      variant="slate"
      size="sm"
      className={cn("font-mono tracking-normal tabular-nums", className)}
    >
      {code}
    </Badge>
  );
}
