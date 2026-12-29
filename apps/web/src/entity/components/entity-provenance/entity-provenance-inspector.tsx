import type { DataQuality } from "@cubby/schemas/data-quality";
import type { Entity } from "@cubby/schemas/entity";
import type {
  EntityProvenanceGraphInput,
  EntityProvenanceGraphOutput,
  FieldExplanationOutput,
} from "@cubby/schemas/field-explanation";
import type { RecordTrace } from "@cubby/schemas/observability";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { z } from "zod";

import {
  PASSED_SEGMENT,
  segmentsFromBreakdown,
  segmentsFromQuality,
  type ExplainedCheck,
} from "~/entity/display/quality-segments";
import { fieldExplanation } from "~/integrations/tanstack-query/generated/domains/fieldExplanation.gen";
import { observability } from "~/integrations/tanstack-query/generated/domains/observability.gen";
import { toggleInSet } from "~/lib/toggle-in-set";
import type { PrecedenceLayer } from "~/ui/machinery/precedence-layers";
import {
  formatPoints,
  SegmentedScoreBar,
} from "~/ui/machinery/score-contribution";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { QueryError } from "~/ui/primitives/error-display";

import {
  ByLayerLens,
  BySourceLens,
  OverviewLens,
  type CompositionModel,
} from "./composition-lenses";
import { isProvenanceSupportedEntity } from "./provenance-helpers";
import { PurchaseTraceEvidence } from "./purchase-trace-evidence";
import { TraceLens } from "./trace-lens";

type ExplainInput = Parameters<typeof fieldExplanation.explain.queryOptions>[0];

export type CompositionLens = "overview" | "layers" | "sources" | "trace";

export interface EntityProvenanceInspectorProps {
  entity: Entity;
  id: string;
  /** The record's own `dataQuality`, drawn at once without any fetch. */
  quality?: DataQuality | null;
  /**
   * The lens open on first render. Null (the default) keeps the composition
   * folded so a detail page never eagerly loads the provenance graph or the
   * quality explanation.
   */
  defaultLens?: CompositionLens | null;
  /** Optional controlled lens state, paired with `onLensChange`. */
  lens?: CompositionLens | null;
  onLensChange?: (lens: CompositionLens | null) => void;
  /** Optional test seam overriding the generated provenance fetcher. */
  fetchGraph?: (
    input: EntityProvenanceGraphInput,
  ) => Promise<EntityProvenanceGraphOutput>;
  /** Optional test seam overriding the generated explanation fetcher. */
  fetchExplanation?: (input: ExplainInput) => Promise<FieldExplanationOutput>;
  /** Optional test seam overriding the generated record trace fetcher. */
  fetchTrace?: (input: { id: string }) => Promise<RecordTrace>;
}

const pageParamSchema = z.string().optional();
const INITIAL_CURSOR: string | undefined = undefined;

const LENSES: readonly {
  key: CompositionLens;
  label: string;
  needsGraph: boolean;
}[] = [
  { key: "overview", label: "Overview", needsGraph: false },
  { key: "layers", label: "Layers (Peel)", needsGraph: true },
  { key: "sources", label: "By Source", needsGraph: true },
  { key: "trace", label: "Trace", needsGraph: false },
];

/**
 * Hybrid C: one Record composition & quality header (score, counts and the
 * segmented bar, drawn from the record at once) over three lenses on one
 * shared contribution ledger. Overview is the calm list of effective values;
 * Layers peels the L1–L5 precedence cake; By Source pairs each source with
 * the fields and checks it supplies or shadows. Nothing loads until a lens
 * or a bar segment is opened.
 */
