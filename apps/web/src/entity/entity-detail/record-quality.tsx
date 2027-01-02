import {
  dataCheck,
  qualityCheckStateLabel,
  dataCheckPresentation,
  dataCheckKind,
  dataCheckLabel,
  dataCheckWeight,
  dataQualityBlankReasonLabel,
  isProblemOnlyEntity,
  type DataQuality,
  scoredEntities,
  type ScoredEntity,
} from "@cubby/schemas/data-quality";
import type { Entity } from "@cubby/schemas/entity";
import {
  fieldEnvelopeFor,
  type ReadableFieldEnvelope,
} from "@cubby/schemas/field-envelope";
import type { FieldExplanationOutput } from "@cubby/schemas/field-explanation";
import { progressValueSchema } from "@cubby/schemas/progress";
import { PAGE_HEADER } from "@cubby/schemas/record-page";
import { runDisplayStatus, runStatusLabel } from "@cubby/schemas/run-fields";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useNavigate } from "@tanstack/react-router";
import { cn } from "cn";
import {
  createContext,
  useContext,
  useId,
  useMemo,
  type ReactNode,
} from "react";

import { segmentsFromQuality } from "~/entity/display/quality-segments";
import { readRecordField } from "~/entity/entity-references";
import { WhyValue } from "~/entity/fields/explanation/why-value";
import { dataQualityStatusLabel } from "~/lib/data-quality-options";
import { Ledger, LedgerCell, LedgerRow } from "~/ui/domain/ledger";
import { ErrorIcon } from "~/ui/icons/error.gen";
import { ExcludedIcon } from "~/ui/icons/excluded.gen";
import { SegmentedScoreBar } from "~/ui/machinery/score-contribution";

type Breakdown = NonNullable<FieldExplanationOutput["qualityBreakdown"]>;
export type RecordQualityCheck = Pick<
  Breakdown["checks"][number],
  "check" | "label" | "kind" | "weight" | "state" | "stateLabel"
>;
const EMPTY_CHECKS: readonly RecordQualityCheck[] = [];
const QualityContext = createContext<{
  entity: Entity;
  id: string;
  prefix: string;
  checks: readonly RecordQualityCheck[];
  resolution?: ReadableFieldEnvelope;
} | null>(null);
const scored = new Set<Entity>(scoredEntities);
export const isScored = (entity: Entity): entity is ScoredEntity =>
  scored.has(entity);

const placementOf = (check: RecordQualityCheck) => {
  const parsed = dataCheck.safeParse(check.check);
  return parsed.success ? dataCheckPresentation[parsed.data].placement : null;
};

/**
 * One check's result. `aside` sets an open check's state at the row's end
 * instead of after its label. `mark` leaves only the icon in view, beside an
 * empty value that already says the fact is missing.
 */
export function QualityResult({
  check,
  aside = false,
  mark = false,
  omitLabel = false,
}: {
  check: RecordQualityCheck;
  aside?: boolean;
  mark?: boolean;
  /** Hide the check's own label when its surrounding fact row already names it. */
  omitLabel?: boolean;
}) {
  const Icon = check.state === "excepted" ? ExcludedIcon : ErrorIcon;
  // A diagnostic gap stays quiet beside its evidence.
  const tone =
    check.state !== "gap" || (check.kind === "missing" && check.weight === 0)
      ? "text-muted-foreground"
      : check.kind === "defect"
        ? "text-destructive"
        : check.weight >= 3
          ? "text-urgency"
          : "text-warning-ink";
  const state =
    check.state === "excepted" || check.state === "gap"
      ? check.stateLabel
      : null;
  return (
    <span
      data-quality-state={check.state}
      className={cn(
        "min-w-0 items-start gap-1 text-xs",
        aside ? "flex w-full" : "inline-flex",
        tone,
      )}
      title={`${check.label} · ${check.stateLabel}`}
    >
      <Icon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
      <span
        data-quality-label
        className={mark ? "sr-only" : aside ? "min-w-0 flex-1" : undefined}
      >
        {omitLabel && state ? (
          <>
            <span className="sr-only">{check.label} · </span>
            {state}
          </>
        ) : (
          <>
            {check.label}
            {!aside && !mark && state ? (
              ` · ${state}`
            ) : (
              <span className="sr-only"> · {check.stateLabel}</span>
            )}
          </>
        )}
      </span>
      {aside && state ? (
        <span aria-hidden className="shrink-0">
          {state}
        </span>
      ) : null}
    </span>
  );
}

