import type { EntityGraphNode } from "@cubby/schemas/entity-graph";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { graphRefKey } from "./entity-graph-state";
import { useFlowStudioKeyboard } from "./flow/flow-studio-shell";
import type { GraphCanvasFlowNode } from "./flow/graph-node-cards";
import { GraphMapCanvas, type GraphMapCamera } from "./graph-map-canvas";
import {
  GRAPH_CARD_WIDTH,
  GRAPH_CARD_HEIGHT,
  graphMapLayoutInputSchema,
  placeGraphMap,
} from "./graph-map-layout";
import { graphMapSvg } from "./graph-map-svg";

// jsdom has no Worker runtime; exercise the real layout through its message boundary.
class LayoutWorker extends EventTarget {
  private terminated = false;

  postMessage(input: unknown) {
    const result = placeGraphMap(graphMapLayoutInputSchema.parse(input));
    queueMicrotask(() => {
      if (!this.terminated)
        this.dispatchEvent(new MessageEvent("message", { data: result }));
    });
  }

  terminate() {
    this.terminated = true;
  }
}

let harness: ReturnType<typeof createBrowserTestHarness>;
beforeEach(() => {
  harness = createBrowserTestHarness();
  vi.stubGlobal("Worker", LayoutWorker);
});
afterEach(() => {
  cleanup();
  harness.dispose();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("reorganizes retained positions only when clicked and anchors later expansion to the new layout", async () => {
  const posts = vi.spyOn(LayoutWorker.prototype, "postMessage");
  const nodes: EntityGraphNode[] = [
    {
      entityKind: "vendor",
      entityId: "VEN-2345",
      label: "Example Hardware",
      metadata: {},
    },
    {
      entityKind: "purchase",
      entityId: "PUR-2345",
      label: "Timber order",
      metadata: {},
    },
  ];
  const root = graphRefKey(nodes[0]!);
  const member = graphRefKey(nodes[1]!);
  const initialPositions = {
    [root]: { x: 228, y: 136, width: 196, height: 104 },
    [member]: { x: 456, y: 136, width: 196, height: 104 },
    "purchase:PUR-3456": { x: -228, y: 136, width: 196, height: 104 },
  };
  const camera: GraphMapCamera = {
    positions: initialPositions,
    viewport: { x: 32, y: 32, zoom: 1 },
  };
  const props = {
    root: nodes[0]!,
    nodes,
    edges: [],
    anchors: new Map([[member, root]]),
    selected: root,
    onSelect: vi.fn(),
    onSelectEdge: vi.fn(),
    reveal: 0,
    highlightedEdges: new Set<string>(),
    camera,
    onCameraChange: (change: Partial<GraphMapCamera>) => {
      Object.assign(camera, change);
    },
  };
  const { rerender } = render(<GraphMapCanvas {...props} />, {
    wrapper: harness.wrapper,
  });
  await waitFor(() => expect(camera.positions).not.toBe(initialPositions));
  expect(camera.positions).toEqual(initialPositions);

  const postsBeforeSelection = posts.mock.calls.length;
  rerender(<GraphMapCanvas {...props} selected={member} />);
  expect(posts).toHaveBeenCalledTimes(postsBeforeSelection);
  expect(camera.positions).toEqual(initialPositions);
  fireEvent.click(screen.getByRole("button", { name: "Map options" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Reorganize" }));
  await waitFor(() =>
    expect(camera.positions[root]).toMatchObject({
      x: -GRAPH_CARD_WIDTH / 2,
      y: -GRAPH_CARD_HEIGHT / 2,
    }),
  );
  expect(camera.positions).not.toHaveProperty("purchase:PUR-3456");
  expect(camera.viewport).toEqual({ x: 32, y: 32, zoom: 1 });

  const reorganized = camera.positions;
  const added: EntityGraphNode = {
    entityKind: "purchase",
    entityId: "PUR-4567",
    label: "Paint order",
    metadata: {},
  };
  rerender(<GraphMapCanvas {...props} nodes={[...nodes, added]} />);
  await waitFor(() =>
    expect(camera.positions[graphRefKey(added)]).toBeDefined(),
  );
  expect(camera.positions[root]).toEqual(reorganized[root]);
  expect(camera.positions[member]).toEqual(reorganized[member]);
});

it("scopes shortcuts to the focused canvas and resets temporary pan on blur", () => {
  const fitFirst = vi.fn();
  const fitSecond = vi.fn();
  function Canvas({ label, fit }: { label: string; fit: () => void }) {
    const containerRef = useRef<HTMLElement>(null);
    const { panMode } = useFlowStudioKeyboard({ containerRef, onFitView: fit });
    return (
      <section ref={containerRef} tabIndex={-1} aria-label={label}>
        <output>{panMode ? "Panning" : "Selecting"}</output>
        <button type="button">Native control</button>
      </section>
    );
  }
  render(
    <>
      <Canvas label="First canvas" fit={fitFirst} />
      <Canvas label="Second canvas" fit={fitSecond} />
    </>,
  );
  const first = screen.getByRole("region", { name: "First canvas" });
  fireEvent.keyDown(first, { key: "f" });
  expect(fitFirst).toHaveBeenCalledOnce();
  expect(fitSecond).not.toHaveBeenCalled();
  const handled = new KeyboardEvent("keydown", {
    key: "f",
    bubbles: true,
    cancelable: true,
  });
  handled.preventDefault();
  fireEvent(first, handled);
  expect(fitFirst).toHaveBeenCalledOnce();
  const space = { key: " ", code: "Space" };
  fireEvent.keyDown(
    screen.getAllByRole("button", { name: "Native control" })[0]!,
    space,
  );
  expect(screen.queryByText("Panning")).toBeNull();
  fireEvent.keyDown(first, space);
  expect(screen.getByText("Panning")).toBeInTheDocument();
  fireEvent.blur(window);
  expect(screen.queryByText("Panning")).toBeNull();
});

it("exports record cards and witnessed edges beyond the viewport", () => {
  const names = ["Example <root>", "Distant & visible"];
  const nodes = names.map((label, index): GraphCanvasFlowNode => ({
    id: String(index),
    type: "record",
    position: { x: index * 1200, y: 0 },
    width: 200,
    height: 100,
    data: {
      record: {
        entityKind: "product",
        entityId: "PRD-2345",
        label,
        metadata: {},
      },
      key: String(index),
      depth: index,
      isRoot: index === 0,
      isPinned: false,
      isExpanded: true,
      isBusy: false,
      hiddenConnections: 0,
      totalConnections: 1,
      facts: [],
      expandableBranchCount: 0,
    },
  }));
  const result = new DOMParser().parseFromString(
    graphMapSvg(nodes, [
      {
        id: "link",
        type: "relationship",
        source: "0",
        target: "1",
        sourceHandle: "source-right",
        targetHandle: "target-left",
        data: {
          label: "Related & verified",
          parallelIndex: 0,
          parallelCount: 1,
          isDerived: false,
        },
      },
    ]),
    "image/svg+xml",
  );
  expect(result.querySelector("parsererror")).toBeNull();
  expect(
    [...result.querySelectorAll("title")].map((title) => title.textContent),
  ).toEqual(names);
  expect(
    result.querySelector('path[marker-end="url(#graph-arrow)"]'),
  ).toBeTruthy();
  expect(result.documentElement.textContent).toContain("Related & verified");
  expect(result.documentElement.getAttribute("viewBox")).toBe(
    "-48 -48 1496 196",
  );
  expect(() => graphMapSvg([], [])).toThrow(
    "Wait for the graph layout to finish",
  );
});
