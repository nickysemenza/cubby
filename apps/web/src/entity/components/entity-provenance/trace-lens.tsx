import { evidenceRouteLabel } from "@cubby/schemas/data-sources";
import { entitySchema } from "@cubby/schemas/entity";
import type { EntityProvenanceGraphOutput } from "@cubby/schemas/field-explanation";
import type { RecordTrace } from "@cubby/schemas/observability";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { cn } from "cn";
import { type CSSProperties, type ReactNode, useId, useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { isBrowserRoutedEntity } from "~/entity/entities";
import { ShortcodeProse } from "~/entity/prose/shortcode-prose";
import { formatInstant } from "~/lib/date-format";
import { PRECEDENCE_LAYERS } from "~/ui/machinery/precedence-layers";
import { SourceStack, type SourceStackRow } from "~/ui/machinery/source-stack";

import {
  mapFactsToTraceValues,
  type ReplacedTraceValue,
  type TraceValueRow,
} from "./provenance-helpers";

type TraceHop = RecordTrace["hops"][number];
type TraceSelection =
  | { kind: "step"; hopKey: string }
  | { kind: "value"; factId: string }
  | null;

type BadgeTone = {
  ink: string;
  surface: string;
};

const SHORTCODE_TOKEN = /(^|[^A-Z0-9_/-])([A-Z]+-[A-Z0-9]+)(?![A-Z0-9_-])/gi;

function hasRoutableShortcode(text: string): boolean {
  for (const match of text.matchAll(SHORTCODE_TOKEN)) {
    const code = match[2];
    if (!code) continue;
    const parsed = parseShortcode(code);
    if (parsed && isBrowserRoutedEntity(parsed.type)) return true;
  }
  return false;
}

/** Reuse Cubby's existing precedence / semantic tokens for step badges. */
function hopTone(hop: TraceHop): BadgeTone {
  if (hop.kind === "undo") {
    return {
      ink: "var(--destructive)",
      surface: "var(--destructive-surface)",
    };
  }
  if (hop.kind === "settlement") return PRECEDENCE_LAYERS.bank;
  if (hop.kind === "evidence") return PRECEDENCE_LAYERS.evidence;
  if (
    hop.route === "pi_browser_read" ||
    hop.route === "agent_page" ||
    hop.route === "browser_capture"
  ) {
    return PRECEDENCE_LAYERS.inherited;
  }
  if (hop.actor && hop.actor !== "Pi" && hop.actor !== "Cubby") {
    return PRECEDENCE_LAYERS.member;
  }
  return hop.kind === "creation"
    ? PRECEDENCE_LAYERS.evidence
    : PRECEDENCE_LAYERS.inherited;
}

function StepNumberBadge({
  stepNumber,
  tone,
  inferred = false,
}: {
  stepNumber: number;
  tone: BadgeTone;
  inferred?: boolean;
}) {
  const style: CSSProperties = inferred
    ? { color: tone.ink, borderColor: tone.ink }
    : { color: tone.ink, backgroundColor: tone.surface };
  return (
    <span
      style={style}
      className={cn(
        "inline-grid h-5 min-w-5 shrink-0 place-items-center rounded-full px-1 font-mono text-2xs font-semibold whitespace-nowrap tabular-nums",
        inferred && "border border-dashed bg-sheet",
      )}
    >
      {stepNumber}
    </span>
  );
}

/** Render a trace hop's linked record or Run via `EntityRefLink`. */
export function TraceRecordLink({
  record,
  bare = false,
  className,
}: {
  record: NonNullable<TraceHop["record"]>;
  bare?: boolean;
  className?: string;
}) {
  const entity = entitySchema.safeParse(record.entity).data;
  if (!entity) {
    return (
      <span className={cn("min-w-0 truncate text-muted-foreground", className)}>
        {record.label}
      </span>
    );
  }
  return (
    <EntityRefLink
      entity={entity}
      id={record.shortcode}
      name={record.label}
      bare={bare}
      className={cn("max-w-full min-w-0 truncate", className)}
    />
  );
}

function hopDetailLine(hop: TraceHop): string | null {
  const parts: string[] = [];
  if (hop.actor) parts.push(hop.actor);
  if (hop.clientName && hop.clientName !== hop.actor) {
    parts.push(hop.clientName);
  }
  if (hop.route) {
    const routeText = evidenceRouteLabel(hop.route);
    if (routeText !== hop.label) parts.push(routeText);
  }
  if (hop.reason) parts.push(hop.reason);
  if (hop.link === "inferred") parts.push("Inferred");
  return parts.length > 0 ? parts.join(" · ") : null;
}

function ReplacedNote({ entry }: { entry: ReplacedTraceValue }) {
  if (entry.text && entry.stepNumber !== null) {
    return (
      <span>
        Replaced <s className="text-muted-foreground">{entry.text}</s> from step{" "}
        {entry.stepNumber}
      </span>
    );
  }
  if (entry.text) {
    return (
      <span>
        Replaced <s className="text-muted-foreground">{entry.text}</s>
      </span>
    );
  }
  if (entry.stepNumber !== null) {
    return <span>Replaced earlier value from step {entry.stepNumber}</span>;
  }
  return <span>Replaced earlier value</span>;
}

function ValueOriginBadge({
  row,
  toneByHop,
}: {
  row: TraceValueRow;
  toneByHop: ReadonlyMap<string, BadgeTone>;
}) {
  const { origin } = row;
  if (origin.kind === "step") {
    const tone = toneByHop.get(origin.hopKey) ?? PRECEDENCE_LAYERS.evidence;
    return (
      <span className="inline-flex shrink-0 items-center gap-1">
        <StepNumberBadge
          stepNumber={origin.stepNumber}
          tone={tone}
          inferred={origin.link === "inferred"}
        />
        <span className="sr-only">
          Step {origin.stepNumber}
          {origin.link === "inferred" ? ", inferred" : ""}
        </span>
      </span>
    );
  }
  if (origin.kind === "rule") {
    return (
      <span
        style={{
          color: PRECEDENCE_LAYERS.derived.ink,
          backgroundColor: PRECEDENCE_LAYERS.derived.surface,
        }}
        className="inline-flex h-5 shrink-0 items-center rounded-full px-1.5 text-2xs font-medium whitespace-nowrap"
      >
        Rule
      </span>
    );
  }
  return (
    <span className="shrink-0 text-2xs whitespace-nowrap text-muted-foreground">
      {origin.kind === "linked" ? "From linked records" : "Not recorded"}
    </span>
  );
}

function ValueNotes({ row }: { row: TraceValueRow }): ReactNode {
  if (row.origin.kind !== "step") return null;
  const hasInferred = row.origin.link === "inferred";
  const hasReplaced = row.origin.replaced.length > 0;
  if (!hasInferred && !hasReplaced) return null;
  return (
    <span
      data-trace-value-note={row.fact.id}
      className="col-span-2 flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 text-2xs font-normal break-words text-muted-foreground @sm/values:col-span-2 @sm/values:col-start-2"
    >
      {row.origin.replaced.map((entry) => (
        <ReplacedNote
          key={`${entry.hopKey}:${entry.text ?? ""}`}
          entry={entry}
        />
      ))}
      {hasInferred ? <span>Inferred</span> : null}
    </span>
  );
}

function TraceValueItem({
  row,
  toneByHop,
  selected,
  highlighted,
  dimmed,
  onSelect,
}: {
  row: TraceValueRow;
  toneByHop: ReadonlyMap<string, BadgeTone>;
  selected: boolean;
  highlighted: boolean;
  dimmed: boolean;
  onSelect: () => void;
}) {
  const valueText = row.fact.effectiveValue;
  const linkedValue = valueText !== null && hasRoutableShortcode(valueText);
  const gridClass =
    "grid w-full min-w-0 grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-2 gap-y-0.5 rounded-control px-2 py-2 text-left text-xs @sm/values:grid-cols-[minmax(0,8.5rem)_minmax(0,1fr)_auto] @sm/values:gap-x-2.5";

  const rowClasses = cn(
    "motion-safe:transition-[background-color,opacity] motion-safe:duration-150",
    highlighted && "bg-row-current",
    dimmed && "opacity-65",
  );

  if (linkedValue && valueText !== null) {
    // Keep any entity links as siblings of the toggle button so interactive
    // elements are never nested inside `<button>`.
    return (
      <li
        data-trace-value={row.fact.id}
        data-highlighted={highlighted || undefined}
        data-dimmed={dimmed || undefined}
        className={cn("relative rounded-control", rowClasses)}
      >
        <div className={gridClass}>
          <button
            type="button"
            aria-pressed={selected}
            data-trace-value-button={row.fact.id}
            onClick={onSelect}
            className="min-w-0 rounded-sm text-left break-words text-muted-foreground outline-none after:absolute after:inset-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            {row.fact.label}
            <span className="sr-only">: {valueText}</span>
          </button>
          <span className="relative z-10 col-span-2 row-start-2 min-w-0 font-medium break-words text-foreground-strong tabular-nums @sm/values:col-span-1 @sm/values:col-start-2 @sm/values:row-start-1">
            <ShortcodeProse>{valueText}</ShortcodeProse>
          </span>
          <span className="col-start-2 row-start-1 justify-self-end @sm/values:col-start-3">
            <ValueOriginBadge row={row} toneByHop={toneByHop} />
          </span>
          <ValueNotes row={row} />
        </div>
      </li>
    );
  }

  return (
    <li
      data-trace-value={row.fact.id}
      data-highlighted={highlighted || undefined}
      data-dimmed={dimmed || undefined}
      className={cn("rounded-control", rowClasses)}
    >
      <button
        type="button"
        aria-pressed={selected}
        data-trace-value-button={row.fact.id}
        onClick={onSelect}
        className={cn(
          gridClass,
          "outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
        )}
      >
        <span className="min-w-0 break-words text-muted-foreground">
          {row.fact.label}
        </span>
        <span
          className={cn(
            "col-span-2 row-start-2 min-w-0 break-words tabular-nums @sm/values:col-span-1 @sm/values:col-start-2 @sm/values:row-start-1",
            valueText
              ? "font-medium text-foreground-strong"
              : "text-muted-foreground",
          )}
        >
          {valueText ?? "—"}
        </span>
        <span className="col-start-2 row-start-1 justify-self-end @sm/values:col-start-3">
          <ValueOriginBadge row={row} toneByHop={toneByHop} />
        </span>
        <ValueNotes row={row} />
      </button>
    </li>
  );
}

/**
 * Linked trace lens: steps ("How it got here") beside current values
 * ("What it says now"). Stacks in narrow containers and runs side by side in
 * wide containers; degrades to steps alone when an entity has no provenance
 * graph support.
 */
export function TraceLens({
  trace,
  graph,
  showValues,
}: {
  trace: RecordTrace;
  graph: EntityProvenanceGraphOutput | null;
  showValues: boolean;
}) {
  const stepsHeadingId = useId();
  const valuesHeadingId = useId();
  const [selection, setSelection] = useState<TraceSelection>(null);

  const hops = trace.hops;
  const valueRows = showValues
    ? mapFactsToTraceValues(graph?.facts ?? [], hops, trace.fieldHops)
    : [];

  const toneByHop = new Map<string, BadgeTone>(
    hops.map((hop) => [hop.key, hopTone(hop)]),
  );

  const selectedValueRow =
    selection?.kind === "value"
      ? (valueRows.find((row) => row.fact.id === selection.factId) ?? null)
      : null;
  const hasSelection = selection !== null;

  if (hops.length === 0) {
    return (
      <div
        data-lens-body="trace"
        className="@container/trace grid min-w-0 gap-2"
      >
        <p className="rounded-well border border-border bg-sheet px-3 py-4 text-xs text-muted-foreground">
          No trace steps recorded for this record.
        </p>
      </div>
    );
  }

  const stepRows: SourceStackRow[] = hops.map((hop, index) => {
    const stepNumber = index + 1;
    const tone = toneByHop.get(hop.key) ?? PRECEDENCE_LAYERS.evidence;
    const isSelected =
      selection?.kind === "step" && selection.hopKey === hop.key;
    const isHighlighted =
      isSelected ||
      (selectedValueRow?.relatedHopKeys.includes(hop.key) ?? false);
    const isDimmed = hasSelection && !isHighlighted;
    const detail = hopDetailLine(hop);
    const hasLinks = hop.record != null || hop.run != null;

    return {
      key: hop.key,
      status: hop.link === "inferred" ? "inferred" : "deciding",
      connector: index > 0 && hop.link === "inferred" ? "dashed" : "solid",
      marker: (
        <StepNumberBadge
          stepNumber={stepNumber}
          tone={tone}
          inferred={hop.link === "inferred"}
        />
      ),
      highlighted: isHighlighted,
      dimmed: isDimmed,
      title: (
        <button
          type="button"
          aria-pressed={isSelected}
          data-trace-step={hop.key}
          onClick={() =>
            setSelection((current) =>
              current?.kind === "step" && current.hopKey === hop.key
                ? null
                : { kind: "step", hopKey: hop.key },
            )
          }
          className="grid w-full min-w-0 gap-0.5 rounded-sm text-left outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          <span className="flex min-w-0 items-baseline justify-between gap-2">
            <span className="min-w-0 font-medium break-words text-foreground-strong">
              <span className="sr-only">Step {stepNumber}: </span>
              {hop.label}
            </span>
            {hop.at ? (
              <time
                dateTime={hop.at}
                title={formatInstant(hop.at, "timestampExact")}
                className="shrink-0 font-mono text-2xs font-normal whitespace-nowrap text-muted-foreground tabular-nums"
              >
                {formatInstant(hop.at, "monthDayTime")}
              </time>
            ) : null}
          </span>
          {detail ? (
            <span className="min-w-0 text-2xs font-normal break-words text-muted-foreground">
              {detail}
            </span>
          ) : null}
        </button>
      ),
      children: hasLinks ? (
        <div className="flex min-w-0 flex-wrap items-center gap-1.5 pt-0.5">
          {hop.record ? <TraceRecordLink record={hop.record} /> : null}
          {hop.run ? <TraceRecordLink record={hop.run} /> : null}
        </div>
      ) : undefined,
    };
  });

  return (
    <div
      data-lens-body="trace"
      className="@container/trace grid min-w-0 gap-2.5"
    >
      <div
        data-trace-layout
        className={cn(
          "grid min-w-0 grid-cols-1 gap-3",
          showValues &&
            "@2xl/trace:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)] @2xl/trace:items-start",
        )}
      >
        <section
          aria-labelledby={stepsHeadingId}
          data-trace-steps
          className="grid min-w-0 gap-1 rounded-well border border-border bg-sheet p-3"
        >
          <h3
            id={stepsHeadingId}
            className="text-xs font-semibold text-foreground-strong"
          >
            How it got here
          </h3>
          <SourceStack
            label="How it got here"
            markerSize="badge"
            rows={stepRows}
          />
        </section>

        {showValues ? (
          <section
            aria-labelledby={valuesHeadingId}
            data-trace-values
            className="@container/values grid min-w-0 gap-1 rounded-well border border-border bg-sheet p-3"
          >
            <h3
              id={valuesHeadingId}
              className="text-xs font-semibold text-foreground-strong"
            >
              What it says now
            </h3>
            {valueRows.length === 0 ? (
              <p className="py-2 text-xs text-muted-foreground">
                No current values recorded.
              </p>
            ) : (
              <ul
                aria-label="What it says now"
                className="grid min-w-0 divide-y divide-hairline-soft"
              >
                {valueRows.map((row) => {
                  const isSelected =
                    selection?.kind === "value" &&
                    selection.factId === row.fact.id;
                  const isHighlighted =
                    isSelected ||
                    (selection?.kind === "step" &&
                      row.origin.kind === "step" &&
                      row.origin.hopKey === selection.hopKey);
                  const isDimmed = hasSelection && !isHighlighted;
                  return (
                    <TraceValueItem
                      key={row.fact.id}
                      row={row}
                      toneByHop={toneByHop}
                      selected={isSelected}
                      highlighted={isHighlighted}
                      dimmed={isDimmed}
                      onSelect={() =>
                        setSelection((current) =>
                          current?.kind === "value" &&
                          current.factId === row.fact.id
                            ? null
                            : { kind: "value", factId: row.fact.id },
                        )
                      }
                    />
                  );
                })}
              </ul>
            )}
          </section>
        ) : null}
      </div>

      <p data-trace-help className="text-xs text-muted-foreground">
        {showValues
          ? "Select a value or a step to see how they connect. A dashed line is a link Cubby worked out, not one it recorded."
          : "A dashed line is a link Cubby worked out, not one it recorded."}
      </p>
    </div>
  );
}
