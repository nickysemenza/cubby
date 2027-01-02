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
import type { ReactNode } from "react";

import { WhyValue } from "~/entity/fields/explanation/why-value";
import { ShortcodeProse } from "~/entity/prose/shortcode-prose";
import { fieldExplanation } from "~/integrations/tanstack-query/generated/domains/fieldExplanation.gen";
import { QueryError } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";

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

export function ChecklistTabShell({
  score,
  blankReasonText,
  counts,
  hasChecks,
  footer,
  afterFooter,
  children,
}: {
  score: number | null;
  blankReasonText: string | null;
  counts: {
    problem?: number;
    missing?: number;
    waiting?: number;
    passed?: number;
    exempt?: number;
  };
  hasChecks: boolean;
  footer: ReactNode;
  afterFooter?: ReactNode;
  children?: ReactNode;
}) {
  const countParts = [
    counts.problem ? countLabel(counts.problem, "problem") : null,
    counts.missing ? `${counts.missing} missing` : null,
    counts.waiting ? `${counts.waiting} waiting` : null,
    counts.passed ? `${counts.passed} passed` : null,
    counts.exempt ? `${counts.exempt} exempt` : null,
  ].filter((part): part is string => part !== null);

  return (
    <div className="grid max-w-3xl gap-3 text-sm">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        {score != null ? (
          <span className="font-mono font-medium text-foreground-strong tabular-nums">
            {score} of 100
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
      {hasChecks ? (
        <ul aria-label="Checklist" className="divide-y divide-hairline-soft">
          {children}
        </ul>
      ) : null}
      <p className="text-muted-foreground">{footer}</p>
      {afterFooter}
    </div>
  );
}

type ChecklistCheck = NonNullable<
  NonNullable<
    Awaited<ReturnType<typeof fieldExplanation.explain.queryOptions>["queryFn"]>
  > extends never
    ? never
    : Parameters<typeof checkOrder>[0]
>;

function summarizeChecklistCounts(checks: readonly ChecklistCheck[]) {
  const counts = { problem: 0, missing: 0, waiting: 0, passed: 0, exempt: 0 };
  for (const check of checks) {
    const order = checkOrder(check);
    if (order === 0) {
      if (check.kind === "defect") counts.problem += 1;
      else counts.missing += 1;
    } else if (order === 1) {
      counts.waiting += 1;
    } else if (order === 2) {
      counts.passed += 1;
    } else if (order === 3) {
      counts.exempt += 1;
    }
  }
  return counts;
}

function formatChecklistFooter(params: {
  entity: Entity;
  points: number;
  earned: number;
  effectiveScore: number | null;
  blankReasonText: string | null;
  breakdown?: {
    scoreHalved?: boolean | null;
    scoreCap?: number | null;
    summary?: string | null;
  } | null;
}): string {
  const { entity, points, earned, effectiveScore, blankReasonText, breakdown } =
    params;
  if (points > 0 && entity !== "run") {
    const halved = breakdown?.scoreHalved
      ? ", halved while an essential check is open"
      : "";
    const capped =
      breakdown?.scoreCap === 99
        ? ". Capped at 99 while a problem or exemption remains"
        : "";
    return `${earned} of ${points} points${halved}${capped}.`;
  }
  if (effectiveScore === 100) {
    return entity === "run"
      ? "100 of 100 · Every check passed and the saved result was verified."
      : "100 of 100 · All applicable checks passed.";
  }
  const footerLead =
    blankReasonText ??
    (effectiveScore != null ? `${effectiveScore} of 100` : null);
  if (!footerLead) return breakdown?.summary ?? "";
  if (breakdown?.summary && breakdown.summary !== footerLead) {
    return `${footerLead} · ${breakdown.summary}`;
  }
  return `${footerLead}.`;
}

function ChecklistRow({
  check,
  entity,
  recordId,
  quality,
  assessment,
  resolution,
}: {
  check: ChecklistCheck;
  entity: Entity;
  recordId: string;
  quality?: DataQuality | null;
  assessment: ReturnType<typeof useQualityAssessment>;
  resolution: Parameters<typeof WhyValue>[0]["resolution"];
}) {
  const order = checkOrder(check);
  const problem = order === 0 && check.kind === "defect";
  const next = checkDetailText(check, quality);
  const placed = assessment?.checks.find(
    (candidate) => candidate.check === check.check,
  );
  const showDetail = order < 2 || check.exception;
  const statusClassName = problem
    ? "text-destructive"
    : order === 0
      ? "text-warning-ink"
      : "text-muted-foreground";

  return (
    <li className="grid min-w-0 gap-1 py-2">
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
        <span className={statusClassName}>
          {problem ? "Problem" : status[order]}
        </span>
        <span className="text-muted-foreground tabular-nums">
          {check.weightLabel} · {check.weight}{" "}
          {check.weight === 1 ? "point" : "points"}
        </span>
        {showDetail ? (
          <span className="ms-auto inline-flex shrink-0 items-center">
            <WhyValue
              entity={entity}
              id={recordId}
              field="dataQuality"
              label={check.label}
              focusCheck={check.check}
              resolution={resolution}
            />
          </span>
        ) : null}
      </div>
      {showDetail && next ? (
        <p className="text-muted-foreground">
          <ShortcodeProse>{next}</ShortcodeProse>
        </p>
      ) : null}
    </li>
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
  if (query.isPending) return <LoadingLine label="Reading checklist…" />;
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

  return (
    <ChecklistTabShell
      score={effectiveScore}
      blankReasonText={blankReasonText}
      counts={summarizeChecklistCounts(checks)}
      hasChecks={checks.length > 0}
      footer={formatChecklistFooter({
        entity,
        points,
        earned,
        effectiveScore,
        blankReasonText,
        breakdown,
      })}
      afterFooter={
        checks.some((check) => check.state === "gap") ? (
          <Link
            to="/work"
            search={{ record: record.id }}
            className="w-fit text-link hover:underline"
          >
            View work for this record
          </Link>
        ) : null
      }
    >
      {checks.map((check) => (
        <ChecklistRow
          key={check.check}
          check={check}
          entity={entity}
          recordId={record.id}
          quality={quality}
          assessment={assessment}
          resolution={query.data.envelope}
        />
      ))}
    </ChecklistTabShell>
  );
}
