import type { EntityGraphOutput } from "@cubby/schemas/entity-graph";
import { describe, expect, it } from "vite-plus/test";

import {
  GRAPH_VISIT_LIMIT,
  mergeGraphPages,
  visitGraphRecord,
} from "./entity-graph-state";

const product = { entityKind: "product", entityId: "PRD-4K7M" } as const;
const purchase = { entityKind: "purchase", entityId: "PUR-4K7M" } as const;
const expense = { entityKind: "expense", entityId: "EXP-4K7M" } as const;
const node = (ref: typeof product | typeof purchase | typeof expense) => ({
  ...ref,
  label: ref.entityId,
  metadata: {},
});

const page: EntityGraphOutput = {
  nodes: [node(product), node(purchase)],
  edges: [
    {
      id: "test-edge",
      source: product,
      target: purchase,
      relationshipKey: "purchases",
      sourceKey: "expense",
      label: "Purchases",
      provenance: ["expense"],
    },
  ],
  branches: [
    {
      root: product,
      relationshipKey: "purchases",
      target: "purchase",
      label: "Purchases",
      items: [purchase],
      totalCount: 2,
      edgeIds: ["test-edge"],
      nextOffset: 1,
    },
  ],
  truncated: false,
};

describe("entity graph exploration", () => {
  it("merges converging paths and pages without losing source evidence or list items", () => {
    const second: EntityGraphOutput = {
      nodes: [node(purchase), node(expense)],
      edges: [
        {
          ...page.edges[0]!,
          id: "explicit-edge",
          sourceKey: "explicit",
          provenance: ["explicit"],
        },
      ],
      branches: [
        {
          ...page.branches[0]!,
          items: [expense],
          edgeIds: ["explicit-edge"],
          nextOffset: null,
        },
      ],
      truncated: false,
    };
    const merged = mergeGraphPages([page, second, second]);
    expect(merged.nodes).toHaveLength(3);
    expect(merged.edges.map((edge) => edge.sourceKey)).toEqual([
      "expense",
      "explicit",
    ]);
    expect(merged.branches[0]?.items).toEqual([purchase, expense]);
    expect(merged.branches[0]?.nextOffset).toBeNull();
    expect(merged.branches[0]?.edgeIds).toEqual(["test-edge", "explicit-edge"]);
  });

  it("bounds the visible graph and drops dangling edges with an explicit truncation signal", () => {
    const large: EntityGraphOutput = {
      ...page,
      nodes: Array.from({ length: 600 }, (_, index) => ({
        ...product,
        entityId: `PRD-${index}`,
        label: String(index),
        metadata: {},
      })),
    };
    const merged = mergeGraphPages([large]);
    expect(merged.nodes).toHaveLength(500);
    expect(merged.edges).toEqual([]);
    expect(merged.truncated).toBe(true);
  });

  it("bounds accumulated edges even when repeated expansion adds no new records", () => {
    const dense = {
      ...page,
      edges: Array.from({ length: 1_001 }, (_, index) => ({
        ...page.edges[0]!,
        id: `evidence-${index}`,
      })),
    };
    const merged = mergeGraphPages([dense]);
    expect(merged.nodes).toHaveLength(2);
    expect(merged.edges).toHaveLength(1_000);
    expect(merged.truncated).toBe(true);
  });

  it("keeps repeated visits, truncates forward history, and bounds the trail", () => {
    let history = visitGraphRecord({ trail: ["a", "b"], cursor: 1 }, "a");
    expect(history).toEqual({ trail: ["a", "b", "a"], cursor: 2 });
    history = visitGraphRecord({ ...history, cursor: 1 }, "c");
    expect(history).toEqual({ trail: ["a", "b", "c"], cursor: 2 });
    for (let index = 0; index < 40; index++)
      history = visitGraphRecord(history, String(index));
    expect(history.trail).toHaveLength(GRAPH_VISIT_LIMIT);
    expect(history.cursor).toBe(GRAPH_VISIT_LIMIT - 1);
  });
});
