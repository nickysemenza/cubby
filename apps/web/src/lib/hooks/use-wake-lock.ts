import { useCallback, useEffect, useState } from "react";

const getWakeLock = (): Navigator["wakeLock"] | undefined => {
  const wakeLock = globalThis.navigator?.wakeLock;
  return typeof wakeLock?.request === "function" ? wakeLock : undefined;
};

const wakeLockSupported = (): boolean => getWakeLock() !== undefined;

/**
 * Keep the screen awake while `enabled` is true — for the recipe-detail
 * "kitchen mode", where the phone sits on the counter and iOS auto-locks after
 * ~30s mid-cook.
 *
 * iOS releases the lock whenever the tab backgrounds (visibilitychange), so we
 * re-acquire on `visibilitychange` when we come back to the foreground. The API
 * is feature-detected: on an unsupported browser the hook is an inert no-op and
 * `supported` is false, so callers can hide the toggle.
 *
 * Returns `{ enabled, supported, toggle, setEnabled }`. State starts `false` so
 * the default is off and there's no SSR/first-render surprise.
 */
export interface WakeLockState {
  enabled: boolean;
  active: boolean;
  supported: boolean;
  toggle: () => void;
  setEnabled: (on: boolean) => void;
}

export function useWakeLock(): WakeLockState {
  const [enabled, setEnabled] = useState(false);
  const [active, setActive] = useState(false);
  const [supported, setSupported] = useState(false);
  // Feature-detect after mount to keep SSR and hydration consistent.
  useEffect(() => {
    setSupported(wakeLockSupported());
  }, []);

  useEffect(() => {
    if (!enabled || !supported) return;
    const wakeLock = getWakeLock();
    if (!wakeLock) return;

    let sentinel: WakeLockSentinel | null = null;
    let requesting = false;
    let disposed = false;
    const release = async (lock: WakeLockSentinel) => {
      if (lock.released) return;
      try {
        await lock.release();
      } catch {
        // SILENT: the browser may already have dropped the lock while backgrounding.
      }
    };
    const acquire = async () => {
      if (disposed || requesting || (sentinel && !sentinel.released)) return;
      requesting = true;
      try {
        const lock = await wakeLock.request("screen");
        if (disposed) {
          await release(lock);
          return;
        }
        if (lock.released) return;
        sentinel = lock;
        lock.addEventListener(
          "release",
          () => {
            if (disposed || sentinel !== lock) return;
            sentinel = null;
            setActive(false);
          },
          { once: true },
        );
        setActive(true);
      } catch {
        // SILENT: requests can reject while hidden; retry on return to the foreground.
        if (!disposed) setActive(false);
      } finally {
        requesting = false;
      }
    };

    const onVisibility = () => {
      if (document.visibilityState === "visible") void acquire();
    };
    document.addEventListener("visibilitychange", onVisibility);
    void acquire();
    return () => {
      disposed = true;
      document.removeEventListener("visibilitychange", onVisibility);
      if (sentinel) void release(sentinel);
      setActive(false);
    };
  }, [enabled, supported]);

  const toggle = useCallback(() => setEnabled((on) => !on), []);

  return { enabled, active, supported, toggle, setEnabled };
}
