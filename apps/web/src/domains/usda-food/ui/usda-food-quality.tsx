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

import { ChecklistTabShell } from "~/entity/entity-detail/record-checklist-tab";
import {
  qualityHealthSummary,
  RecordScoreHeaderButton,
} from "~/entity/entity-detail/record-quality";
import { fieldExplanation } from "~/integrations/tanstack-query/generated/domains/fieldExplanation.gen";
import { WarningIcon } from "~/ui/icons/warning.gen";
import { QueryError } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";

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
  const summary = qualityHealthSummary({
    problems,
    missing: quality?.missing ?? 0,
    exempt: quality?.exempt ?? 0,
    score,
  });
  const reason =
    score == null
      ? quality?.blankReason
        ? dataQualityBlankReasonLabel[quality.blankReason]
        : dataQualityBlankReasonLabel.not_checked
      : null;

  return (
    <RecordScoreHeaderButton
      score={score}
      reason={reason}
      summary={summary}
      quality={quality}
      onOpen={onOpen}
    />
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

  if (query.isPending && !quality) {
    return <LoadingLine label="Reading checklist…" />;
  }
  if (query.isError && !quality) {
    return <QueryError query={query} title="Checklist" />;
  }

  const breakdown = query.data?.qualityBreakdown;
  const checks = [
    ...(breakdown?.checks ?? fallbackChecksFromQuality(quality)),
  ].sort((a, b) => checkOrder(a) - checkOrder(b) || b.weight - a.weight);

  const effectiveScore = breakdown ? breakdown.score : (quality?.score ?? null);
  const points = breakdown?.totalWeight ?? quality?.totalWeight ?? 0;
  const earned = breakdown?.earnedWeight ?? quality?.earnedWeight ?? 0;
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

  const footerText =
    points > 0
      ? `${earned} of ${points} points${scoreHalved ? ", halved while an essential check is open" : ""}.`
      : effectiveScore === 100
        ? "100 of 100 · All applicable checks passed."
        : blankReasonText
          ? `${blankReasonText}.`
          : "Score unavailable.";

  return (
    <ChecklistTabShell
      score={effectiveScore}
      blankReasonText={blankReasonText}
      counts={{
        missing: missingCount,
        passed: passedCount,
        exempt: exemptCount,
      }}
      hasChecks={checks.length > 0}
      footer={footerText}
    >
      {checks.map((check) => {
        const missing = check.state === "gap";
        const exempt = check.state === "excepted";
        return (
          <li key={check.check} className="grid min-w-0 gap-1 py-2">
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <strong className="font-medium text-foreground-strong">
                {check.label}
              </strong>
              <span
                className={
                  missing
                    ? "inline-flex items-center gap-1 text-warning-ink"
                    : "text-muted-foreground"
                }
              >
                {missing ? (
                  <>
                    <WarningIcon className="size-3 shrink-0" aria-hidden />
                    Missing
                  </>
                ) : exempt ? (
                  "Exempt"
                ) : (
                  "Passed"
                )}
              </span>
              <span className="text-muted-foreground tabular-nums">
                {check.weightLabel} · {countLabel(check.weight, "point")}
              </span>
            </div>
            {missing && check.description ? (
              <p className="text-muted-foreground">{check.description}</p>
            ) : null}
          </li>
        );
      })}
    </ChecklistTabShell>
  );
}