export function EntityProvenanceInspector({
  entity,
  id,
  quality = null,
  defaultLens = null,
  lens: controlledLens,
  onLensChange,
  fetchGraph,
  fetchExplanation,
  fetchTrace,
}: EntityProvenanceInspectorProps) {
  const [uncontrolledLens, setUncontrolledLens] =
    useState<CompositionLens | null>(defaultLens);
  const lens = controlledLens !== undefined ? controlledLens : uncontrolledLens;
  const setLens = (next: CompositionLens | null) => {
    if (controlledLens === undefined) setUncontrolledLens(next);
    onLensChange?.(next);
  };
  const [focus, setFocus] = useState<string | null>(null);
  const [peeled, setPeeled] = useState<ReadonlySet<PrecedenceLayer>>(
    () => new Set(),
  );
  const supported = isProvenanceSupportedEntity(entity);
  const scored = quality !== null;
  const open = lens !== null;
  const traceOpen = lens === "trace";

  const graphInput: EntityProvenanceGraphInput = { entity, id, pageSize: 16 };
  const graph = useInfiniteQuery({
    ...fieldExplanation.provenanceGraph.infiniteQueryOptions(graphInput, {
      initialPageParam: INITIAL_CURSOR,
      pageParamSchema,
      page: (first, cursor) => (cursor ? { ...first, cursor } : first),
      getNextPageParam: (page) => page.page.nextCursor ?? undefined,
    }),
    ...(fetchGraph
      ? {
          queryFn: ({ pageParam }: { pageParam: unknown }) =>
            fetchGraph(
              typeof pageParam === "string"
                ? { ...graphInput, cursor: pageParam }
                : graphInput,
            ),
        }
      : {}),
    enabled: open && supported,
  });

  const explainInput: ExplainInput = {
    entityKind: entity,
    entityId: id,
    field: "dataQuality",
    surface: "detail",
  };
  const explanation = useQuery({
    ...fieldExplanation.explain.queryOptions(explainInput),
    ...(fetchExplanation
      ? { queryFn: () => fetchExplanation(explainInput) }
      : {}),
    enabled: open && !traceOpen && scored,
  });

  const traceInput = { id };
  const trace = useQuery({
    ...observability.recordTrace.queryOptions(traceInput),
    ...(fetchTrace ? { queryFn: () => fetchTrace(traceInput) } : {}),
    enabled: traceOpen,
  });

  const pages = graph.data?.pages ?? [];
  const merged: EntityProvenanceGraphOutput | null = pages[0]
    ? { ...pages[0], facts: pages.flatMap((page) => page.facts) }
    : null;
  const breakdown = explanation.data?.qualityBreakdown ?? null;
  const checks: readonly ExplainedCheck[] = breakdown?.checks ?? [];

  const counts = breakdown ?? quality;
  const segments = breakdown
    ? segmentsFromBreakdown(breakdown)
    : quality
      ? segmentsFromQuality(quality)
      : [];

  const onSegment = (key: string) => {
    setFocus((current) => (current === key ? null : key));
    if (!open) setLens("overview");
  };

  const model: CompositionModel = {
    entity,
    id,
    graph: merged,
    checks,
    counts: counts
      ? { passed: counts.passed, missing: counts.missing }
      : { passed: 0, missing: 0 },
    focus: focus === PASSED_SEGMENT ? null : focus,
    focusPassed: focus === PASSED_SEGMENT,
    peeled,
    onTogglePeel: (layer) => setPeeled((prev) => toggleInSet(prev, layer)),
    onRestoreAll: () => setPeeled(new Set()),
    breakdown,
    currentControls: explanation.data?.currentQualityControls,
  };

  const loading = open
    ? traceOpen
      ? trace.isPending || (supported && graph.isPending)
      : (supported && graph.isPending) || (scored && explanation.isPending)
    : false;

  const visibleLenses = LENSES.filter(
    (item) =>
      (!item.needsGraph || supported) &&
      (item.key !== "overview" || supported || scored),
  );

  return (
    <div
      data-provenance-inspector
      data-lens={lens ?? "closed"}
      className="grid min-w-0 gap-3"
    >
      {/* The trace strip shares this query. Show receipt proof in the fold
          without asking the member to open a second lens. */}
      {entity === "purchase" && trace.data?.purchaseEvidence ? (
        <PurchaseTraceEvidence evidence={trace.data.purchaseEvidence} />
      ) : null}
      <section
        data-quality-strip
        aria-label="Record composition and quality"
        className="grid gap-2 rounded-md border border-border bg-card px-3 py-2.5"
      >
        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-0.5">
            {counts ? (
              <>
                <strong
                  data-quality-score
                  className="font-mono text-xl font-normal text-foreground tabular-nums"
                >
                  {counts.score === null
                    ? counts.exempt
                      ? "All exempt"
                      : "Not assessed"
                    : `${counts.score}/100`}
                </strong>
                <span className="text-xs text-muted-foreground tabular-nums">
                  <span className="text-positive">{counts.passed} passed</span>
                  {" · "}
                  <span
                    className={counts.missing ? "text-warning-ink" : undefined}
                  >
                    {counts.missing} missing
                  </span>
                  {" · "}
                  {counts.exempt} exempt
                  {counts.passed + counts.missing > 0 ? (
                    <>
                      {" · "}
                      {formatPoints(100 / (counts.passed + counts.missing))} pts
                      each
                    </>
                  ) : null}
                </span>
                {counts.status === "defect" ? (
                  <Badge variant="destructive">Problem</Badge>
                ) : null}
              </>
            ) : (
              <span className="text-xs text-muted-foreground">
                Which source decides each fact, and what overrides it.
              </span>
            )}
          </div>
          <fieldset
            aria-label="Composition lens"
            className="flex flex-wrap items-center gap-1"
          >
            {visibleLenses.map((item) => (
              <Button
                key={item.key}
                size="xs"
                variant={lens === item.key ? "default" : "outline"}
                aria-pressed={lens === item.key}
                data-lens-button={item.key}
                onClick={() => setLens(item.key)}
              >
                {item.label}
              </Button>
            ))}
            {open ? (
              <Button
                size="xs"
                variant="ghost"
                data-provenance-close-trigger
                onClick={() => {
                  setLens(null);
                  setFocus(null);
                }}
              >
                Hide
              </Button>
            ) : null}
          </fieldset>
        </div>
        {scored ? (
          <SegmentedScoreBar
            segments={segments}
            label="Score by check"
            activeKey={focus}
            onSegmentClick={onSegment}
          />
        ) : null}
      </section>

      {open ? (
        <InspectorBody
          lens={lens}
          loading={loading}
          supported={supported}
          scored={scored}
          model={model}
          merged={merged}
          graph={graph}
          explanation={explanation}
          trace={trace}
        />
      ) : null}
    </div>
  );
}

