import { type Entity, entitySchema } from "@cubby/schemas/entity";
import type { RecordTrace } from "@cubby/schemas/observability";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { useId } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { isBrowserRoutedEntity } from "~/entity/entities";
import { observability } from "~/integrations/tanstack-query/generated/domains/observability.gen";
import { formatInstant } from "~/lib/date-format";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";

type Step = RecordTrace["steps"][number];

/** Evidence and commerce records whose chain Trace walks. */
const TRACED = new Set<Entity>([
  "purchase",
  "expense",
  "email",
  "financialTransaction",
  "product",
  "shipment",
  "shopOrder",
]);

const STAGE_LABEL = {
  import: "Import",
  evidence: "Evidence",
  run: "Run",
  booking: "Booking",
  settlement: "Settlement",
  fulfillment: "Fulfillment",
  catalog: "Catalog",
} satisfies Record<Step["stage"], string>;

function StepLink({ step }: { step: Step }) {
  const entity = entitySchema.safeParse(step.entity).data;
  const label = step.label || step.shortcode;
  if (step.isRoot || !entity || !isBrowserRoutedEntity(entity))
    return <span className="min-w-0 truncate text-foreground">{label}</span>;
  // Pass a non-placeholder label when `step.label` is absent so `EntityRefLink`
  // renders directly instead of issuing an extra `entity.list` title lookup.
  const linkName =
    step.label ||
    (step.relation
      ? `${step.relation} · ${step.shortcode}`
      : `${STAGE_LABEL[step.stage]} · ${step.shortcode}`);
  return (
    <EntityRefLink
      entity={entity}
      id={step.shortcode}
      name={linkName}
      bare
      className="min-w-0 truncate"
    />
  );
}

/**
 * Trace: the record's chain in one fixed direction, from the bank import and
 * source evidence through the booking and settlement to fulfilment and the
 * catalog. Each hop names its stage, links its record and says when.
 */
export function RecordTraceStrip({
  entity,
  id,
}: {
  entity: Entity;
  id: string;
}) {
  const headingId = useId();
  const hydrated = useHydrated();
  const traced = TRACED.has(entity);
  const read = useQuery({
    ...observability.recordTrace.queryOptions({ id }),
    enabled: hydrated && traced,
  });
  if (!traced) return null;
  // The server orders hops in one fixed direction; keep it.
  const steps = read.data?.steps ?? [];
  if (read.isSuccess && steps.length <= 1) return null;
  // A disabled query (before hydration) stays `isPending` forever; only a
  // read in flight shows "Tracing…", so the strip never sticks on it.
  if (!read.isLoading && !read.isError && !read.isSuccess) return null;
  return (
    <section
      aria-labelledby={headingId}
      data-record-trace
      className="grid min-w-0 gap-1"
    >
      <div className="flex items-baseline gap-1.5">
        <h3 id={headingId} className="text-xs font-medium">
          Trace
        </h3>
        <Link
          to="/graph"
          search={{ source: entity, id }}
          className="ms-auto text-xs text-link hover:underline"
        >
          View in graph
        </Link>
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
        <ol aria-label="Trace" className="grid min-w-0 text-xs">
          {steps.map((step) => (
            <li
              key={`${step.stage}:${step.shortcode}`}
              aria-current={step.isRoot ? "true" : undefined}
              className={cn(
                "grid min-h-(--table-row-height) grid-cols-[5.5rem_minmax(0,1fr)_auto] items-center gap-x-2 border-b border-hairline-soft",
                step.isRoot && "font-medium",
              )}
            >
              <span
                className="truncate text-muted-foreground"
                title={step.relation}
              >
                {STAGE_LABEL[step.stage]}
              </span>
              <StepLink step={step} />
              <span className="font-mono text-muted-foreground tabular-nums">
                {step.at ? (
                  <time
                    dateTime={step.at}
                    title={formatInstant(step.at, "timestampExact")}
                  >
                    {formatInstant(step.at, "monthDay")}
                  </time>
                ) : null}
              </span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
