import {
  dataCheck,
  qualityCheckStateLabel,
  dataCheckPresentation,
  dataCheckKind,
  dataCheckLabel,
  dataCheckWeight,
  type DataQuality,
  scoredEntities,
  type ScoredEntity,
} from "@cubby/schemas/data-quality";
import type { Entity } from "@cubby/schemas/entity";
import type { ReadableFieldEnvelope } from "@cubby/schemas/field-envelope";
import type { FieldExplanationOutput } from "@cubby/schemas/field-explanation";
import { PAGE_HEADER } from "@cubby/schemas/record-page";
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
const isScored = (entity: Entity): entity is ScoredEntity => scored.has(entity);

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
            {!aside && !mark && state ? ` · ${state}` : null}
            <span className="sr-only"> · {check.stateLabel}</span>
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
      {checks.length > 0 ? (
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
      ) : null}
    </div>
  );
}

/**
 * A section's failing checks and accepted exceptions, beside the evidence the
 * section owns. The explanation lists every applicable check.
 */
export function QualitySectionChecks({ section }: { section: string }) {
  const context = useContext(QualityContext);
  const checks =
    context?.checks.filter((check) => {
      const placement = placementOf(check);
      return (
        placement && "section" in placement && placement.section === section
      );
    }) ?? EMPTY_CHECKS;
  return <QualityCheckRows checks={checks} />;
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
  resolvedOwners?: Readonly<Record<string, string | null>>;
  /** Sections on this surface that draw individual fact rows (`#prefix-field-<key>`). */
  fieldRowSections?: ReadonlySet<string>;
  visibleFields?: readonly string[];
  visibleSections?: readonly string[];
  renderedSections?: readonly string[];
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
  visibleFields,
  visibleSections,
  renderedSections,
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
      if (resolvedOwners !== undefined) {
        const owner = resolvedOwners[check.check];
        return owner !== undefined && owner !== null && owner !== PAGE_HEADER;
      }
      const placement = placementOf(check);
      if (!placement) return false;
      if ("field" in placement)
        return !visibleFields || visibleFields.includes(placement.field);
      return (
        (!visibleSections || visibleSections.includes(placement.section)) &&
        (!renderedSections || renderedSections.includes(placement.section))
      );
    };
    const checks = allChecks.filter(placed);
    // Diagnostics stay beside their evidence. Defects always require attention.
    const unresolved = allChecks.filter((check) => check.state === "gap");
    const attention = unresolved.filter(
      (check) => check.weight > 0 || check.kind === "defect",
    );
    const anchor = (check: RecordQualityCheck) => {
      const placement = placementOf(check);
      if (resolvedOwners !== undefined) {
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
      }
      return placement && "field" in placement && placed(check)
        ? `${prefix}-field-${placement.field}`
        : `${prefix}-${check.check}`;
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
    visibleFields,
    visibleSections,
    renderedSections,
  ]);
  return (
    <QualityContext value={qualityValue}>
      <AssessmentContext value={assessment}>{children}</AssessmentContext>
    </QualityContext>
  );
}

function useQualityTally() {
  const assessment = useContext(AssessmentContext);
  if (!assessment) return null;
  return {
    label: assessment.status
      ? dataQualityStatusLabel(assessment.status)
      : "Waiting",
    quality: assessment.quality,
    gaps: assessment.unresolved.length,
    asking: assessment.attention.length > 0,
  };
}

export function QualityTally() {
  const tally = useQualityTally();
  const assessment = useContext(AssessmentContext);
  if (!assessment || !tally) return null;
  const label = (
    <span className="inline-flex min-w-0 flex-wrap items-baseline gap-x-1.5">
      Quality
      {tally && (
        <span
          className={cn(
            "font-normal",
            tally.asking ? "text-warning-ink" : "text-muted-foreground",
          )}
        >
          {tally.quality && tally.quality.score !== null
            ? `${tally.quality.score}/100 · ${tally.quality.passed} of ${tally.quality.passed + tally.quality.missing} · `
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
      )}
      {tally.quality && tally.quality.score !== null ? (
        // The trigger already reads the score; the bar is a glance.
        <span aria-hidden className="inline-flex w-16 self-center">
          <SegmentedScoreBar
            variant="mini"
            segments={segmentsFromQuality(tally.quality)}
            label={`Score ${tally.quality.score} of 100 by check`}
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
      label="Quality checks"
      trigger={label}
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
