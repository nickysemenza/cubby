import { entitySchema } from "@cubby/schemas/entity";
import {
  optionPhase,
  type EntityPhase,
} from "@cubby/schemas/entity-definitions/definition-constants";
import { displayItem } from "@cubby/schemas/entity-definitions/label-field";
import { type CompiledEntityPresentation } from "@cubby/schemas/entity-definitions/presentation-types";
import type { EntityFieldModel } from "@cubby/schemas/entity-fields";
import { runWaitingOn, type RunWaitingOn } from "@cubby/schemas/execution";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import {
  recordStage as kernelStage,
  type RecordStage as KernelStage,
} from "@cubby/schemas/field-provenance";
import type { CrossPlatformIconName } from "@cubby/schemas/values/icons";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { z } from "zod";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { renderDetailFieldValue } from "~/entity/display/entity-display";
import { isBrowserRoutedEntity } from "~/entity/entities";
import { entityMetadata } from "~/entity/metadata";
import { formatInstant } from "~/lib/date-format";
import { formatCount, formatCurrency } from "~/lib/number-format";
import { knownStockValue } from "~/lib/pricing-counts";
import type { KindOptionExplanation } from "~/ui/domain/option-glyph";

import { readPathValue } from "../read-path";
import type { DetailRecordOf, GenericDetailEntity } from "./detail-record";

type Field = EntityFieldModel["fields"][number];

const fieldOf = (
  queryClient: QueryClient,
  entity: GenericDetailEntity,
  key: string,
): Field | undefined =>
  entityMetadata(queryClient, entity).fields.fields.find(
    (candidate: Field) => candidate.key === key,
  );

const readField = (record: DetailRecordOf<GenericDetailEntity>, field: Field) =>
  readPathValue(record, field.display.readPath ?? field.readKey ?? field.key);

const stagedOption = z.looseObject({ stage: kernelStage.optional() });

/** The option's declared stage; colour never stands in for it. */
function optionStage(option: unknown): KernelStage | undefined {
  return stagedOption.safeParse(option).data?.stage;
}

/** The roster option a stored enum value names. */
function optionOf(field: Field, raw: unknown) {
  if (typeof raw !== "string") return undefined;
  const options = field.control?.options ?? field.display.valueOptions ?? [];
  return options.find((option) => option.value === raw);
}

/** What `StateBadge` draws for the record's declared `presentation.state`. */
export interface RecordState {
  option: { label: string; stage?: KernelStage };
  phase: EntityPhase;
  reason: string | null;
  wait: RunWaitingOn | undefined;
  stalled: boolean;
  failed: boolean;
}

/**
 * The record's state from `presentation.state`: the option, its phase, the
 * reason text, the wait and the stalled flag. A destructive option is a
 * failure; the badge draws it as one. Null when undeclared or unset.
 */
export function recordStateOf<E extends GenericDetailEntity>(
  queryClient: QueryClient,
  entity: E,
  record: DetailRecordOf<E>,
): RecordState | null {
  const { state }: CompiledEntityPresentation = entityMetadata(
    queryClient,
    entity,
  ).summary;
  if (state === null) return null;
  const field = fieldOf(queryClient, entity, state.field);
  if (!field) return null;
  const raw = readField(record, field);
  if (typeof raw !== "string") return null;
  const option = optionOf(field, raw);
  const valueOf = (key: string) => {
    const declared = fieldOf(queryClient, entity, key);
    return declared ? readField(record, declared) : undefined;
  };
  const text = (key: string | undefined) => {
    if (key === undefined) return null;
    const value = valueOf(key);
    return typeof value === "string" && value !== "" ? value : null;
  };
  const wait =
    state.wait === undefined
      ? undefined
      : runWaitingOn.safeParse(valueOf(state.wait));
  const stage = optionStage(option);
  return {
    option: {
      label:
        entity === "purchase" &&
        state.field === "reconciliation" &&
        raw === "match"
          ? "Receipt reconciles"
          : (option?.label ?? raw),
      stage,
    },
    phase: option ? optionPhase(option) : "active",
    reason: text(state.reason),
    wait: wait?.success ? wait.data : undefined,
    stalled: state.stalled !== undefined && valueOf(state.stalled) === true,
    failed: stage === "stuck",
  };
}