function InspectorBody({
  lens,
  loading,
  supported,
  scored,
  model,
  merged,
  graph,
  explanation,
  trace,
}: {
  lens: CompositionLens;
  loading: boolean;
  supported: boolean;
  scored: boolean;
  model: CompositionModel;
  merged: EntityProvenanceGraphOutput | null;
  graph: {
    isError: boolean;
    isFetchNextPageError: boolean;
    hasNextPage: boolean;
    isFetchingNextPage: boolean;
    refetch: () => Promise<unknown>;
    fetchNextPage: () => Promise<unknown>;
  };
  explanation: {
    isError: boolean;
    error: unknown;
    refetch: () => Promise<unknown>;
  };
  trace: {
    isError: boolean;
    error: unknown;
    data: RecordTrace | undefined;
    refetch: () => Promise<unknown>;
  };
}) {
  const traceOpen = lens === "trace";
  if (loading) {
    return (
      <output className="rounded-md border border-border bg-card px-4 py-6 text-center text-xs text-muted-foreground">
        {traceOpen ? "Loading trace…" : "Loading composition…"}
      </output>
    );
  }
  return (
    <>
      {!traceOpen && scored && explanation.isError ? (
        <QueryError query={explanation} title="quality checks" />
      ) : null}
      {supported && graph.isError && !merged ? (
        <div
          role="alert"
          className="flex items-center justify-between gap-3 rounded-md border border-destructive/40 bg-destructive/5 px-4 py-3 text-xs text-destructive"
        >
          <span>Unable to load fact provenance.</span>
          <Button
            size="xs"
            variant="outline"
            onClick={() => void graph.refetch()}
          >
            Retry
          </Button>
        </div>
      ) : null}
      {traceOpen && trace.isError ? (
        <QueryError
          query={trace}
          title="this record's trace"
          className="rounded-md border border-border bg-card px-3 py-2.5"
        />
      ) : null}
      {lens === "overview" ? <OverviewLens model={model} /> : null}
      {lens === "layers" && merged ? <ByLayerLens model={model} /> : null}
      {lens === "sources" && merged ? <BySourceLens model={model} /> : null}
      {lens === "trace" && trace.data ? (
        <TraceLens
          trace={trace.data}
          graph={supported ? merged : null}
          showValues={supported && merged !== null}
        />
      ) : null}
      {merged && (graph.isFetchNextPageError || graph.isError) ? (
        <div
          role="alert"
          data-provenance-load-more-error
          className="flex items-center justify-between gap-3 rounded-md border border-destructive/40 bg-destructive/5 px-4 py-3 text-xs text-destructive"
        >
          <span>Unable to load additional provenance facts.</span>
          <Button
            size="xs"
            variant="outline"
            onClick={() =>
              void (graph.hasNextPage ? graph.fetchNextPage() : graph.refetch())
            }
          >
            Retry
          </Button>
        </div>
      ) : null}
      {merged && graph.hasNextPage ? (
        <LoadMore graph={merged} query={graph} />
      ) : null}
    </>
  );
}

function LoadMore({
  graph,
  query,
}: {
  graph: EntityProvenanceGraphOutput;
  query: {
    isFetchingNextPage: boolean;
    fetchNextPage: () => Promise<unknown>;
  };
}) {
  return (
    <div className="flex justify-center">
      <Button
        size="sm"
        variant="outline"
        disabled={query.isFetchingNextPage}
        onClick={() => void query.fetchNextPage()}
      >
        {query.isFetchingNextPage
          ? "Loading more facts…"
          : `Load more facts (${graph.facts.length}/${graph.page.totalFacts})`}
      </Button>
    </div>
  );
}
