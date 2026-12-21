import type { Entity } from "@cubby/schemas/entity";
import {
  fieldDecisionOf,
  fieldValueOf,
  type ReadableFieldEnvelope,
} from "@cubby/schemas/field-envelope";
import {
  FIELD_RELEASED_LABEL,
  FIELD_RESET_LABEL,
  FIELD_STALE_LABEL,
  FIELD_WAITING_LABEL,
  fieldDecidingLine,
  fieldDefaultLabel,
  fieldEmptyLabel,
  fieldLabelledDefault,
  fieldMatchesReset,
  fieldNoneLabel,
} from "@cubby/schemas/field-envelope-presentation";
import type { FieldExplanationOutput } from "@cubby/schemas/field-explanation";
import { useQueryClient } from "@tanstack/react-query";
import { cn } from "cn";
import type { ReactNode } from "react";
import { z } from "zod";

import { ProjectSiteList } from "~/entity/components/project-sites";
import {
  FieldResolutionEntityActions,
  resolutionPolicyFor,
} from "~/entity/fields/field-resolution";
import { compactFieldText } from "~/entity/fields/field-text";
import { useEntityMetadata } from "~/entity/metadata";
import { authClient } from "~/lib/auth-client";
import { DateDisplay } from "~/ui/data-ink/date-display";
import {
  DecisionLevels,
  type DecisionLevel,
} from "~/ui/machinery/decision-levels";
import { IridescentProposalFrame } from "~/ui/machinery/iridescent-proposal-frame";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";

import {
  ExplanationEntityLink,
  ReadableExplanationValue,
} from "./explanation-primitives";
import { FieldOriginLine, writerName } from "./field-origin";
import {
  AllocationShares,
  allocationSummaryOf,
  type AllocationSummary,
} from "./resolution-evidence";

export function DecisionValue({
  entity,
  field,
  value,
}: {
  entity?: Entity;
  field?: string;
  value: unknown;
}) {
  if (
    entity === "project" &&
    field === "locations" &&
    Array.isArray(value) &&
    value.length
  )
    return <ProjectSiteList names={value} />;
  return entity && field ? (
    <EntityDecisionValue entity={entity} field={field} value={value} />
  ) : (
    <ReadableExplanationValue value={z.json().parse(value)} />
  );
}

function EntityDecisionValue({
  entity,
  field,
  value,
}: {
  entity: Entity;
  field: string;
  value: unknown;
}) {
  const queryClient = useQueryClient();
  const metadata = useEntityMetadata(entity);
  const model = metadata.fields.fields.find(
    (candidate) => candidate.key === field,
  );
  const label = model
    ? compactFieldText(queryClient, entity, { [model.key]: value }, model)
    : null;
  return label && label !== value ? (
    <span className="break-words">{label}</span>
  ) : (
    <ReadableExplanationValue value={z.json().parse(value)} />
  );
}

/** The deciding level from the server's envelope; clients never rerun precedence. */
function decidingLevel(
  envelope: ReadableFieldEnvelope | null,
): DecisionLevel | undefined {
  if (!envelope) return undefined;
  if (envelope.result.kind === "missing") return "waiting";
  const decision = fieldDecisionOf(envelope);
  switch (decision?.provenance?.kind) {
    case "own":
      return "own";
    case "inherited":
    case "default":
      return "source";
    case "computed":
    case "allocated":
      return "cubby";
    default:
      return decision?.outcome.kind === "empty" &&
        decision.outcome.reason === "explicit_none"
        ? "own"
        : undefined;
  }
}

function ResultValue({
  envelope,
  entity,
  field,
}: {
  envelope: Pick<ReadableFieldEnvelope, "result">;
  entity: Entity;
  field: string;
}) {
  const queryClient = useQueryClient();
  const labels = resolutionPolicyFor(queryClient, entity, field)?.labels;
  const empty = fieldEmptyLabel(envelope, labels);
  if (empty !== null)
    return <span className="text-muted-foreground">{empty}</span>;
  const decision = fieldDecisionOf(envelope);
  if (decision?.outcome.kind !== "value") return null;
  return (
    <DecisionValue
      entity={entity}
      field={field}
      value={decision.outcome.value}
    />
  );
}

/** Server-computed reset preview and the record it would come from. */
export function readyResetPreview(envelope: ReadableFieldEnvelope | null) {
  if (!envelope) return null;
  const { controls } = envelope.current;
  if (
    controls.kind !== "editable" ||
    controls.reset.kind !== "available" ||
    controls.reset.preview.kind !== "ready"
  )
    return null;
  const result = controls.reset.preview.result;
  const provenance = result.decision.provenance;
  const source =
    provenance?.kind === "inherited" || provenance?.kind === "default"
      ? provenance.source
      : null;
  return { result, source };
}

