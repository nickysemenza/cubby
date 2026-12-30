import type {
  IngredientEdge,
  IngredientNode,
} from "@cubby/schemas/ingredient-cooccurrence";
import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import { buildIngredientNetworkView } from "./ingredient-network";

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
  it("keeps all sorted pairs beyond the visible matrix", () => {
    const nodes = Array.from({ length: 20 }, (_, i) => syntheticNode(i + 1));
    const edges = nodes
      .slice(1)
      .map((node, i) => syntheticEdge(nodes[0]!, node, i + 2));
    const view = buildIngredientNetworkView(nodes, edges);
    expect(view.matrixNodes).toHaveLength(18);
    expect(view.sortedEdges).toEqual(edges.toReversed());
    expect(view.nodeNameById.get(nodes[0]!.id)).toBe("Ingredient 1");
  });

  it("keeps Unicode ingredient names and excludes noise and its isolated neighbors", () => {
    const tofu = { ...syntheticNode(1), name: "豆腐" };
    const salt = { ...syntheticNode(2), name: "塩" };
    const noise = { ...syntheticNode(3), name: "garnish" };
    const isolated = syntheticNode(4, 40);
    const pair = syntheticEdge(tofu, salt, 2);
    const view = buildIngredientNetworkView(
      [tofu, salt, noise, isolated],
      [pair, syntheticEdge(noise, isolated, 9)],
    );
    expect(view.sortedEdges).toEqual([pair]);
    expect(view.connectedNodes).toEqual([tofu, salt]);
    expect(view.matrixNodes).not.toContain(isolated);
    expect(view.filteredNoiseCount).toBe(1);
  });
});
