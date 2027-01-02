import {
  dataCheckKind,
  dataCheckLabel,
  dataCheckMessage,
  dataCheckPresentation,
  dataCheckTier,
  dataCheckWeight,
  dataChecksByEntity,
  dataQualityBlankReasonLabel,
  type DataQuality,
} from "@cubby/schemas/data-quality";
import type { FieldExplanationOutput } from "@cubby/schemas/field-explanation";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useQuery } from "@tanstack/react-query";

import { segmentsFromQuality } from "~/entity/display/quality-segments";
import { fieldExplanation } from "~/integrations/tanstack-query/generated/domains/fieldExplanation.gen";
import { SegmentedScoreBar } from "~/ui/machinery/score-contribution";
import { QueryError } from "~/ui/primitives/error-display";

type Breakdown = NonNullable<FieldExplanationOutput["qualityBreakdown"]>;
type BreakdownCheck = Breakdown["checks"][number];

const weightLabelFor = (tier: string | null, kind: string): string => {
  if (kind === "defect") return "Problem check";
  if (tier === "essential") return "Essential";
  if (tier === "core") return "Core";
  if (tier === "polish") return "Polish";
  return "Diagnostic";
};

function fallbackChecksFromQuality(
  quality?: DataQuality | null,
): BreakdownCheck[] {
  const gaps = new Map(quality?.gaps.map((gap) => [gap.check, gap.message]));
  return dataChecksByEntity["usda-food"].options.map((check) => {
    const isGap = gaps.has(check);
    const state = isGap ? "gap" : "satisfied";
    const kind = dataCheckKind[check];
    const tier = dataCheckTier[check];
    return {
      check,
      label: isGap
        ? dataCheckLabel[check]
        : dataCheckPresentation[check].satisfiedLabel,
      facet: "provenance",
      kind,
      weight: dataCheckWeight[check],
      tier,
      scoreCap: 100,
      state,
      stateLabel: isGap ? "Missing data" : "Satisfied",
      weightLabel: weightLabelFor(tier, kind),
      description: gaps.get(check) ?? dataCheckMessage[check],
      exceptionReasons: [],
    };
  });
}

function checkOrder(check: Pick<BreakdownCheck, "state">) {
  if (check.state === "excepted") return 2;
  if (check.state === "satisfied") return 1;
  return 0;
}

export function usdaFoodCheckCount(quality?: DataQuality | null): number {
  if (!quality) return dataChecksByEntity["usda-food"].options.length;
  return quality.passed + quality.missing + quality.exempt;
}

export function UsdaFoodHeaderScore({
  quality,
  onOpen,
}: {
  quality?: DataQuality | null;
  onOpen: () => void;
}) {
  const score = quality?.score ?? null;
  const problems =
    quality?.gaps.filter(({ kind }) => kind === "defect").length ?? 0;
  const missing = quality?.missing ?? 0;
  const health = [
    problems > 0 ? countLabel(problems, "problem") : null,
    missing > 0 ? `${missing} missing` : null,
    quality?.exempt ? `${quality.exempt} exempt` : null,
  ].filter(Boolean);
  const summary = health.length
    ? health.join(" · ")
    : score != null
      ? "All checked"
      : "Checklist";
  const reason =
    score == null
      ? quality?.blankReason
        ? dataQualityBlankReasonLabel[quality.blankReason]
        : dataQualityBlankReasonLabel.not_checked
      : null;
  const segments =
    quality && score != null
      ? segmentsFromQuality({
          ...quality,
          earnedWeight: quality.earnedWeight || undefined,
        })
      : [];

  return (
    <button
      type="button"
      data-record-header-score
      className="inline-flex min-h-8 w-fit flex-wrap items-center gap-x-2 gap-y-1 rounded-sm text-start text-sm focus-visible:outline-2 focus-visible:outline-ring pointer-coarse:min-h-11"
      onClick={onOpen}
      aria-label={`Open Checklist · ${score != null ? `${score} of 100` : reason} · ${summary}`}
    >
      {score != null ? (
        <span className="font-mono text-foreground tabular-nums">
          {score} of 100
        </span>
      ) : (
        <span>{reason}</span>
      )}
      <span className="text-link underline decoration-transparent hover:decoration-current">
        {summary}
      </span>
      {score != null && segments.length > 0 ? (
        <span aria-hidden className="w-16">
          <SegmentedScoreBar
            variant="mini"
            segments={segments}
            label={`Score ${score} of 100 by check`}
          />
        </span>
      ) : null}
    </button>
  );
}