function DecidingOwnerLine({
  envelope,
  by,
  labels,
  outcome,
  allocation,
}: {
  envelope: Pick<ReadableFieldEnvelope, "result"> & {
    current?: ReadableFieldEnvelope["current"];
  };
  by: string | null;
  labels?: Parameters<typeof fieldDefaultLabel>[0];
  outcome?: NonNullable<
    FieldExplanationOutput["resolutionEvidence"]
  >["outcome"];
  allocation?: AllocationSummary | null;
}) {
  if (envelope.result.kind === "missing")
    return <span className="text-warning-ink">{FIELD_WAITING_LABEL}</span>;
  const decision = fieldDecisionOf(envelope);
  const provenance = decision?.provenance;
  const assignment = envelope.current?.assignment ?? null;
  const isBlocked =
    decision?.outcome.kind === "empty" && decision.outcome.reason === "blocked";
  const tone = isBlocked ? "text-destructive" : "text-positive";
  if (assignment?.kind === "none")
    return (
      <span className={tone}>
        {fieldDecidingLine({ kind: "none", by: by ?? "you" })}
      </span>
    );
  if (provenance?.kind === "own")
    return (
      <span className={tone}>
        {by ? fieldDecidingLine({ kind: "set", by }) : "This record"}
      </span>
    );
  if (
    (provenance?.kind === "inherited" || provenance?.kind === "default") &&
    provenance.source
  )
    return (
      <span className={cn("inline-flex flex-wrap items-center gap-1", tone)}>
        <span>From</span>
        <ExplanationEntityLink
          entity={provenance.source.entityKind}
          id={provenance.source.entityId}
          name={provenance.source.name}
        />
      </span>
    );
  if (provenance?.kind === "default" && labels?.default)
    return <span className={tone}>{fieldDefaultLabel(labels)}</span>;
  if (allocation?.replacesChain)
    return (
      <span className="font-normal text-muted-foreground">
        {allocation.follows}
      </span>
    );
  if (provenance?.kind === "allocated")
    return (
      <span className={tone}>
        {outcome === "mixed"
          ? "Mixed across contributing items"
          : "Allocated from contributing items"}
      </span>
    );
  if (provenance?.kind === "computed")
    return <span className={tone}>{fieldDecidingLine({ kind: "cubby" })}</span>;
  if (outcome === "unset") return null;
  if (assignment?.kind === "inherit")
    return (
      <span className="text-muted-foreground">{FIELD_RELEASED_LABEL}</span>
    );
  return null;
}

/**
 * Compact header for a layered field whose full priority ledger is rendered
 * directly below: effective value, deciding owner, edit/authority actions,
 * server reset preview and redundancy notice, without duplicating the 4-row
 * generic chain.
 */
