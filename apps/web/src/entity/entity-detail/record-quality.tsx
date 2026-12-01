import {
  dataCheck,
  dataCheckPresentation,
  dataChecksByEntity,
  scoredEntities,
  type ScoredEntity,
} from "@cubby/schemas/data-quality";
import type { Entity } from "@cubby/schemas/entity";
import { shortcodeEntities } from "@cubby/schemas/entity-roster";
import type { FieldExplanationOutput } from "@cubby/schemas/field-explanation";
import { countLabel } from "@cubby/shared/pluralize";
import { CheckIcon } from "@phosphor-icons/react/dist/csr/Check";
import { MinusCircleIcon } from "@phosphor-icons/react/dist/csr/MinusCircle";
import { WarningCircleIcon } from "@phosphor-icons/react/dist/csr/WarningCircle";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import {
  createContext,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { WhyValue } from "~/entity/fields/explanation/why-value";
import { recordSuggestionScope } from "~/entity/suggestions/queue/record-scope";
import { fieldExplanation } from "~/integrations/tanstack-query/generated/domains/fieldExplanation.gen";
import { suggestions } from "~/integrations/tanstack-query/generated/domains/suggestions.gen";
import { ErrorDisplay } from "~/ui/feedback/error-display";
import { useHydrated } from "~/ui/hooks/use-hydrated";
import { Disclosure } from "~/ui/layout/disclosure";
import { Button } from "~/ui/primitives/button";
import { Ledger, LedgerCell, LedgerRow } from "~/ui/records/ledger";

type Breakdown = NonNullable<FieldExplanationOutput["qualityBreakdown"]>;
export type RecordQualityCheck = Breakdown["checks"][number];
const EMPTY_CHECKS: readonly RecordQualityCheck[] = [];
const QualityContext = createContext<{
  entity: Entity;
  id: string;
  prefix: string;
  checks: readonly RecordQualityCheck[];
  resolution?: FieldExplanationOutput["envelope"];
} | null>(null);
const scored = new Set<Entity>(scoredEntities);
const isScored = (entity: Entity): entity is ScoredEntity => scored.has(entity);

const placementOf = (check: RecordQualityCheck) => {
  const parsed = dataCheck.safeParse(check.check);
  return parsed.success ? dataCheckPresentation[parsed.data].placement : null;
};

export function QualityResult({ check }: { check: RecordQualityCheck }) {
  const Icon =
    check.state === "satisfied"
      ? CheckIcon
      : check.state === "excepted"
        ? MinusCircleIcon
        : WarningCircleIcon;
  // A satisfied check stays visible without asking for attention; a diagnostic
  // gap reads no louder.
  const tone =
    check.state !== "gap" || (check.kind === "missing" && check.weight === 0)
      ? "text-muted-foreground"
      : check.kind === "defect"
        ? "text-destructive"
        : "text-warning-ink";
  return (
    <span
      data-quality-state={check.state}
      className={`inline-flex min-w-0 items-start gap-1 text-xs ${tone}`}
      title={`${check.label} · ${check.stateLabel}`}
    >
      <Icon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
      <span data-quality-label>
        {check.label}
        {check.state === "excepted"
          ? " · Accepted exception"
          : check.state === "gap"
            ? ` · ${check.stateLabel}`
            : null}
        <span className="sr-only"> · {check.stateLabel}</span>
      </span>
    </span>
  );
}

export function useFieldQuality(entity: Entity, id: string | undefined) {
  const context = useContext(QualityContext);
  return context?.entity === entity && context.id === id ? context : null;
}

/**
 * The fields the entity's declared checks place a result on. Read from the
 * declarations, not the record's quality read, so a fact placed by it never
 * moves when that read lands after the member opened its editor.
 */
export function qualityCheckedFields(entity: Entity): ReadonlySet<string> {
  if (!isScored(entity)) return new Set();
  return new Set(
    dataChecksByEntity[entity].options.flatMap((check) => {
      const placement = dataCheckPresentation[check].placement;
      return "field" in placement ? [placement.field] : [];
    }),
  );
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
 * section owns. Satisfied checks read behind the Properties rail's quality
 * line.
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

/** Sections the record's evaluated checks place, in check order. */
export function useQualityCheckSections() {
  const context = useContext(QualityContext);
  return [
    ...new Set(
      (context?.checks ?? EMPTY_CHECKS).flatMap((check) => {
        const placement = placementOf(check);
        return placement && "section" in placement ? [placement.section] : [];
      }),
    ),
  ];
}

/** Enough rows to cover one record's pending Suggestions, impact first. */
const IMPACT_READ_LIMIT = 100;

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
    ...suggestions.list.queryOptions({
      ...recordSuggestionScope(id),
      sort: [{ orderBy: "impact", direction: "desc" }],
      limit: IMPACT_READ_LIMIT,
    }),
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
      to="/work/suggestions"
      search={{ record: `${kind}:${id}` }}
      className="text-primary underline-offset-2 hover:underline"
    >
      {countLabel(fixing, "Suggestion")} would fix this
    </Link>
  );
}

