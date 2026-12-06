import type { Entity } from "@cubby/schemas/entity";
import type {
  EntityProvenanceGraphInput,
  EntityProvenanceGraphOutput,
  ProvenanceFactRow,
  ProvenanceLayerKey,
  ProvenanceLayerTier,
} from "@cubby/schemas/field-explanation";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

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
  const [extraFacts, setExtraFacts] = useState<ProvenanceFactRow[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);

  const initialInput: EntityProvenanceGraphInput = {
    entity,
    id,
    pageSize: 16,
  };

  const baseOptions =
    fieldExplanation.provenanceGraph.queryOptions(initialInput);
  const query = useQuery({
    ...baseOptions,
    ...(fetchGraph ? { queryFn: () => fetchGraph(initialInput) } : {}),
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

  const mergedGraph: EntityProvenanceGraphOutput | null = query.data
    ? {
        ...query.data,
        facts: [...query.data.facts, ...extraFacts],
      }
    : null;

  const activeNextCursor =
    extraFacts.length > 0 ? nextCursor : (query.data?.page.nextCursor ?? null);

  const handleLoadMore = async () => {
    if (!activeNextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const pageInput: EntityProvenanceGraphInput = {
        entity,
        id,
        cursor: activeNextCursor,
        pageSize: 16,
      };
      const nextPage = fetchGraph
        ? await fetchGraph(pageInput)
        : await fieldExplanation.provenanceGraph.call(pageInput);
      setExtraFacts((prev) => [...prev, ...nextPage.facts]);
      setNextCursor(nextPage.page.nextCursor);
    } finally {
      setLoadingMore(false);
    }
  };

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
      ) : query.isError ? (
        <div className="flex items-center justify-between gap-3 rounded-lg border border-destructive/40 bg-destructive/5 px-4 py-3 text-xs text-destructive">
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
          {activeNextCursor ? (
            <div className="flex justify-center">
              <Button
                size="sm"
                variant="outline"
                disabled={loadingMore}
                onClick={() => void handleLoadMore()}
              >
                {loadingMore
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