export function FieldDecisionSummary({
  entity,
  id,
  field,
  envelope,
  data,
  pending,
  onSet,
  readOnly,
  previewingReset = false,
  onToggleResetPreview,
}: {
  entity: Entity;
  id: string;
  field: string;
  envelope: ReadableFieldEnvelope;
  data?: FieldExplanationOutput;
  pending?: ReactNode;
  onSet?: () => void;
  readOnly?: boolean;
  previewingReset?: boolean;
  onToggleResetPreview?: () => void;
}) {
  const session = authClient.useSession();
  const queryClient = useQueryClient();
  const { controls } = envelope.current;
  const origin = data?.origin ?? null;
  const allocation = data ? allocationSummaryOf(data) : null;
  const by = origin?.writer
    ? writerName(origin.writer, session.data?.user.name)
    : null;
  const resetPreview = readyResetPreview(envelope);
  const labels = resolutionPolicyFor(queryClient, entity, field)?.labels;
  const showingPreview = Boolean(previewingReset && resetPreview);
  const displayedEnvelope = showingPreview
    ? { result: resetPreview!.result }
    : envelope;

  const setButton =
    !readOnly && onSet && controls.kind === "editable" ? (
      <Button variant="link" size="xs" onClick={onSet}>
        Set value…
      </Button>
    ) : null;
  return (
    <section
      aria-label="Current value summary"
      className="grid min-w-0 gap-1.5"
    >
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <div
          className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5"
          aria-live="polite"
        >
          <div className="text-lg leading-tight font-semibold text-foreground-strong">
            <ResultValue
              envelope={displayedEnvelope}
              entity={entity}
              field={field}
            />
          </div>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs font-medium">
            {showingPreview ? (
              <span className="text-positive">
                Preview ·{" "}
                <DecidingOwnerLine
                  envelope={displayedEnvelope}
                  by={null}
                  outcome={data?.resolutionEvidence?.outcome}
                />
              </span>
            ) : (
              <DecidingOwnerLine
                envelope={envelope}
                by={by}
                labels={resolutionPolicyFor(queryClient, entity, field)?.labels}
                outcome={data?.resolutionEvidence?.outcome}
                allocation={allocation}
              />
            )}
            {!showingPreview && envelope.result.kind === "cached" ? (
              <span className="font-normal text-muted-foreground">
                <DateDisplay timestamp={envelope.result.computedAt} />
                {envelope.result.freshness === "stale"
                  ? ` · ${FIELD_STALE_LABEL}`
                  : null}
              </span>
            ) : null}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5 empty:hidden">
          {!showingPreview && allocation?.replacesChain ? (
            <Badge
              variant={
                data?.resolutionEvidence?.outcome === "mixed"
                  ? "warning"
                  : "outline"
              }
              size="xs"
            >
              {allocation.count}
            </Badge>
          ) : null}
          {!resetPreview ? setButton : null}
          {resetPreview && onToggleResetPreview ? (
            <Button
              type="button"
              variant="outline"
              size="xs"
              aria-pressed={showingPreview}
              onClick={onToggleResetPreview}
            >
              {showingPreview ? "Exit preview" : "Preview reset"}
            </Button>
          ) : null}
        </div>
      </div>

      {allocation ? <AllocationShares shares={allocation.shares} /> : null}

      {data && origin ? (
        <FieldOriginLine
          data={data}
          origin={origin}
          resetOffered={
            controls.kind === "editable" && controls.reset.kind === "available"
          }
          guess={
            origin.guess ? (
              <DecisionValue
                entity={entity}
                field={field}
                value={origin.guess.value}
              />
            ) : null
          }
        />
      ) : null}

      {resetPreview ? (
        <div
          data-slot="reset-preview"
          className="rounded-well bg-well px-2.5 py-1.5 text-xs leading-5 text-foreground"
        >
          {showingPreview ? (
            <p className="text-muted-foreground">
              Preview only. Your saved override is unchanged.
            </p>
          ) : (
            <div className="flex flex-wrap items-baseline gap-x-1 gap-y-0.5">
              {fieldMatchesReset(envelope, labels) ? (
                <strong className="font-semibold text-foreground-strong">
                  Redundant override.
                </strong>
              ) : null}
              <span className="text-muted-foreground">
                {FIELD_RESET_LABEL}:
              </span>
              <span className="font-medium">
                <ResultValue
                  envelope={{ result: resetPreview.result }}
                  entity={entity}
                  field={field}
                />
              </span>
              {resetPreview.source ? (
                <span className="inline-flex flex-wrap items-center gap-1 text-muted-foreground">
                  <span>from</span>
                  <ExplanationEntityLink
                    entity={resetPreview.source.entityKind}
                    id={resetPreview.source.entityId}
                    name={resetPreview.source.name}
                  />
                </span>
              ) : (
                <span className="text-muted-foreground">
                  {fieldLabelledDefault(resetPreview, labels)}
                </span>
              )}
            </div>
          )}
        </div>
      ) : null}

      {!readOnly && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 empty:hidden">
          {resetPreview ? setButton : null}
          <FieldResolutionEntityActions
            entity={entity}
            id={id}
            field={field}
            resolution={envelope}
          />
        </div>
      )}

      {pending ? (
        <div className="grid gap-1">
          <p className="text-xs font-medium text-foreground">
            Cubby&apos;s suggestion
          </p>
          <IridescentProposalFrame innerClassName="p-2">
            {pending}
          </IridescentProposalFrame>
        </div>
      ) : null}
    </section>
  );
}

/** The own level: the value set here, who set it, and the field's actions. */
function OwnLevel({
  entity,
  id,
  field,
  envelope,
  data,
  deciding,
  onSet,
  readOnly,
}: {
  entity: Entity;
  id: string;
  field: string;
  envelope: ReadableFieldEnvelope;
  data?: FieldExplanationOutput;
  deciding: boolean;
  onSet?: () => void;
  readOnly?: boolean;
}) {
  const queryClient = useQueryClient();
  const { assignment, controls } = envelope.current;
  const labels = resolutionPolicyFor(queryClient, entity, field)?.labels;
  if (assignment === null && controls.kind !== "editable") return null;
  const origin = data?.origin ?? null;
  const resetPreview =
    controls.kind === "editable" &&
    controls.reset.kind === "available" &&
    controls.reset.preview.kind === "ready"
      ? controls.reset.preview.result
      : null;
  return (
    <div className="grid gap-1">
      {assignment?.kind === "value" ? (
        <DecisionValue entity={entity} field={field} value={assignment.value} />
      ) : assignment?.kind === "none" ? (
        <span>{fieldNoneLabel(labels)}</span>
      ) : deciding ? (
        <ResultValue envelope={envelope} entity={entity} field={field} />
      ) : null}
      {data && origin ? (
        <FieldOriginLine
          data={data}
          origin={origin}
          resetOffered={
            controls.kind === "editable" && controls.reset.kind === "available"
          }
          guess={
            origin.guess ? (
              <DecisionValue
                entity={entity}
                field={field}
                value={origin.guess.value}
              />
            ) : null
          }
        />
      ) : null}
      {!readOnly && (
        <div className="flex flex-wrap gap-2">
          {onSet && controls.kind === "editable" ? (
            <Button variant="link" size="xs" onClick={onSet}>
              Set value…
            </Button>
          ) : null}
          <FieldResolutionEntityActions
            entity={entity}
            id={id}
            field={field}
            resolution={envelope}
          />
        </div>
      )}
      {resetPreview ? (
        <div className="flex flex-wrap gap-1 text-muted-foreground">
          <span>{FIELD_RESET_LABEL}:</span>
          <DecisionValue
            entity={entity}
            field={field}
            value={fieldValueOf({ result: resetPreview })}
          />
          <span>{fieldLabelledDefault({ result: resetPreview }, labels)}</span>
        </div>
      ) : null}
    </div>
  );
}