/**
 * Whether the record's work is still under way: the order its workflow
 * section opens in. `presentation.state.recentBy` is the date the work ended;
 * without one, the phase says.
 */
export function recordOpeningOf<E extends GenericDetailEntity>(
  queryClient: QueryClient,
  entity: E,
  record: DetailRecordOf<E>,
): "live" | "finished" {
  const { state }: CompiledEntityPresentation = entityMetadata(
    queryClient,
    entity,
  ).summary;
  const ended =
    state?.recentBy === undefined
      ? undefined
      : fieldOf(queryClient, entity, state.recentBy);
  if (ended) return readField(record, ended) == null ? "live" : "finished";
  const phase = recordStateOf(queryClient, entity, record)?.phase;
  return phase === "active" || phase === "needs" ? "live" : "finished";
}

const kindOptionExplanationSchema = z.object({
  targets: z.string(),
  exclusions: z.string(),
  effects: z.string(),
  dependencies: z.string(),
  cost: z.string(),
  recovery: z.string(),
});

/** The record's kind from `presentation.kind`: its option. */
export interface RecordKind {
  label: string;
  description?: string;
  glyph?: CrossPlatformIconName;
  explanation?: KindOptionExplanation;
}

export function recordKindOf<E extends GenericDetailEntity>(
  queryClient: QueryClient,
  entity: E,
  record: DetailRecordOf<E>,
): RecordKind | null {
  const { kind }: CompiledEntityPresentation = entityMetadata(
    queryClient,
    entity,
  ).summary;
  if (kind === null) return null;
  const field = fieldOf(queryClient, entity, kind.field);
  if (!field) return null;
  const raw = readField(record, field);
  const option = optionOf(field, raw);
  if (typeof raw !== "string") return null;
  const parsedExplanation =
    option && "explanation" in option
      ? kindOptionExplanationSchema.safeParse(option.explanation)
      : null;
  return {
    label: option?.label ?? raw,
    description:
      option &&
      "description" in option &&
      typeof option.description === "string"
        ? option.description
        : undefined,
    glyph: option && "glyph" in option ? option.glyph : undefined,
    explanation: parsedExplanation?.success
      ? parsedExplanation.data
      : undefined,
  };
}

/** A line's value: a linked display item, plain text, or the field's renderer. */
function lineValue<E extends GenericDetailEntity>(
  queryClient: QueryClient,
  entity: E,
  record: DetailRecordOf<E>,
  field: Field,
  raw: unknown,
): ReactNode {
  if (typeof raw === "string") return raw;
  const item = displayItem.safeParse(raw);
  if (item.success) {
    const target = entitySchema.safeParse(item.data.entity);
    return target.success &&
      item.data.id &&
      isBrowserRoutedEntity(target.data) ? (
      <EntityRefLink
        entity={target.data}
        id={item.data.id}
        name={item.data.title}
        bare
      />
    ) : (
      item.data.title
    );
  }
  return renderDetailFieldValue(queryClient, entity, record, field);
}

/**
 * The declared `detail.lines`, each label with its drawn value. A number
 * field's line is a figure: lines carrying figures draw as key facts. A line
 * with nothing recorded is left out; the header never prints "Not recorded".
 */
