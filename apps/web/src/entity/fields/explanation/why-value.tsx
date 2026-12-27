import {
  dataQuality,
  scoredEntities,
  dataQualityGap,
  dataQualityException,
} from "@cubby/schemas/data-quality";
import type { Entity } from "@cubby/schemas/entity";
import { fieldDecisionOf, fieldValueOf } from "@cubby/schemas/field-envelope";
import {
  fieldExplanationInput,
  type FieldExplanationOutput,
} from "@cubby/schemas/field-explanation";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { cn } from "cn";
import { useCallback, useRef, useState, type ReactNode } from "react";
import { z } from "zod";

import { QualityGlance } from "~/entity/display/quality-glance";
import type { ExplainedCheck } from "~/entity/display/quality-segments";
import { entityLabel } from "~/entity/entity-identity";
import { ExceptionControls } from "~/entity/fields/field-explanation-exception";
import { useEntityMetadata } from "~/entity/metadata";
import { getEntityWebPlugin } from "~/entity/plugin-registry";
import { useListQuery } from "~/entity/table/list-query-context";
import { entityRipple } from "~/integrations/tanstack-query/cache-tags";
import { fieldExplanation } from "~/integrations/tanstack-query/generated/domains/fieldExplanation.gen";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import { DateDisplay } from "~/ui/data-ink/date-display";
import { CELL_RAIL_BUTTON_CLASS } from "~/ui/data-ink/table/cell-frame";
import {
  AttributeIcon,
  registerAttributeIcons,
} from "~/ui/domain/attribute-icon";
import { Facts } from "~/ui/domain/facts";
import { Ledger, LedgerCell, LedgerRow } from "~/ui/domain/ledger";
import { CloseIcon } from "~/ui/icons/close.gen";
import { CodeIcon } from "~/ui/icons/code.gen";
import { InfoIcon } from "~/ui/icons/info.gen";
import { RulesIcon } from "~/ui/icons/rules.gen";
import { SourceStack } from "~/ui/machinery/source-stack";
import { ProvenanceGlyph, provenanceKindOf } from "~/ui/machinery/value-mark";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { ErrorDisplay, QueryError } from "~/ui/primitives/error-display";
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
import {
  FloatingInspectorLayout,
  useInspectorPin,
} from "~/ui/surfaces/floating-inspector";
import { usePanelDrill } from "~/ui/surfaces/panel-drill";
import { SidePanel } from "~/ui/surfaces/side-panel";
import { Stack } from "~/ui/surfaces/stack";

import {
  FieldChain,
  FieldDecisionSummary,
  readyResetPreview,
} from "./decision-chain";
import {
  ExplanationEntityLink,
  inspectorSectionClassName,
  ReadableExplanationValue,
  sectionLabelClassName,
  type ExplanationSource,
  type ExplanationValue,
} from "./explanation-primitives";
import {
  type FieldInspectorTarget,
  useFieldInspectorHost,
  useOnlyFieldInspector,
} from "./field-inspector-context";
import { ImageChain } from "./image-chain";
import { QualityCalculation } from "./quality-calculation";
import { RawEvidence } from "./raw-evidence";
import { allocationSummaryOf, ResolutionEvidence } from "./resolution-evidence";

// Explanation fact glyphs outside the eager core and entity sets.
registerAttributeIcons({
  code: CodeIcon,
  rules: RulesIcon,
});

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

