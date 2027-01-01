import { describe, expect, it } from "vite-plus/test";

import {
  drawnChildren,
  rollupTrail,
  type RollupNode,
  type Slice,
  slicesOf,
  negativeNodes,
} from "./rollup-tree";

const node = (
  name: string,
  own: number,
  children: RollupNode[] = [],
): RollupNode => ({
  id: name,
  name,
  linked: true,
  own,
  total: own + children.reduce((sum, { total }) => sum + total, 0),
  children,
});

const sizes = (slices: readonly Slice[]): Record<string, number> =>
  Object.fromEntries(
    slices.flatMap(({ node: { name }, value, children }) => [
      [name, Math.round(value)],
      ...Object.entries(sizes(children)),
    ]),
  );
const byAmount = { equal: false, maxRings: 3 };

describe("slicesOf", () => {
  it("sizes slices by value and leaves a gap for what a parent holds itself", () => {
    const root = node("root", 0, [
      node("big", 50, [node("child", 100)]),
      node("small", 50),
    ]);
    expect(sizes(slicesOf(root, byAmount))).toEqual({
      big: 150,
      child: 100,
      small: 50,
    });
  });

  it("gives every end node the same width when equal", () => {
    const root = node("root", 0, [
      node("big", 0, [node("a", 900), node("b", 1)]),
      node("small", 1),
      node("tiny", 1),
    ]);
    expect(sizes(slicesOf(root, { equal: true, maxRings: 3 }))).toEqual({
      big: 2,
      a: 1,
      b: 1,
      small: 1,
      tiny: 1,
    });
  });

  it("keeps children inside a parent whose credits lower its total", () => {
    const root = node("root", 0, [
      node("travel", 0, [node("air", 60), node("stay", 60), node("fees", -20)]),
      node("other", 100),
    ]);
    expect(sizes(slicesOf(root, byAmount))).toEqual({
      travel: 100,
      air: 50,
      stay: 50,
      other: 100,
    });
    expect(negativeNodes(root).map(({ name }) => name)).toEqual(["fees"]);
  });

  it("reports only the highest negative branch", () => {
    const root = node("root", 0, [
      node("transfers", 0, [node("deposit", 5), node("selling", -50)]),
      node("empty", 0),
    ]);
    expect(negativeNodes(root).map(({ name }) => name)).toEqual(["transfers"]);
    expect(drawnChildren(root)).toEqual([]);
  });

  it("holds deeper levels back until the chart zooms in", () => {
    const deep = node("root", 0, [
      node("one", 0, [node("two", 0, [node("three", 0, [node("four", 1)])])]),
    ]);
    const names = (focus: RollupNode) =>
      Object.keys(sizes(slicesOf(focus, byAmount)));
    expect(names(deep)).toEqual(["one", "two", "three"]);
    expect(names(rollupTrail(deep, "one").at(-1)!)).toEqual([
      "two",
      "three",
      "four",
    ]);
  });
});

it("finds a node's path and falls back to the root for an unknown one", () => {
  const root = node("root", 0, [node("a", 0, [node("b", 1)])]);
  expect(rollupTrail(root, "b").map(({ name }) => name)).toEqual([
    "root",
    "a",
    "b",
  ]);
  expect(rollupTrail(root, "gone")).toEqual([root]);
  expect(rollupTrail(root, undefined)).toEqual([root]);
});
