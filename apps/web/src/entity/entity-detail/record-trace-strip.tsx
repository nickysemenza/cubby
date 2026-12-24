import type { Entity } from "@cubby/schemas/entity";
import type { RecordTrace } from "@cubby/schemas/observability";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useId, useState } from "react";

import { TraceRecordLink } from "~/entity/components/entity-provenance/trace-lens";
import { observability } from "~/integrations/tanstack-query/generated/domains/observability.gen";
import { formatInstant } from "~/lib/date-format";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { formatCount } from "~/lib/number-format";
import { SourceStack, type SourceStackRow } from "~/ui/machinery/source-stack";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";

type Hop = RecordTrace["hops"][number];

/** Evidence and commerce records whose chain Trace walks eagerly in the rail. */
const TRACED = new Set<Entity>([
  "purchase",
  "expense",
  "email",
  "financialTransaction",
  "product",
  "shipment",
  "shopOrder",
]);

export function isTracedEntity(entity: Entity): boolean {
  return TRACED.has(entity);
}

function railHopRow(hop: Hop, index: number): SourceStackRow {
  const inferred = hop.link === "inferred";
  const metaParts: string[] = [];
  if (hop.actor) metaParts.push(hop.actor);
  if (hop.clientName && hop.clientName !== hop.actor) {
    metaParts.push(hop.clientName);
  }
  if (inferred) metaParts.push("Inferred");
  const hasLinks = hop.record != null || hop.run != null;

  return {
    key: hop.key,
    status: inferred ? "inferred" : "deciding",
    connector: index > 0 && inferred ? "dashed" : "solid",
    announceStatus: false,
    title: (
      <span className="flex w-full min-w-0 items-baseline justify-between gap-2">
        <span className="min-w-0 break-words">{hop.label}</span>
        {hop.at ? (
          <time
            dateTime={hop.at}
            title={formatInstant(hop.at, "timestampExact")}
            className="shrink-0 font-mono text-2xs font-normal whitespace-nowrap text-muted-foreground tabular-nums"
          >
            {formatInstant(hop.at, "monthDay")}
          </time>
        ) : null}
      </span>
    ),
    children:
      metaParts.length > 0 || hasLinks ? (
        <div className="grid min-w-0 gap-0.5">
          {metaParts.length > 0 ? (
            <span className="min-w-0 text-2xs break-words text-muted-foreground">
              {metaParts.join(" · ")}
            </span>
          ) : null}
          {hasLinks ? (
            <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-2xs">
              {hop.record ? (
                <TraceRecordLink
                  record={hop.record}
                  bare
                  className="text-link hover:underline"
                />
              ) : null}
              {hop.run ? (
                <TraceRecordLink
                  record={hop.run}
                  bare
                  className="text-link hover:underline"
                />
              ) : null}
            </span>
          ) : null}
        </div>
      ) : undefined,
  };
}

/**
 * Rail trace strip (260px wide): how the record's data got here as ordered
 * steps. Shows the first step and the latest two, folding the middle behind
 * "+N more" in place.
 */
export function RecordTraceStrip({
  entity,
  id,
  onSeeValues,
}: {
  entity: Entity;
  id: string;
  onSeeValues?: () => void;
}) {
  const headingId = useId();
  const hydrated = useHydrated();
  const [expanded, setExpanded] = useState(false);
  const traced = isTracedEntity(entity);
  const read = useQuery({
    ...observability.recordTrace.queryOptions({ id }),
    enabled: hydrated && traced,
  });
  if (!traced) return null;
  const hops = read.data?.hops ?? [];
  if (read.isSuccess && hops.length === 0) return null;
  // A disabled query (before hydration) stays `isPending` forever; only a
  // read in flight shows "Tracing…", so the strip never sticks on it.
  if (!read.isLoading && !read.isError && !read.isSuccess) return null;

  const hiddenCount = Math.max(hops.length - 3, 0);
  const folded = hiddenCount > 0 && !expanded;
  const rows: SourceStackRow[] = folded
    ? [
        railHopRow(hops[0]!, 0),
        {
          key: "__fold__",
          status: "unconsulted",
          announceStatus: false,
          title: (
            <button
              type="button"
              aria-expanded={false}
              data-trace-fold-toggle
              onClick={() => setExpanded(true)}
              className="w-fit rounded-sm text-xs font-normal text-link outline-none hover:underline focus-visible:outline-2 focus-visible:outline-ring"
            >
              +{formatCount(hiddenCount)} more
            </button>
          ),
        },
        railHopRow(hops[hops.length - 2]!, hops.length - 2),
        railHopRow(hops[hops.length - 1]!, hops.length - 1),
      ]
    : hops.map((hop, index) => railHopRow(hop, index));

  return (
    <section
      aria-labelledby={headingId}
      data-record-trace
      className="grid min-w-0 gap-1"
    >
      <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
        <h3 id={headingId} className="text-xs font-semibold">
          Trace
        </h3>
        <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
          <a
            href="#provenance"
            data-trace-see-values
            onClick={
              onSeeValues
                ? (event) => {
                    event.preventDefault();
                    onSeeValues();
                  }
                : undefined
            }
            className="rounded-sm text-xs text-link outline-none hover:underline focus-visible:outline-2 focus-visible:outline-ring"
          >
            See values
          </a>
          <Link
            to="/graph"
            search={{ source: entity, id }}
            className="rounded-sm text-xs text-link outline-none hover:underline focus-visible:outline-2 focus-visible:outline-ring"
          >
            View in graph
          </Link>
        </div>
      </div>
      {read.isLoading ? (
        <LoadingLine label="Tracing…" className="text-xs" />
      ) : read.isError ? (
        <InlineLoadFailure
          title="this record's trace"
          error={read.error}
          onRetry={() => void read.refetch()}
        />
      ) : (
        <>
          <SourceStack label="Trace" rows={rows} />
          {hiddenCount > 0 && expanded ? (
            <button
              type="button"
              aria-expanded={true}
              data-trace-fold-toggle
              onClick={() => setExpanded(false)}
              className="w-fit rounded-sm text-xs text-link outline-none hover:underline focus-visible:outline-2 focus-visible:outline-ring"
            >
              Show fewer
            </button>
          ) : null}
        </>
      )}
    </section>
  );
}
