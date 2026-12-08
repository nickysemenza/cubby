import type {
  EntityProvenanceGraphOutput,
  ProvenanceLayerTier,
} from "@cubby/schemas/field-explanation";
import { cn } from "cn";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { Badge } from "~/ui/primitives/badge";

import {
  buildConcentricRingSegments,
  TIER_VISUALS,
} from "./provenance-helpers";

interface ConcentricInfluenceRingsProps {
  graph: EntityProvenanceGraphOutput;
  selectedTier: ProvenanceLayerTier | null;
  onSelectTier: (tier: ProvenanceLayerTier | null) => void;
}

/**
 * Option A: Concentric Influence Rings hero card.
 * Visualizes influence tiers (Member Overrides, Primary Evidence, Bank & Settlement,
 * Derived & Rules). Clicking a ring segment or tier badge highlights and filters
 * matching facts in the Option C Layer-Peel X-Ray table below.
 */
export function ConcentricInfluenceRings({
  graph,
  selectedTier,
  onSelectTier,
}: ConcentricInfluenceRingsProps) {
  const segments = buildConcentricRingSegments(graph.summary.tiers);
  const selectedRing = selectedTier
    ? (graph.summary.tiers.find((tier) => tier.tier === selectedTier) ?? null)
    : null;

  const toggleTier = (tier: ProvenanceLayerTier) => {
    onSelectTier(selectedTier === tier ? null : tier);
  };

  return (
    <div
      data-provenance-rings
      className="grid gap-4 rounded-lg border border-border bg-card p-4 md:grid-cols-[260px_minmax(0,1fr)] md:items-center"
    >
      <div className="flex flex-col items-center gap-2">
        <svg
          viewBox="0 0 300 300"
          role="img"
          aria-label={`Concentric provenance rings for ${graph.subject.entityId}`}
          className="size-56 max-w-full"
        >
          {segments.length === 0 ? (
            <circle
              cx="150"
              cy="150"
              r="116"
              fill="none"
              stroke="var(--border, #d1d5db)"
              strokeWidth="22"
              strokeDasharray="6 6"
            />
          ) : (
            segments.map((segment) => {
              const dimmed =
                selectedTier !== null && selectedTier !== segment.tier;
              return (
                <path
                  key={`${segment.tier}-${segment.ringIndex}`}
                  d={segment.path}
                  fill={segment.fill}
                  opacity={dimmed ? 0.2 : segment.opacity}
                  data-ring-tier={segment.tier}
                  className="cursor-pointer transition-opacity duration-150 hover:opacity-85"
                  onClick={() => toggleTier(segment.tier)}
                />
              );
            })
          )}
          <circle
            cx="150"
            cy="150"
            r="44"
            fill="var(--card, #ffffff)"
            stroke="var(--border, #d1d5db)"
            strokeWidth="1.5"
          />
          <text
            x="150"
            y="144"
            textAnchor="middle"
            fontSize="12"
            fontWeight="700"
            className="fill-foreground font-mono"
          >
            {graph.summary.resolvedFacts}/{graph.summary.totalFacts}
          </text>
          <text
            x="150"
            y="160"
            textAnchor="middle"
            fontSize="9.5"
            className="fill-muted-foreground"
          >
            facts live
          </text>
        </svg>
        <EntityRefLink
          entity={graph.subject.entityKind}
          id={graph.subject.entityId}
        />
        <p className="text-center text-[11px] text-muted-foreground">
          Click a ring to filter facts by influence tier
        </p>
      </div>

      <div className="grid min-w-0 gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-foreground">
              Influence rings
            </h3>
            <p className="text-xs text-muted-foreground">
              Outer ring = contributing sources · Middle = resolved facts ·
              Inner = override depth
            </p>
          </div>
          {selectedTier ? (
            <button
              type="button"
              onClick={() => onSelectTier(null)}
              className="text-xs font-medium text-link hover:underline"
            >
              Clear ring filter
            </button>
          ) : null}
        </div>

        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {graph.summary.tiers.map((ring) => {
            const visual = TIER_VISUALS[ring.tier];
            const active = selectedTier === ring.tier;
            return (
              <button
                key={ring.tier}
                type="button"
                data-tier-button={ring.tier}
                aria-pressed={active}
                onClick={() => toggleTier(ring.tier)}
                className={cn(
                  "flex flex-col items-start gap-1 rounded-md border px-3 py-2 text-left transition-colors",
                  active
                    ? "border-primary bg-primary/5"
                    : "border-border bg-background/50 hover:bg-muted/50",
                )}
              >
                <div className="flex w-full items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
                    <span
                      aria-hidden="true"
                      className={cn("size-2 rounded-full", visual.dotClass)}
                    />
                    {ring.label}
                  </span>
                  <Badge variant="secondary" className="font-mono text-[10px]">
                    {ring.winningCount} won
                    {ring.fallbackCount > 0
                      ? ` · ${ring.fallbackCount} alt`
                      : ""}
                  </Badge>
                </div>
                <span className="text-[11px] text-muted-foreground">
                  {ring.sourceCount}{" "}
                  {ring.sourceCount === 1 ? "source" : "sources"} ·{" "}
                  {Math.round(ring.weight * 100)}% influence
                </span>
              </button>
            );
          })}
        </div>

        {selectedRing ? (
          <div
            data-ring-inspect
            className="grid gap-1.5 rounded-md border border-primary/40 bg-primary/5 px-3 py-2 text-xs"
          >
            <div className="font-semibold text-foreground">
              Selected tier: {selectedRing.label}
            </div>
            <p className="text-muted-foreground">
              {TIER_VISUALS[selectedRing.tier].description}
            </p>
            {selectedRing.sampleSources.length > 0 ? (
              <div className="flex flex-wrap gap-1.5 pt-0.5">
                {selectedRing.sampleSources.map((src) => (
                  <span
                    key={`${src.tier}:${src.entityRef?.entityId ?? src.evidenceRef ?? src.label}`}
                    className="inline-flex items-center gap-1 rounded-full border border-border bg-card px-2 py-0.5 text-[11px]"
                  >
                    {src.entityRef ? (
                      <EntityRefLink
                        entity={src.entityRef.entityKind}
                        id={src.entityRef.entityId}
                        name={src.label}
                      />
                    ) : (
                      <span>{src.label}</span>
                    )}
                  </span>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}

        {graph.summary.redactedSources > 0 ? (
          <p className="text-[11px] text-muted-foreground">
            {graph.summary.redactedSources} private mail{" "}
            {graph.summary.redactedSources === 1 ? "source" : "sources"}{" "}
            redacted for another household member.
          </p>
        ) : null}
      </div>
    </div>
  );
}
