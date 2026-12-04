import { auditEntitySchema } from "@cubby/schemas/audit";
import {
  scoredEntities,
  dataQualityGap,
  dataQualityException,
} from "@cubby/schemas/data-quality";
import { entitySchema, type Entity } from "@cubby/schemas/entity";
import { fieldDecisionOf, fieldValueOf } from "@cubby/schemas/field-envelope";
import type { ReadableFieldEnvelope } from "@cubby/schemas/field-envelope";
import { explanationFactLabel } from "@cubby/schemas/field-envelope-presentation";
import {
  fieldExplanationSource,
  fieldExplanationInput,
  type FieldExplanationOutput,
} from "@cubby/schemas/field-explanation";
import { resolvedListSchema } from "@cubby/schemas/field-resolution";
import { parseShortcode } from "@cubby/shared";
import { InfoIcon } from "@phosphor-icons/react/dist/csr/Info";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { z } from "zod";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { ResolvedListValue } from "~/entity/display/resolved-list-value";
import { isBrowserRoutedEntity } from "~/entity/entities";
import { ExceptionControls } from "~/entity/fields/field-explanation-exception";
import {
  MachineryPanelFor,
  useMachinery,
} from "~/entity/machinery/record-machinery";
import { useEntityMetadata } from "~/entity/metadata";
import { useListQuery } from "~/entity/table/list-query-context";
import { entityRipple } from "~/integrations/tanstack-query/cache-tags";
import { fieldExplanation } from "~/integrations/tanstack-query/generated/domains/fieldExplanation.gen";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import { dataQualityStatusLabel } from "~/lib/data-quality-options";
import { formatCurrency } from "~/lib/number-format";
import { CELL_RAIL_BUTTON_CLASS } from "~/ui/data-table/cell-frame";
import { SourceStack } from "~/ui/derived/source-stack";
import { ErrorDisplay } from "~/ui/feedback/error-display";
import {
  Disclosure,
  DisclosureBody,
  DisclosureRoot,
  DisclosureTrigger,
} from "~/ui/layout/disclosure";
import { Stack } from "~/ui/layout/stack";
import { Button } from "~/ui/primitives/button";
import {
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from "~/ui/primitives/popover";
import { Facts } from "~/ui/records/facts";
import { Ledger, LedgerCell, LedgerRow } from "~/ui/records/ledger";
import { RecordPillHost } from "~/ui/records/record-pill";
import { Badge } from "~/ui/reui/badge";
import { Description } from "~/ui/text/description";
import { ExternalLinkText } from "~/ui/text/external-link";
import JsonRenderer from "~/ui/text/json-renderer";
import { NoneValue } from "~/ui/text/none-value";
import { DateDisplay } from "~/ui/values/date-display";

import { FieldChain } from "./decision-chain";
import { ImageChain } from "./image-chain";
import {
  ResolutionEvidence,
  sectionLabelClassName,
} from "./resolution-evidence";

type ExplanationSource = z.infer<typeof fieldExplanationSource>;
type ExplanationValue = ExplanationSource["value"];
const explanationScalar = z.union([z.string(), z.number(), z.boolean()]);
const explanationResolvedList = z.array(resolvedListSchema.element.strict());
const explanationRecord = z.record(z.string(), z.json());

export function ReadableExplanationValue({
  value,
  depth = 0,
  property,
}: {
  value: ExplanationValue;
  depth?: number;
  property?: string;
}) {
  if (value === null) return <NoneValue />;
  const textValue = z.string().safeParse(value);
  if (textValue.success && property === "externalId")
    return <span className="break-words">{textValue.data}</span>;
  const reference = textValue.success ? parseShortcode(textValue.data) : null;
  if (reference)
    return (
      <ExplanationEntityLink entity={reference.type} id={reference.shortcode} />
    );
  if (textValue.success) {
    const formatted = readableExplanationText(textValue.data);
    if (formatted) return formatted;
  }
  const amount = property === "amount" ? z.number().safeParse(value) : null;
  if (amount?.success)
    return (
      <span className="font-mono tabular-nums">
        {formatCurrency(amount.data)}
      </span>
    );
  const scalar = explanationScalar.safeParse(value);
  if (scalar.success) {
    const boolean = z.boolean().safeParse(scalar.data);
    const display = boolean.success
      ? boolean.data
        ? "Yes"
        : "No"
      : scalar.data;
    return <span className="break-words">{display}</span>;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return <NoneValue />;
    const resolved = explanationResolvedList.safeParse(value);
    if (resolved.success)
      return (
        <ResolvedListValue
          items={resolved.data}
          renderReference={(ref, label) => {
            const entity = entitySchema.safeParse(ref.entityKind);
            return entity.success ? (
              <ExplanationEntityLink
                entity={entity.data}
                id={ref.entityId}
                name={label}
              />
            ) : (
              <span>{label}</span>
            );
          }}
        />
      );
    const occurrences = new Map<string, number>();
    return (
      <ul className="grid gap-2 pl-4 text-xs">
        {value.map((item) => {
          const contentKey = JSON.stringify(item);
          const occurrence = occurrences.get(contentKey) ?? 0;
          occurrences.set(contentKey, occurrence + 1);
          return (
            <li key={`${contentKey}:${occurrence}`} className="list-disc">
              <ReadableExplanationValue value={item} depth={depth + 1} />
            </li>
          );
        })}
      </ul>
    );
  }
  return <ReadableExplanationRecord value={value} depth={depth} />;
}

function readableExplanationText(value: string) {
  if (/^https?:\/\//i.test(value) && z.url().safeParse(value).success)
    return (
      <ExternalLinkText
        href={value}
        className="max-w-full [&>span]:min-w-0 [&>span]:[overflow-wrap:anywhere]"
      />
    );
  if (z.iso.datetime({ offset: true }).safeParse(value).success)
    return <DateDisplay timestamp={value} />;
  if (z.iso.date().safeParse(value).success)
    return <DateDisplay start={value} />;
  return null;
}

function ReadableExplanationRecord({
  value,
  depth,
}: {
  value: ExplanationValue;
  depth: number;
}) {
  const record = explanationRecord.safeParse(value);
  if (!record.success) return <span>Unavailable</span>;
  const recordID = z.string().safeParse(record.data.id);
  const recordReference = recordID.success
    ? parseShortcode(recordID.data)
    : null;
  if (recordReference) {
    const recordName = z.string().safeParse(record.data.name);
    const facts = Object.fromEntries(
      Object.entries(record.data).filter(
        ([key]) => key !== "id" && key !== "name",
      ),
    );
    return (
      <div className="grid gap-1.5">
        <ExplanationEntityLink
          entity={recordReference.type}
          id={recordReference.shortcode}
          name={recordName.success ? recordName.data : null}
        />
        {Object.keys(facts).length > 0 ? (
          <ReadableExplanationValue value={facts} depth={depth} />
        ) : null}
      </div>
    );
  }
  return (
    <div className="@container">
      <dl className="grid gap-x-3 gap-y-1 text-xs @min-[18rem]:grid-cols-[minmax(5rem,0.35fr)_minmax(0,1fr)]">
        {Object.entries(record.data).map(([key, item]) => (
          <div key={key} className="contents">
            <dt className="break-words text-muted-foreground">
              {explanationFactLabel(key) ?? <code>{key}</code>}
            </dt>
            <dd className="min-w-0">
              <ReadableExplanationValue
                value={item}
                depth={depth + 1}
                property={key}
              />
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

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

export function ExplanationEntityLink({
  entity,
  id,
  name,
}: {
  entity: Entity;
  id: string;
  name?: string | null;
}) {
  const auditable = auditEntitySchema.safeParse(entity);
  // An explanation is a sentence; its records read as words in it.
  return (
    <RecordPillHost host="prose">
      {name && isBrowserRoutedEntity(entity) ? (
        <EntityRefLink entity={entity} id={id} name={name} />
      ) : auditable.success ? (
        <EntityRefLink entity={auditable.data} id={id} name={name} />
      ) : isBrowserRoutedEntity(entity) ? (
        <EntityRefLink entity={entity} id={id} name={name ?? id} />
      ) : (
        <span className="font-mono text-xs">{id}</span>
      )}
    </RecordPillHost>
  );
}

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
  check,
  entityId,
  controls = true,
  controlCheck,
}: {
  check: ExplainedCheck;
  entityId: string;
  controls?: boolean;
  controlCheck?: ExplainedCheck;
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
        {controls ? (
          <ExceptionControls
            entityId={entityId}
            check={controlCheck ?? check}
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
  breakdown,
  entityId,
  currentControls,
}: {
  breakdown: NonNullable<FieldExplanationOutput["qualityBreakdown"]>;
  entityId: string;
  currentControls?: readonly ExplainedCheck[];
}) {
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
      <Disclosure summary="All checks">
        <p className="pb-2 text-xs leading-5 tabular-nums">
          {breakdown.summary}
        </p>
        {breakdown.checks.map((check) => (
          <p key={check.check} className="text-xs">
            {check.label} · {check.weightLabel}
          </p>
        ))}
      </Disclosure>
      <Ledger>
        {breakdown.checks.map((check) => (
          <QualityCheckRow
            key={check.check}
            check={check}
            entityId={entityId}
            controls={
              currentControls === undefined ||
              currentControls.some((current) => current.check === check.check)
            }
            controlCheck={currentControls?.find(
              (current) => current.check === check.check,
            )}
          />
        ))}
      </Ledger>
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
}: WhyValueProps) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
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
            aria-label={`How ${label.toLowerCase()} is determined`}
          />
        }
      >
        <InfoIcon className={surface === "list" ? "size-3" : "size-3.5"} />
      </PopoverTrigger>
      <PopoverContent className="max-h-[min(42rem,85dvh,var(--available-height))] w-[min(25rem,calc(100vw-1rem))] overflow-y-auto overscroll-contain p-0">
        {open &&
        field === "dataQuality" &&
        !z.enum(scoredEntities).safeParse(entity).success ? (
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
  pendingSuggestion,
  scope,
  resolution,
}: WhyValueProps) {
  const queryClient = useQueryClient();
  const refresh = useMutation({
    mutationFn: async () => {
      await invalidateOperationTags(queryClient, entityRipple(entity));
    },
  });
  const metadata = useEntityMetadata(entity);
  const listQuery = useListQuery(entity);
  const kernel = useMachinery({ entity, id, field });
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
  // Long rule identifiers must wrap inside the viewport-bounded popover.
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-3 p-3">
      <PopoverTitle className="text-sm font-semibold">
        Why this value · {label}
      </PopoverTitle>
      {/* One chain at every load state: the row's envelope fills the deciding
          level before the explanation arrives; suggestion review stays
          available while it loads or fails. */}
      <FieldChain
        entity={entity}
        id={id}
        field={field}
        envelope={result.data?.envelope ?? resolution ?? null}
        data={result.data}
        machinery={kernel.data?.machinery}
        pending={pendingSuggestion}
        onSet={onSet}
      />
      {kernel.data?.machinery ? (
        <MachineryPanelFor
          target={{ entity, id, field }}
          read={kernel.data.machinery}
          scope="field"
        />
      ) : kernel.isError ? (
        <ErrorDisplay
          error={kernel.error}
          title="how Cubby worked this out"
          onRetry={() => void kernel.refetch()}
        />
      ) : null}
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
          <p className="text-xs leading-5">{result.data.publication.reason}</p>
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
          <ResolutionEvidence evidence={result.data.resolutionEvidence} />
          {result.data.imageChain ? (
            <ImageChain chain={result.data.imageChain} />
          ) : null}
          {result.data.qualityBreakdown ? (
            <QualityCalculation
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
