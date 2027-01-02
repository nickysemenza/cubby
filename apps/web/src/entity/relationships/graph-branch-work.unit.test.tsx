import type { EntityGraphExploreOutput } from "@cubby/schemas/entity-graph";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";

import { entityGraph } from "~/integrations/tanstack-query/generated/domains/entityGraph.gen";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { graphRefKey } from "./entity-graph-state";
import { fixture, member, root } from "./graph-explorer.fixtures";
import { useGraphExplorer } from "./use-graph-explorer";

let harness: ReturnType<typeof createBrowserTestHarness>;
beforeEach(() => {
  harness = createBrowserTestHarness();
});
afterEach(() => harness.dispose());

it("keeps a branch collapsed when its in-flight page arrives and skips its hidden history", async () => {
  const members = Array.from({ length: 13 }, (_, index) => member(index));
  let complete!: (page: EntityGraphExploreOutput) => void;
  const delayed = new Promise<EntityGraphExploreOutput>((resolve) => {
    complete = resolve;
  });
  const operations = {
    ...entityGraph,
    explore: entityGraph.explore.withTransport(async () =>
      fixture(root, members.slice(0, 12), 13, 12),
    ),
    graph: entityGraph.graph.withTransport(() => delayed),
  };
  const { result } = renderHook(() => useGraphExplorer(root, operations), {
    wrapper: harness.wrapper,
  });
  await waitFor(() => expect(result.current.data.nodes).toHaveLength(13));
  const branch = () => result.current.data.branches[0]!;
  await act(() => result.current.more(branch()));
  act(() => result.current.select(graphRefKey(member(0))));
  let loading!: Promise<void>;
  act(() => {
    loading = result.current.more(branch());
  });
  act(() => result.current.collapse(branch()));
  expect(result.current.selected).toBe(graphRefKey(root));
  await act(async () => {
    complete(fixture(root, members.slice(12), 13));
    await loading;
  });
  expect(result.current.map.nodes.map(graphRefKey)).toEqual([
    graphRefKey(root),
  ]);
  expect(result.current.data.nodes).toHaveLength(14);
  act(() => result.current.back(-1));
  expect(result.current.selected).toBe(graphRefKey(root));
  expect(result.current.history.trail[result.current.history.cursor]).toBe(
    graphRefKey(root),
  );
});
