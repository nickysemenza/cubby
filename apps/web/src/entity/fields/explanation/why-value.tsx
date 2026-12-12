import {
  dataCheck,
  dataCheckPresentation,
  scoredEntities,
  dataQualityGap,
  dataQualityException,
} from "@cubby/schemas/data-quality";
import type { Entity } from "@cubby/schemas/entity";
import { fieldDecisionOf, fieldValueOf } from "@cubby/schemas/field-envelope";
import type { ReadableFieldEnvelope } from "@cubby/schemas/field-envelope";
import {
  fieldExplanationInput,
  type FieldExplanationOutput,
} from "@cubby/schemas/field-explanation";
import { parseShortcode } from "@cubby/shared";
import { InfoIcon } from "@phosphor-icons/react/dist/csr/Info";
import { XIcon } from "@phosphor-icons/react/dist/csr/X";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { z } from "zod";

import {
  contributionOf,
  segmentsFromBreakdown,
} from "~/entity/display/quality-segments";
import { ExceptionControls } from "~/entity/fields/field-explanation-exception";
import { useEntityMetadata } from "~/entity/metadata";
import { useListQuery } from "~/entity/table/list-query-context";
import { entityRipple } from "~/integrations/tanstack-query/cache-tags";
import { fieldExplanation } from "~/integrations/tanstack-query/generated/domains/fieldExplanation.gen";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import { dataQualityStatusLabel } from "~/lib/data-quality-options";
import { DateDisplay } from "~/ui/data-ink/date-display";
import { CELL_RAIL_BUTTON_CLASS } from "~/ui/data-ink/table/cell-frame";
import { Facts } from "~/ui/domain/facts";
import { Ledger, LedgerCell, LedgerRow } from "~/ui/domain/ledger";
import {
  ProvenanceGlyph,
  provenanceKindOf,
} from "~/ui/machinery/provenance-glyph";
import {
  ContributionLedger,
  ContributionRow,
  formatPoints,
  pointsPerCheck,
  SegmentedScoreBar,
} from "~/ui/machinery/score-contribution";
import { SourceStack } from "~/ui/machinery/source-stack";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import JsonRenderer from "~/ui/primitives/json-renderer";
import {
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from "~/ui/primitives/popover";
import {
  Disclosure,
  DisclosureBody,
  DisclosureRoot,
  DisclosureTrigger,
} from "~/ui/surfaces/disclosure";
import { usePanelDrill } from "~/ui/surfaces/panel-drill";
import { Stack } from "~/ui/surfaces/stack";

import { FieldChain } from "./decision-chain";
import {
  ExplanationEntityLink,
  ReadableExplanationValue,
  sectionLabelClassName,
  type ExplanationSource,
  type ExplanationValue,
} from "./explanation-primitives";
import { ImageChain } from "./image-chain";
import { ResolutionEvidence } from "./resolution-evidence";

const explanationSourceKey = (source: ExplanationSource): string =>
  [
    source.label,
    source.entity?.entityKind ?? "value",
    source.entity?.entityId ?? JSON.stringify(source.value),
  ].join(":");

/** Check rows already own the owner's gap and exception facts; related
 * records remain evidence rather than owner score deductions. */
function ownCheckFact(value: ExplanationValue, data: FieldExplanationOutput) {
  const fact = dataQualityGap.safeParse(value);
  const exception = fact.success ? null : dataQualityException.safeParse(value);
  const parsed = fact.success
    ? fact.data
    : exception?.success
      ? exception.data
      : null;
  return (
    parsed !== null &&
    parsed.targetId === data.subject.entityId &&
    parsed.targetType === data.subject.entityKind &&
    data.qualityBreakdown?.checks.some((check) => check.check === parsed.check)
  );
}

function visibleSources(data: FieldExplanationOutput) {
  const provenance = fieldDecisionOf(data.envelope)?.provenance;
  const named =
    provenance?.kind === "inherited" || provenance?.kind === "default"
      ? provenance.source
      : null;
  return data.sources.flatMap((source) => {
    if (
      named &&
      source.value === null &&
      source.entity?.entityKind === named.entityKind &&
      source.entity.entityId === named.entityId
    )
      return [];
    if (!data.qualityBreakdown) return [source];
    if (ownCheckFact(source.value, data)) return [];
    const value = Array.isArray(source.value)
      ? source.value.filter((item) => !ownCheckFact(item, data))
      : source.value;
    return value === null || (Array.isArray(value) && value.length === 0)
      ? []
      : [{ ...source, value }];
  });
}

const explanationRecord = z.record(z.string(), z.json());

function ExplanationSources({
  data,
  sources,
}: {
  data: FieldExplanationOutput;
  sources: readonly ExplanationSource[];
}) {
  const provenance =
    data.envelope.result.kind === "live"
      ? data.envelope.result.decision.provenance
      : null;
  const winner =
    provenance?.kind === "inherited" || provenance?.kind === "default"
      ? provenance.source
      : null;
  return (
    <SourceStack
      label="Evidence sources"
      rows={sources.map(
        (source): Parameters<typeof SourceStack>[0]["rows"][number] => {
          const record = explanationRecord.safeParse(source.value);
          const parsedName = record.success
            ? z.string().safeParse(record.data.name)
            : null;
          const name = parsedName?.success ? parsedName.data : null;
          return {
            key: explanationSourceKey(source),
            status:
              winner &&
              source.entity?.entityKind === winner.entityKind &&
              source.entity.entityId === winner.entityId
                ? "deciding"
                : "skipped",
            title: (
              <>
                {source.label !== name || !source.entity ? (
                  <span>{source.label}</span>
                ) : null}
                {source.entity ? (
                  <ExplanationEntityLink
                    entity={source.entity.entityKind}
                    id={source.entity.entityId}
                    name={name}
                  />
                ) : null}
              </>
            ),
            children:
              source.value !== null || source.entity === null ? (
                <ReadableExplanationValue
                  value={source.entity ? sourceFacts(source) : source.value}
                />
              ) : null,
          };
        },
      )}
    />
  );
}

function sourceFacts(source: ExplanationSource): ExplanationValue {
  const record = explanationRecord.safeParse(source.value);
  if (!record.success || !source.entity) return source.value;
  return Object.fromEntries(
    Object.entries(record.data).filter(
      ([key, value]) => key !== "name" && !(value === source.entity?.entityId),
    ),
  );
}

function UnassessedQualityExplanation({
  entity,
  id,
}: Pick<WhyValueProps, "entity" | "id">) {
  const metadata = useEntityMetadata(entity);
  const rule = metadata.fields.fields.find(
    (field) => field.key === "dataQuality",
  )?.explanation;

  return (
    <div className="grid min-w-0 gap-3 p-3 text-sm">
      <PopoverTitle className="text-base font-semibold">
        Data quality
      </PopoverTitle>
      <section className="grid gap-2">
        <h3 className={sectionLabelClassName}>What this means</h3>
        <p className="text-lg font-semibold">Not assessed</p>
        <p className="text-sm leading-relaxed">
          No quality checks are defined for this entity. Review its fields and
          supporting records directly.
        </p>
        {parseShortcode(id)?.type === entity ? (
          <ExplanationEntityLink entity={entity} id={id} name="Open record" />
        ) : null}
      </section>
      <section className="grid gap-2 border-t border-border pt-3">
        <h3 className={sectionLabelClassName}>Technical details</h3>
        <p className="text-sm leading-relaxed">
          There are no quality checks for this entity. Not assessed does not
          mean complete.
        </p>
        {rule ? (
          <p className="font-mono text-xs break-all">
            Rule: {rule.ruleId} · r{rule.version}
          </p>
        ) : null}
        <Description size="xs">
          Evaluation: not performed; no checks are defined.
        </Description>
      </section>
    </div>
  );
}

type ExplainedCheck = NonNullable<
  FieldExplanationOutput["qualityBreakdown"]
>["checks"][number];

function QualityCheckRow({
  evidence,
  check,
  entityId,
  controls = true,
  controlCheck,
  counts,
}: {
  evidence?: ReactNode;
  check: ExplainedCheck;
  entityId: string;
  controls?: boolean;
  controlCheck?: ExplainedCheck;
  counts?: NonNullable<FieldExplanationOutput["qualityBreakdown"]>;
}) {
  return (
    <LedgerRow
      title={`${check.label} · ${check.check}`}
      data-quality-check={check.check}
    >
      <LedgerCell slot="primary" className="font-medium">
        {check.label}
      </LedgerCell>
      <LedgerCell
        slot="trailing"
        className="flex flex-wrap items-center justify-end gap-2"
      >
        <Badge
          variant={
            check.state === "gap"
              ? check.kind === "defect"
                ? "destructive"
                : "warning"
              : check.state === "excepted"
                ? "secondary"
                : "positive"
          }
        >
          {check.stateLabel}
        </Badge>
      </LedgerCell>
      {check.state === "gap" || evidence ? (
        <LedgerCell as="div" slot="detail" className="text-xs leading-5">
          {check.state === "gap" && check.description} {evidence}
        </LedgerCell>
      ) : null}
      <LedgerCell as="div" slot="actions">
        {controls ? (
          <ExceptionControls
            entityId={entityId}
            check={controlCheck ?? check}
            counts={counts}
          />
        ) : null}
      </LedgerCell>
    </LedgerRow>
  );
}

/** A property inspector loads the controls for its checks only while open. */
function PropertyQualityChecks({
  entity,
  id,
  checks,
}: {
  entity: Entity;
  id: string;
  checks: readonly Pick<ExplainedCheck, "check">[];
}) {
  const query = useQuery(
    fieldExplanation.explain.queryOptions({
      entityKind: entity,
      entityId: id,
      field: "dataQuality",
      surface: "detail",
    }),
  );
  if (query.isError)
    return (
      <ErrorDisplay
        title="quality checks"
        error={query.error}
        onRetry={() => void query.refetch()}
      />
    );
  const keys = new Set(checks.map((check) => check.check));
  return (
    <Ledger>
      {query.data?.qualityBreakdown?.checks
        .filter((check) => keys.has(check.check))
        .map((check) => (
          <QualityCheckRow key={check.check} check={check} entityId={id} />
        ))}
    </Ledger>
  );
}

function QualityCalculation({
  entity,
  anchorFor,
  onClose,
  focusCheck,
  breakdown,
  entityId,
  currentControls,
}: {
  entity: Entity;
  anchorFor?: WhyValueProps["anchorFor"];
  onClose?: () => void;
  focusCheck?: string;
  breakdown: NonNullable<FieldExplanationOutput["qualityBreakdown"]>;
  entityId: string;
  currentControls?: readonly ExplainedCheck[];
}) {
  const [filter, setFilter] = useState<"all" | ExplainedCheck["state"]>("all");
  const { score, passed, missing, exempt, checks } = breakdown;
  const counted = passed + missing;
  const rank = (check: ExplainedCheck) =>
    check.check === focusCheck
      ? -1
      : check.state === "gap"
        ? check.kind === "defect"
          ? 0
          : 1
        : check.state === "excepted"
          ? 2
          : 3;
  const assessed = checks
    .filter((check) => check.weight > 0)
    .toSorted((a, b) => rank(a) - rank(b));
  const diagnostics = checks.filter((check) => check.weight === 0);
  const filters = [
    ["all", "All", assessed.length],
    ["gap", "Missing", missing],
    ["satisfied", "Present", passed],
    ["excepted", "Exempt", exempt],
  ] as const;
  const visible = assessed.filter(
    (check) => filter === "all" || check.state === filter,
  );
  const metadata = useEntityMetadata(entity);
  const evidence = (check: ExplainedCheck) => {
    const parsed = dataCheck.safeParse(check.check);
    if (!parsed.success) return null;
    const placement = dataCheckPresentation[parsed.data].placement;
    const source =
      placement && "field" in placement
        ? metadata.fields.fields.find((field) => field.key === placement.field)
        : undefined;
    const anchor = anchorFor?.(check.check);
    return (
      <span className="inline-flex flex-wrap items-center gap-1 text-muted-foreground">
        {source?.label ??
          (placement && "section" in placement
            ? placement.section
            : check.facet)}
        {source?.explanation && source.key !== "dataQuality" && (
          <WhyValue
            entity={entity}
            id={entityId}
            label={source.label}
            field={source.key}
            surface="detail"
          />
        )}
        {anchor && check.state === "gap" && (
          <a
            className="text-link hover:underline"
            href={`#${anchor}`}
            onClick={onClose}
          >
            Fix
          </a>
        )}
      </span>
    );
  };
  const [picked, setPicked] = useState<string | null>(focusCheck ?? null);
  const [open, setOpen] = useState<ReadonlySet<string>>(
    () => new Set(focusCheck ? [focusCheck] : []),
  );
  const toggle = (key: string) =>
    setOpen((current) => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  const pick = (key: string) => {
    setPicked((current) => (current === key ? null : key));
    setFilter("all");
    setOpen((current) => new Set([...current, key]));
  };
  const row = (check: ExplainedCheck) => {
    const controls =
      currentControls === undefined ||
      currentControls.some((current) => current.check === check.check);
    return (
      <ContributionRow
        key={check.check}
        rowKey={check.check}
        label={<span data-quality-check={check.check}>{check.label}</span>}
        sublabel={check.weight > 0 ? undefined : check.weightLabel}
        value={
          <Badge
            variant={
              check.state === "gap"
                ? check.kind === "defect"
                  ? "destructive"
                  : "warning"
                : check.state === "excepted"
                  ? "secondary"
                  : "positive"
            }
          >
            {check.stateLabel}
          </Badge>
        }
        chain={evidence(check)}
        contribution={contributionOf(check, breakdown)}
        highlighted={picked === check.check}
        expanded={open.has(check.check)}
        onToggle={() => toggle(check.check)}
      >
        {check.state === "gap" ? (
          <p className="leading-5 text-muted-foreground">
            {check.description}
          </p>
        ) : null}
        {controls ? (
          <ExceptionControls
            entityId={entityId}
            check={
              currentControls?.find(
                (current) => current.check === check.check,
              ) ?? check
            }
            counts={breakdown}
          />
        ) : null}
      </ContributionRow>
    );
  };
  return (
    <section className="grid gap-2 border-t border-border pt-2">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className={sectionLabelClassName}>Score calculation</h3>
        <Badge
          variant={
            breakdown.status === "complete"
              ? "positive"
              : breakdown.status === "defect"
                ? "destructive"
                : breakdown.status === "needs_data"
                  ? "warning"
                  : "secondary"
          }
        >
          {dataQualityStatusLabel(breakdown.status)}
        </Badge>
      </div>
      <div
        aria-live="polite"
        className="flex items-baseline gap-2 tabular-nums"
      >
        <strong className="font-mono text-2xl font-normal">
          {score === null
            ? exempt
              ? "All exempt"
              : "Not assessed"
            : `${score}/100`}
        </strong>
        {counted > 0 && (
          <span>
            {passed} of {counted} passed
          </span>
        )}
        {counted > 0 && (
          <span className="text-xs text-muted-foreground">
            {formatPoints(pointsPerCheck(counted))} pts each
          </span>
        )}
      </div>
      {counted > 0 || exempt > 0 ? (
        <SegmentedScoreBar
          segments={segmentsFromBreakdown(breakdown)}
          label="Score by check"
          activeKey={picked}
          onSegmentClick={pick}
        />
      ) : null}
      <p className="text-xs text-muted-foreground">
        {exempt > 0 && `${exempt} exempt · excluded from both counts. `}
        {missing > 0
          ? `Resolve ${missing} more to reach 100.`
          : breakdown.summary}
      </p>
      <fieldset className="flex flex-wrap gap-1" aria-label="Filter checks">
        {filters.map(([state, label, count]) => (
          <Button
            key={state}
            size="xs"
            variant={filter === state ? "default" : "outline"}
            aria-pressed={filter === state}
            onClick={() => setFilter(state)}
          >
            {label} {count}
          </Button>
        ))}
      </fieldset>
      {visible.length > 0 ? (
        <ContributionLedger label="Score contributions">
          {visible.map(row)}
        </ContributionLedger>
      ) : (
        <p className="text-xs text-muted-foreground">No checks in this view.</p>
      )}
      {diagnostics.length > 0 && (
        <div className="grid gap-1">
          <h3 className={sectionLabelClassName}>
            Outside the score · {diagnostics.length} diagnostic checks
          </h3>
          <ContributionLedger label="Diagnostic checks">
            {diagnostics.map(row)}
          </ContributionLedger>
        </div>
      )}
    </section>
  );
}

type WhyValueProps = {
  scope?: z.infer<typeof fieldExplanationInput>["scope"];
  entity: Entity;
  id: string;
  field: string;
  label: string;
  surface?: "list" | "detail" | "summary";
  resolution?: ReadableFieldEnvelope | null;
  onSet?: () => void;
  pendingSuggestion?: ReactNode;
  qualityChecks?: readonly Pick<ExplainedCheck, "check">[];
  trigger?: ReactNode;
  anchorFor?: (key: string) => string | undefined;
  focusCheck?: string;
};

export function WhyValue({
  entity,
  id,
  field,
  label,
  surface = "detail",
  scope,
  onSet,
  resolution,
  trigger,
  anchorFor,
  focusCheck,
}: WhyValueProps) {
  const [open, setOpen] = useState(false);
  const panelDrill = usePanelDrill();
  // Off the list, a value with a known decision opens from its inline
  // provenance glyph (↳ / ✦ / ◆ / ⚠) rather than an info icon.
  const glyph = surface === "list" ? null : provenanceKindOf(resolution);
  const triggerLabel = `How ${label.toLowerCase()} is determined`;
  const isUnassessedQuality =
    field === "dataQuality" &&
    !z.enum(scoredEntities).safeParse(entity).success;

  // Inside a SidePanel or PeekPopover, drill cleanly in-place instead of
  // stacking a second floating popover on top of the current surface.
  if (panelDrill && surface !== "list") {
    const openDrill = () =>
      panelDrill.push({
        key: `why:${entity}:${id}:${field}`,
        title: `How ${label} is determined`,
        content: isUnassessedQuality ? (
          <UnassessedQualityExplanation entity={entity} id={id} />
        ) : (
          <WhyValueContents
            entity={entity}
            id={id}
            field={field}
            label={label}
            surface={surface}
            scope={scope}
            onSet={onSet}
            resolution={resolution}
            anchorFor={anchorFor}
            focusCheck={focusCheck}
            inDrill
          />
        ),
      });
    if (trigger)
      return (
        <Button variant="ghost" size="xs" onClick={openDrill}>
          {trigger}
        </Button>
      );
    return glyph ? (
      <button
        type="button"
        onClick={openDrill}
        className="relative z-[1] inline-flex rounded-chip outline-none hover:brightness-95 focus-visible:ring-2 focus-visible:ring-ring"
      >
        <ProvenanceGlyph kind={glyph} />
        <span className="sr-only">
          : how {label.toLowerCase()} is determined
        </span>
      </button>
    ) : (
      <Button
        size="icon-xs"
        variant="ghost"
        mobileSize="touch"
        className="relative z-[1] text-muted-foreground"
        aria-label={triggerLabel}
        onClick={openDrill}
      >
        <InfoIcon className="size-3.5" />
      </Button>
    );
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      {trigger ? (
        <PopoverTrigger
          render={
            <Button size="xs" variant="ghost" aria-label={triggerLabel} />
          }
        >
          {trigger}
        </PopoverTrigger>
      ) : glyph ? (
        <PopoverTrigger
          render={
            // oxlint-disable-next-line jsx-a11y/control-has-associated-label -- Named by its children: the chip's visible word ("Stale", "AI") leads, so speech users can say what they see, then an sr-only tail.
            <button
              type="button"
              className="relative z-[1] inline-flex rounded-chip outline-none hover:brightness-95 focus-visible:ring-2 focus-visible:ring-ring"
            />
          }
        >
          <ProvenanceGlyph kind={glyph} />
          <span className="sr-only">
            : how {label.toLowerCase()} is determined
          </span>
        </PopoverTrigger>
      ) : (
        <PopoverTrigger
          render={
            <Button
              size="icon-xs"
              variant="ghost"
              mobileSize="touch"
              className={
                surface === "list"
                  ? CELL_RAIL_BUTTON_CLASS
                  : "relative z-[1] text-muted-foreground"
              }
              aria-label={triggerLabel}
            />
          }
        >
          <InfoIcon className={surface === "list" ? "size-3" : "size-3.5"} />
        </PopoverTrigger>
      )}
      <PopoverContent
        className={
          field === "dataQuality"
            ? "max-h-[min(42rem,85dvh,var(--available-height))] w-[min(38rem,calc(100vw-1rem))] overflow-y-auto overscroll-contain rounded-sheet border-hairline-strong p-0 shadow-overlay"
            : "max-h-[min(42rem,85dvh,var(--available-height))] w-[min(25rem,calc(100vw-1rem))] overflow-y-auto overscroll-contain rounded-sheet border-hairline-strong p-0 shadow-overlay"
        }
      >
        {open && isUnassessedQuality ? (
          <UnassessedQualityExplanation entity={entity} id={id} />
        ) : open ? (
          <WhyValueContents
            entity={entity}
            id={id}
            field={field}
            label={label}
            surface={surface}
            scope={scope}
            onSet={onSet}
            resolution={resolution}
            focusCheck={focusCheck}
            anchorFor={anchorFor}
            onClose={() => setOpen(false)}
          />
        ) : null}
      </PopoverContent>
    </Popover>
  );
}

/** Query observers and actions mount only while the explanation is open. */
export function WhyValueContents({
  entity,
  id,
  field,
  label,
  surface = "detail",
  onSet,
  qualityChecks,
  anchorFor,
  focusCheck,
  pendingSuggestion,
  scope,
  resolution,
  inDrill = false,
  onClose,
}: WhyValueProps & { inDrill?: boolean; onClose?: () => void }) {
  const queryClient = useQueryClient();
  const refresh = useMutation({
    mutationFn: async () => {
      await invalidateOperationTags(queryClient, entityRipple(entity));
    },
  });
  const metadata = useEntityMetadata(entity);
  const listQuery = useListQuery(entity);
  const bindings = z
    .object({ scopeFilters: z.record(z.string(), z.string()).optional() })
    .parse(
      metadata.fields.fields.find((candidate) => candidate.key === field)
        ?.explanation ?? {},
    ).scopeFilters;
  const filters = z
    .record(z.string(), z.unknown())
    .parse(listQuery?.filters ?? {});
  const candidates = Object.entries(bindings ?? {}).flatMap(
    ([entityKind, filter]) => {
      const values = z
        .union([z.string(), z.array(z.string())])
        .safeParse(filters[filter]);
      if (!values.success) return [];
      return (Array.isArray(values.data) ? values.data : [values.data]).map(
        (entityId) =>
          fieldExplanationInput.shape.scope
            .unwrap()
            .parse({ entityKind, entityId }),
      );
    },
  );
  const contextualScope =
    scope ??
    (surface === "list" && candidates.length === 1 ? candidates[0] : undefined);
  const locator = {
    entityKind: entity,
    entityId: id,
    field,
    surface,
    ...(contextualScope ? { scope: contextualScope } : {}),
  };
  const result = useQuery({
    ...fieldExplanation.explain.queryOptions({
      ...locator,
      ...(resolution
        ? {
            displayedResult: fieldExplanationInput.shape.displayedResult
              .unwrap()
              .parse(resolution.result),
          }
        : {}),
    }),
    staleTime: 0,
    refetchOnMount: "always",
  });
  const currentQualityControls =
    result.data?.currentQualityControls?.filter(
      (check) =>
        (check.exception ||
          (check.state === "gap" && check.exceptionReasons.length > 0)) &&
        !result.data?.qualityBreakdown?.checks.some(
          (published) => published.check === check.check,
        ),
    ) ?? [];
  const glyph = provenanceKindOf(result.data?.envelope ?? resolution);
  // Long rule identifiers must wrap inside the viewport-bounded popover.
  return (
    <div className="flex flex-col">
      <div className="flex min-w-0 items-center gap-2 border-b border-border bg-muted/35 px-3.5 py-2.5">
        {inDrill ? (
          <h3 className="min-w-0 flex-1 text-sm font-semibold text-foreground-strong">
            How {label} is determined
          </h3>
        ) : (
          <PopoverTitle className="min-w-0 flex-1 text-sm font-semibold text-foreground-strong">
            How {label} is determined
          </PopoverTitle>
        )}
        {glyph ? <ProvenanceGlyph kind={glyph} /> : null}
        {onClose ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="Close"
            onClick={onClose}
          >
            <XIcon />
          </Button>
        ) : null}
      </div>
      <div className="grid grid-cols-[minmax(0,1fr)] gap-3 p-3.5">
        {/* One chain at every load state: the row's envelope fills the deciding
          level before the explanation arrives; suggestion review stays
          available while it loads or fails. */}
        <FieldChain
          entity={entity}
          id={id}
          field={field}
          envelope={result.data?.envelope ?? resolution ?? null}
          data={result.data}
          pending={pendingSuggestion}
          onSet={onSet}
        />
        {result.isPending ? (
          <p className="text-xs text-muted-foreground">Loading evidence…</p>
        ) : result.isError && result.data === undefined ? (
          <Stack gap="sm">
            <ErrorDisplay error={result.error} title="this explanation" />
            <Button
              size="sm"
              variant="outline"
              onClick={() => void result.refetch()}
              disabled={result.isFetching}
            >
              Retry explanation
            </Button>
          </Stack>
        ) : result.data.publication?.kind === "superseded" ? (
          <Stack gap="sm">
            <p className="text-xs leading-5">
              {result.data.publication.reason}
            </p>
            <Button
              size="sm"
              variant="outline"
              disabled={refresh.isPending}
              onClick={() => refresh.mutate()}
            >
              Refresh value and explanation
            </Button>
            {refresh.isError ? (
              <ErrorDisplay
                live="alert"
                error={refresh.error}
                title="refreshing this value"
              />
            ) : null}
          </Stack>
        ) : (
          <>
            {result.isError ? (
              <div className="grid gap-1">
                <ErrorDisplay
                  error={result.error}
                  title="refreshing this explanation"
                />
                <Button
                  size="xs"
                  variant="link"
                  onClick={() => void result.refetch()}
                >
                  Retry explanation
                </Button>
              </div>
            ) : null}
            {result.data.interpretation ? (
              <div className="grid gap-1 text-xs leading-5">
                {!result.data.resolutionEvidence ? (
                  <p className="font-medium">
                    {result.data.interpretation.result}
                  </p>
                ) : null}
                <p>{result.data.interpretation.summary}</p>
                {!result.data.qualityBreakdown ? (
                  <>
                    {result.data.interpretation.caveats.map((caveat) => (
                      <p key={caveat} className="text-muted-foreground">
                        {caveat}
                      </p>
                    ))}
                    {result.data.interpretation.nextSteps.map((step) => (
                      <p key={step}>{step}</p>
                    ))}
                  </>
                ) : null}
              </div>
            ) : null}
            {result.data.envelope.result.kind === "cached" &&
            result.data.resolutionEvidence ? (
              <p className="text-xs font-medium">Current resolution evidence</p>
            ) : null}
            {result.data.publication?.kind === "unavailable" ? (
              <p className="text-xs leading-5 text-muted-foreground">
                {result.data.publication.reason}
              </p>
            ) : null}
            <ResolutionEvidence
              evidence={result.data.resolutionEvidence}
              renderFieldWhy={(props) => <WhyValue {...props} />}
            />
            {result.data.imageChain ? (
              <ImageChain chain={result.data.imageChain} />
            ) : null}
            {result.data.qualityBreakdown ? (
              <QualityCalculation
                entity={entity}
                anchorFor={anchorFor}
                onClose={onClose}
                focusCheck={focusCheck}
                breakdown={result.data.qualityBreakdown}
                entityId={id}
                currentControls={result.data.currentQualityControls}
              />
            ) : null}
            {currentQualityControls.length > 0 ? (
              <section className="grid gap-2 border-t border-border pt-2">
                <h3 className={sectionLabelClassName}>
                  Current exception controls
                </h3>
                {currentQualityControls.map((check) => (
                  <div key={check.check} className="grid gap-1 text-xs">
                    <p>{check.label}</p>
                    <ExceptionControls entityId={id} check={check} />
                  </div>
                ))}
              </section>
            ) : null}
            {!result.data.qualityBreakdown && qualityChecks?.length ? (
              <PropertyQualityChecks
                entity={entity}
                id={id}
                checks={qualityChecks}
              />
            ) : null}
            {visibleSources(result.data).length > 0 ? (
              <section className="grid gap-2 border-t border-border pt-3">
                <h3 className={sectionLabelClassName}>Evidence</h3>
                <ExplanationSources
                  data={result.data}
                  sources={visibleSources(result.data).slice(0, 6)}
                />
                {visibleSources(result.data).length > 6 ? (
                  <Disclosure
                    summary={`Show ${visibleSources(result.data).length - 6} more evidence entries`}
                  >
                    <ExplanationSources
                      data={result.data}
                      sources={visibleSources(result.data).slice(6)}
                    />
                  </Disclosure>
                ) : null}
              </section>
            ) : null}
            {result.data.truncated ? (
              <p className="text-xs leading-5 text-muted-foreground">
                Evidence is bounded; the displayed sources are not an exhaustive
                list.
              </p>
            ) : null}
            <ExplanationTechnicalDetails data={result.data} />
          </>
        )}
      </div>
    </div>
  );
}

function RawExplanationEvidence({ data }: { data: FieldExplanationOutput }) {
  return (
    <Disclosure trace summary="Raw evidence and check identifiers">
      <div className="max-h-64 max-w-full overflow-auto text-xs">
        <JsonRenderer input={data} />
      </div>
    </Disclosure>
  );
}

function ExplanationTechnicalDetails({
  data,
}: {
  data: FieldExplanationOutput;
}) {
  return (
    // Parts, not `Disclosure`: the trigger keeps this popover's section-label
    // heading, which `Disclosure`'s summary row cannot carry.
    <DisclosureRoot state={{}} className="border-t border-border pt-2">
      <h3 className={sectionLabelClassName}>
        <DisclosureTrigger>Technical details</DisclosureTrigger>
      </h3>
      <DisclosureBody className="grid gap-2 pt-2">
        <p className="text-xs leading-5">{data.rule.description}</p>
        <Facts
          layout="inline"
          className="text-xs"
          facts={[
            {
              label: "Rule",
              value: `${data.rule.id} · r${data.rule.revision}`,
              className: "font-mono break-all",
            },
            {
              label: "Result code",
              value: String(fieldValueOf(data.envelope)),
              className: "font-mono",
              hide:
                !z.string().safeParse(fieldValueOf(data.envelope)).success ||
                data.interpretation?.result === fieldValueOf(data.envelope),
            },
            {
              label: "Evaluated",
              value: <DateDisplay timestamp={data.evaluatedAt} />,
            },
          ]}
        />
        {data.qualityBreakdown ? (
          <>
            {data.interpretation?.caveats.map((caveat) => (
              <p key={caveat} className="text-xs text-muted-foreground">
                {caveat}
              </p>
            ))}
          </>
        ) : null}
        <RawExplanationEvidence data={data} />
      </DisclosureBody>
    </DisclosureRoot>
  );
}
