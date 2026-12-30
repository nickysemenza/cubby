import type { EntityRef } from "@cubby/schemas/entity";
import type {
  EntityGraphEdge,
  EntityGraphNode,
  EntityGraphOutput,
} from "@cubby/schemas/entity-graph";
import { describe, expect, it } from "vite-plus/test";

import { exploreEntityGraph } from "./entity-graph-explore";

it("retains distinct evidence paths between the same records and reports path-budget exhaustion", async () => {
  const root = ref("EVIDENCE");
  const target = ref("TARGET");
  const read = graphReader([
    edge("expense", root, target),
    edge("task", root, target),
  ]);
  const complete = await exploreEntityGraph(root, 1, read);
  expect(complete.paths.map((path) => path.edgeIds)).toEqual([
    ["expense"],
    ["task"],
  ]);
  const bounded = await exploreEntityGraph(root, 1, read, {
    limits: { maxPathsPerNode: 1 },
  });
  expect(bounded.paths).toHaveLength(1);
  expect(bounded.completion.status).toBe("budget-limit");
});

const ref = (id: string): EntityRef => ({
  entityKind: "task",
  entityId: `TSK-${id}`,
});

const node = (value: EntityRef): EntityGraphNode => ({
  ...value,
  label: value.entityId,
  metadata: {},
});

const edge = (
  id: string,
  source: EntityRef,
  target: EntityRef,
): EntityGraphEdge => ({
  id,
  source,
  target,
  relationshipKey: "dependencies",
  label: "Depends on",
  sourceKey: "direct",
  provenance: ["outgoing:TaskDependency.blockerTaskId"],
});

const graphReader =
  (
    allEdges: readonly EntityGraphEdge[],
    onRead?: (roots: readonly EntityRef[], pageSize: number) => void,
  ) =>
  async (
    roots: readonly EntityRef[],
    pageSize: number,
  ): Promise<EntityGraphOutput> => {
    onRead?.(roots, pageSize);
    const pages = roots.map((root) => {
      const adjacent = allEdges
        .filter(
          (candidate) =>
            candidate.source.entityId === root.entityId ||
            candidate.target.entityId === root.entityId,
        )
        .sort((left, right) => left.id.localeCompare(right.id));
      return { root, adjacent, page: adjacent.slice(0, pageSize) };
    });
    const pageEdges = [
      ...new Map(
        pages.flatMap(({ page }) => page).map((item) => [item.id, item]),
      ).values(),
    ];
    const refs = [
      ...roots,
      ...pageEdges.flatMap((item) => [item.source, item.target]),
    ];
    return {
      nodes: [
        ...new Map(refs.map((item) => [item.entityId, node(item)])).values(),
      ],
      edges: pageEdges,
      branches: pages.map(({ root, adjacent, page }) => ({
        root,
        relationshipKey: "dependencies",
        label: "Dependencies",
        target: "task",
        totalCount: adjacent.length,
        nextOffset: adjacent.length > page.length ? page.length : null,
        items: page.map((item) =>
          item.source.entityId === root.entityId ? item.target : item.source,
        ),
        edgeIds: page.map((item) => item.id),
      })),
      truncated: false,
    };
  };

