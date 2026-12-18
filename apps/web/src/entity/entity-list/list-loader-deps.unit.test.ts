import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { describe, expect, it } from "vite-plus/test";

import { listLoaderDeps } from "./list-loader-deps";
import { listSearchSchema, type ListSearch } from "./list-slot-types";

// A real router over one list route, counting loader runs and recording the
// match id after each step at the router's default `staleTime: 0`.
async function walk(loaderDeps: (opts: { search: ListSearch }) => ListSearch) {
  const loads: ListSearch[] = [];
  const rootRoute = createRootRoute();
  const listRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/tasks",
    validateSearch: listSearchSchema,
    loaderDeps,
    loader: ({ deps }) => {
      loads.push(deps);
    },
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([listRoute]),
    history: createMemoryHistory({ initialEntries: ["/tasks"] }),
    defaultPreloadStaleTime: 0,
    origin: "https://synthetic.invalid",
    isServer: false,
  });
  const ids: string[] = [];
  // The list route is the leaf match.
  const record = () => ids.push(router.state.matches.at(-1)?.id ?? "");
  const to = async (search: ListSearch) => {
    await router.navigate({ to: "/tasks", search });
    record();
  };
  // Without a mounted RouterProvider nothing subscribes to history, so a
  // back step loads the popped location the way the provider would.
  const back = async () => {
    router.history.back();
    await router.load();
    record();
  };

  await router.load();
  record();
  await to({ create: true }); // open the capture dialog
  await back(); // close it with the browser
  await to({ worklist: "PRB-0000" }); // a Problem deep link
  await to({ worklist: "PRB-0000", status: "open" }); // then filter
  await to({ status: "open", view: "pivot" });
  await to({ status: "open", view: "pivot", share: "column" });
  await back();
  await router.invalidate(); // a mutation's invalidation still reloads
  record();
  return { loads: loads.length, ids, deps: loads };
}

describe("listLoaderDeps", () => {
  it("drops only the keys the list loader never reads", () => {
    const search = {
      create: true,
      upload: true,
      worklist: "PRB-0000",
      share: "column",
      status: "open",
      view: "board",
      sort: "name",
      groupBy: [{ key: "status" }],
      filters: "none",
      nest: "off",
    };
    expect(listLoaderDeps({ search })).toEqual({
      status: "open",
      view: "board",
      sort: "name",
      groupBy: [{ key: "status" }],
      filters: "none",
      nest: "off",
    });
    expect(search.create).toBe(true);
  });

  it("keeps the list match through dialog, worklist and share changes", async () => {
    const before = await walk(({ search }) => search);
    const after = await walk(listLoaderDeps);

    // Every step reran the loader on a new match before; now only the steps
    // that change a read key do (entering, the filter, the view) and the
    // invalidation.
    expect(before.loads).toBe(9);
    expect(new Set(before.ids).size).toBe(6);
    expect(after.loads).toBe(4);
    expect(new Set(after.ids).size).toBe(3);
    expect(after.deps).toEqual([
      {},
      { status: "open" },
      { status: "open", view: "pivot" },
      { status: "open", view: "pivot" },
    ]);
  });
});
