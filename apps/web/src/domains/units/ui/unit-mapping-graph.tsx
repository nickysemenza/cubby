import type { UnitMapping } from "@cubby/schemas/unitmapping";
import { useMemo } from "react";

import { unitKindOrNull, wasm } from "~/lib/wasm";
import {
  NetworkChart,
  type NetworkChartNode,
  type NetworkChartLink,
} from "~/ui/data-ink/network-chart";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Row } from "~/ui/surfaces/row";

import { isNutrientUnitMapping } from "./unit-mapping-nutrients";

const KIND_COLOR = {
  weight: "var(--chart-1)",
  volume: "var(--chart-2)",
  money: "var(--chart-3)",
  calories: "var(--chart-5)",
} satisfies Record<"weight" | "volume" | "money" | "calories", string>;

const kindColor = (kind: string): string => {
  if (kind.startsWith("nutrient:")) return "var(--muted-foreground)";
  const knownKind = (value: string): value is keyof typeof KIND_COLOR =>
    Object.hasOwn(KIND_COLOR, value);
  return knownKind(kind) ? KIND_COLOR[kind] : "var(--muted-foreground)";
};

// Shorten the verbose USDA portion units that clutter the graph — drop the
// parenthetical size ("(2-3/8 inch dia)") and "… or X"
// tails, keeping the head noun. Full unit stays as the node id (hover <title>).
const unitLabel = (unit: string): string => {
  if (unit === "dollar") return "$";
  const short = unit
    .replace(/\([^)]*\)/g, "")
    .replace(/\s+or\s+.*$/i, "")
    .replace(/\s+/g, " ")
    .trim();
  return short || unit;
};

const amountKind = (unit: string): string => unitKindOrNull(unit) ?? "other";

export function UnitMappingGraph({
  mappings,
  height = 260,
  includeNutrients = false,
}: {
  mappings: UnitMapping[];
  height?: number;
  includeNutrients?: boolean;
}) {
  const { nodes, links } = useMemo(() => {
    const nodeMap = new Map<string, NetworkChartNode>();
    const linkArr: NetworkChartLink[] = [];
    const ensure = (unit: string) => {
      if (!nodeMap.has(unit)) {
        nodeMap.set(unit, {
          id: unit,
          label: unitLabel(unit),
          color: kindColor(amountKind(unit)),
          size: 10,
        });
      }
    };
    for (const m of mappings) {
      if (!includeNutrients && isNutrientUnitMapping(m)) continue;
      ensure(m.a.unit);
      ensure(m.b.unit);
      linkArr.push({ source: m.a.unit, target: m.b.unit });
    }

    // Add the engine's built-in conversions: standard same-dimension units
    // (g↔lb, cup↔ml) and portion-modifier stripping ("tbsp, drained" ↔ cup)
    // aren't stored as mappings, so without these bridges a unit looks islanded
    // even though the engine — and the coverage panel — treat it as connected.
    // `unit_graph_bridges` computes the minimal dashed bridges in Rust, against
    // the real conversion graph, so the viz mirrors it by construction. It works
    // over the full mapping set, so only draw bridges between present nodes.
    for (const [a, b] of wasm.unit_graph_bridges(mappings)) {
      if (nodeMap.has(a) && nodeMap.has(b)) {
        linkArr.push({ source: a, target: b, native: true });
      }
    }

    return { nodes: [...nodeMap.values()], links: linkArr };
  }, [mappings, includeNutrients]);

  const formatConnectionUnit = (unit: string) =>
    unit === "dollar" ? "$" : unit;
  const data = useMemo(() => ({ nodes, links }), [nodes, links]);
  return (
    <div className="w-full space-y-2">
      {nodes.length === 0 ? (
        <Row
          align="center"
          justify="center"
          style={{ height }}
          className="rounded-sheet border border-border bg-background/40 text-xs text-muted-foreground"
        >
          No mappings yet.
        </Row>
      ) : (
        <NetworkChart
          data={data}
          height={height}
          summary={`${nodes.length} units connected by ${links.length} conversions. Dashed lines are built-in conversions.`}
        />
      )}
      {links.length > 0 && (
        <Disclosure
          summary="Conversion connections"
          className="border-t border-border pt-2"
        >
          <section
            // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- A scrolling region needs keyboard focus to scroll.
            tabIndex={0}
            aria-label="Conversion connections"
            className="max-h-64 overflow-auto overscroll-contain py-2 text-xs outline-none focus-visible:rounded-control focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ul>
              {links.map((link, index) => {
                const source = formatConnectionUnit(link.source);
                const target = formatConnectionUnit(link.target);
                return (
                  // oxlint-disable-next-line react/no-array-index-key -- Conversion rows can share endpoints; the list has no per-row state.
                  <li key={index}>
                    <span aria-hidden>{`${source} ↔ ${target}`}</span>
                    <span className="sr-only">{`${source} to ${target}`}</span>
                    {link.native ? " · built-in" : ""}
                  </li>
                );
              })}
            </ul>
          </section>
        </Disclosure>
      )}
    </div>
  );
}