describe("entity graph exploration", () => {
  it("continues to requested depth after saturating an intermediate node's path budget", async () => {
    const root = ref("CAPROOT");
    const hub = ref("CAPHUB");
    const next = ref("CAPNEXT");
    const end = ref("CAPEND");
    const result = await exploreEntityGraph(
      root,
      3,
      graphReader([
        ...Array.from({ length: 4 }, (_, i) =>
          edge(`parallel-${i}`, root, hub),
        ),
        edge("continue", hub, next),
        edge("finish", next, end),
      ]),
    );
    expect(result.nodes.map((item) => item.entityId)).toContain(end.entityId);
    expect(
      result.paths.filter(
        (path) => path.nodeRefs.at(-1)?.entityId === end.entityId,
      ),
    ).toHaveLength(3);
    expect(result.completion).toMatchObject({
      status: "budget-limit",
      reachedDepth: 3,
    });
  });

  it("explains a four-hop record without crossing into the fifth frontier", async () => {
    const chain = [
      ref("ROOT"),
      ref("FIRST"),
      ref("SECOND"),
      ref("THIRD"),
      ref("FOURTH"),
      ref("FIFTH"),
    ];
    const edges = chain.flatMap((source, index) => {
      const target = chain[index + 1];
      return target ? [edge(`step-${index}`, source, target)] : [];
    });
    const root = chain[0]!;
    const result = await exploreEntityGraph(root, 4, graphReader(edges));
    expect(result.paths).toContainEqual({
      nodeRefs: chain.slice(0, 5),
      edgeIds: edges.slice(0, 4).map((item) => item.id),
    });
    expect(
      result.nodes.some((item) => item.entityId === chain[5]?.entityId),
    ).toBe(false);
    expect(result.completion).toMatchObject({
      status: "depth-limit",
      requestedDepth: 4,
      reachedDepth: 4,
    });
  });
  it("preserves cycles and distinct shortest explanatory routes", async () => {
    const root = ref("ROOT");
    const left = ref("LEFT");
    const right = ref("RIGHT");
    const destination = ref("DESTINATION");
    const cycle = ref("CYCLE");
    const result = await exploreEntityGraph(
      root,
      3,
      graphReader([
        edge("root-left", root, left),
        edge("root-right", root, right),
        edge("left-destination", left, destination),
        edge("right-destination", right, destination),
        edge("destination-cycle", destination, cycle),
        edge("cycle-left", cycle, left),
      ]),
    );

    expect(result.completion).toEqual({
      status: "exhausted",
      requestedDepth: 3,
      reachedDepth: 2,
    });
    expect(result.edges.map((item) => item.id)).toContain("cycle-left");
    expect(
      result.paths.filter(
        (path) => path.nodeRefs.at(-1)?.entityId === destination.entityId,
      ),
    ).toEqual([
      {
        nodeRefs: [root, left, destination],
        edgeIds: ["root-left", "left-destination"],
      },
      {
        nodeRefs: [root, right, destination],
        edgeIds: ["root-right", "right-destination"],
      },
    ]);
  });

  it("returns the first branch page without exhausting it", async () => {
    const root = ref("ROOT");
    const reads: { roots: number; pageSize: number }[] = [];
    const result = await exploreEntityGraph(
      root,
      1,
      graphReader(
        Array.from({ length: 13 }, (_, index) =>
          edge(
            `edge-${String(index).padStart(2, "0")}`,
            root,
            ref(String(index)),
          ),
        ),
        (roots, pageSize) => reads.push({ roots: roots.length, pageSize }),
      ),
    );

    expect(reads).toEqual([{ roots: 1, pageSize: 12 }]);
    expect(result.nodes).toHaveLength(13);
    expect(result.branches[0]).toMatchObject({
      totalCount: 13,
      nextOffset: 12,
    });
    expect(result.completion.status).toBe("pagination-limit");
    expect(result.truncated).toBe(true);
  });

  it("distinguishes exhausted, depth, read, and deadline completion", async () => {
    const root = ref("ROOT");
    const first = ref("FIRST");
    const second = ref("SECOND");
    const reader = graphReader([
      edge("first", root, first),
      edge("second", first, second),
    ]);

    await expect(
      exploreEntityGraph(root, 3, graphReader([])),
    ).resolves.toMatchObject({
      completion: { status: "exhausted", reachedDepth: 0 },
    });
    await expect(exploreEntityGraph(root, 1, reader)).resolves.toMatchObject({
      completion: { status: "depth-limit", reachedDepth: 1 },
    });
    await expect(
      exploreEntityGraph(root, 3, reader, { limits: { maxReads: 1 } }),
    ).resolves.toMatchObject({
      completion: { status: "budget-limit", reachedDepth: 1 },
    });

    let time = 0;
    await expect(
      exploreEntityGraph(root, 3, reader, {
        limits: { deadlineMs: 10 },
        now: () => {
          time += 11;
          return time;
        },
      }),
    ).resolves.toMatchObject({
      completion: { status: "budget-limit", reachedDepth: 0 },
    });
  });

  it("batches a wide frontier at no more than 25 roots", async () => {
    const root = ref("ROOT");
    const firstLayer = Array.from({ length: 30 }, (_, index) =>
      ref(String(index)),
    );
    const readSizes: number[] = [];
    await exploreEntityGraph(
      root,
      2,
      graphReader(
        firstLayer.map((item, index) => edge(`root-${index}`, root, item)),
        (roots) => readSizes.push(roots.length),
      ),
      { limits: { pageSize: 30 } },
    );

    expect(readSizes).toEqual([1, 25, 5]);
  });

  it("retains earlier levels when a later read reaches its budget", async () => {
    const root = ref("ROOT");
    const first = ref("FIRST");
    let reads = 0;
    const result = await exploreEntityGraph(
      root,
      3,
      async (roots, pageSize) => {
        reads += 1;
        return reads === 1
          ? graphReader([edge("first", root, first)])(roots, pageSize)
          : {
              nodes: [],
              edges: [],
              branches: [],
              truncated: true,
            };
      },
    );

    expect(result.completion).toEqual({
      status: "budget-limit",
      requestedDepth: 3,
      reachedDepth: 1,
    });
    expect(result.nodes.map((item) => item.entityId)).toEqual([
      root.entityId,
      first.entityId,
    ]);
    expect(result.edges).toEqual([expect.objectContaining({ id: "first" })]);
    expect(result.paths).toEqual([
      { nodeRefs: [root, first], edgeIds: ["first"] },
    ]);
  });

  it("keeps branch members, edge evidence, and resume offset aligned", async () => {
    const root = ref("ROOT");
    const first = ref("FIRST");
    const second = ref("SECOND");
    const result = await exploreEntityGraph(
      root,
      1,
      graphReader([
        edge("a-first", root, first),
        edge("b-second", root, second),
      ]),
      { limits: { maxEdges: 1 } },
    );

    expect(result.branches).toEqual([
      expect.objectContaining({
        items: [first],
        edgeIds: ["a-first"],
        nextOffset: 1,
      }),
    ]);
  });

  it.each([
    ["node", { maxNodes: 1 }],
    ["edge", { maxEdges: 0 }],
  ])(
    "reports a %s budget without dangling graph members",
    async (_name, limits) => {
      const root = ref("ROOT");
      const result = await exploreEntityGraph(
        root,
        1,
        graphReader([edge("edge", root, ref("OTHER"))]),
        { limits },
      );

      expect(result.completion.status).toBe("budget-limit");
      expect(
        result.edges.every((item) =>
          [item.source, item.target].every((endpoint) =>
            result.nodes.some(
              (candidate) => candidate.entityId === endpoint.entityId,
            ),
          ),
        ),
      ).toBe(true);
    },
  );

  it("populates connectionCount from branches for expanded roots and readCounts for unexpanded nodes without altering completion", async () => {
    const root = ref("ROOT");
    const first = ref("FIRST");
    const second = ref("SECOND");
    const third = ref("THIRD");
    const fourth = ref("FOURTH");
    const edges = [
      edge("root-first", root, first),
      edge("root-second", root, second),
      edge("first-third", first, third),
      edge("first-fourth", first, fourth),
    ];
    const read = graphReader(edges);
    const countedRoots: string[][] = [];
    const readCounts = async (roots: readonly EntityRef[]) => {
      countedRoots.push(roots.map((item) => item.entityId));
      const graph = await read(roots, 0);
      return {
        nodes: [],
        edges: [],
        branches: graph.branches,
        truncated: false,
      };
    };

    const enriched = await exploreEntityGraph(root, 1, read, { readCounts });
    expect(enriched.completion).toEqual({
      status: "depth-limit",
      requestedDepth: 1,
      reachedDepth: 1,
    });
    expect(countedRoots).toEqual([[first.entityId, second.entityId]]);
    expect(
      Object.fromEntries(
        enriched.nodes.map((item) => [item.entityId, item.connectionCount]),
      ),
    ).toEqual({
      [root.entityId]: 2,
      [first.entityId]: 3,
      [second.entityId]: 1,
    });

    // Hitting the read budget during the count pass must not flip completion to budget-limit.
    const skippedCountReads: string[][] = [];
    const readCapped = await exploreEntityGraph(root, 1, read, {
      limits: { maxReads: 1 },
      readCounts: async (roots) => {
        skippedCountReads.push(roots.map((item) => item.entityId));
        return readCounts(roots);
      },
    });
    expect(skippedCountReads).toEqual([]);
    expect(readCapped.completion.status).toBe("depth-limit");
    expect(
      Object.fromEntries(
        readCapped.nodes.map((item) => [item.entityId, item.connectionCount]),
      ),
    ).toEqual({
      [root.entityId]: 2,
      [first.entityId]: undefined,
      [second.entityId]: undefined,
    });

    // A failing count pass is best-effort and leaves the explore result intact.
    const countFailed = await exploreEntityGraph(root, 1, read, {
      readCounts: async () => {
        throw new Error("count timeout");
      },
    });
    expect(countFailed.completion.status).toBe("depth-limit");
    expect(
      countFailed.nodes.find((item) => item.entityId === root.entityId)
        ?.connectionCount,
    ).toBe(2);
  });

  it("clips a branch item and preserves nextOffset when maxEdges splits parallel edges", async () => {
    const root = ref("ROOT");
    const first = ref("FIRST");
    const second = ref("SECOND");
    const result = await exploreEntityGraph(
      root,
      1,
      graphReader([
        edge("e1-first", root, first),
        edge("e2-second-a", root, second),
        edge("e3-second-b", root, second),
      ]),
      { limits: { maxEdges: 2 } },
    );

    expect(result.completion.status).toBe("budget-limit");
    expect(result.branches[0]).toMatchObject({
      items: [first],
      edgeIds: ["e1-first"],
      nextOffset: 1,
    });
  });
});