type RecordQualityProps = {
  entity: Entity;
  id: string;
  children: ReactNode;
  visibleFields?: readonly string[];
  visibleSections?: readonly string[];
  renderedSections?: readonly string[];
};

/** What the record's quality read says, for Needs you and the quality line. */
interface QualityAssessment {
  entity: Entity;
  id: string;
  query: ReturnType<typeof useFieldExplanation>;
  /** Every check the read evaluated, placed on this surface or not. */
  all: readonly RecordQualityCheck[];
  checks: readonly RecordQualityCheck[];
  orphaned: readonly RecordQualityCheck[];
  unresolved: readonly RecordQualityCheck[];
  attention: readonly RecordQualityCheck[];
  anchor: (check: RecordQualityCheck) => string;
}

const AssessmentContext = createContext<QualityAssessment | null>(null);

function useFieldExplanation(entity: Entity, id: string) {
  const hydrated = useHydrated();
  return useQuery({
    ...fieldExplanation.explain.queryOptions({
      entityKind: entity,
      entityId: id,
      field: "dataQuality",
      surface: "detail",
    }),
    enabled: hydrated,
  });
}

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
 * The record's quality read for Needs you and the quality line; null on an
 * entity whose records carry no checks.
 */
export function useQualityAssessment() {
  return useContext(AssessmentContext);
}

/**
 * The counts, how the record is assessed, and the Suggestions that would fix
 * its open checks.
 */
function QualityStatusLine() {
  const assessment = useContext(AssessmentContext);
  if (!assessment) return null;
  const { entity, id, query, all, unresolved, attention } = assessment;
  if (query.isPending)
    return (
      <output className="text-xs text-muted-foreground">
        Loading quality checks…
      </output>
    );
  if (query.isError)
    return (
      <div>
        <ErrorDisplay error={query.error} title="quality checks" />
        <Button
          size="xs"
          variant="outline"
          onClick={() => void query.refetch()}
        >
          Retry quality checks
        </Button>
      </div>
    );
  const breakdown = query.data?.qualityBreakdown;
  if (!breakdown) return null;
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
      <span>
        {breakdown.status === "not_assessed"
          ? "Quality not assessed"
          : `${all.filter((check) => check.state === "satisfied").length} satisfied · ${unresolved.length} unresolved · ${all.filter((check) => check.state === "excepted").length} accepted exceptions`}
      </span>
      <WhyValue
        entity={entity}
        id={id}
        field="dataQuality"
        label="Quality checks"
        resolution={query.data?.envelope}
      />
      {attention.length > 0 ? (
        <SuggestionsImpactLink entity={entity} id={id} failing={attention} />
      ) : null}
    </div>
  );
}

/**
 * The sections holding an open check (a gap of any weight), which open as
 * cards: the section a check is placed in on this surface.
 */