export function UsdaFoodChecklistTab({
  fdcId,
  quality,
}: {
  fdcId: number;
  quality?: DataQuality | null;
}) {
  const query = useQuery(
    fieldExplanation.explain.queryOptions({
      entityKind: "usda-food",
      entityId: String(fdcId),
      field: "dataQuality",
      surface: "detail",
    }),
  );

  if (query.isPending && !quality) return <output>Reading checklist…</output>;
  if (query.isError && !quality) {
    return <QueryError query={query} title="Checklist" />;
  }

  const breakdown = query.data?.qualityBreakdown;
  const checks = [
    ...(breakdown?.checks ?? fallbackChecksFromQuality(quality)),
  ].sort((a, b) => checkOrder(a) - checkOrder(b) || b.weight - a.weight);

  const effectiveScore = breakdown ? breakdown.score : (quality?.score ?? null);
  const points =
    breakdown?.totalWeight ??
    breakdown?.expectedWeight ??
    quality?.totalWeight ??
    0;
  const earned =
    breakdown?.earnedWeight ??
    breakdown?.satisfiedWeight ??
    quality?.earnedWeight ??
    0;
  const scoreHalved = breakdown?.scoreHalved ?? quality?.halved ?? false;
  const blankReason = breakdown?.blankReason ?? quality?.blankReason ?? null;
  const blankReasonText =
    effectiveScore == null
      ? blankReason
        ? dataQualityBlankReasonLabel[blankReason]
        : dataQualityBlankReasonLabel.not_checked
      : null;

  const missingCount = checks.filter((check) => check.state === "gap").length;
  const passedCount = checks.filter(
    (check) => check.state === "satisfied",
  ).length;
  const exemptCount = checks.filter(
    (check) => check.state === "excepted",
  ).length;
  const countParts = [
    missingCount > 0 ? `${missingCount} missing` : null,
    passedCount > 0 ? `${passedCount} passed` : null,
    exemptCount > 0 ? `${exemptCount} exempt` : null,
  ].filter(Boolean);

  return (
    <div className="grid max-w-3xl gap-3 text-sm">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        {effectiveScore != null ? (
          <span className="font-mono font-medium text-foreground-strong tabular-nums">
            {effectiveScore} of 100
          </span>
        ) : (
          <span className="font-medium text-foreground-strong">
            {blankReasonText}
          </span>
        )}
        {countParts.length > 0 ? (
          <span className="text-muted-foreground">
            {countParts.join(" · ")}
          </span>
        ) : null}
      </div>
      {checks.length > 0 ? (
        <ul aria-label="Checklist" className="divide-y divide-hairline-soft">
          {checks.map((check) => {
            const missing = check.state === "gap";
            return (
              <li key={check.check} className="grid min-w-0 gap-1 py-2">
                <div className="flex flex-wrap items-baseline gap-x-2">
                  <strong className="font-medium text-foreground-strong">
                    {check.label}
                  </strong>
                  <span
                    className={
                      missing ? "text-warning-ink" : "text-muted-foreground"
                    }
                  >
                    {missing ? "Missing" : "Passed"}
                  </span>
                  <span className="text-muted-foreground tabular-nums">
                    {check.weightLabel} · {check.weight}{" "}
                    {check.weight === 1 ? "point" : "points"}
                  </span>
                </div>
                {missing && check.description ? (
                  <p className="text-muted-foreground">{check.description}</p>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
      <p className="text-muted-foreground">
        {points > 0
          ? `${earned} of ${points} points${scoreHalved ? ", halved while an essential check is open" : ""}.`
          : effectiveScore === 100
            ? "100 of 100 · All applicable checks passed."
            : `${blankReasonText}.`}
      </p>
    </div>
  );
}