function headerLinesOf<E extends GenericDetailEntity>(
  queryClient: QueryClient,
  entity: E,
  record: DetailRecordOf<E>,
): {
  label: string;
  value: ReactNode;
  figure: boolean;
}[] {
  const { detail }: CompiledEntityPresentation = entityMetadata(
    queryClient,
    entity,
  ).summary;
  return detail.lines.flatMap((line) => {
    const field = fieldOf(queryClient, entity, line.field);
    const raw = field ? readField(record, field) : undefined;
    return field && raw !== null && raw !== undefined && raw !== ""
      ? [
          {
            label: line.label,
            value: lineValue(queryClient, entity, record, field, raw),
            figure: field.kind === "number",
          },
        ]
      : [];
  });
}

/**
 * The declared lines as the identity row's context: `Label value` runs on one
 * muted line, each wrapping whole.
 */
export function RecordContextLines<E extends GenericDetailEntity>({
  entity,
  record,
}: {
  entity: E;
  record: DetailRecordOf<E>;
}) {
  const queryClient = useQueryClient();
  if (
    entity === "location" &&
    "valuation" in record.fields &&
    "lastBulkInventory" in record
  ) {
    const valuation = fieldValueOf(record.fields.valuation);
    const value = valuation
      ? knownStockValue(
          valuation.totalValuation,
          valuation.totalItemCount,
          valuation.total,
        )
      : null;
    return (
      <>
        {valuation ? (
          <span>
            {formatCount(valuation.directItemCount)} here ·{" "}
            {formatCount(valuation.totalItemCount)} total
          </span>
        ) : null}
        {value !== null ? (
          <span>
            <span className="font-mono text-foreground">
              {formatCurrency(value)}
            </span>{" "}
            known
          </span>
        ) : null}
        {record.lastBulkInventory ? (
          <span>
            Checked {formatInstant(record.lastBulkInventory, "dateShort")}
          </span>
        ) : null}
      </>
    );
  }
  return headerLinesOf(queryClient, entity, record).map((line) => (
    <span key={line.label} className="min-w-0">
      {line.label}{" "}
      <span
        className={
          line.figure
            ? "font-mono font-medium text-foreground tabular-nums"
            : "font-medium text-foreground"
        }
      >
        {line.value}
      </span>
    </span>
  ));
}

const storedSummary = z.object({
  text: z.string().min(1),
  model: z.string().min(1),
  writtenAt: z.string().optional(),
});

/** The stored AI summary `detail.aiSummary` names, when the record has one. */
export function aiSummaryOf<E extends GenericDetailEntity>(
  queryClient: QueryClient,
  entity: E,
  record: DetailRecordOf<E>,
): z.infer<typeof storedSummary> | null {
  const { detail }: CompiledEntityPresentation = entityMetadata(
    queryClient,
    entity,
  ).summary;
  const key = detail.aiSummary;
  if (key === null) return null;
  const field = fieldOf(queryClient, entity, key);
  const parsed = storedSummary.safeParse(
    field ? readField(record, field) : undefined,
  );
  return parsed.success ? parsed.data : null;
}

/**
 * The labelled summary, held to three lines until the member asks for the
 * rest. Only renders the expand toggle when the text actually overflows three
 * lines.
 */
export function RecordAiSummary({
  text,
  attribution,
}: {
  text: string;
  attribution: string;
}) {
  const [open, setOpen] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const bodyRef = useRef<HTMLParagraphElement>(null);

  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (!el || open) return;
    const measure = () => {
      setOverflows(el.scrollHeight > el.clientHeight + 1);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [text, open]);

  return (
    <section
      aria-label="Summary by Cubby"
      className="record-prose min-w-0 pt-1 text-sm"
    >
      <p className="mb-0.5 text-xs text-muted-foreground">{attribution}</p>
      <p
        ref={bodyRef}
        className={
          open
            ? "whitespace-pre-line text-foreground"
            : "line-clamp-3 whitespace-pre-line text-foreground"
        }
      >
        {text}
      </p>
      {overflows || open ? (
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
          className="rounded-sm text-xs text-link outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11"
        >
          {open ? "Show less" : "Show full summary"}
        </button>
      ) : null}
    </section>
  );
}
