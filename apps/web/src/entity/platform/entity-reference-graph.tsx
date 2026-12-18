import type { Entity } from "@cubby/schemas/entity";
import { useSuspenseQuery } from "@tanstack/react-query";
import type { ComponentProps } from "react";

import { browserOnlyLazy } from "~/ui/primitives/browser-only-lazy";
import { QuerySection } from "~/ui/primitives/query-section";

import type { EntityReferenceFlowCanvas as EntityReferenceFlowCanvasComponent } from "./entity-reference-flow-canvas";
import { schemaOverviewQueryOptions } from "./schema-presentation";

/** Schema reference coloring or live referential-health findings. */
export type EntityGraphLens = "logical" | "health";

/** Keep the default stable so unchanged props reuse the settled graph layout. */
const EMPTY_UNHEALTHY: ReadonlySet<Entity> = new Set();

const SchemaGraphPlaceholder = () => (
  <output className="flex h-[460px] w-full items-center justify-center rounded-lg border border-border bg-muted/25 text-xs text-muted-foreground">
    Loading schema graph…
  </output>
);

const EntityReferenceFlowCanvas = browserOnlyLazy<
  ComponentProps<typeof EntityReferenceFlowCanvasComponent>
>(
  import.meta.env.SSR
    ? null
    : () =>
        import("./entity-reference-flow-canvas").then((module) => ({
          default: module.EntityReferenceFlowCanvas,
        })),
  SchemaGraphPlaceholder,
);

interface EntityReferenceGraphProps {
  /** Entity shown in a detail panel elsewhere on the page; drawn with a selection ring. */
  selected?: Entity | null;
  /** Called when a node is clicked. Omit to keep the graph purely decorative (EntityManifestGrid). */
  onSelect?: (entity: Entity) => void;
  /** Node treatment. Defaults to the original reference-graph coloring. */
  lens?: EntityGraphLens;
  /** Entities with at least one live referential-integrity finding — read by the "health" lens. */
  unhealthyEntities?: ReadonlySet<Entity>;
}

function ReferenceGraph({
  selected = null,
  onSelect,
  lens = "logical",
  unhealthyEntities = EMPTY_UNHEALTHY,
}: EntityReferenceGraphProps = {}) {
  const {
    data: { graph },
  } = useSuspenseQuery(schemaOverviewQueryOptions());

  const summary =
    lens === "health"
      ? "Entity references. Red nodes have live referential-integrity findings."
      : "Entity references. Hover or select an entity to spotlight incoming and outgoing schema references.";

  const shown = selected
    ? graph.filter(({ entity }) => entity === selected)
    : graph;

  return (
    <div>
      <EntityReferenceFlowCanvas
        graph={graph}
        selected={selected}
        onSelect={onSelect}
        lens={lens}
        unhealthyEntities={unhealthyEntities}
        summary={summary}
      />
      {/* oxlint-disable-next-line react/forbid-elements -- a debug view of the reference graph. */}
      <details className="border-t border-border p-2 text-xs">
        <summary className="cursor-pointer">
          {selected
            ? `${selected} references`
            : "Reference directions and self-references"}
        </summary>
        <ul className="max-h-64 space-y-2 overflow-auto py-2">
          {shown.map(({ entity: from, relationships }) => (
            <li key={from}>
              {onSelect ? (
                <button
                  type="button"
                  onClick={() => onSelect(from)}
                  className="min-h-11 text-primary hover:underline sm:min-h-0"
                >
                  {from}
                </button>
              ) : (
                <span className="font-medium">{from}</span>
              )}
              <ul className="pl-3">
                {relationships.map((relation) => (
                  <li key={relation.key}>
                    {relation.key} → {relation.target} ({relation.cardinality})
                    {relation.target === from ? " · self-reference" : ""}
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
      </details>
    </div>
  );
}

export function EntityReferenceGraph(props: EntityReferenceGraphProps = {}) {
  return (
    <QuerySection title="Entity references" fallback={null}>
      <ReferenceGraph {...props} />
    </QuerySection>
  );
}
