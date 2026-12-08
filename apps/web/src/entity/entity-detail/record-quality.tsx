import {
  dataCheck,
  dataCheckPresentation,
  dataCheckAssessed,
  dataCheckKind,
  dataCheckLabel,
  type DataQuality,
  scoredEntities,
  type ScoredEntity,
} from "@cubby/schemas/data-quality";
import type { Entity } from "@cubby/schemas/entity";
import { shortcodeEntities } from "@cubby/schemas/entity-roster";
import type { ReadableFieldEnvelope } from "@cubby/schemas/field-envelope";
import type { FieldExplanationOutput } from "@cubby/schemas/field-explanation";
import { countLabel } from "@cubby/shared/pluralize";
import { MinusCircleIcon } from "@phosphor-icons/react/dist/csr/MinusCircle";
import { WarningCircleIcon } from "@phosphor-icons/react/dist/csr/WarningCircle";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { cn } from "cn";
import { createContext, useContext, useId, type ReactNode } from "react";

import { WhyValue } from "~/entity/fields/explanation/why-value";
import { recordSuggestionPage } from "~/entity/suggestions/queue/record-scope";
import { fieldExplanation } from "~/integrations/tanstack-query/generated/domains/fieldExplanation.gen";
import { suggestions } from "~/integrations/tanstack-query/generated/domains/suggestions.gen";
import { dataQualityStatusLabel } from "~/lib/data-quality-options";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { Ledger, LedgerCell, LedgerRow } from "~/ui/domain/ledger";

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
 * instead of after its label.
 */
