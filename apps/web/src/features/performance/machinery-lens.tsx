import { Suspense, useEffect } from "react";

import { useMachineryLens } from "~/lib/hooks/use-machinery-lens";
import { browserOnlyLazy } from "~/ui/primitives/browser-only-lazy";

/** ⌘⇧. on a Mac, Ctrl+Shift+. elsewhere; Shift turns "." into ">" on US keys. */
function isLensHotkey(event: KeyboardEvent) {
  return (
    (event.metaKey || event.ctrlKey) &&
    event.shiftKey &&
    !event.altKey &&
    (event.code === "Period" || event.key === "." || event.key === ">")
  );
}

/**
 * Binds the hotkey and mirrors the lens onto `<html data-machinery-lens>`,
 * so styles anywhere can reveal what the lens shows.
 */
function useMachineryLensShell() {
  const lens = useMachineryLens();
  const { toggle, on } = lens;
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isLensHotkey(event)) return;
      event.preventDefault();
      toggle();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [toggle]);
  useEffect(() => {
    const root = document.documentElement;
    if (on) root.dataset.machineryLens = "true";
    else delete root.dataset.machineryLens;
  }, [on]);
  return lens;
}

// The bar, its perf collectors and the Perf panel load only once the lens is on.
const MachineryLensBar = browserOnlyLazy<{ onClose: () => void }>(
  import.meta.env.SSR
    ? null
    : () => import("./index").then((m) => ({ default: m.MachineryLensBar })),
);

/**
 * The global Machinery lens: ⌘⇧. (Ctrl+Shift+. elsewhere) or the ⌘K palette
 * toggles it, the choice persists in this browser, and while it is on a
 * hairline dev bar shows the route, live perf figures and the Perf panel.
 */
export function MachineryLens() {
  const { on, setOn } = useMachineryLensShell();
  if (!on) return null;
  return (
    <Suspense fallback={null}>
      <MachineryLensBar onClose={() => setOn(false)} />
    </Suspense>
  );
}