export function useFieldQuality(entity: Entity, id: string | undefined) {
  const context = useContext(QualityContext);
  return context?.entity === entity && context.id === id ? context : null;
}

export function fieldQualityChecks(
  checks: readonly RecordQualityCheck[],
  field: string,
) {
  return checks.filter((check) => {
    const placement = placementOf(check);
    return placement && "field" in placement && placement.field === field;
  });
}

function QualityCheckRows({
  checks,
}: {
  checks: readonly RecordQualityCheck[];
}) {
  const context = useContext(QualityContext);
  if (!context || checks.length === 0) return null;
  return (
    <div className="min-w-0">
      <Ledger>
        {checks.map((check) => (
          <LedgerRow
            key={check.check}
            id={`${context.prefix}-${check.check}`}
            tabIndex={-1}
            className="outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <LedgerCell slot="group">
              <div className="flex items-center justify-between gap-2">
                <QualityResult check={check} />
                <QualityWhy check={check} />
              </div>
            </LedgerCell>
          </LedgerRow>
        ))}
      </Ledger>
    </div>
  );
}

const failsStated = (
  { check, state }: RecordQualityCheck,
  stated: readonly string[],
) => state === "gap" && stated.includes(check);

/**
 * The named checks, beside the evidence of a section that draws no fact rows.
 * A failing check the section states itself is left to `QualityStatedChecks`.
 */
export function QualityOwnedChecks({
  checks,
  stated = [],
}: {
  checks: readonly string[];
  stated?: readonly string[];
}) {
  const context = useContext(QualityContext);
  return (
    <QualityCheckRows
      checks={
        context?.checks.filter(
          (check) =>
            checks.includes(check.check) && !failsStated(check, stated),
        ) ?? EMPTY_CHECKS
      }
    />
  );
}

/** The explanation of each failing check the section states in its own words. */
export function QualityStatedChecks({ stated }: { stated: readonly string[] }) {
  const context = useContext(QualityContext);
  return context?.checks
    .filter((check) => failsStated(check, stated))
    .map((check) => (
      <span
        key={check.check}
        id={`${context.prefix}-${check.check}`}
        tabIndex={-1}
        className="rounded-chip outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <QualityWhy check={check} />
      </span>
    ));
}

function QualityWhy({ check }: { check: RecordQualityCheck }) {
  const context = useContext(QualityContext);
  return context ? (
    <WhyValue
      entity={context.entity}
      id={context.id}
      field="dataQuality"
      label={check.label}
      focusCheck={check.check}
      resolution={context.resolution}
    />
  ) : null;
}

type RecordQualityProps = {
  entity: Entity;
  id: string;
  children: ReactNode;
  quality?: DataQuality | null;
  resolution?: ReadableFieldEnvelope;
  /** Resolved check -> owning section id for this surface (from `ResolvedRecordPage.quality`). */
  resolvedOwners: Readonly<Record<string, string | null>>;
  /** Sections on this surface that draw individual fact rows (`#prefix-field-<key>`). */
  fieldRowSections?: ReadonlySet<string>;
};

/** The record's quality read, for Needs you and the machinery column. */
interface QualityAssessment {
  entity: Entity;
  id: string;
  status?: DataQuality["status"];
  quality?: DataQuality | null;
  resolution?: ReadableFieldEnvelope;
  /** Gaps and recorded exceptions carried by the detail projection. */
  all: readonly RecordQualityCheck[];
  checks: readonly RecordQualityCheck[];
  unresolved: readonly RecordQualityCheck[];
  attention: readonly RecordQualityCheck[];
  anchor: (check: RecordQualityCheck) => string;
}

const AssessmentContext = createContext<QualityAssessment | null>(null);