export function useQualityGapSections() {
  const assessment = useContext(AssessmentContext);
  return new Set(
    (assessment?.unresolved ?? EMPTY_CHECKS).flatMap((check) => {
      const placement = placementOf(check);
      return placement &&
        "section" in placement &&
        assessment?.checks.includes(check)
        ? [placement.section]
        : [];
    }),
  );
}

function AssessedRecordQuality({
  entity,
  id,
  children,
  visibleFields,
  visibleSections,
  renderedSections,
}: RecordQualityProps) {
  const prefix = useId();
  const result = useFieldExplanation(entity, id);
  const breakdown = result.data?.qualityBreakdown;
  // The summary covers every check, so the counts and issue links do too; a
  // check this surface does not place keeps its result in a fallback list.
  const allChecks = breakdown?.checks ?? EMPTY_CHECKS;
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
  const orphaned = allChecks.filter((check) => !placed(check));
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
        checks: checks.filter((check) => check.state !== "satisfied"),
        resolution: result.data?.envelope,
      }}
    >
      <AssessmentContext
        value={{
          entity,
          id,
          query: result,
          all: allChecks,
          checks,
          orphaned,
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

/**
 * Open state for a closed disclosure that holds anchors: it opens when the
 * URL hash names an element inside it, so a link to a folded check or
 * property lands on it. The body stays mounted so those anchors exist.
 */
export function useOpenForHash<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [open, setOpen] = useState(false);
  const hash = useRouterState({ select: (state) => state.location.hash });
  useEffect(() => {
    if (!hash || !ref.current) return;
    if (ref.current.querySelector(`[id="${CSS.escape(hash)}"]`)) setOpen(true);
  }, [hash]);
  return { ref, open, setOpen };
}

/**
 * "Quality 86 · 12 checks" at the foot of Properties: closed, it is one line;
 * open, it lists every check with its result, then the counts and how the
 * record is assessed. Failing checks and accepted exceptions also read beside
 * their field or section. Absent on an entity whose records carry no checks.
 */
export function RecordQualityLine() {
  const assessment = useContext(AssessmentContext);
  const disclosure = useOpenForHash<HTMLDivElement>();
  if (!assessment) return null;
  const { all, checks, attention, query, anchor } = assessment;
  const placed = new Set(checks);
  const asked = new Set(attention);
  // A result drawn nowhere else keeps its anchor here: a satisfied section
  // check, and a check this surface places nowhere that Needs you does not
  // list. A field's check anchors to the field's row.
  const anchoredHere = (check: RecordQualityCheck) =>
    placed.has(check)
      ? check.state === "satisfied" && !anchor(check).includes("-field-")
      : !asked.has(check);
  const score = query.data?.qualityBreakdown?.score;
  return (
    <div ref={disclosure.ref} data-record-quality className="min-w-0 text-xs">
      <Disclosure
        keepMounted
        open={disclosure.open}
        onOpenChange={disclosure.setOpen}
        summary={
          <span className="inline-flex items-center gap-1 text-xs font-normal text-muted-foreground">
            {query.isPending ? (
              "Loading quality checks…"
            ) : (
              <>
                Quality
                {typeof score === "number" ? (
                  <span className="font-mono text-foreground tabular-nums">
                    {Math.round(score)}
                  </span>
                ) : null}
                <span aria-hidden>·</span>
                <span>{countLabel(all.length, "check")}</span>
              </>
            )}
          </span>
        }
      >
        <ul className="min-w-0 py-1">
          {all.map((check) => (
            <li
              key={check.check}
              id={anchoredHere(check) ? anchor(check) : undefined}
              className="py-0.5"
            >
              <QualityResult check={check} />
            </li>
          ))}
        </ul>
        <QualityStatusLine />
      </Disclosure>
    </div>
  );
}

export function RecordQualityProvider(props: RecordQualityProps) {
  return isScored(props.entity) ? (
    <AssessedRecordQuality key={`${props.entity}:${props.id}`} {...props} />
  ) : (
    <>{props.children}</>
  );
}
