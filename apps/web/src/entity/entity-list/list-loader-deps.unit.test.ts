import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { describe, expect, it } from "vite-plus/test";

import { listLoaderDeps } from "./list-loader-deps";
import { listSearchSchema, type ListSearch } from "./list-slot-types";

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
    expect(search).toEqual({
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
    });
  });

  it("skips reloading on ignored search changes while preserving search", async () => {
    const loads: ListSearch[] = [];
    const rootRoute = createRootRoute();
    const listRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/tasks",
      validateSearch: listSearchSchema,
      loaderDeps: listLoaderDeps,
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
    const to = async (search: ListSearch) => {
      await router.navigate({ to: "/tasks", search });
    };
    // Without a mounted RouterProvider nothing subscribes to history, so a
    // back step loads the popped location the way the provider would.
    const back = async () => {
      router.history.back();
      await router.load();
    };

    await router.load();
    await to({ create: true }); // open the capture dialog
    expect(router.state.location.search).toEqual({ create: true });
    await back(); // close it with the browser
    expect(router.state.location.search).toEqual({});
    await to({ worklist: "PRB-0000" }); // a Problem deep link
    expect(router.state.location.search).toEqual({ worklist: "PRB-0000" });
    await to({ worklist: "PRB-0000", status: "open" }); // then filter
    expect(router.state.location.search).toEqual({
      worklist: "PRB-0000",
      status: "open",
    });
    await to({ status: "open", view: "pivot" });
    await to({ status: "open", view: "pivot", share: "column" });
    expect(router.state.location.search).toEqual({
      status: "open",
      view: "pivot",
      share: "column",
    });
    await back();
    expect(router.state.location.search).toEqual({
      status: "open",
      view: "pivot",
    });
    await router.invalidate(); // a mutation's invalidation still reloads

    expect(loads).toEqual([
      {},
      { status: "open" },
      { status: "open", view: "pivot" },
      { status: "open", view: "pivot" },
    ]);
  });
});