function currentSource(data: FieldExplanationOutput) {
  const { result } = data.envelope;
  if (result.kind === "cached" && result.freshness === "stale") return null;
  const provenance = fieldDecisionOf(data.envelope)?.provenance;
  return provenance?.kind === "inherited" || provenance?.kind === "default"
    ? provenance.source
    : null;
}
function visibleSources(data: FieldExplanationOutput) {
  const named = currentSource(data);
  // The summary already lists these shares under the value.
  const shares = allocationSummaryOf(data)?.shares ?? [];
  return data.sources.flatMap((source) => {
    if (shares.some((share) => share.source === source)) return [];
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

/** A calculated value cannot be set on its own record, so say where it can. */
function ChangeAtSource({ data }: { data: FieldExplanationOutput }) {
  const { entityKind, entityId } = data.subject;
  if (data.envelope.current.controls.kind === "editable") return null;
  const Editor = getEntityWebPlugin(entityKind)?.fieldEditors?.[data.field];
  if (Editor)
    return (
      <div>
        <Editor id={entityId} />
      </div>
    );
  const winner = currentSource(data);
  const sources = winner
    ? [winner]
    : data.sources.flatMap(({ entity }) =>
        entity && entity.entityId !== entityId ? [entity] : [],
      );
  const [first] = sources;
  if (!first) return null;
  const several = sources.some((source) => source.entityId !== first.entityId);
  return (
    <p className="flex flex-wrap items-center gap-x-1 gap-y-0.5 text-xs leading-5 text-muted-foreground">
      {several ? (
        "Worked out from the records below. Change one of them to change this."
      ) : (
        <>
          <span>To change it, edit</span>
          <ExplanationEntityLink
            entity={first.entityKind}
            id={first.entityId}
            name={winner?.name ?? null}
          />
        </>
      )}
    </p>
  );
}

const explanationRecord = z.record(z.string(), z.json());

function EvidenceList({ data }: { data: FieldExplanationOutput }) {
  const sources = visibleSources(data);
  if (sources.length === 0) return null;
  const body = <ExplanationSources data={data} sources={sources} />;
  return data.qualityBreakdown ? (
    <Disclosure summary="Published evidence" keepFolded>
      {body}
    </Disclosure>
  ) : (
    <section className={cn("grid gap-1", inspectorSectionClassName)}>
      <h3 className={sectionLabelClassName}>Evidence</h3>
      {body}
    </section>
  );
}

function ExplanationSources({
  data,
  sources,
}: {
  data: FieldExplanationOutput;
  sources: readonly ExplanationSource[];
}) {
  const winner = currentSource(data);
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
                : "context",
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
  chrome = "popover",
}: Pick<WhyValueProps, "entity" | "id"> & {
  chrome?: "popover" | "drill" | "panel";
}) {
  const metadata = useEntityMetadata(entity);
  const rule = metadata.fields.fields.find(
    (field) => field.key === "dataQuality",
  )?.explanation;

  return (
    <div className="grid min-w-0 gap-3 p-3 text-sm">
      {chrome === "popover" ? (
        <PopoverTitle className="text-base font-semibold">
          Data quality
        </PopoverTitle>
      ) : null}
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

function QualityCheckRow({
  check,
  entityId,
}: {
  check: ExplainedCheck;
  entityId: string;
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
      {check.state === "gap" ? (
        <LedgerCell as="div" slot="detail" className="text-xs leading-5">
          {check.description}
        </LedgerCell>
      ) : null}
      <LedgerCell as="div" slot="actions">
        <ExceptionControls entityId={entityId} check={check} />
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
  if (query.isError) return <QueryError query={query} title="quality checks" />;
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

type WhyValueProps = Omit<FieldInspectorTarget, "surface"> & {
  surface?: FieldInspectorTarget["surface"];
  trigger?: ReactNode;
  /** A list value that opens its own explanation keeps the cell's frame. */
  triggerClassName?: string;
};

const inspectorLabel = (label: string) => `How ${label} is determined`;

const isUnassessedQuality = (entity: Entity, field: string) =>
  field === "dataQuality" && !z.enum(scoredEntities).safeParse(entity).success;

/** A modal surface owns its focus, so its explanations stay popovers in it. */
const insideOverlay = (element: Element | null | undefined) =>
  Boolean(
    element?.closest(
      "[role=dialog], [role=alertdialog], dialog, [data-slot=popover-content]",
    ),
  );

/**
 * The one field inspector. Lists host it beside their rows, so J/K and a row
 * click keep the field and change the record; elsewhere the value that opened
 * it does. Pinning docks this same panel, with its path and drafts.
 */
export function FieldInspectorPanel({
  target,
  name,
  notice,
  onClose,
  onPrev,
  onNext,
}: {
  target: FieldInspectorTarget;
  /** The surface's copy of the record's name. */
  name?: string | null;
  notice?: ReactNode;
  onClose: () => void;
  onPrev?: () => void;
  onNext?: () => void;
}) {
  const { entity, id, field, label } = target;
  return (
    <SidePanel
      label={inspectorLabel(label)}
      title={label}
      // An unnamed link would read the whole record just to title the panel.
      eyebrow={
        name ? (
          <ExplanationEntityLink entity={entity} id={id} name={name} oneLine />
        ) : (
          entityLabel(entity)
        )
      }
      code={id}
      onClose={onClose}
      onPrev={onPrev}
      onNext={onNext}
    >
      {notice ? (
        <output className="block border-b border-border bg-warning-surface px-4 py-2 text-xs text-warning-ink">
          {notice}
        </output>
      ) : null}
      {isUnassessedQuality(entity, field) ? (
        <UnassessedQualityExplanation entity={entity} id={id} chrome="panel" />
      ) : (
        <WhyValueContents
          key={`${entity}:${id}:${field}`}
          {...target}
          onClose={onClose}
          chrome="panel"
        />
      )}
    </SidePanel>
  );
}

/** Docks to the page's own content when no list hosts the inspector. */
const pageContent = () => document.querySelector("main");

function LocalFieldInspector({
  target,
  open,
  opener,
  onClose,
}: {
  target: FieldInspectorTarget;
  open: boolean;
  opener: () => Element | null;
  onClose: () => void;
}) {
  const pin = useInspectorPin();
  useOnlyFieldInspector(open, onClose);
  return (
    <FloatingInspectorLayout
      title={target.label}
      pin={pin}
      wide={target.field === "dataQuality" || target.resolution != null}
      container={pageContent}
      selection={() => opener()?.getBoundingClientRect() ?? null}
      onClose={onClose}
      panel={
        open ? <FieldInspectorPanel target={target} onClose={onClose} /> : null
      }
    />
  );
}

export function WhyValue({
  trigger,
  triggerClassName,
  surface = "detail",
  ...subject
}: WhyValueProps) {
  const target: FieldInspectorTarget = { ...subject, surface };
  const { entity, id, field, label, resolution } = target;
  const [open, setOpen] = useState(false);
  const [inspecting, setInspecting] = useState(false);
  // Mounted from the first open, so closing can animate and return focus.
  const [inspected, setInspected] = useState(false);
  const opener = useRef<Element | null>(null);
  const closeInspector = useCallback(() => setInspecting(false), []);
  const host = useFieldInspectorHost();
  const active = host?.target;
  const expanded =
    open ||
    inspecting ||
    (active?.entity === entity && active.id === id && active.field === field);
  const panelDrill = usePanelDrill();
  // Off the list, a value with a known decision opens from its inline
  // provenance glyph (↳ / ✦ / ◆ / ⚠) rather than an info icon.
  const glyph = surface === "list" ? null : provenanceKindOf(resolution);
  const triggerLabel = `How ${label.toLowerCase()} is determined`;
  const unassessed = isUnassessedQuality(entity, field);

  // Inside a SidePanel or PeekPopover, drill cleanly in-place instead of
  // stacking a second floating popover on top of the current surface.
  if (panelDrill && surface !== "list") {
    const openDrill = () =>
      panelDrill.push({
        key: `why:${entity}:${id}:${field}`,
        title: inspectorLabel(label),
        content: unassessed ? (
          <UnassessedQualityExplanation
            entity={entity}
            id={id}
            chrome="drill"
          />
        ) : (
          <WhyValueContents {...target} chrome="drill" />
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
    <>
      <Popover
        open={open}
        onOpenChange={(next, details) => {
          const element = details.trigger;
          if (!next || !element || panelDrill || insideOverlay(element)) {
            setOpen(next);
            return;
          }
          if (host) {
            host.open(target, element);
            return;
          }
          opener.current = element;
          setInspected(true);
          setInspecting((current) => !current);
        }}
      >
        {trigger && triggerClassName ? (
          <PopoverTrigger
            aria-expanded={expanded}
            render={
              // oxlint-disable-next-line jsx-a11y/control-has-associated-label -- Named by its children: the value it shows, then an sr-only tail.
              <button type="button" className={triggerClassName} />
            }
          >
            {trigger}
            <span className="sr-only">
              , how {label.toLowerCase()} is determined
            </span>
          </PopoverTrigger>
        ) : trigger ? (
          <PopoverTrigger
            aria-expanded={expanded}
            render={
              <Button size="xs" variant="ghost" aria-label={triggerLabel} />
            }
          >
            {trigger}
          </PopoverTrigger>
        ) : glyph ? (
          <PopoverTrigger
            aria-expanded={expanded}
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
            aria-expanded={expanded}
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
          className={cn(
            "max-h-[min(42rem,85dvh,var(--available-height))] overflow-y-auto overscroll-contain rounded-sheet border-hairline-strong p-0 shadow-overlay",
            field === "dataQuality" || resolution != null
              ? "w-[min(38rem,calc(100vw-1rem))]"
              : "w-[min(25rem,calc(100vw-1rem))]",
          )}
        >
          {open && unassessed ? (
            <UnassessedQualityExplanation entity={entity} id={id} />
          ) : open ? (
            <WhyValueContents {...target} onClose={() => setOpen(false)} />
          ) : null}
        </PopoverContent>
      </Popover>
      {inspected ? (
        <LocalFieldInspector
          target={target}
          open={inspecting}
          opener={() => opener.current}
          onClose={closeInspector}
        />
      ) : null}
    </>
  );
}

function ExplanationHeader({
  label,
  drill,
  glyph,
  onClose,
}: {
  label: string;
  drill: boolean;
  glyph: ReturnType<typeof provenanceKindOf>;
  onClose?: () => void;
}) {
  const Title = drill ? "h3" : PopoverTitle;
  return (
    <div className="flex min-w-0 items-center gap-2 border-b border-border bg-muted/35 px-3.5 py-2.5">
      <Title className="min-w-0 flex-1 text-sm font-semibold text-foreground-strong">
        {inspectorLabel(label)}
      </Title>
      {glyph ? <ProvenanceGlyph kind={glyph} /> : null}
      {onClose ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label="Close"
          onClick={onClose}
        >
          <CloseIcon />
        </Button>
      ) : null}
    </div>
  );
}

function Interpretation({ data }: { data: FieldExplanationOutput }) {
  const { interpretation } = data;
  if (!interpretation) return null;
  const showSummary =
    !data.resolutionEvidence ||
    interpretation.summary !== data.rule.description;
  if (
    !showSummary &&
    !interpretation.caveats.length &&
    !interpretation.nextSteps.length
  )
    return null;
  return (
    <div className="grid gap-1 text-xs leading-5">
      {!data.resolutionEvidence ? (
        <p className="font-medium">{interpretation.result}</p>
      ) : null}
      {showSummary ? <p>{interpretation.summary}</p> : null}
      {!data.qualityBreakdown ? (
        <>
          {interpretation.caveats.map((caveat) => (
            <p key={caveat} className="text-muted-foreground">
              {caveat}
            </p>
          ))}
          {interpretation.nextSteps.map((step) => (
            <p key={step}>{step}</p>
          ))}
        </>
      ) : null}
    </div>
  );
}

/** Query observers and actions mount only while the explanation is open. */
export function WhyValueContents({
  entity,
  id,
  field,
  label,
  surface = "detail",
  qualityChecks,
  anchorFor,
  focusCheck,
  pendingSuggestion,
  scope,
  resolution,
  chrome = "popover",
  onClose,
}: Omit<WhyValueProps, "trigger" | "triggerClassName"> & {
  qualityChecks?: readonly Pick<ExplainedCheck, "check">[];
  /** A panel names the field in its own header; a drill level has crumbs. */
  chrome?: "popover" | "drill" | "panel";
  onClose?: () => void;
}) {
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
  const [previewingReset, setPreviewingReset] = useState(false);
  const scored = field === "dataQuality";
  const hasResolutionLedger = Boolean(
    !scored &&
    result.data?.resolutionEvidence &&
    result.data.publication?.kind !== "superseded",
  );
  const resetPreview = readyResetPreview(result.data?.envelope ?? null);
  const rowQuality =
    scored && resolution
      ? dataQuality.safeParse(fieldValueOf(resolution)).data
      : undefined;
  const chain = (
    <FieldChain
      entity={entity}
      id={id}
      field={field}
      envelope={result.data?.envelope ?? resolution ?? null}
      data={result.data}
      pending={pendingSuggestion}
    />
  );
  // Long rule identifiers must wrap inside the viewport-bounded popover.
  return (
    <div className="flex flex-col">
      {chrome === "panel" ? null : (
        <ExplanationHeader
          label={label}
          drill={chrome === "drill"}
          glyph={provenanceKindOf(result.data?.envelope ?? resolution)}
          onClose={onClose}
        />
      )}
      <div className="grid grid-cols-[minmax(0,1fr)] gap-2 p-3">
        {/* Layered fields lead with their current summary and full priority
          ledger; non-layered fields and pre-load states keep the 4-level
          chain, and a quality score leads with its checks. */}
        {scored ? (
          result.data?.qualityBreakdown ? null : rowQuality ? (
            <QualityGlance entity={entity} quality={rowQuality} />
          ) : null
        ) : hasResolutionLedger && result.data ? (
          <FieldDecisionSummary
            entity={entity}
            id={id}
            field={field}
            envelope={result.data.envelope}
            data={result.data}
            pending={pendingSuggestion}
            previewingReset={previewingReset}
            onToggleResetPreview={() =>
              setPreviewingReset((current) => !current)
            }
          />
        ) : (
          chain
        )}
        {result.data && !scored ? <ChangeAtSource data={result.data} /> : null}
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
          <WhyValueLoadedBody
            entity={entity}
            id={id}
            data={result.data}
            error={result.isError ? result.error : null}
            onRetry={() => void result.refetch()}
            scored={scored}
            chain={chain}
            currentQualityControls={currentQualityControls}
            qualityChecks={qualityChecks}
            anchorFor={anchorFor}
            focusCheck={focusCheck}
            onClose={onClose}
            resetPreviewSource={resetPreview?.source ?? null}
            previewingReset={previewingReset && resetPreview !== null}
          />
        )}
      </div>
    </div>
  );
}

function WhyValueLoadedBody({
  entity,
  id,
  data,
  error,
  onRetry,
  scored,
  chain,
  currentQualityControls,
  qualityChecks,
  anchorFor,
  focusCheck,
  onClose,
  resetPreviewSource,
  previewingReset,
}: {
  entity: Entity;
  id: string;
  data: FieldExplanationOutput;
  error: Error | null;
  onRetry: () => void;
  scored: boolean;
  chain: ReactNode;
  currentQualityControls: NonNullable<
    FieldExplanationOutput["currentQualityControls"]
  >;
  qualityChecks?: readonly Pick<ExplainedCheck, "check">[];
  anchorFor?: WhyValueProps["anchorFor"];
  focusCheck?: WhyValueProps["focusCheck"];
  onClose?: () => void;
  resetPreviewSource: NonNullable<
    ReturnType<typeof readyResetPreview>
  >["source"];
  previewingReset: boolean;
}) {
  const truncatedMentionedInCaveats =
    data.interpretation?.caveats.some((caveat) =>
      caveat.includes("not an exhaustive list"),
    ) ?? false;
  return (
    <>
      {error ? (
        <div className="grid gap-1">
          <ErrorDisplay error={error} title="refreshing this explanation" />
          <Button size="xs" variant="link" onClick={onRetry}>
            Retry explanation
          </Button>
        </div>
      ) : null}
      <Interpretation data={data} />
      {data.publication?.kind === "unavailable" ? (
        <p className="text-xs leading-5 text-muted-foreground">
          {data.publication.reason}
        </p>
      ) : null}
      <ResolutionEvidence
        evidence={data.resolutionEvidence}
        renderFieldWhy={(props) => <WhyValue {...props} />}
        resetPreviewSource={resetPreviewSource}
        previewingReset={previewingReset}
        chainSummarized={allocationSummaryOf(data)?.replacesChain}
      />
      {data.imageChain ? <ImageChain chain={data.imageChain} /> : null}
      {data.qualityBreakdown ? (
        <QualityCalculation
          entity={entity}
          anchorFor={anchorFor}
          onClose={onClose}
          focusCheck={focusCheck}
          breakdown={data.qualityBreakdown}
          entityId={id}
          currentControls={data.currentQualityControls}
          currentValues={data.currentQualityValues}
          envelope={data.envelope}
          evaluatedAt={data.evaluatedAt}
          revision={data.rule.revision}
          renderFieldWhy={(props) => <WhyValue {...props} />}
        />
      ) : null}
      {currentQualityControls.length > 0 ? (
        <section className={cn("grid gap-2", inspectorSectionClassName)}>
          <h3 className={sectionLabelClassName}>Current exception controls</h3>
          {currentQualityControls.map((check) => (
            <div key={check.check} className="grid gap-1 text-xs">
              <p>{check.label}</p>
              <ExceptionControls entityId={id} check={check} />
            </div>
          ))}
        </section>
      ) : null}
      {!data.qualityBreakdown && qualityChecks?.length ? (
        <PropertyQualityChecks entity={entity} id={id} checks={qualityChecks} />
      ) : null}
      <EvidenceList data={data} />
      {data.truncated && !truncatedMentionedInCaveats ? (
        <p className="text-xs leading-5 text-muted-foreground">
          Evidence is bounded; the displayed sources are not an exhaustive list.
        </p>
      ) : null}
      <ExplanationTechnicalDetails data={data}>
        {scored ? chain : null}
      </ExplanationTechnicalDetails>
    </>
  );
}

export function ExplanationTechnicalDetails({
  data,
  children,
}: {
  data: FieldExplanationOutput;
  children?: ReactNode;
}) {
  return (
    // Parts, not `Disclosure`: the trigger keeps this popover's section-label
    // heading, which `Disclosure`'s summary row cannot carry.
    <DisclosureRoot state={{}} className={inspectorSectionClassName}>
      <h3 className={sectionLabelClassName}>
        <DisclosureTrigger>Technical details</DisclosureTrigger>
      </h3>
      <DisclosureBody className="grid gap-2 pt-2">
        <p className="text-xs leading-5">{data.rule.description}</p>
        {children}
        <Facts
          layout="inline"
          className="text-xs"
          facts={[
            {
              label: "Rule",
              icon: <AttributeIcon name="rules" />,
              value: `${data.rule.id} · r${data.rule.revision}`,
              className: "font-mono break-all",
            },
            {
              label: "Result code",
              icon: <AttributeIcon name="code" />,
              value: String(fieldValueOf(data.envelope)),
              className: "font-mono",
              hide:
                !z.string().safeParse(fieldValueOf(data.envelope)).success ||
                data.interpretation?.result === fieldValueOf(data.envelope),
            },
            {
              label: "Evaluated",
              icon: <AttributeIcon name="date" />,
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
        <RawEvidence input={data} />
      </DisclosureBody>
    </DisclosureRoot>
  );
}
