import type { EntityGraphNode } from "@cubby/schemas/entity-graph";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { createRef } from "react";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { graphRefKey } from "./entity-graph-state";
import {
  GraphMapCanvas,
  type GraphMapCamera,
  type GraphMapControls,
} from "./graph-map-canvas";
import { graphMapLayoutInputSchema, placeGraphMap } from "./graph-map-layout";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("undoes a pin and ignores layout replies posted before later edits", async () => {
  const replies: Array<() => void> = [];
  class DelayedWorker extends EventTarget {
    postMessage(input: unknown) {
      const result = placeGraphMap(graphMapLayoutInputSchema.parse(input));
      replies.push(() =>
        this.dispatchEvent(new MessageEvent("message", { data: result })),
      );
    }
    terminate() {}
  }
  vi.stubGlobal("Worker", DelayedWorker);
  const harness = createBrowserTestHarness();
  const root: EntityGraphNode = {
    entityKind: "vendor",
    entityId: "VEN-2345",
    label: "Synthetic vendor",
    metadata: {},
  };
  const key = graphRefKey(root);
  const originalPositions = {
    [key]: { x: 12, y: 34, width: 196, height: 104 },
  };
  const camera: GraphMapCamera = {
    positions: originalPositions,
    viewport: { x: 32, y: 32, zoom: 1 },
  };
  const controlsRef = createRef<GraphMapControls>();
  render(
    <GraphMapCanvas
      root={root}
      nodes={[root]}
      edges={[]}
      anchors={new Map()}
      selected={key}
      onSelect={vi.fn()}
      onSelectEdge={vi.fn()}
      reveal={0}
      highlightedEdges={new Set()}
      camera={camera}
      onCameraChange={(change) => {
        Object.assign(camera, change);
      }}
      controlsRef={controlsRef}
    />,
    { wrapper: harness.wrapper },
  );
  try {
    await waitFor(() => expect(replies).toHaveLength(1));
    act(() => controlsRef.current?.togglePin(key));
    expect(camera.pinned).toEqual([key]);
    await waitFor(() => expect(replies).toHaveLength(2));
    const canvas = screen.getByRole("region", { name: "Relationship graph" });
    fireEvent.keyDown(canvas, { key: "z", metaKey: true });
    expect(camera.pinned).toEqual([]);
    act(() => replies.forEach((reply) => reply()));
    expect(camera.positions).toBe(originalPositions);
    fireEvent.keyDown(canvas, { key: "z", metaKey: true, shiftKey: true });
    expect(camera.pinned).toEqual([key]);
  } finally {
    cleanup();
    harness.dispose();
  }
});
