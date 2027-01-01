import type { ExpenseAnalyzeReadyOut } from "@cubby/schemas/project";
import { expect, it } from "vite-plus/test";

import { COLOR_TREE } from "~/domains/color/ui/color.fixtures";
import type { RollupNode } from "~/ui/data-ink/rollup-tree";

import { buildColorTree, buildSpendingTree } from "./category-chart-trees";

const aggregate = (net: number) => ({
  net,
  actual: net,
  committed: 0,
  credits: 0,
  count: 1,
  unpricedCount: 0,
});
const pair = (net: number) => ({ current: aggregate(net), previous: null });

function analysis(
  cells: Record<string, number>,
  scope: number,
): ExpenseAnalyzeReadyOut {
  const grid = Object.values(cells).reduce((sum, net) => sum + net, 0);
  return {
    status: "ready",
    rowDimension: "spendingCategory",
    columnDimension: null,
    comparison: { mode: "none", previousRange: null },
    rows: Object.keys(cells).map((key) => ({
      key,
      label: key,
      emoji: null,
      filter: {},
    })),
    columns: [],
    cells: Object.entries(cells).map(([rowKey, net]) => ({
      rowKey,
      columnKey: null,
      ...pair(net),
    })),
    totals: { scope: pair(scope), grid: pair(grid) },
    reconciliation: {
      tail: pair(scope - grid),
      causes: {
        unallocated: pair(0),
        unattributedProject: pair(0),
        unattributedVendor: pair(0),
      },
    },
  };
}

const outline = ({ name, own, total, children }: RollupNode): unknown =>
  children ? [name, own, total, children.map(outline)] : [name, own, total];

it("adds spending up the tree and accounts for the whole period", () => {
  const tree = buildSpendingTree(
    [
      { id: "home", name: "Home", parentId: null },
      { id: "power", name: "Power", parentId: "home" },
      { id: "gas", name: "Gas", parentId: "power" },
      { id: "stray", name: "Stray", parentId: "deleted" },
    ],
    analysis({ power: 30, gas: 10, stray: -5 }, 60),
  );
  expect(outline(tree)).toEqual([
    "Spending",
    0,
    60,
    [
      ["Home", 0, 40, [["Power", 30, 40, [["Gas", 10, 10]]]]],
      ["Stray", -5, -5],
      ["Uncategorized", 25, 25],
    ],
  ]);
  expect(tree.children?.reduce((sum, { total }) => sum + total, 0)).toBe(60);
});

it("counts every color's products once, in its own shade", () => {
  const tree = buildColorTree(COLOR_TREE);
  expect(tree.total).toBe(
    COLOR_TREE.colors.reduce((sum, { productCount }) => sum + productCount, 0),
  );
  const ids: string[] = [];
  const walk = (node: RollupNode) => {
    ids.push(node.id);
    expect(node.shade).not.toBeUndefined();
    node.children?.forEach(walk);
  };
  walk(tree);
  expect(new Set(ids).size).toBe(ids.length);
});
