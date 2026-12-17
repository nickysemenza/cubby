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
  fieldEmptyLabel,
  fieldNoneLabel,
} from "@cubby/schemas/field-envelope-presentation";
import type { FieldExplanationOutput } from "@cubby/schemas/field-explanation";
import { useQueryClient } from "@tanstack/react-query";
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
import { Button } from "~/ui/primitives/button";

import {
  ExplanationEntityLink,
  ReadableExplanationValue,
} from "./explanation-primitives";
import { FieldOriginLine, writerName } from "./field-origin";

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
  envelope: ReadableFieldEnvelope;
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
        <p className="flex flex-wrap gap-1 text-muted-foreground">
          <span>{FIELD_RESET_LABEL}:</span>
          <DecisionValue
            entity={entity}
            field={field}
            value={fieldValueOf({ result: resetPreview })}
          />
        </p>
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
      title: source
        ? fieldDecidingLine({
            kind: "source",
            source: source.name ?? source.entityId,
          })
        : "From another record",
      children:
        source && envelope ? (
          <div className="grid gap-1">
            <ExplanationEntityLink
              entity={source.entityKind}
              id={source.entityId}
              name={source.name}
            />
            {deciding === "source" ? (
              <ResultValue envelope={envelope} entity={entity} field={field} />
            ) : null}
          </div>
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
