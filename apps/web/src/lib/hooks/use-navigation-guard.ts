import { useBlocker } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState } from "react";

import { isHostedRecords } from "~/lib/native-workspace/records";

type Spot = { pathname: string; search: unknown };

const sameSpot = (a: Spot, b: Spot) =>
  a.pathname === b.pathname &&
  JSON.stringify(a.search) === JSON.stringify(b.search);

/**
 * Holds in-app navigation and tab close while `active`, so a page can ask
 * before discarding work. Render a confirm dialog open while `held`; `stay`
 * cancels the navigation and `leave` lets it through.
 *
 * Not TanStack's `withResolver`: its state update lands inside the router's
 * navigation transition, which is itself waiting on the blocker, so the dialog
 * never rendered and the navigation hung. The timeout opens the dialog outside
 * that transition.
 */
export function useNavigationGuard(active: boolean) {
  const activeRef = useRef(active);
  activeRef.current = active;
  const [held, setHeld] = useState(false);
  const pending = useRef<{
    resolve: (block: boolean) => void;
    timer: ReturnType<typeof setTimeout>;
  } | null>(null);

  const settle = useCallback((block: boolean) => {
    const request = pending.current;
    if (!request) return;
    pending.current = null;
    clearTimeout(request.timer);
    request.resolve(block);
  }, []);

  useEffect(() => () => settle(true), [settle]);

  const shouldBlockFn = useCallback(
    ({ current, next }: { current: Spot; next: Spot }) => {
      if (!activeRef.current || sameSpot(current, next)) return false;
      settle(true);
      return new Promise<boolean>((resolve) => {
        pending.current = { resolve, timer: setTimeout(() => setHeld(true)) };
      });
    },
    [settle],
  );
  const respond = (block: boolean) => {
    settle(block);
    setHeld(false);
  };
  const enableBeforeUnload = useCallback(
    // WKWebView refuses the prompt, and a hosted record keeps its draft.
    () => activeRef.current && !isHostedRecords(),
    [],
  );
  useBlocker({ shouldBlockFn, enableBeforeUnload });
  return {
    held,
    stay: () => respond(true),
    leave: () => respond(false),
  };
}