export function QualityResult({
  check,
  aside = false,
}: {
  check: RecordQualityCheck;
  aside?: boolean;
}) {
  const Icon = check.state === "excepted" ? MinusCircleIcon : WarningCircleIcon;
  // A diagnostic gap stays quiet beside its evidence.
  const tone =
    check.state !== "gap" || (check.kind === "missing" && check.weight === 0)
      ? "text-muted-foreground"
      : check.kind === "defect"
        ? "text-destructive"
        : "text-warning-ink";
  const state =
    check.state === "excepted"
      ? "Accepted exception"
      : check.state === "gap"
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
      <span data-quality-label className={aside ? "min-w-0 flex-1" : undefined}>
        {check.label}
        {!aside && state ? ` · ${state}` : null}
        <span className="sr-only"> · {check.stateLabel}</span>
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
            >
              <LedgerCell slot="group">
                <div className="flex items-center justify-between gap-2">
                  <QualityResult check={check} />
                  <WhyValue
                    entity={context.entity}
                    id={context.id}
                    field="dataQuality"
                    label={check.label}
                    resolution={context.resolution}
                  />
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

/**
 * "N Suggestions would fix this": pending Suggestions on the record that
 * declare an impact on one of its unresolved checks, linked to the
 * Suggestions page scoped to the record.
 */
function SuggestionsImpactLink({
  entity,
  id,
  failing,
}: {
  entity: Entity;
  id: string;
  failing: readonly RecordQualityCheck[];
}) {
  const kind = shortcodeEntities.find((candidate) => candidate === entity);
  const checks = new Set(failing.map((check) => check.check));
  const list = useQuery({
    ...suggestions.list.queryOptions(recordSuggestionPage(id)),
    enabled: kind !== undefined && checks.size > 0,
  });
  const fixing =
    list.data?.items.filter((row) =>
      row.impact.some(
        (impact) =>
          impact.kind === "quality_check" &&
          impact.qualityCheck !== undefined &&
          checks.has(impact.qualityCheck),
      ),
    ).length ?? 0;
  if (!kind || fixing === 0) return null;
  return (
    <Link
      to="/work/handled"
      search={{ record: `${kind}:${id}` }}
      className="text-primary underline-offset-2 hover:underline"
    >
      {list.data?.next ? "At least " : ""}
      {countLabel(fixing, "Suggestion")} would fix this
    </Link>
  );
}

type RecordQualityProps = {
  entity: Entity;
  id: string;
  children: ReactNode;
  quality?: DataQuality | null;
  resolution?: ReadableFieldEnvelope;
  visibleFields?: readonly string[];
  visibleSections?: readonly string[];
  renderedSections?: readonly string[];
};

/** The record's quality read, for Needs you and the machinery column. */
interface QualityAssessment {
  entity: Entity;
  id: string;
  status?: DataQuality["status"];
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

/**
 * How the record is assessed and the Suggestions that would fix its open
 * checks; the heading above carries the counts.
 */
function QualityStatusLine() {
  const assessment = useContext(AssessmentContext);
  if (!assessment) return null;
  const { entity, id, attention, resolution } = assessment;
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
      <WhyValue
        entity={entity}
        id={id}
        field="dataQuality"
        label="Quality checks"
        resolution={resolution}
      />
      {attention.length > 0 ? (
        <SuggestionsImpactLink entity={entity} id={id} failing={attention} />
      ) : null}
    </div>
  );
}

function AssessedRecordQuality({
  entity,
  id,
  children,
  quality,
  resolution,
  visibleFields,
  visibleSections,
  renderedSections,
}: RecordQualityProps) {
  const prefix = useId();
  // The detail projection lists gaps and recorded exceptions; the full set
  // of applicable checks and their controls belongs to the explanation.
  const gaps = new Set(quality?.gaps.map((gap) => gap.check));
  const allChecks: RecordQualityCheck[] = [];
  for (const raw of new Set([
    ...gaps,
    ...(quality?.exceptions
      .filter((exception) => exception.state === "active")
      .map((exception) => exception.check) ?? []),
  ])) {
    const parsed = dataCheck.safeParse(raw);
    if (!parsed.success) continue;
    const check = parsed.data;
    const gap = gaps.has(check);
    const kind = dataCheckKind[check];
    allChecks.push({
      check,
      kind,
      label: dataCheckLabel[check],
      weight: dataCheckAssessed[check] ? 1 : 0,
      state: gap ? "gap" : "excepted",
      stateLabel: gap
        ? kind === "defect"
          ? "Defect"
          : "Missing data"
        : "Accepted exception",
    });
  }
  const placed = (check: RecordQualityCheck) => {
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
  // An unscored check only caps a record just short of 100, so it stays
  // beside its evidence rather than asking the member for anything here.
  const unresolved = allChecks.filter((check) => check.state === "gap");
  const attention = unresolved.filter(
    (check) => check.weight > 0 || check.kind === "defect",
  );
  const anchor = (check: RecordQualityCheck) => {
    const placement = placementOf(check);
    return placement && "field" in placement && placed(check)
      ? `${prefix}-field-${placement.field}`
      : `${prefix}-${check.check}`;
  };
  return (
    <QualityContext
      value={{
        entity,
        id,
        prefix,
        // Beside a field or a section: what fails and what was accepted.
        checks,
        resolution,
      }}
    >
      <AssessmentContext
        value={{
          entity,
          id,
          status: quality?.status,
          resolution,
          all: allChecks,
          checks,
          unresolved,
          attention,
          anchor,
        }}
      >
        {children}
      </AssessmentContext>
    </QualityContext>
  );
}

export function useQualityTally() {
  const assessment = useContext(AssessmentContext);
  if (!assessment) return null;
  return {
    label: assessment.status
      ? dataQualityStatusLabel(assessment.status)
      : "Waiting",
    gaps: assessment.unresolved.length,
    asking: assessment.attention.length > 0,
  };
}

export function QualityTally() {
  const tally = useQualityTally();
  return (
    <span className="inline-flex min-w-0 flex-wrap items-baseline gap-x-1.5">
      Quality
      {tally && (
        <span
          className={cn(
            "font-normal",
            tally.asking ? "text-warning-ink" : "text-muted-foreground",
          )}
        >
          {tally.gaps ? countLabel(tally.gaps, "gap") : tally.label}
        </span>
      )}
    </span>
  );
}

/**
 * The record's score as a bar: the weight its checks satisfy out of the
 * weight they expect, from the same explanation the What-If popover reads.
 * Nothing until that explanation answers — never an estimated score.
 */
function QualityMeter({ entity, id }: { entity: Entity; id: string }) {
  const hydrated = useHydrated();
  const query = useQuery({
    ...fieldExplanation.explain.queryOptions({
      entityKind: entity,
      entityId: id,
      field: "dataQuality",
      surface: "detail",
    }),
    enabled: hydrated,
  });
  const breakdown = query.data?.qualityBreakdown;
  if (!breakdown || breakdown.expectedWeight <= 0) return null;
  const percent = Math.round(
    (100 * Math.min(breakdown.satisfiedWeight, breakdown.expectedWeight)) /
      breakdown.expectedWeight,
  );
  return (
    <div data-quality-meter className="grid min-w-0 gap-1">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-muted-foreground">Data quality</span>
        <span className="font-mono text-xs font-semibold text-foreground-strong tabular-nums">
          {percent}%
        </span>
      </div>
      {/* The percentage above is the accessible reading; the bar draws it. */}
      <div
        aria-hidden="true"
        className="h-1.5 min-w-0 overflow-hidden rounded-full bg-well"
      >
        <div
          className={cn(
            "h-full rounded-full",
            percent >= 100
              ? "bg-positive"
              : percent >= 60
                ? "bg-info"
                : "bg-warning",
          )}
          style={{ width: `${percent}%` }}
        />
      </div>
    </div>
  );
}

/**
 * Gaps and recorded exceptions beside the link to the full assessment.
 */
export function RecordQualityChecks() {
  const assessment = useContext(AssessmentContext);
  const heading = useId();
  if (!assessment) return null;
  const { all, checks, attention, anchor } = assessment;
  const placed = new Set(checks);
  const asked = new Set(attention);
  // Checks without a field, section or Needs you row keep their anchor here.
  const anchoredHere = (check: RecordQualityCheck) =>
    !placed.has(check) && !asked.has(check);
  return (
    <section
      aria-labelledby={heading}
      data-record-quality
      className="grid min-w-0 gap-1"
    >
      <h3 id={heading} className="text-xs font-medium">
        <QualityTally />
      </h3>
      <QualityMeter entity={assessment.entity} id={assessment.id} />
      {all.length > 0 ? (
        <ul className="grid min-w-0 gap-0.5">
          {all.map((check) => (
            <li
              key={check.check}
              id={anchoredHere(check) ? anchor(check) : undefined}
              className="min-w-0"
            >
              <QualityResult check={check} aside />
            </li>
          ))}
        </ul>
      ) : null}
      <QualityStatusLine />
    </section>
  );
}

export function RecordQualityProvider(props: RecordQualityProps) {
  return isScored(props.entity) ? (
    <AssessedRecordQuality key={`${props.entity}:${props.id}`} {...props} />
  ) : (
    <>{props.children}</>
  );
}
