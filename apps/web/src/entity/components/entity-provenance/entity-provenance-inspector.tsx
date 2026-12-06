import type { Entity } from "@cubby/schemas/entity";
import type {
  EntityProvenanceGraphInput,
  EntityProvenanceGraphOutput,
  ProvenanceLayerKey,
  ProvenanceLayerTier,
} from "@cubby/schemas/field-explanation";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useState } from "react";
import { z } from "zod";

import { fieldExplanation } from "~/integrations/tanstack-query/generated/domains/fieldExplanation.gen";
import { Button } from "~/ui/primitives/button";

import { ConcentricInfluenceRings } from "./concentric-influence-rings";
import { LayerPeelXRay } from "./layer-peel-xray";

export interface EntityProvenanceInspectorProps {
  entity: Entity;
  id: string;
  /** Default false so entity detail pages never eagerly fetch the provenance graph. */
  defaultOpen?: boolean;
  /** Optional test seam overriding the generated query fetcher. */
  fetchGraph?: (
    input: EntityProvenanceGraphInput,
  ) => Promise<EntityProvenanceGraphOutput>;
}

const pageParamSchema = z.string().optional();
const INITIAL_CURSOR: string | undefined = undefined;

/**
 * Lazy entity-level fact provenance inspector combining Option A (Concentric
 * Influence Rings hero) and Option C (Layer-Peel X-Ray table). Queries the
 * server only once the user explicitly opens the inspector.
 */
export function EntityProvenanceInspector({
  entity,
  id,
  defaultOpen = false,
  fetchGraph,
}: EntityProvenanceInspectorProps) {
  const [open, setOpen] = useState(defaultOpen);
  const [selectedTier, setSelectedTier] = useState<ProvenanceLayerTier | null>(
    null,
  );
  const [peeledLayers, setPeeledLayers] = useState<Set<ProvenanceLayerKey>>(
    () => new Set(),
  );

  const initialInput: EntityProvenanceGraphInput = {
    entity,
    id,
    pageSize: 16,
  };

  const infiniteOptions = fieldExplanation.provenanceGraph.infiniteQueryOptions(
    initialInput,
    {
      initialPageParam: INITIAL_CURSOR,
      pageParamSchema,
      page: (first, cursor) => (cursor ? { ...first, cursor } : first),
      getNextPageParam: (page) => page.page.nextCursor ?? undefined,
    },
  );

  const query = useInfiniteQuery({
    ...infiniteOptions,
    ...(fetchGraph
      ? {
          queryFn: ({ pageParam }) =>
            fetchGraph(
              typeof pageParam === "string"
                ? { ...initialInput, cursor: pageParam }
                : initialInput,
            ),
        }
      : {}),
    enabled: open,
  });

  const handleTogglePeelLayer = (layer: ProvenanceLayerKey) => {
    setPeeledLayers((prev) => {
      const next = new Set(prev);
      if (next.has(layer)) next.delete(layer);
      else next.add(layer);
      return next;
    });
  };

  const pages = query.data?.pages ?? [];
  const firstPage = pages[0] ?? null;
  const mergedGraph: EntityProvenanceGraphOutput | null = firstPage
    ? {
        ...firstPage,
        facts: pages.flatMap((page) => page.facts),
      }
    : null;

  if (!open) {
    return (
      <div
        data-provenance-collapsed
        className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-card/60 px-4 py-3"
      >
        <div className="grid gap-0.5">
          <div className="text-xs font-semibold text-foreground">
            Fact provenance &amp; ownership layers
          </div>
          <p className="text-xs text-muted-foreground">
            Inspect Concentric Influence Rings, Layer-Peel X-Ray precedence, and
            Purchaser / Funder / Beneficiary / Owner attribution on demand.
          </p>
        </div>
        <Button
          size="sm"
          variant="outline"
          onClick={() => setOpen(true)}
          data-provenance-open-trigger
        >
          Open provenance X-Ray
        </Button>
      </div>
    );
  }

  return (
    <div data-provenance-inspector className="grid gap-3">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs text-muted-foreground">
          Showing live provenance &amp; precedence layers for{" "}
          <span className="font-mono text-foreground">{id}</span>
        </span>
        <Button
          size="xs"
          variant="ghost"
          onClick={() => setOpen(false)}
          data-provenance-close-trigger
        >
          Hide provenance
        </Button>
      </div>

      {query.isPending ? (
        <output className="rounded-lg border border-border bg-card px-4 py-6 text-center text-xs text-muted-foreground">
          Loading provenance graph…
        </output>
      ) : query.isError && !mergedGraph ? (
        <div
          role="alert"
          className="flex items-center justify-between gap-3 rounded-lg border border-destructive/40 bg-destructive/5 px-4 py-3 text-xs text-destructive"
        >
          <span>Unable to load fact provenance.</span>
          <Button
            size="xs"
            variant="outline"
            onClick={() => void query.refetch()}
          >
            Retry
          </Button>
        </div>
      ) : mergedGraph ? (
        <>
          <ConcentricInfluenceRings
            graph={mergedGraph}
            selectedTier={selectedTier}
            onSelectTier={setSelectedTier}
          />
          <LayerPeelXRay
            graph={mergedGraph}
            selectedTier={selectedTier}
            peeledLayers={peeledLayers}
            onTogglePeelLayer={handleTogglePeelLayer}
            onResetPeel={() => setPeeledLayers(new Set())}
          />
          {query.isFetchNextPageError || query.isError ? (
            <div
              role="alert"
              data-provenance-load-more-error
              className="flex items-center justify-between gap-3 rounded-lg border border-destructive/40 bg-destructive/5 px-4 py-3 text-xs text-destructive"
            >
              <span>Unable to load additional provenance facts.</span>
              <Button
                size="xs"
                variant="outline"
                onClick={() =>
                  void (query.hasNextPage
                    ? query.fetchNextPage()
                    : query.refetch())
                }
              >
                Retry
              </Button>
            </div>
          ) : null}
          {query.hasNextPage ? (
            <div className="flex justify-center">
              <Button
                size="sm"
                variant="outline"
                disabled={query.isFetchingNextPage}
                onClick={() => void query.fetchNextPage()}
              >
                {query.isFetchingNextPage
                  ? "Loading more facts…"
                  : `Load more facts (${mergedGraph.facts.length}/${mergedGraph.page.totalFacts})`}
              </Button>
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
