import { describe, expect, it } from "vite-plus/test";

import {
  collectBranchIds,
  flattenMatrixTree,
  type MatrixTreeNode,
} from "./matrix-tree";

type Item = { name: string; flagged?: boolean };

const SAMPLE: MatrixTreeNode<Item>[] = [
  { id: "food", parentId: null, data: { name: "Food" } },
  { id: "produce", parentId: "food", data: { name: "Produce" } },
  {
    id: "veg",
    parentId: "produce",
    data: { name: "Vegetables", flagged: true },
  },
  { id: "fruit", parentId: "produce", data: { name: "Fruit" } },
  { id: "tools", parentId: null, data: { name: "Tools" } },
  { id: "drills", parentId: "tools", data: { name: "Drills" } },
];

describe("flattenMatrixTree", () => {
  it("flattens expanded branches with accurate depth and child counts", () => {
    const rows = flattenMatrixTree(SAMPLE, {
      expandedIds: new Set(["food"]),
    });
    expect(rows.map((r) => [r.id, r.depth, r.hasChildren, r.expanded])).toEqual(
      [
        ["food", 0, true, true],
        ["produce", 1, true, false],
        ["tools", 0, true, false],
      ],
    );
  });

  it("keeps ancestor context and auto-expands paths when filtering", () => {
    const rows = flattenMatrixTree(SAMPLE, {
      expandedIds: new Set(),
      predicate: (node) => Boolean(node.data.flagged),
    });
    expect(rows.map((r) => [r.id, r.depth, r.matched, r.expanded])).toEqual([
      ["food", 0, false, true],
      ["produce", 1, false, true],
      ["veg", 2, true, false],
    ]);
  });

  it("keeps branches collapsible when expandMatchingAncestors is false", () => {
    const collapsed = flattenMatrixTree(SAMPLE, {
      expandedIds: new Set(),
      predicate: (node) => Boolean(node.data.flagged),
      expandMatchingAncestors: false,
    });
    expect(
      collapsed.map((r) => [r.id, r.depth, r.hasChildren, r.expanded]),
    ).toEqual([["food", 0, true, false]]);

    const expanded = flattenMatrixTree(SAMPLE, {
      expandedIds: new Set(["food"]),
      predicate: (node) => Boolean(node.data.flagged),
      expandMatchingAncestors: false,
    });
    expect(
      expanded.map((r) => [r.id, r.depth, r.hasChildren, r.expanded]),
    ).toEqual([
      ["food", 0, true, true],
      ["produce", 1, true, false],
    ]);
  });

  it("sorts siblings deterministically with compare", () => {
    const rows = flattenMatrixTree(SAMPLE, {
      expandedIds: new Set(["food", "produce", "tools"]),
      compare: (a, b) => a.data.name.localeCompare(b.data.name),
    });
    expect(rows.map((r) => r.id)).toEqual([
      "food",
      "produce",
      "fruit",
      "veg",
      "tools",
      "drills",
    ]);
  });

  it("handles parent cycles without infinite recursion", () => {
    const cyclic: MatrixTreeNode<Item>[] = [
      { id: "a", parentId: "b", data: { name: "A" } },
      { id: "b", parentId: "a", data: { name: "B" } },
    ];
    const rows = flattenMatrixTree(cyclic, {
      expandedIds: new Set(["a", "b"]),
    });
    expect(
      rows.map(({ id, depth, childCount, hasChildren }) => ({
        id,
        depth,
        childCount,
        hasChildren,
      })),
    ).toEqual([
      { id: "a", depth: 0, childCount: 1, hasChildren: true },
      { id: "b", depth: 1, childCount: 0, hasChildren: false },
    ]);
    expect(collectBranchIds(cyclic)).toEqual(["a"]);
  });

  it("collects every node that has children", () => {
    expect(collectBranchIds(SAMPLE).sort()).toEqual([
      "food",
      "produce",
      "tools",
    ]);
  });
});
