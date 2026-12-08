import type {
  EntityProvenanceGraphOutput,
  ProvenanceFactRow,
  ProvenanceLayerKey,
  ProvenanceLayerTier,
  ProvenanceRoleAttribution,
} from "@cubby/schemas/field-explanation";
import { cn } from "cn";
import { useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { ImageChainPopover } from "~/entity/fields/explanation/image-chain";
import { WhyValue } from "~/entity/fields/explanation/why-value";
import { SourceStack } from "~/ui/machinery/source-stack";
import { Badge } from "~/ui/primitives/badge";

import {
  factMatchesTier,
  LAYER_VISUALS,
  resolvePeeledFact,
  TIER_VISUALS,
} from "./provenance-helpers";

interface LayerPeelXRayProps {
  graph: EntityProvenanceGraphOutput;
  selectedTier: ProvenanceLayerTier | null;
  peeledLayers: ReadonlySet<ProvenanceLayerKey>;
  onTogglePeelLayer: (layer: ProvenanceLayerKey) => void;
  onResetPeel: () => void;
}

const ROLE_ORDER_LABEL: Record<ProvenanceRoleAttribution["role"], string> = {
  purchaser: "1. Purchaser",
  funder: "2. Funder",
  beneficiary: "3. Beneficiary",
  physical_owner: "4. Physical Owner",
};

const SHARE_BAR_COLORS = [
  "var(--chart-6, #06b6d4)",
  "var(--chart-5, #ec4899)",
  "var(--chart-1, #3b82f6)",
  "var(--chart-3, #f59e0b)",
];

function PeopleAttributionStrip({
  graph,
}: {
  graph: EntityProvenanceGraphOutput;
}) {
  if (graph.roles.length === 0) return null;
  return (
    <div
      data-provenance-roles
      className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4"
    >
      {graph.roles.map((role) => (
        <div
          key={role.role}
          className="flex flex-col justify-between gap-1.5 rounded-md border border-border bg-card p-3"
        >
          <div className="flex items-center justify-between gap-1">
            <span className="text-[10px] font-semibold tracking-wide text-muted-foreground uppercase">
              {ROLE_ORDER_LABEL[role.role]}
            </span>
            {role.whyField ? (
              <WhyValue
                entity={graph.subject.entityKind}
                id={graph.subject.entityId}
                field={role.whyField}
                label={role.label}
              />
            ) : null}
          </div>
          <div className="text-xs font-semibold text-foreground">
            {role.summary}
          </div>
          {role.sourceLabel ? (
            <div className="truncate text-[11px] text-muted-foreground">
              {role.sourceRef ? (
                <EntityRefLink
                  entity={role.sourceRef.entityKind}
                  id={role.sourceRef.entityId}
                  name={role.sourceLabel}
                />
              ) : (
                role.sourceLabel
              )}
            </div>
          ) : null}
          {role.shares.length > 0 ? (
            <div
              aria-label={`${role.label} share breakdown`}
              className="flex h-1.5 overflow-hidden rounded-full bg-secondary"
            >
              {role.shares.map((share, idx) => (
                <div
                  key={share.partyRef?.entityId ?? share.partyName}
                  style={{
                    width: `${Math.max(4, share.sharePercent)}%`,
                    backgroundColor:
                      SHARE_BAR_COLORS[idx % SHARE_BAR_COLORS.length],
                  }}
                />
              ))}
            </div>
          ) : null}
        </div>
      ))}
    </div>
  );
}

function FactDetailDrawer({
  graph,
  fact,
  peeledLayers,
}: {
  graph: EntityProvenanceGraphOutput;
  fact: ProvenanceFactRow;
  peeledLayers: ReadonlySet<ProvenanceLayerKey>;
}) {
  const { effectiveCandidate } = resolvePeeledFact(fact, peeledLayers);
  const rows = fact.candidates.map((candidate) => {
    const peeled = peeledLayers.has(candidate.layerKey);
    const isEffective = effectiveCandidate?.id === candidate.id;
    const status = peeled
      ? ("skipped" as const)
      : isEffective
        ? ("deciding" as const)
        : candidate.status === "blocked"
          ? ("blocked" as const)
          : candidate.status === "unset"
            ? ("gap" as const)
            : ("skipped" as const);
    return {
      key: candidate.id,
      status,
      statusLabel: peeled
        ? "Peeled"
        : isEffective
          ? "Active"
          : candidate.status === "overridden"
            ? "Fallback"
            : candidate.status === "blocked"
              ? "Blocked"
              : candidate.status === "unset"
                ? "Unset"
                : "Context",
      title: (
        <span className="inline-flex flex-wrap items-center gap-1.5">
          <span
            aria-hidden="true"
            className={cn(
              "size-2 rounded-full",
              LAYER_VISUALS[candidate.layerKey].dotClass,
            )}
          />
          {candidate.entityRef ? (
            <EntityRefLink
              entity={candidate.entityRef.entityKind}
              id={candidate.entityRef.entityId}
              name={candidate.sourceLabel}
            />
          ) : (
            <span>{candidate.sourceLabel}</span>
          )}
          <span className="text-muted-foreground">→ {candidate.value}</span>
        </span>
      ),
      children:
        candidate.reason || candidate.evidenceRef ? (
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
            {candidate.reason ? <span>{candidate.reason}</span> : null}
            {candidate.evidenceRef ? (
              <code className="rounded bg-secondary px-1 py-0.5 font-mono text-[10px]">
                {candidate.evidenceRef}
              </code>
            ) : null}
          </div>
        ) : undefined,
    };
  });

  return (
    <div
      data-fact-drilldown={fact.id}
      className="grid gap-2 rounded-md border border-border/70 bg-muted/30 p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-semibold text-foreground">
          Precedence stack · {fact.label}
        </span>
        {fact.whyField === "imageChain" ? (
          <ImageChainPopover
            entity={graph.subject.entityKind}
            id={graph.subject.entityId}
          >
            <span className="text-xs font-medium text-link hover:underline">
              Inspect image chain
            </span>
          </ImageChainPopover>
        ) : fact.whyField ? (
          <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
            Why this value
            <WhyValue
              entity={graph.subject.entityKind}
              id={graph.subject.entityId}
              field={fact.whyField}
              label={fact.label}
            />
          </span>
        ) : null}
      </div>
      <SourceStack rows={rows} label={`${fact.label} precedence sources`} />
    </div>
  );
}

/**
 * Option C: Interactive Precedence Layer-Peel X-Ray table.
 * Click layer chips to peel off overrides and inspect which fallback source
 * would win; click any fact row to expand its SourceStack and WhyValue drill-down.
 */
export function LayerPeelXRay({
  graph,
  selectedTier,
  peeledLayers,
  onTogglePeelLayer,
  onResetPeel,
}: LayerPeelXRayProps) {
  const [expandedFactId, setExpandedFactId] = useState<string | null>(null);
  const visibleFacts = graph.facts.filter((fact) =>
    factMatchesTier(fact, selectedTier),
  );

  return (
    <div data-provenance-xray className="grid gap-3">
      <PeopleAttributionStrip graph={graph} />

      <div className="grid gap-2 rounded-lg border border-border bg-card p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-foreground">
              Layer-Peel X-Ray
            </h3>
            <p className="text-xs text-muted-foreground">
              Toggle layers off to peel overrides and see which fallback source
              would win. Click any fact for full SourceStack &amp; WhyValue.
            </p>
          </div>
          {peeledLayers.size > 0 ? (
            <button
              type="button"
              onClick={onResetPeel}
              className="text-xs font-medium text-link hover:underline"
            >
              Restore all layers
            </button>
          ) : null}
        </div>

        <fieldset
          aria-label="Toggle precedence layers"
          className="flex flex-wrap gap-1.5 border-0 p-0"
        >
          {graph.layers.map((layer) => {
            const peeled = peeledLayers.has(layer.key);
            const visual = LAYER_VISUALS[layer.key];
            return (
              <button
                key={layer.key}
                type="button"
                data-layer-chip={layer.key}
                aria-pressed={!peeled}
                onClick={() => onTogglePeelLayer(layer.key)}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-opacity",
                  peeled
                    ? "border-dashed border-border bg-secondary/40 text-muted-foreground line-through opacity-45"
                    : "border-border bg-secondary text-foreground hover:bg-secondary/80",
                )}
              >
                <span
                  aria-hidden="true"
                  className={cn("size-2 rounded-full", visual.dotClass)}
                />
                <span>{layer.label}</span>
                <span className="font-mono text-[10px] text-muted-foreground">
                  {layer.activeCount}
                </span>
              </button>
            );
          })}
        </fieldset>

        <div className="grid gap-0 divide-y divide-border/70 text-xs">
          <div className="hidden grid-cols-[minmax(8rem,10rem)_minmax(9rem,12rem)_minmax(0,1fr)] gap-3 border-b border-border pb-2 text-[11px] font-medium text-muted-foreground md:grid">
            <span>Fact</span>
            <span>
              {peeledLayers.size > 0 ? "Simulated value" : "Effective value"}
            </span>
            <span>Precedence chain (winner solid, fallbacks dashed)</span>
          </div>

          {visibleFacts.length === 0 ? (
            <div className="py-4 text-center text-muted-foreground">
              No facts match the selected ring filter.
            </div>
          ) : (
            visibleFacts.map((fact) => {
              const peeledState = resolvePeeledFact(fact, peeledLayers);
              const expanded = expandedFactId === fact.id;
              return (
                <div
                  key={fact.id}
                  data-fact-row={fact.id}
                  className="grid gap-2 py-2.5 md:grid-cols-[minmax(8rem,10rem)_minmax(9rem,12rem)_minmax(0,1fr)] md:items-start md:gap-3"
                >
                  <div className="font-medium text-foreground">
                    <button
                      type="button"
                      aria-expanded={expanded}
                      onClick={() =>
                        setExpandedFactId(expanded ? null : fact.id)
                      }
                      className="text-left font-semibold text-foreground hover:text-link hover:underline"
                    >
                      {fact.label}
                    </button>
                  </div>
                  <div className="flex flex-col gap-0.5">
                    <span
                      data-fact-effective-value={fact.id}
                      className={cn(
                        peeledState.effectiveValue
                          ? "font-medium text-foreground"
                          : "text-muted-foreground italic",
                      )}
                    >
                      {peeledState.effectiveValue ?? "Not recorded"}
                    </span>
                    {peeledState.changedByPeel ? (
                      <Badge variant="outline" className="w-fit text-[10px]">
                        Peeled fallback
                      </Badge>
                    ) : peeledState.effectiveCandidate ? (
                      <span className="text-[10px] text-muted-foreground">
                        {
                          TIER_VISUALS[peeledState.effectiveCandidate.tier]
                            .shortLabel
                        }
                      </span>
                    ) : null}
                  </div>
                  <div className="grid gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {fact.candidates.map((candidate) => {
                        const isPeeled = peeledLayers.has(candidate.layerKey);
                        const isEffectiveWinner =
                          peeledState.effectiveCandidate?.id === candidate.id;
                        return (
                          <button
                            key={candidate.id}
                            type="button"
                            data-candidate-layer={candidate.layerKey}
                            onClick={() =>
                              setExpandedFactId(expanded ? null : fact.id)
                            }
                            className={cn(
                              "inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[11px] transition-opacity",
                              isPeeled && "line-through opacity-25",
                              !isPeeled &&
                                isEffectiveWinner &&
                                "border-primary bg-primary/10 font-semibold text-foreground",
                              !isPeeled &&
                                !isEffectiveWinner &&
                                candidate.status === "unset" &&
                                "border-amber-500/50 bg-amber-500/10 text-foreground",
                              !isPeeled &&
                                !isEffectiveWinner &&
                                candidate.status !== "unset" &&
                                "border-dashed border-border text-muted-foreground opacity-75",
                            )}
                          >
                            <span
                              aria-hidden="true"
                              className={cn(
                                "size-1.5 rounded-full",
                                LAYER_VISUALS[candidate.layerKey].dotClass,
                              )}
                            />
                            <span>{candidate.sourceLabel}:</span>
                            <span className="max-w-[14rem] truncate">
                              {candidate.value}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                    {expanded ? (
                      <FactDetailDrawer
                        graph={graph}
                        fact={fact}
                        peeledLayers={peeledLayers}
                      />
                    ) : null}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
