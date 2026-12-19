import type {
  IngredientEdge,
  IngredientNode,
} from "@cubby/schemas/ingredient-cooccurrence";
import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import {
  buildIngredientNetworkView,
  MAX_CANVAS_EDGES,
} from "./ingredient-network";

function syntheticNode(index: number, recipeCount = 5): IngredientNode {
  return {
    id: testShortcode("ingredient", `ING-S${String(index).padStart(3, "0")}`),
    name: `Ingredient ${index}`,
    recipeCount,
  };
}

function syntheticEdge(
  source: IngredientNode,
  target: IngredientNode,
  weight: number,
): IngredientEdge {
  return {
    source: source.id,
    target: target.id,
    weight,
    recipes: [
      {
        id: testShortcode("recipe", "RCP-S001"),
        name: "Synthetic Stew",
      },
    ],
  };
}

describe("buildIngredientNetworkView", () => {
  it("preserves all nodes and links when below the canvas edge cap", () => {
    const a = syntheticNode(1, 10);
    const b = syntheticNode(2, 6);
    const c = syntheticNode(3, 4);
    const edges = [syntheticEdge(a, b, 2), syntheticEdge(b, c, 5)];

    const view = buildIngredientNetworkView([a, b, c], edges);

    expect(view.capped).toBe(false);
    expect(view.data.nodes).toHaveLength(3);
    expect(view.data.links).toHaveLength(2);
    expect(view.data.links[0]?.weight).toBe(5);
    expect(view.sortedEdges.map((edge) => edge.weight)).toEqual([5, 2]);
    expect(view.nodeNameById.get(a.id)).toBe("Ingredient 1");
    expect(view.summary).toContain(
      "3 ingredients, 2 co-occurrence connections",
    );
  });

  it("caps canvas links to the strongest co-occurrence edges while keeping all pairs for disclosure", () => {
    const nodes = Array.from({ length: 5 }, (_, i) => syntheticNode(i + 1, 8));
    const [n0, n1, n2, n3, n4] = nodes as [
      IngredientNode,
      IngredientNode,
      IngredientNode,
      IngredientNode,
      IngredientNode,
    ];
    const edges = [
      syntheticEdge(n0, n1, 2),
      syntheticEdge(n1, n2, 9),
      syntheticEdge(n2, n3, 4),
      syntheticEdge(n3, n4, 7),
    ];

    const view = buildIngredientNetworkView(nodes, edges, 2);

    expect(MAX_CANVAS_EDGES).toBe(120);
    expect(view.capped).toBe(true);
    expect(view.data.links).toHaveLength(2);
    expect(view.data.links.map((link) => link.weight)).toEqual([9, 7]);
    // n0 only participates in the weight-2 edge so it is excluded from the capped canvas.
    expect(view.data.nodes.map((node) => node.id)).not.toContain(n0.id);
    expect(view.sortedEdges).toHaveLength(4);
    expect(view.summary).toContain("All 4 pairs");
    expect(view.summary).toContain("Showing the 2 strongest connections");
  });
});
