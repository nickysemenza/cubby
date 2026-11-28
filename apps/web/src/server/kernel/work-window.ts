/**
 * The kernel's view of the work-window schedule (ADR 0030) at the current
 * instant. Claims, next-wake offers and routine wakes read the clock only
 * here.
 */
import {
  resolveWorkWindows,
  type WorkWindow,
} from "@cubby/schemas/kernel/work-windows";

/**
 * Integration tests run against real database time at any hour, so their
 * setup installs a resolver here (an always-open window by default); window
 * tests install a fixed one.
 */
const WORK_WINDOW_RESOLVER = Symbol.for("cubby.kernel.work-window");
type Resolver = (now: Date) => WorkWindow | null;

/**
 * The window admitting routine claims now, if any. Routine work beyond it
 * waits for the cron that opens the next window, never for a queue wake.
 */
export function admittingWorkWindow(now = new Date()): WorkWindow | null {
  // SAFETY: test setup owns this symbol and installs only a window resolver.
  const resolver = (globalThis as { [WORK_WINDOW_RESOLVER]?: Resolver })[
    WORK_WINDOW_RESOLVER
  ];
  if (resolver) return resolver(now);
  const { current } = resolveWorkWindows(now);
  return current && now < current.admitUntil ? current : null;
}

/** When a routine deadline should wake the runner: inside the admitting window, else never. */
export function routineWakeAt(at: Date, now = new Date()): Date | null {
  const window = admittingWorkWindow(now);
  if (!window) return null;
  const wake = new Date(
    Math.max(at.getTime(), now.getTime(), window.start.getTime()),
  );
  return wake < window.admitUntil ? wake : null;
}
