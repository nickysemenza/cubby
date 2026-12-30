import { QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it } from "vite-plus/test";

import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { TasksStatsStrip } from "./tasks-stats-strip";

it("replaces failed task counts with a retry and renders counts after recovery", async () => {
  const harness = createBrowserTestHarness();
  let releaseFirstRead!: () => void;
  const firstRead = new Promise<void>((resolve) => {
    releaseFirstRead = resolve;
  });
  let attempts = 0;
  const restore = overrideOperationDispatch(async (operation) => {
    expect(operation).toBe("task.summary");
    if (++attempts === 1) {
      await firstRead;
      return {
        ok: false,
        error: { code: "INTERNAL_ERROR", message: "Synthetic counts failure" },
      };
    }
    return {
      ok: true,
      data: {
        totalOpen: 12,
        next: 4,
        later: 2,
        inbox: 3,
        overdue: 1,
        dueThisWeek: 4,
        blocked: 1,
      },
    };
  });
  const root = createRootRoute();
  const signedIn = createRoute({
    getParentRoute: () => root,
    id: "_authenticated",
  });
  const generated = createRoute({
    getParentRoute: () => signedIn,
    id: "(generated)",
  });
  const tasks = createRoute({
    getParentRoute: () => generated,
    path: "tasks/",
    component: TasksStatsStrip,
  });
  const router = createRouter({
    routeTree: root.addChildren([
      signedIn.addChildren([generated.addChildren([tasks])]),
    ]),
    history: createMemoryHistory({ initialEntries: ["/tasks/"] }),
    scrollRestoration: () => false,
  });
  await router.load();
  const view = render(
    <QueryClientProvider client={harness.queryClient}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
  try {
    expect(
      await screen.findByRole("region", { name: "Task counts" }),
    ).toHaveAttribute("aria-busy", "true");
    releaseFirstRead();
    expect(await screen.findByText("Couldn't load task counts.")).toBeVisible();
    expect(screen.queryByRole("region", { name: "Task counts" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByRole("button", { name: /Total open/ });
    expect(
      screen.getByTitle("Total open").nextElementSibling,
    ).toHaveTextContent("12");
    expect(attempts).toBe(2);
  } finally {
    view.unmount();
    router.history.destroy();
    restore();
    harness.dispose();
  }
});