/** Opens the check's anchor: its field or result row, opening what holds it. */
export function QualityIssueLink({
  check,
  anchor,
  className,
}: {
  check: RecordQualityCheck;
  anchor: string;
  className?: string;
}) {
  const navigate = useNavigate();
  return (
    <a
      href={`#${anchor}`}
      className={className}
      onClick={(event) => {
        event.preventDefault();
        void navigate({
          to: ".",
          search: true,
          hash: anchor,
          resetScroll: false,
          hashScrollIntoView: false,
        });
      }}
    >
      {check.label}
    </a>
  );
}

/**
 * The record's quality read for Needs you and the machinery column; null on an
 * entity whose records carry no checks.
 */
export function useQualityAssessment() {
  return useContext(AssessmentContext);
}

function AssessedRecordQuality({
  entity,
  id,
  children,
  quality,
  resolution,
  resolvedOwners,
  fieldRowSections,
}: RecordQualityProps) {
  const prefix = useId();
  const { qualityValue, assessment } = useMemo(() => {
    // The detail projection lists gaps and recorded exceptions; the full set
    // of applicable checks and their controls belongs to the explanation.
    const gaps = new Set(quality?.gaps.map((gap) => gap.check));
    const allChecks: RecordQualityCheck[] = [];
    const reasons = new Map(
      quality?.exceptions
        .filter((e) => e.state === "active")
        .map((e) => [e.check, e.reason]),
    );
    for (const raw of new Set([...gaps, ...reasons.keys()])) {
      const parsed = dataCheck.safeParse(raw);
      if (!parsed.success) continue;
      const check = parsed.data;
      const gap = gaps.has(check);
      const kind = dataCheckKind[check];
      allChecks.push({
        check,
        kind,
        label: dataCheckLabel[check],
        weight: dataCheckWeight[check],
        state: gap ? "gap" : "excepted",
        stateLabel: qualityCheckStateLabel(
          check,
          gap ? "gap" : "excepted",
          reasons.get(check),
        ),
      });
    }
    const placed = (check: RecordQualityCheck) => {
      const owner = resolvedOwners[check.check];
      return owner !== undefined && owner !== null && owner !== PAGE_HEADER;
    };
    const checks = allChecks.filter(placed);
    // Diagnostics stay beside their evidence. Defects always require attention.
    const unresolved = allChecks.filter((check) => check.state === "gap");
    const attention = unresolved.filter(
      (check) => check.weight > 0 || check.kind === "defect",
    );
    const anchor = (check: RecordQualityCheck) => {
      const placement = placementOf(check);
      const owner = resolvedOwners[check.check];
      if (
        owner &&
        placement &&
        "field" in placement &&
        fieldRowSections?.has(owner)
      ) {
        return `${prefix}-field-${placement.field}`;
      }
      return `${prefix}-${check.check}`;
    };
    return {
      qualityValue: {
        entity,
        id,
        prefix,
        // Beside a field or a section: what fails and what was accepted.
        checks,
        resolution,
      },
      assessment: {
        entity,
        id,
        status: quality?.status,
        quality,
        resolution,
        all: allChecks,
        checks,
        unresolved,
        attention,
        anchor,
      } satisfies QualityAssessment,
    };
  }, [
    entity,
    id,
    prefix,
    quality,
    resolution,
    resolvedOwners,
    fieldRowSections,
  ]);
  return (
    <QualityContext value={qualityValue}>
      <AssessmentContext value={assessment}>{children}</AssessmentContext>
    </QualityContext>
  );
}

type QualityReasonInput = Pick<
  DataQuality,
  | "status"
  | "passed"
  | "missing"
  | "exempt"
  | "score"
  | "blankReason"
  | "blankSummary"
  | "totalWeight"
>;

/** Applicable check count for a record's Checklist tab badge. */
export function recordCheckCount(
  entity: Entity,
  quality?: DataQuality | null,
): number | undefined {
  if (!isScored(entity) || !quality) return undefined;
  const base = quality.passed + quality.missing + quality.exempt;
  if (isProblemOnlyEntity(entity)) return base;
  const defects = quality.gaps.filter(({ kind }) => kind === "defect").length;
  return base + defects;
}

function isStaleQualityEnvelope(
  resolution?: ReadableFieldEnvelope | null,
): boolean {
  return (
    resolution?.result.kind === "cached" &&
    resolution.result.freshness === "stale"
  );
}