/**
 * Why this value: one chain in
 * precedence order (own, source, Cubby, waiting), the same rows at every
 * load state, with the deciding level filled once the envelope is known.
 * The one reset action is "Let Cubby decide", with its exact preview.
 */
export function FieldChain({
  entity,
  id,
  field,
  envelope,
  data,
  pending,
  onSet,
  readOnly,
}: {
  entity: Entity;
  id: string;
  field: string;
  /** The field's envelope from the row or the explanation, whichever is loaded. */
  envelope: ReadableFieldEnvelope | null;
  /** The loaded explanation; absent while it loads or after it fails. */
  data?: FieldExplanationOutput;
  pending?: ReactNode;
  onSet?: () => void;
  readOnly?: boolean;
}) {
  const session = authClient.useSession();
  const deciding = decidingLevel(envelope);
  const decision = envelope ? fieldDecisionOf(envelope) : null;
  const provenance = decision?.provenance;
  const source =
    provenance?.kind === "inherited" || provenance?.kind === "default"
      ? provenance.source
      : null;
  const assignment = envelope?.current.assignment ?? null;
  const origin = data?.origin ?? null;
  const by = origin?.writer
    ? writerName(origin.writer, session.data?.user.name)
    : null;
  const ownTitle =
    assignment?.kind === "none"
      ? fieldDecidingLine({ kind: "none", by: by ?? "you" })
      : assignment?.kind === "value" && by
        ? fieldDecidingLine({ kind: "set", by })
        : assignment?.kind === "inherit"
          ? FIELD_RELEASED_LABEL
          : "This record";
  const result = envelope?.result;
  const rows: Parameters<typeof DecisionLevels>[0]["rows"][number][] = [
    {
      level: "own",
      title: ownTitle,
      children: envelope ? (
        <OwnLevel
          entity={entity}
          id={id}
          field={field}
          envelope={envelope}
          data={data}
          deciding={deciding === "own"}
          readOnly={readOnly}
          onSet={onSet}
        />
      ) : null,
    },
    {
      level: "source",
      title: source ? (
        <span className="inline-flex min-w-0 flex-wrap items-center gap-1">
          <span>From</span>
          <ExplanationEntityLink
            entity={source.entityKind}
            id={source.entityId}
            name={source.name}
          />
        </span>
      ) : (
        "From another record"
      ),
      children:
        source && envelope && deciding === "source" ? (
          <ResultValue envelope={envelope} entity={entity} field={field} />
        ) : null,
    },
    {
      level: "cubby",
      title: fieldDecidingLine({ kind: "cubby" }),
      children:
        deciding === "cubby" && envelope ? (
          <div className="grid gap-1">
            <ResultValue envelope={envelope} entity={entity} field={field} />
            {result?.kind === "cached" ? (
              <p className="text-muted-foreground">
                <DateDisplay timestamp={result.computedAt} />
                {result.freshness === "stale"
                  ? ` · ${FIELD_STALE_LABEL}`
                  : null}
              </p>
            ) : null}
          </div>
        ) : null,
    },
    {
      level: "waiting",
      title: FIELD_WAITING_LABEL,
    },
    ...(pending
      ? [
          {
            level: "pending" as const,
            title: "Cubby's suggestion",
            // Unconfirmed: the one place a chain row wears the iridescent
            // proposal border; it drops once the suggestion is decided.
            children: (
              <IridescentProposalFrame innerClassName="p-2">
                {pending}
              </IridescentProposalFrame>
            ),
          },
        ]
      : []),
  ];
  return <DecisionLevels deciding={deciding} rows={rows} />;
}
