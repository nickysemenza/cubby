import type { ColorTreeOut } from "@cubby/schemas/color";
import type { ExpenseAnalyzeReadyOut } from "@cubby/schemas/project";
import { SHARED_COPY } from "@cubby/schemas/values/shared-copy";

import {
  chosenFamilies,
  type TreeColor,
} from "~/domains/color/ui/color-tree-model";
import type { RollupNode } from "~/ui/data-ink/rollup-tree";

const sumTotals = (nodes: readonly RollupNode[]) =>
  nodes.reduce((sum, { total }) => sum + total, 0);

const group = (
  node: Omit<RollupNode, "total">,
  children: RollupNode[],
): RollupNode => ({
  ...node,
  total: node.own + sumTotals(children),
  ...(children.length ? { children } : {}),
});

interface SpendingCategoryInput {
  id: string;
  name: string;
  parentId: string | null;
}

/**
 * Net spending on the category tree. The analysis has no row for spending
 * without a category, so what the rows leave out stands beside the roots and
 * the chart adds up to the period's whole net.
 */
export function buildSpendingTree(
  categories: readonly SpendingCategoryInput[],
  { cells, totals }: ExpenseAnalyzeReadyOut,
): RollupNode {
  const net = new Map<string, number>();
  for (const { rowKey, current } of cells)
    net.set(rowKey, (net.get(rowKey) ?? 0) + current.net);
  const ids = new Set(categories.map(({ id }) => id));
  const childrenOf = new Map<string | null, SpendingCategoryInput[]>();
  for (const category of categories) {
    const { parentId } = category;
    const key = parentId && ids.has(parentId) ? parentId : null;
    childrenOf.set(key, [...(childrenOf.get(key) ?? []), category]);
  }
  const toNode = ({ id, name }: SpendingCategoryInput): RollupNode =>
    group(
      { id, name, linked: true, own: net.get(id) ?? 0 },
      (childrenOf.get(id) ?? []).map(toNode),
    );
  const roots = (childrenOf.get(null) ?? []).map(toNode);
  const total = totals.scope.current.net;
  const rest = total - sumTotals(roots);
  return {
    id: "__spending__",
    name: "Spending",
    linked: false,
    own: 0,
    total,
    children: [
      ...roots,
      // Under a cent is rounding between the cells and the scope.
      ...(Math.abs(rest) >= 0.01
        ? [
            {
              id: "__uncategorized__",
              name: SHARED_COPY.spending.uncategorized,
              linked: false,
              own: rest,
              total: rest,
            },
          ]
        : []),
    ],
  };
}

/** Color families, their shared words, and each brand's own color. */
export function buildColorTree(tree: ColorTreeOut): RollupNode {
  const leaf = ({ key, name, brand, shade, productCount }: TreeColor) => ({
    id: key,
    name: brand ? `${name} (${brand.name})` : name,
    linked: true,
    own: productCount,
    total: productCount,
    shade: shade.hexes[0] ?? null,
  });
  const children = chosenFamilies(tree, "All").map(
    ({ family, hex, branches }) =>
      group(
        {
          id: `family:${family ?? "None"}`,
          name: family ?? "No family",
          linked: true,
          own: 0,
          shade: hex,
        },
        branches.map((branch) =>
          branch.kind === "color"
            ? leaf(branch.color)
            : group(
                {
                  id: branch.word.id,
                  name: branch.word.name,
                  linked: true,
                  own: 0,
                  shade: branch.word.shade.hexes[0] ?? null,
                },
                branch.colors.map(leaf),
              ),
        ),
      ),
  );
  return group(
    { id: "__colors__", name: "Colors", linked: false, own: 0, shade: null },
    children,
  );
}
