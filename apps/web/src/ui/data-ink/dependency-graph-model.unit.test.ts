import { describe, expect, it } from "vite-plus/test";

import {
  buildGroupAssignments,
  placeDependencyGraph,
} from "./dependency-graph-layout";
import { prepareGraph, type GraphData } from "./dependency-graph-model";
import { resolveRectCollisions } from "./graph-layout-geometry";

const graph = (overrides: Partial<GraphData> = {}): GraphData => ({
  nodes: [
    { id: "project", name: "Project", metadata: [], href: "/projects/project" },
    { id: "a", name: "A", metadata: [], parentId: "project", href: "/todos/a" },
    { id: "b", name: "B", metadata: [], parentId: "project", href: "/todos/b" },
    { id: "c", name: "C", metadata: [], href: "/todos/c" },
  ],
  edges: [
    { source: "a", target: "b", kind: "dependency" },
    { source: "project", target: "a", kind: "hierarchy" },
    { source: "project", target: "b", kind: "hierarchy" },
  ],
  ...overrides,
});

const defaults = {
  direction: "all" as const,
  hideCompleted: false,
  hideUnconnected: false,
  reduceEdges: false,
  grouped: true,
};

describe("prepareGraph", () => {
  it("follows only dependency edges while retaining hierarchy context", () => {
    const prepared = prepareGraph(graph(), {
      ...defaults,
      focus: "b",
      direction: "upstream",
    });
    expect(prepared.nodes.map((node) => node.id)).toEqual([
      "project",
      "a",
      "b",
    ]);
    expect(prepared.edges).toHaveLength(3);
  });

  it("treats both directions as two traversals instead of zig-zagging through the focus", () => {
    const data = graph({
      nodes: [...graph().nodes, { id: "side", name: "Offshoot" }],
      edges: [
        { source: "a", target: "b", kind: "dependency" },
        { source: "b", target: "c", kind: "dependency" },
        { source: "a", target: "side", kind: "dependency" },
      ],
    });
    const prepared = prepareGraph(data, {
      ...defaults,
      focus: "b",
      direction: "all",
    });
    expect(prepared.nodes.map((node) => node.id)).toEqual([
      "project",
      "a",
      "b",
      "c",
    ]);
  });

  it("hides completed leaves but keeps completed ancestors as context", () => {
    const data = graph({
      nodes: [
        {
          id: "project",
          name: "Project",
          metadata: [],
          completed: true,
          href: "/projects/project",
        },
        {
          id: "a",
          name: "A",
          metadata: [],
          parentId: "project",
          href: "/todos/a",
        },
        {
          id: "done",
          name: "Done",
          metadata: [],
          completed: true,
          href: "/todos/done",
        },
      ],
      edges: [{ source: "project", target: "a", kind: "hierarchy" }],
    });
    expect(
      prepareGraph(data, { ...defaults, hideCompleted: true }).nodes.map(
        (node) => node.id,
      ),
    ).toEqual(["project", "a"]);
  });

  it("removes a completed-only hierarchy subtree", () => {
    const data = graph({
      nodes: [
        {
          id: "project",
          name: "Project",
          metadata: [],
          completed: true,
          href: "/projects/project",
        },
        {
          id: "done",
          name: "Done",
          metadata: [],
          parentId: "project",
          completed: true,
          href: "/todos/done",
        },
        { id: "open", name: "Open", metadata: [], href: "/todos/open" },
      ],
      edges: [{ source: "project", target: "done", kind: "hierarchy" }],
    });
    expect(
      prepareGraph(data, { ...defaults, hideCompleted: true }).nodes.map(
        (node) => node.id,
      ),
    ).toEqual(["open"]);
  });

  it("removes only transitive dependency edges outside cycles", () => {
    const data = graph({
      edges: [
        { source: "a", target: "b", kind: "dependency" },
        { source: "b", target: "c", kind: "dependency" },
        { source: "a", target: "c", kind: "dependency" },
        { source: "project", target: "a", kind: "hierarchy" },
      ],
    });
    const prepared = prepareGraph(data, { ...defaults, reduceEdges: true });
    expect(prepared.removedEdgeCount).toBe(1);
    expect(prepared.edges).not.toContainEqual({
      source: "a",
      target: "c",
      kind: "dependency",
    });
  });

  it("assigns a shared level to cycles without dropping them", () => {
    const data = graph({
      edges: [
        { source: "a", target: "b", kind: "dependency" },
        { source: "b", target: "a", kind: "dependency" },
        { source: "b", target: "c", kind: "dependency" },
      ],
    });
    const prepared = prepareGraph(data, defaults);
    expect(prepared.cycleIds).toEqual(["a", "b"]);
    expect(prepared.levels.a).toBe(prepared.levels.b);
    expect(prepared.levels.c).toBeGreaterThan(prepared.levels.b ?? -1);
  });

  it("keeps distinct ordinary relationships between the same records and never treats their cycles as dependency cycles", () => {
    const data = graph({
      edges: [
        {
          source: "a",
          target: "b",
          kind: "relationship",
          relationshipKey: "purchases",
          label: "Purchased through",
        },
        {
          source: "a",
          target: "b",
          kind: "relationship",
          relationshipKey: "expenses",
          label: "Expense for",
        },
        {
          source: "b",
          target: "a",
          kind: "relationship",
          relationshipKey: "product",
          label: "Product",
        },
      ],
    });
    const prepared = prepareGraph(data, { ...defaults, reduceEdges: true });
    expect(prepared.edges).toHaveLength(3);
    expect(prepared.removedEdgeCount).toBe(0);
    expect(prepared.cycleIds).toEqual([]);
  });

  it("shows only the requested work kind without opposite-kind ancestors or dangling edges", () => {
    const data: GraphData = {
      nodes: [
        {
          id: "p",
          name: "Project",
          kind: "project",
          metadata: [],
          href: "/projects/p",
        },
        {
          id: "t",
          name: "Task",
          kind: "task",
          parentId: "p",
          metadata: [],
          href: "/todos/t",
        },
      ],
      edges: [{ source: "p", target: "t", kind: "hierarchy" }],
    };
    for (const workKind of ["project", "task"] as const) {
      const prepared = prepareGraph(data, { ...defaults, workKind });
      expect(prepared.nodes.map((node) => node.kind)).toEqual([workKind]);
      expect(prepared.edges).toEqual([]);
      expect(prepared.hiddenNodeCount).toBe(1);
    }
  });

  it("scopes by location without dangling edges and counts omitted records", () => {
    const data = graph();
    data.nodes[1]!.locations = ["Workshop", "Garden"];
    data.nodes[2]!.locations = ["Workshop"];
    const scoped = prepareGraph(data, { ...defaults, location: "Workshop" });
    expect(scoped.nodes.map((node) => node.id)).toEqual(["a", "b"]);
    expect(scoped.edges).toEqual([
      { source: "a", target: "b", kind: "dependency" },
    ]);
    expect(scoped.hiddenNodeCount).toBe(2);
    expect(
      prepareGraph(data, { ...defaults, location: "" }).nodes.map(
        (node) => node.id,
      ),
    ).toEqual(["project", "c"]);
  });

  it("keeps parallel dependency links when there is no alternate path through a third record", () => {
    const edges = [
      { id: "first", source: "a", target: "b", kind: "dependency" },
      { id: "second", source: "a", target: "b", kind: "dependency" },
    ] satisfies GraphData["edges"];
    const prepared = prepareGraph(graph({ edges }), {
      ...defaults,
      reduceEdges: true,
    });
    expect(prepared.edges).toEqual(edges);
    expect(prepared.removedEdgeCount).toBe(0);
  });

  it("marks only dependency edges within a cyclic component", () => {
    const edges = [
      { id: "ab", source: "a", target: "b", kind: "dependency" },
      { id: "ba", source: "b", target: "a", kind: "dependency" },
      { id: "loop", source: "c", target: "c", kind: "dependency" },
      { id: "bridge", source: "b", target: "c", kind: "dependency" },
      { id: "relationship", source: "a", target: "b", kind: "relationship" },
    ] satisfies GraphData["edges"];
    expect(prepareGraph(graph({ edges }), defaults).cycleEdgeIds).toEqual(
      new Set(["ab", "ba", "loop"]),
    );
  });

  it("keeps completed context subject to work-kind and location filters", () => {
    const data = graph({
      nodes: [
        {
          id: "project",
          name: "Project",
          kind: "project",
          completed: true,
          locations: ["elsewhere"],
        },
        {
          id: "a",
          name: "A",
          kind: "task",
          parentId: "project",
          locations: ["here"],
        },
        { id: "b", name: "B", kind: "task", locations: ["here"] },
      ],
      edges: [
        { source: "project", target: "a", kind: "hierarchy" },
        { source: "a", target: "b", kind: "dependency" },
      ],
    });
    const base = { ...defaults, hideCompleted: true, hideUnconnected: true };
    expect(
      prepareGraph(data, { ...base, workKind: "task" }).nodes.map(
        (node) => node.id,
      ),
    ).toEqual(["a", "b"]);
    expect(
      prepareGraph(data, { ...base, location: "here" }).nodes.map(
        (node) => node.id,
      ),
    ).toEqual(["a", "b"]);
  });

  it("separates a card fully contained in a locked layout obstacle", () => {
    const card = { x: 40, y: 40, width: 20, height: 20 };
    const obstacle = { x: 0, y: 0, width: 100, height: 100 };
    resolveRectCollisions(["card"], { card }, 10, 1, undefined, {
      obstacles: [obstacle],
    });
    expect(card).toMatchObject({ x: 110.5, y: 40 });
    expect(obstacle).toEqual({ x: 0, y: 0, width: 100, height: 100 });
  });

  it("packs large parent groups into compact multi-column blocks rather than tall single-column ribbons", () => {
    const children = Array.from({ length: 34 }, (_, idx) => ({
      id: `child-${idx}`,
      name: `Child ${idx}`,
      parentId: "root",
      parentName: "Root group",
    }));
    const prepared = prepareGraph(
      {
        nodes: [{ id: "root", name: "Root group" }, ...children],
        edges: children.map((child) => ({
          source: "root",
          target: child.id,
          kind: "hierarchy" as const,
        })),
      },
      defaults,
    );
    const { groupByNodeId, groups } = buildGroupAssignments(
      prepared.nodes,
      true,
      false,
    );
    const { groupFrames } = placeDependencyGraph(
      prepared,
      "layered",
      groupByNodeId,
      groups,
    );
    const frame = groupFrames["group:parent:root"];
    expect(frame).toBeDefined();
    // 34 nodes packed into a balanced grid stays well under 2,000px tall (previously 5,876px).
    expect(frame!.height).toBeLessThan(2000);
    expect(frame!.width).toBeGreaterThan(1000);
  });
});
