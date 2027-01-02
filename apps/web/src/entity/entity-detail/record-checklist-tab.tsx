import {
  dataExceptionReasonLabel,
  type DataQuality,
  isWaitingQualityReason,
} from "@cubby/schemas/data-quality";
import type { Entity } from "@cubby/schemas/entity";
import type { FieldExplanationOutput } from "@cubby/schemas/field-explanation";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";

import { WhyValue } from "~/entity/fields/explanation/why-value";
import { ShortcodeProse } from "~/entity/prose/shortcode-prose";
import { fieldExplanation } from "~/integrations/tanstack-query/generated/domains/fieldExplanation.gen";
import { QueryError } from "~/ui/primitives/error-display";

import {
  isScored,
  QualityIssueLink,
  recordScoreReason,
  useQualityAssessment,
} from "./record-quality";

export const CHECKLIST_TAB = "checklist";

type Breakdown = NonNullable<FieldExplanationOutput["qualityBreakdown"]>;
type Check = Breakdown["checks"][number];

function checkOrder(check: Check) {
  if (check.state === "excepted") return 3;
  if (check.state === "satisfied") return 2;
  return check.exception?.state === "active" &&
    isWaitingQualityReason(check.exception.reason, check.check)
    ? 1
    : 0;
}

const status = ["Missing", "Waiting for evidence", "Passed", "Exempt"];

function checkDetailText(
  check: Check,
  quality?: DataQuality | null,
): string | null {
  if (check.exception) {
    const reasonLabel = dataExceptionReasonLabel[check.exception.reason];
    return check.exception.note
      ? `${reasonLabel} · ${check.exception.note}`
      : reasonLabel;
  }
  return (
    quality?.gaps.find((gap) => gap.check === check.check)?.message ||
    check.description ||
    null
  );
}

export function RecordChecklistTab({
  entity,
  record,
  quality,
}: {
  entity: Entity;
  record: { id: string };
  quality?: DataQuality | null;
}) {
  const scored = isScored(entity);
  const assessment = useQualityAssessment();
  const query = useQuery({
    ...fieldExplanation.explain.queryOptions({
      entityKind: entity,
      entityId: record.id,
      field: "dataQuality",
      surface: "detail",
    }),
    enabled: scored,
  });
  if (!scored) {
    return (
      <p className="text-sm text-muted-foreground">
        {recordScoreReason(entity, record, quality)}.
      </p>
    );
  }
  if (query.isPending) return <output>Reading checklist…</output>;
  if (query.isError) return <QueryError query={query} title="Checklist" />;

  const breakdown = query.data.qualityBreakdown;
  const checks = breakdown
    ? [...breakdown.checks].sort(
        (a, b) => checkOrder(a) - checkOrder(b) || b.weight - a.weight,
      )
    : [];
  const points = breakdown?.totalWeight ?? breakdown?.expectedWeight ?? 0;
  const earned = breakdown?.earnedWeight ?? breakdown?.satisfiedWeight ?? 0;
  const effectiveQuality = breakdown ?? quality;
  const effectiveScore = breakdown ? breakdown.score : (quality?.score ?? null);
  const blankReasonText =
    effectiveScore == null
      ? recordScoreReason(entity, record, effectiveQuality)
      : null;

  const problemCount = checks.filter(
    (check) => checkOrder(check) === 0 && check.kind === "defect",
  ).length;
  const missingCount = checks.filter(
    (check) => checkOrder(check) === 0 && check.kind !== "defect",
  ).length;
  const waitingCount = checks.filter((check) => checkOrder(check) === 1).length;
  const passedCount = checks.filter((check) => checkOrder(check) === 2).length;
  const exemptCount = checks.filter((check) => checkOrder(check) === 3).length;
  const countParts = [
    problemCount > 0 ? countLabel(problemCount, "problem") : null,
    missingCount > 0 ? `${missingCount} missing` : null,
    waitingCount > 0 ? `${waitingCount} waiting` : null,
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
            const order = checkOrder(check);
            const problem = order === 0 && check.kind === "defect";
            const next = checkDetailText(check, quality);
            const placed = assessment?.checks.find(
              (candidate) => candidate.check === check.check,
            );
            return (
              <li key={check.check} className="grid min-w-0 gap-1 py-2">
                <div className="flex flex-wrap items-baseline gap-x-2">
                  {placed && assessment ? (
                    <QualityIssueLink
                      check={placed}
                      anchor={assessment.anchor(placed)}
                      className="font-medium text-foreground-strong hover:text-link hover:underline"
                    />
                  ) : (
                    <strong className="font-medium text-foreground-strong">
                      {check.label}
                    </strong>
                  )}
                  <span
                    className={
                      problem
                        ? "text-destructive"
                        : order === 0
                          ? "text-warning-ink"
                          : "text-muted-foreground"
                    }
                  >
                    {problem ? "Problem" : status[order]}
                  </span>
                  <span className="text-muted-foreground tabular-nums">
                    {check.weightLabel} · {check.weight}{" "}
                    {check.weight === 1 ? "point" : "points"}
                  </span>
                  {order < 2 || check.exception ? (
                    <WhyValue
                      entity={entity}
                      id={record.id}
                      field="dataQuality"
                      label={check.label}
                      focusCheck={check.check}
                      resolution={query.data.envelope}
                    />
                  ) : null}
                </div>
                {(order < 2 || check.exception) && next ? (
                  <p className="text-muted-foreground">
                    <ShortcodeProse>{next}</ShortcodeProse>
                  </p>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
      <p className="text-muted-foreground">
        {points > 0 && entity !== "run"
          ? `${earned} of ${points} points${breakdown?.scoreHalved ? ", halved while an essential check is open" : ""}${breakdown?.scoreCap === 99 ? ". Capped at 99 while a problem or exemption remains" : ""}.`
          : effectiveScore === 100
            ? entity === "run"
              ? "100 of 100 · Every check passed and the saved result was verified."
              : "100 of 100 · All applicable checks passed."
            : breakdown?.summary && breakdown.summary !== blankReasonText
              ? `${blankReasonText} · ${breakdown.summary}`
              : `${blankReasonText}.`}
      </p>
      {checks.some((check) => check.state === "gap") ? (
        <Link
          to="/work"
          search={{ record: record.id }}
          className="w-fit text-link hover:underline"
        >
          View work for this record
        </Link>
      ) : null}
    </div>
  );
}
