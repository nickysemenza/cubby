import { describe, expect, it } from "vite-plus/test";

import {
  drawnChildren,
  fanTrail,
  fitLabel,
  type FanNode,
  layoutFan,
  negativeNodes,
} from "./fan-chart-layout";

const node = (
  name: string,
  own: number,
  children: FanNode[] = [],
): FanNode => ({
  id: name,
  name,
  linked: true,
  own,
  total: own + children.reduce((sum, { total }) => sum + total, 0),
  children,
});

const measure = (text: string, size: number) => text.length * size * 0.5;
const fan = (
  focus: FanNode,
  options: { equal?: boolean; maxRings?: number } = {},
) =>
  layoutFan({
    focus,
    width: 1000,
    equal: false,
    maxRings: 3,
    measure,
    ...options,
  });

/** Degrees a wedge covers, read back from its outer arc. */
function sweep(path: string): number {
  const [x1 = 0, y1 = 0, , , , , , x2 = 0, y2 = 0] = (
    path.match(/-?[\d.]+/gu) ?? []
  ).map(Number);
  const angle = (x: number, y: number) => Math.atan2(x - 500, 500 - y);
  return ((angle(x2, y2) - angle(x1, y1)) * 180) / Math.PI;
}
const sweeps = (layout: ReturnType<typeof fan>) =>
  Object.fromEntries(
    layout.wedges.map(({ node: { name }, path }) => [
      name,
      Math.round(sweep(path)),
    ]),
  );

describe("layoutFan", () => {
  it("sizes wedges by value and leaves a gap for what a parent holds itself", () => {
    const root = node("root", 0, [
      node("big", 50, [node("child", 100)]),
      node("small", 50),
    ]);
    expect(sweeps(fan(root))).toEqual({ big: 150, child: 100, small: 50 });
  });

  it("gives every end node the same width when equal", () => {
    const root = node("root", 0, [
      node("big", 0, [node("a", 900), node("b", 1)]),
      node("small", 1),
      node("tiny", 1),
    ]);
    expect(sweeps(fan(root, { equal: true }))).toEqual({
      big: 100,
      a: 50,
      b: 50,
      small: 50,
      tiny: 50,
    });
  });

  it("keeps children inside a parent whose credits lower its total", () => {
    const root = node("root", 0, [
      node("travel", 0, [node("air", 60), node("stay", 60), node("fees", -20)]),
      node("other", 100),
    ]);
    const layout = fan(root);
    expect(sweeps(layout)).toEqual({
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

  it("holds deeper levels back until the fan zooms in", () => {
    const deep = node("root", 0, [
      node("one", 0, [node("two", 0, [node("three", 0, [node("four", 1)])])]),
    ]);
    const names = (focus: FanNode) =>
      fan(focus).wedges.map(({ node: { name } }) => name);
    expect(names(deep)).toEqual(["one", "two", "three"]);
    expect(names(fanTrail(deep, "one").at(-1)!)).toEqual([
      "two",
      "three",
      "four",
    ]);
  });
});

it("finds a node's path and falls back to the root for an unknown one", () => {
  const root = node("root", 0, [node("a", 0, [node("b", 1)])]);
  expect(fanTrail(root, "b").map(({ name }) => name)).toEqual([
    "root",
    "a",
    "b",
  ]);
  expect(fanTrail(root, "gone")).toEqual([root]);
  expect(fanTrail(root, undefined)).toEqual([root]);
});

it("wraps, shortens, then drops a label instead of shrinking it", () => {
  expect(fitLabel("Books", 200, 40, measure)).toEqual({
    lines: ["Books"],
    size: 13,
  });
  expect(fitLabel("Hand tools kept", 70, 40, measure)?.lines).toEqual([
    "Hand",
    "tools kept",
  ]);
  expect(fitLabel("Measuring and marking", 90, 14, measure)).toEqual({
    lines: ["Measuring and…"],
    size: 11,
  });
  expect(fitLabel("Measuring and marking", 40, 14, measure)).toBeNull();
  expect(fitLabel("Books", 200, 12, measure)).toBeNull();
});
