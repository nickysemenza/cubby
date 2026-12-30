// Stays dependency-free: router.tsx installs it in the app entry, and the
// unit test runs the installer in a bare Node process.

const STALE_ASSET_RELOAD_KEY = "cubby:stale-asset-reload";
/** Reload guard used only when the document cannot name its release. */
export const STALE_ASSET_RELOAD_COOLDOWN_MS = 60_000;
export const STALE_ASSET_RECOVERY_DELAY_MS = 250;

type ReloadStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
type TimerHandle = number;
type ReloadAttempt = { marker: string; timer?: TimerHandle };
type ReloadMarker = { at: number; release: string | null };

export type StaleAssetRecoveryDecision =
  | "scheduled"
  | "pending"
  | "leaving"
  | "offline"
  | "already_reloaded"
  | "storage_unavailable"
  | "schedule_failed"
  | "not_stale_asset"
  | "not_installed";

export interface StaleAssetRecoveryRuntime {
  /** The document's deployed release, or undefined when it is unknown. */
  release: string | undefined;
  isOnline: () => boolean;
  storage: ReloadStorage;
  reload: () => void;
  now: () => number;
  schedule: (callback: () => void, delay: number) => TimerHandle;
  cancel: (handle: TimerHandle) => void;
}

export interface StaleAssetRecovery {
  recover: (error: unknown) => StaleAssetRecoveryDecision;
  handleDocumentLeaving: () => void;
  handleDocumentRestored: () => void;
}

const STALE_MODULE_MESSAGES = [
  // Chromium, Firefox and Safari when a lazy chunk URL no longer exists.
  "failed to fetch dynamically imported module",
  "error loading dynamically imported module",
  "importing a module script failed",
  // A missing chunk served as the HTML fallback document.
  "failed to load module script",
  "is not a valid javascript mime type",
  // Vite's preload helper when a route's stylesheet is gone.
  "unable to preload css for",
  // A missing `.wasm` asset served as HTML (`<!DO` = 3c 21 44 4f) fails the
  // magic-number check in V8, SpiderMonkey and JavaScriptCore respectively.
  "expected magic word 00 61 73 6d",
  "failed to match magic number",
  "module doesn't start with '\\0asm'",
];

function namedError(error: unknown): { name: string; message: string } | null {
  if (typeof error !== "object" || error === null) return null;
  const message = "message" in error ? error.message : undefined;
  if (typeof message !== "string") return null;
  const name = "name" in error ? error.name : undefined;
  return { name: typeof name === "string" ? name : "", message };
}

/**
 * Errors a browser raises when the running document references a build asset
 * (JS chunk, stylesheet or WASM module) the current deployment no longer
 * serves. Other WASM `CompileError`s and module evaluation errors are real
 * bugs and stay reportable.
 */
export function isStaleAssetError(error: unknown): boolean {
  const details = namedError(error);
  if (!details) return false;
  if (details.name === "ChunkLoadError") return true;
  const message = details.message.toLowerCase();
  return STALE_MODULE_MESSAGES.some((pattern) => message.includes(pattern));
}

/** Whether a stale-asset failure is resolved by an imminent document load. */
export function isStaleAssetRecovering(
  decision: StaleAssetRecoveryDecision,
): boolean {
  return (
    decision === "scheduled" || decision === "pending" || decision === "leaving"
  );
}

/**
 * Whether the failure that produced this decision belongs in Sentry: not while
 * a reload is replacing the document, and not when the browser is offline.
 */
export function isReportableAssetFailure(
  decision: StaleAssetRecoveryDecision,
): boolean {
  return !isStaleAssetRecovering(decision) && decision !== "offline";
}

/** Local runtimes report `cubby@unknown`; that names no deployment. */
function knownRelease(release: string | undefined): string | null {
  if (!release || release.endsWith("@unknown")) return null;
  return release;
}

function parseMarker(value: string | null): ReloadMarker | null {
  if (!value) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== "object" || parsed === null) return null;
    const at = "at" in parsed ? parsed.at : undefined;
    const release = "release" in parsed ? parsed.release : undefined;
    if (typeof at !== "number" || !Number.isFinite(at)) return null;
    return { at, release: typeof release === "string" ? release : null };
  } catch {
    return null;
  }
}

/**
 * Reload a document once per deployment when it can no longer load its own
 * build assets. The session marker records the release that reloaded: if the
 * reload lands on that same release, the asset is genuinely missing and the
 * failure surfaces instead of looping. Without a known release, a cooldown
 * bounds reloads instead.
 */
