import { describe, expect, it } from "vite-plus/test";

import {
  axisPointerIndex,
  BucketSync,
  brushRange,
  normalizeBucket,
} from "./echarts-sync";

/** A chart that, like ECharts, emits updateAxisPointer synchronously on showTip. */
function fakeChart(onEcho: (event: unknown) => void) {
  const actions: Record<string, unknown>[] = [];
  let disposed = false;
  return {
    actions,
    dispose: () => {
      disposed = true;
    },
    chart: {
      getHeight: () => 150,
      convertToPixel: (_finder: unknown, index: number) => 20 * index,
      isDisposed: () => disposed,
      dispatchAction(action: Record<string, unknown>) {
        actions.push(action);
        if (action.type === "showTip") {
          onEcho({
            axesInfo: [{ axisDim: "x", value: Number(action.x) / 20 }],
          });
        }
      },
    },
  };
}

describe("BucketSync", () => {
  it("shows the cursor's bucket and never echoes it back as a user move", () => {
    const sync = new BucketSync();
    const reported: (number | undefined)[] = [];
    const { chart, actions } = fakeChart((event) =>
      reported.push(sync.report(event)),
    );
    sync.apply(chart, 2);
    expect(actions).toEqual([
      { type: "showTip", x: 40, y: 75 },
      { type: "highlight", dataIndex: 2 },
    ]);
    // The synchronous echo is swallowed.
    expect(reported).toEqual([undefined]);
    // A late echo at the shown bucket is swallowed; a real move passes.
    expect(sync.report({ axesInfo: [{ axisDim: "x", value: 2 }] })).toBe(
      undefined,
    );
    expect(sync.report({ axesInfo: [{ axisDim: "x", value: 1 }] })).toBe(1);
  });

  it("moves and clears with downplay and hideTip, skipping repeats", () => {
    const sync = new BucketSync();
    const { chart, actions } = fakeChart(() => {});
    sync.apply(chart, 1);
    sync.apply(chart, 1);
    expect(actions).toHaveLength(2);
    actions.length = 0;
    sync.apply(chart, 3);
    expect(actions[0]).toEqual({ type: "downplay", dataIndex: 1 });
    actions.length = 0;
    sync.apply(chart, null);
    expect(actions).toEqual([
      { type: "downplay", dataIndex: 3 },
      { type: "updateAxisPointer", currTrigger: "leave" },
      { type: "hideTip" },
    ]);
  });

  it("re-applies after a reset and ignores a disposed chart", () => {
    const sync = new BucketSync();
    const { chart, actions, dispose } = fakeChart(() => {});
    sync.apply(chart, 1);
    sync.reset();
    actions.length = 0;
    sync.apply(chart, 1);
    expect(actions).toEqual([
      { type: "showTip", x: 20, y: 75 },
      { type: "highlight", dataIndex: 1 },
    ]);
    dispose();
    actions.length = 0;
    sync.apply(chart, 2);
    expect(actions).toEqual([]);
  });
});

describe("event parsing", () => {
  it("reads the x category index, brush ranges and bucket indexes defensively", () => {
    expect(
      axisPointerIndex({
        axesInfo: [
          { axisDim: "y", value: 3 },
          { axisDim: "x", value: 4 },
        ],
      }),
    ).toBe(4);
    expect(
      axisPointerIndex({ axesInfo: [{ axisDim: "x", value: 1.5 }] }),
    ).toBeUndefined();
    expect(axisPointerIndex(undefined)).toBeUndefined();
    expect(brushRange({ areas: [] })).toBeUndefined();
    expect(brushRange({ areas: [{ coordRange: [4.2, 1] }] })).toEqual([1, 4]);
    expect(brushRange({ areas: [{ coordRange: [-1, 2] }] })).toEqual([0, 2]);
    expect(normalizeBucket(-1)).toBeNull();
    expect(normalizeBucket(undefined)).toBeNull();
    expect(normalizeBucket(2)).toBe(2);
  });
});
