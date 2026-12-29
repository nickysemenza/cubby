import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterContextProvider,
} from "@tanstack/react-router";
import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vite-plus/test";

import { useNavigationGuard } from "./use-navigation-guard";

function renderGuard() {
  const history = createMemoryHistory({ initialEntries: ["/"] });
  const settled = vi.fn<(path: string, blocked: boolean) => void>();
  const block = history.block.bind(history);
  history.block = (blocker) =>
    block({
      ...blocker,
      async blockerFn(args) {
        const blocked = await blocker.blockerFn(args);
        settled(args.nextLocation.pathname, blocked);
        return blocked;
      },
    });
  const root = createRootRoute();
  const index = createRoute({ getParentRoute: () => root, path: "/" });
  const router = createRouter({
    history,
    routeTree: root.addChildren([index]),
  });
  const guard = renderHook(() => useNavigationGuard(true), {
    wrapper: ({ children }) => (
      <RouterContextProvider router={router}>{children}</RouterContextProvider>
    ),
  });
  return { ...guard, history, settled };
}

it("blocks the superseded navigation and releases only the confirmed destination", async () => {
  vi.useFakeTimers();
  const { result, history, settled } = renderGuard();

  history.push("/first");
  history.replace("/second");
  await act(() => vi.runAllTimersAsync());

  expect(result.current.held).toBe(true);
  expect(settled).toHaveBeenCalledExactlyOnceWith("/first", true);
  expect(history.location.pathname).toBe("/");

  await act(async () => result.current.leave());
  expect(settled).toHaveBeenLastCalledWith("/second", false);
  expect(history.location.pathname).toBe("/second");
  expect(result.current.held).toBe(false);
});

it("cancels the pending navigation on unmount before the dialog opens", async () => {
  vi.useFakeTimers();
  const { unmount, history, settled } = renderGuard();

  history.push("/destination");
  unmount();
  await act(() => vi.runAllTimersAsync());

  expect(settled).toHaveBeenCalledExactlyOnceWith("/destination", true);
  expect(history.location.pathname).toBe("/");
});