function runProgressReason(record: object, state: string): string {
  const progress = readRecordField(
    record,
    "progressMeter",
    progressValueSchema.nullish(),
  );
  if (!progress) return state;
  const completed =
    progress.total == null
      ? String(progress.done)
      : `${progress.done} of ${progress.total}`;
  return `${state} · ${completed} ${progress.unit} completed`;
}

/** A blank score explains the record's current state using its authorized detail. */
export function recordScoreReason(
  entity: Entity,
  record: object,
  quality?: Partial<QualityReasonInput> | null,
) {
  const blankSummary =
    quality?.score == null ? quality?.blankSummary?.trim() : undefined;
  if (blankSummary) return blankSummary;
  if (entity === "run") {
    const status =
      readRecordField(record, "displayStatus", runDisplayStatus.nullish()) ??
      readRecordField(record, "status", runDisplayStatus.nullish());
    const progress = readRecordField(
      record,
      "progressMeter",
      progressValueSchema.nullish(),
    );
    const state =
      progress?.stalled && status === "running"
        ? "Stalled"
        : status && status !== "completed"
          ? runStatusLabel(status)
          : quality?.blankReason
            ? dataQualityBlankReasonLabel[quality.blankReason]
            : quality?.status === "defect"
              ? dataQualityBlankReasonLabel.failed
              : dataQualityBlankReasonLabel.not_checked;
    return runProgressReason(record, state);
  }
  if (quality?.blankReason)
    return dataQualityBlankReasonLabel[quality.blankReason];
  if (quality?.status === "defect") return dataQualityBlankReasonLabel.failed;
  if (
    quality?.exempt &&
    (quality.totalWeight ?? (quality.passed ?? 0) + (quality.missing ?? 0)) ===
      0
  )
    return dataQualityBlankReasonLabel.all_exempt;
  return quality?.status === "not_assessed"
    ? dataQualityBlankReasonLabel.not_checked
    : dataQualityBlankReasonLabel.nothing_to_check;
}

export function qualityHealthSummary({
  problems,
  missing,
  exempt,
  status,
  score,
}: {
  problems: number;
  missing: number;
  exempt: number;
  status?: DataQuality["status"];
  score: number | null | undefined;
}): string {
  const health = [
    problems > 0 ? countLabel(problems, "problem") : null,
    missing > 0 ? `${missing} missing` : null,
    exempt > 0 ? `${exempt} exempt` : null,
  ].filter(Boolean);
  if (health.length > 0) return health.join(" · ");
  if (status === "defect" && score != null) return "Problem";
  return score != null ? "All checked" : "Checklist";
}

