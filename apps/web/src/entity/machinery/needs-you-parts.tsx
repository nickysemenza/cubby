import type {
  NeedsYouActionWire,
  NeedsYouAiSuggestion,
  NeedsYouAnomaly,
  NeedsYouEntityRef,
  NeedsYouMissingFact,
  NeedsYouQuestionWire,
  NeedsYouUrgency,
} from "@cubby/schemas/needs-you";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { cn } from "cn";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { Picker } from "~/entity/picker/picker";
import {
  formatCount,
  formatCurrency,
  formatPercent,
} from "~/lib/number-format";
import { Alert, AlertDescription, AlertTitle } from "~/ui/primitives/alert";
import { Badge } from "~/ui/primitives/badge";

/** Compared records a card shows inline before collapsing to `+N more`. */
const SHOWN_CANDIDATES = 3;

/**
 * The records a duplicate or conflict card compares its primary record with:
 * its single `secondaryRef`, or its `candidateRefs` when it has several,
 * deduplicated and excluding the primary record itself. Other kinds compare
 * nothing.
 */
export function comparedRefs(item: NeedsYouQuestionWire): NeedsYouEntityRef[] {
  if (item.kind !== "duplicate_or_conflict") return [];
  const raw = item.secondaryRef
    ? [item.secondaryRef]
    : (item.candidateRefs ?? []);
  const seen = new Set<string>([
    `${item.primaryRef.entity}:${item.primaryRef.id}`,
  ]);
  const unique: NeedsYouEntityRef[] = [];
  for (const ref of raw) {
    const key = `${ref.entity}:${ref.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(ref);
  }
  return unique;
}

/** `vs` and up to three compared-record pills, then `+N more` unless expanded. */
export function ComparedRefs({
  refs,
  showAll = false,
}: {
  refs: readonly NeedsYouEntityRef[];
  showAll?: boolean;
}) {
  if (refs.length === 0) return null;
  const seen = new Set<string>();
  const unique: NeedsYouEntityRef[] = [];
  for (const ref of refs) {
    const key = `${ref.entity}:${ref.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(ref);
  }
  const shown = showAll ? unique : unique.slice(0, SHOWN_CANDIDATES);
  const hidden = unique.length - shown.length;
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
function orderBySuggestion(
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

/**
 * Whether a card belongs in the loud Alerts band: its `urgency` says so, or it
 * is a real-world anomaly (which is always an alert).
 */
export const isNeedsYouAlert = (item: NeedsYouQuestionWire) =>
  item.urgency === "alert" || item.kind === "world_anomaly";

/** What a question asks about, when it asks several things at once. */
export const questionParts = (item: NeedsYouQuestionWire) =>
  (item.kind === "triage_decision" && item.parts) || [];

/**
 * A card's answers in the order it offers them: the AI recommendation first,
 * else an alert's Acknowledge first; the rest keep their offered order. A
 * question with parts is answered in `NeedsYouAnswers` instead.
 */
export function orderedActions(
  item: NeedsYouQuestionWire,
): NeedsYouActionWire[] {
  if (questionParts(item).length) return [];
  const ordered = orderBySuggestion(item.actions, item.aiSuggestion);
  if (item.aiSuggestion || !isNeedsYouAlert(item)) return ordered;
  const acknowledge = ordered.find(
    (action) => action.kind === "acknowledge_alert",
  );
  return acknowledge
    ? [acknowledge, ...ordered.filter((action) => action !== acknowledge)]
    : ordered;
}

const ANOMALY_LABELS: Record<NeedsYouAnomaly["code"], string> = {
  unrecognized_new_merchant: "New merchant",
  cardinality_invariant_violation: "Count mismatch",
  merchant_double_bill: "Double bill",
  recurring_price_jump: "Price jump",
  large_assumed_charge: "Large assumed",
};

/**
 * The card's band: a loud `Alert` (with its anomaly's kind) on an alert, a
 * quiet `Missing fact` on a card that names one; nothing otherwise.
 */
export function UrgencyBadge({
  item,
  className,
}: {
  item: NeedsYouQuestionWire;
  className?: string;
}) {
  if (isNeedsYouAlert(item))
    return (
      <span
        data-testid="needs-you-urgency"
        className={cn("inline-flex items-center gap-1", className)}
      >
        <Badge variant="signal" size="sm" radius="full">
          Alert
        </Badge>
        {item.anomaly ? (
          <Badge variant="urgency" size="sm" radius="full">
            {ANOMALY_LABELS[item.anomaly.code]}
          </Badge>
        ) : null}
      </span>
    );
  if (!item.missingFact) return null;
  return (
    <Badge
      data-testid="needs-you-urgency"
      variant="secondary"
      size="sm"
      radius="full"
      className={className}
    >
      Missing fact
    </Badge>
  );
}

/** An anomaly's one-line summary and, when known, the amount it concerns. */
function AnomalyNote({
  anomaly,
  className,
}: {
  anomaly: NeedsYouAnomaly;
  className?: string;
}) {
  return (
    <p
      data-testid="needs-you-anomaly"
      className={cn("min-w-0 text-xs text-foreground", className)}
    >
      {anomaly.summary}
      {anomaly.amountMinor != null ? (
        <span className="font-mono text-muted-foreground tabular-nums">
          {" · "}
          {formatCurrency(Math.abs(anomaly.amountMinor) / 100)}
        </span>
      ) : null}
    </p>
  );
}

const SUPPLIER_LABELS: Record<NeedsYouMissingFact["supplier"], string> = {
  member: "you",
  connector: "a connector",
  document: "a document",
};

/**
 * The one fact automation could not find: what it is, the money at stake,
 * how many records it unblocks, who can supply it, where Cubby already
 * looked and, when one file would clear many rows, the bulk drop to make.
 */
function MissingFactNote({
  missingFact,
  className,
}: {
  missingFact: NeedsYouMissingFact;
  className?: string;
}) {
  const drop = missingFact.suggestedDrop?.trim();
  return (
    <div
      data-testid="needs-you-missing-fact"
      className={cn("flex min-w-0 flex-col gap-1.5 text-xs", className)}
    >
      <p className="min-w-0 text-foreground">{missingFact.fact}</p>
      <p className="flex min-w-0 flex-wrap gap-x-2 gap-y-0.5 text-muted-foreground">
        <span className="font-mono tabular-nums">
          {formatCurrency(missingFact.materialityMinor / 100)}
        </span>
        <span>
          unblocks{" "}
          {countLabel(missingFact.unblocksCount, "row", { formatted: true })}
        </span>
        <span>from {SUPPLIER_LABELS[missingFact.supplier]}</span>
      </p>
      {missingFact.searchesTried.length ? (
        <div className="min-w-0 text-muted-foreground">
          <span>Already searched:</span>
          <ul className="mt-0.5 list-disc pl-4">
            {missingFact.searchesTried.map((search) => (
              <li key={search} className="min-w-0">
                {search}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {drop ? (
        <Alert
          variant="info"
          data-testid="needs-you-suggested-drop"
          className="px-2.5 py-2 text-xs"
        >
          <AlertTitle className="text-xs">Fastest fix</AlertTitle>
          <AlertDescription className="text-xs">{drop}</AlertDescription>
        </Alert>
      ) : null}
    </div>
  );
}

/**
 * A card's band detail below its records: the anomaly on an alert, the
 * missing fact on a card that names one.
 */
export function NeedsYouDetail({
  item,
  className,
}: {
  item: NeedsYouQuestionWire;
  className?: string;
}) {
  if (item.anomaly)
    return <AnomalyNote anomaly={item.anomaly} className={className} />;
  if (item.missingFact)
    return (
      <MissingFactNote missingFact={item.missingFact} className={className} />
    );
  return null;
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

/** A Needs you list's band filter: every open question, or one urgency band. */
export type NeedsYouBand = NeedsYouUrgency | "all";

const BANDS: readonly NeedsYouBand[] = ["all", "alert", "missing_fact"];

/** The urgency a band reads, or undefined for every open question. */
export const bandUrgency = (band: NeedsYouBand) =>
  band === "all" ? undefined : band;

const BAND_LABELS: Record<NeedsYouBand, string> = {
  all: "All",
  alert: "Alerts",
  missing_fact: "Missing facts",
};

/** All / Alerts / Missing facts, each with its open count. */
export function NeedsYouBandFilter({
  value,
  onValueChange,
  counts,
  className,
}: {
  value: NeedsYouBand;
  onValueChange: (band: NeedsYouBand) => void;
  counts:
    | { totalCount: number; alertCount: number; missingFactCount: number }
    | undefined;
  className?: string;
}) {
  const count: Record<NeedsYouBand, number | undefined> = {
    all: counts ? counts.alertCount + counts.missingFactCount : undefined,
    alert: counts?.alertCount,
    missing_fact: counts?.missingFactCount,
  };
  return (
    <Picker
      mode="segmented"
      label="Needs you band"
      className={className}
      value={value}
      options={BANDS.map((band) => {
        const n = count[band];
        return {
          value: band,
          label: BAND_LABELS[band],
          ...(n === undefined
            ? {}
            : {
                hint: formatCount(n),
                hintSpoken: countLabel(n, "open question", {
                  formatted: true,
                }),
              }),
        };
      })}
      onValueChange={(next) => {
        const band = BANDS.find((candidate) => candidate === next);
        if (band) onValueChange(band);
      }}
    />
  );
}