export function createStaleAssetRecovery(
  runtime: StaleAssetRecoveryRuntime,
): StaleAssetRecovery {
  const release = knownRelease(runtime.release);
  let attemptSequence = 0;
  let documentLeaving = false;
  let pending: ReloadAttempt | undefined;

  const removeOwnedMarker = (marker: string) => {
    try {
      if (runtime.storage.getItem(STALE_ASSET_RELOAD_KEY) === marker) {
        runtime.storage.removeItem(STALE_ASSET_RELOAD_KEY);
      }
    } catch {
      // SILENT: the document is already leaving. A stale reload marker is
      // safer than risking a reload loop when session storage becomes
      // unavailable mid-navigation.
    }
  };

  const alreadyReloaded = (previous: ReloadMarker, currentTime: number) => {
    if (release !== null) return previous.release === release;
    return (
      previous.at > 0 &&
      currentTime - previous.at < STALE_ASSET_RELOAD_COOLDOWN_MS
    );
  };

  return {
    recover(error) {
      if (!isStaleAssetError(error)) return "not_stale_asset";
      if (documentLeaving) return "leaving";
      if (pending) return "pending";
      if (!runtime.isOnline()) return "offline";

      const currentTime = runtime.now();
      attemptSequence += 1;
      // The sequence keeps markers from two attempts in one millisecond
      // distinct, so a cancelled attempt never clears a newer one.
      const marker = JSON.stringify({
        at: currentTime,
        release,
        seq: attemptSequence,
      });
      try {
        const previous = parseMarker(
          runtime.storage.getItem(STALE_ASSET_RELOAD_KEY),
        );
        if (previous && alreadyReloaded(previous, currentTime)) {
          return "already_reloaded";
        }
        // Record the attempt before scheduling so unavailable storage cannot
        // turn repeated failures into an unbounded reload loop.
        runtime.storage.setItem(STALE_ASSET_RELOAD_KEY, marker);
      } catch {
        return "storage_unavailable";
      }

      const attempt: ReloadAttempt = { marker };
      try {
        attempt.timer = runtime.schedule(() => {
          if (pending !== attempt) return;
          pending = undefined;
          runtime.reload();
        }, STALE_ASSET_RECOVERY_DELAY_MS);
      } catch {
        removeOwnedMarker(marker);
        return "schedule_failed";
      }

      pending = attempt;
      return "scheduled";
    },

    handleDocumentLeaving() {
      documentLeaving = true;
      if (!pending) return;

      const attempt = pending;
      pending = undefined;
      if (attempt.timer !== undefined) runtime.cancel(attempt.timer);
      removeOwnedMarker(attempt.marker);
    },

    handleDocumentRestored() {
      documentLeaving = false;
    },
  };
}

let installed:
  | {
      recovery: StaleAssetRecovery;
      record: (decision: StaleAssetRecoveryDecision) => void;
    }
  | undefined;

/**
 * Ask the installed recovery to handle a failure seen by an error boundary or
 * reporter. Idempotent while a reload is pending.
 */
export function recoverFromStaleAsset(
  error: unknown,
): StaleAssetRecoveryDecision {
  if (!installed) return "not_installed";
  const decision = installed.recovery.recover(error);
  if (decision !== "not_stale_asset") installed.record(decision);
  return decision;
}

export function installStaleAssetRecovery({
  release,
  recordDecision,
}: {
  release: string | undefined;
  recordDecision: (decision: StaleAssetRecoveryDecision) => void;
}): void {
  if (installed) return;

  const recovery = createStaleAssetRecovery({
    release,
    isOnline: () => navigator.onLine,
    // Access itself can throw, before getItem/setItem. Keep it inside the
    // controller's storage guard so denied storage cannot break router setup.
    storage: {
      getItem: (key) => window.sessionStorage.getItem(key),
      setItem: (key, value) => window.sessionStorage.setItem(key, value),
      removeItem: (key) => window.sessionStorage.removeItem(key),
    },
    reload: () => window.location.reload(),
    now: Date.now,
    schedule: (callback, delay) => window.setTimeout(callback, delay),
    cancel: (handle) => window.clearTimeout(handle),
  });
  installed = { recovery, record: recordDecision };

  window.addEventListener("vite:preloadError", (event) => {
    // Preventing Vite's event makes a rejected import fulfill with undefined,
    // which breaks lazy module consumers before the delayed reload. The
    // rejection still reaches error boundaries, which defer to this decision.
    recoverFromStaleAsset("payload" in event ? event.payload : undefined);
  });
  // Lazy imports outside the router (feature modules, workers' hosts) can
  // reject without a boundary; recover from those too.
  window.addEventListener("unhandledrejection", (event) => {
    recoverFromStaleAsset(event.reason);
  });
  window.addEventListener("pagehide", recovery.handleDocumentLeaving);
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) recovery.handleDocumentRestored();
  });
}