export function RecordScoreHeaderButton({
  score,
  reason,
  summary,
  problems: problemsProp,
  missing: missingProp,
  quality,
  onOpen,
}: {
  score: number | null | undefined;
  reason: string | null;
  summary: string;
  problems?: number;
  missing?: number;
  quality?: DataQuality | null;
  onOpen: () => void;
}) {
  const problems =
    problemsProp ??
    quality?.gaps.filter(({ kind }) => kind === "defect").length ??
    0;
  const missing = missingProp ?? quality?.missing ?? 0;
  const summaryTone =
    problems > 0
      ? "text-destructive"
      : missing > 0
        ? "text-warning-ink"
        : "text-link";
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
      <span
        className={cn(
          summaryTone,
          "underline decoration-transparent hover:decoration-current",
        )}
      >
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

function staleScoreState(
  entity: Entity,
  resolution: ReturnType<typeof fieldEnvelopeFor>,
  quality: DataQuality | null | undefined,
) {
  const problemOnly = isScored(entity) && isProblemOnlyEntity(entity);
  const hideStaleScore =
    isStaleQualityEnvelope(resolution) &&
    (problemOnly || entity === "run") &&
    quality?.score != null;
  return { problemOnly, hideStaleScore };
}

export function RecordHeaderScore({
  entity,
  record,
  quality,
  resolution,
  onOpen,
}: {
  entity: Entity;
  record: object;
  quality?: DataQuality | null;
  resolution?: ReadableFieldEnvelope;
  onOpen: () => void;
}) {
  const assessment = useContext(AssessmentContext);
  const qualityEnvelope =
    resolution ??
    assessment?.resolution ??
    fieldEnvelopeFor(record, "dataQuality");
  const { problemOnly, hideStaleScore } = staleScoreState(
    entity,
    qualityEnvelope,
    quality,
  );
  const runStatus =
    entity === "run"
      ? (readRecordField(record, "displayStatus", runDisplayStatus.nullish()) ??
        readRecordField(record, "status", runDisplayStatus.nullish()))
      : null;
  const uncompletedRun =
    entity === "run" && runStatus != null && runStatus !== "completed";
  const score = uncompletedRun || hideStaleScore ? null : quality?.score;
  const problems =
    quality?.gaps.filter(({ kind }) => kind === "defect").length ?? 0;
  const missing = problemOnly ? 0 : (quality?.missing ?? 0);
  const summary = qualityHealthSummary({
    problems,
    missing,
    exempt: quality?.exempt ?? 0,
    status: quality?.status,
    score,
  });
  const reason =
    score == null
      ? hideStaleScore && !uncompletedRun
        ? entity === "run"
          ? runProgressReason(record, "Updating")
          : "Updating"
        : recordScoreReason(entity, record, quality)
      : null;
  return (
    <RecordScoreHeaderButton
      score={score}
      reason={reason}
      summary={summary}
      problems={problems}
      missing={missing}
      quality={quality}
      onOpen={onOpen}
    />
  );
}

export function QualityTally() {
  const assessment = useContext(AssessmentContext);
  if (!assessment) return null;
  const { hideStaleScore } = staleScoreState(
    assessment.entity,
    assessment.resolution,
    assessment.quality,
  );
  const effectiveScore = hideStaleScore
    ? null
    : (assessment.quality?.score ?? null);
  const tally = {
    label: hideStaleScore
      ? "Updating"
      : assessment.status
        ? dataQualityStatusLabel(assessment.status)
        : "Waiting",
    quality: assessment.quality,
    gaps: assessment.unresolved.length,
    asking: assessment.attention.length > 0,
  };
  const label = (
    <span className="inline-flex min-w-0 flex-wrap items-baseline gap-x-1.5">
      {assessment.entity === "purchase" ? "Purchase quality" : "Quality"}
      <span
        className={cn(
          "font-normal",
          tally.quality?.status === "defect"
            ? "text-destructive"
            : tally.asking
              ? "text-warning-ink"
              : "text-muted-foreground",
        )}
      >
        {tally.quality && effectiveScore !== null
          ? `${effectiveScore}/100 · ${tally.quality.passed} of ${tally.quality.passed + tally.quality.missing} · `
          : tally.quality?.exempt
            ? "All exempt · "
            : null}
        {tally.quality?.exempt ? `${tally.quality.exempt} exempt · ` : null}
        {tally.quality?.status === "defect"
          ? "Problem"
          : tally.gaps
            ? countLabel(tally.gaps, "gap")
            : tally.label}
      </span>
      {tally.quality && effectiveScore !== null ? (
        // The trigger already reads the score; the bar is a glance.
        <span aria-hidden className="inline-flex w-16 self-center">
          <SegmentedScoreBar
            variant="mini"
            segments={segmentsFromQuality(tally.quality)}
            label={`Score ${effectiveScore} of 100 by check`}
          />
        </span>
      ) : null}
    </span>
  );
  return (
    <WhyValue
      entity={assessment.entity}
      id={assessment.id}
      surface="detail"
      field="dataQuality"
      label={
        assessment.entity === "purchase" ? "Purchase quality" : "Quality checks"
      }
      trigger={label}
      triggerClassName="flex min-h-7 min-w-0 items-center rounded-sm text-start text-xs hover:underline focus-visible:outline-2 focus-visible:outline-ring pointer-coarse:min-h-11"
      resolution={assessment.resolution}
      anchorFor={(key) => {
        const check = assessment.checks.find((item) => item.check === key);
        return check ? assessment.anchor(check) : undefined;
      }}
    />
  );
}

export function RecordQualityProvider(props: RecordQualityProps) {
  return isScored(props.entity) ? (
    <AssessedRecordQuality key={`${props.entity}:${props.id}`} {...props} />
  ) : (
    <>{props.children}</>
  );
}
