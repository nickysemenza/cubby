import { describe, expect, it } from "vite-plus/test";

import {
  addMetric,
  addNestedMetric,
  findMatrixTreeRootId,
} from "./matrix-rollup";

interface SampleMetric {
  count: number;
  cents: number;
}

const mergeSample = (existing: SampleMetric, delta: SampleMetric) => {
  existing.count += delta.count;
  existing.cents += delta.cents;
};

describe("matrix-rollup helpers", () => {
  it("clones initial deltas in addMetric and accumulates into existing entries", () => {
    const map = new Map<string, SampleMetric>();
    const delta: SampleMetric = { count: 2, cents: 150 };

    addMetric(map, "row-a", delta, mergeSample);
    delta.count = 999;
    expect(map.get("row-a")).toEqual({ count: 2, cents: 150 });

    addMetric(map, "row-a", { count: 3, cents: 50 }, mergeSample);
    expect(map.get("row-a")).toEqual({ count: 5, cents: 200 });
  });

  it("initializes nested maps and merges values in addNestedMetric", () => {
    const outer = new Map<string, Map<string, SampleMetric>>();
    addNestedMetric(
      outer,
      "row-a",
      "col-1",
      { count: 1, cents: 100 },
      mergeSample,
    );
    addNestedMetric(
      outer,
      "row-a",
      "col-1",
      { count: 2, cents: 250 },
      mergeSample,
    );
    addNestedMetric(
      outer,
      "row-a",
      "col-2",
      { count: 4, cents: 400 },
      mergeSample,
    );

    expect(outer.get("row-a")?.get("col-1")).toEqual({ count: 3, cents: 350 });
    expect(outer.get("row-a")?.get("col-2")).toEqual({ count: 4, cents: 400 });
  });

  it("walks parentId chains to the live root and breaks safely on cycles", () => {
    const nodes = new Map([
      ["root", { parentId: null }],
      ["mid", { parentId: "root" }],
      ["leaf", { parentId: "mid" }],
      ["orphan", { parentId: "missing" }],
      ["cyc-a", { parentId: "cyc-b" }],
      ["cyc-b", { parentId: "cyc-a" }],
    ]);

    expect(findMatrixTreeRootId(nodes, "leaf")).toBe("root");
    expect(findMatrixTreeRootId(nodes, "root")).toBe("root");
    expect(findMatrixTreeRootId(nodes, "orphan")).toBe("orphan");
    expect(findMatrixTreeRootId(nodes, "cyc-a")).toBe("cyc-a");
  });
});
