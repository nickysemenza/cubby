/**
 * On-demand Chrome native updater client (`com.cubby.capture.updater`).
 *
 * Compiled out (`UPDATER_ENABLED = false`) in ordinary `pnpm build` and
 * Playwright test profiles so tests never touch the host binary.
 */
import { UPDATER_ENABLED } from "./capture-origins.ts";
import { readSession, RUNNER_LOCK, runningExtensionVersion } from "./state.ts";

const UPDATER_HOST = "com.cubby.capture.updater";
const ACTIVE_RUN_STALE_MS = 30 * 60_000;

export type UpdaterStatus = {
  ok: boolean;
  status?: string;
  message?: string;
  installedVersion?: string;
  source?: "release" | "dev";
  releaseFloor?: string;
  stagedVersion?: string;
  latestKnownRelease?: string;
  extensionPath?: string;
  runningVersion: string;
};

type NativeCmd = "status" | "check" | "activate" | "reset_to_release";

let updateActivating = false;
const activatingListeners = new Set<(activating: boolean) => void>();

/** True during the brief atomic-swap + reload window so new captures defer cleanly. */
export function isUpdateActivating(): boolean {
  return updateActivating;
}

/** Notifies worker subsystems whenever update activation starts or ends. */
export function onUpdateActivatingChange(
  listener: (activating: boolean) => void,
): void {
  activatingListeners.add(listener);
}

function setUpdateActivating(next: boolean): void {
  if (updateActivating === next) return;
  updateActivating = next;
  for (const listener of activatingListeners) {
    try {
      listener(next);
    } catch {
      // A listener failure must not prevent activation cleanup.
    }
  }
}

function callHost(cmd: NativeCmd): Promise<UpdaterStatus | null> {
  const sendNative = chrome.runtime.sendNativeMessage;
  if (!UPDATER_ENABLED || typeof sendNative !== "function") {
    return Promise.resolve(null);
  }
  const runningVersion = runningExtensionVersion();
  return new Promise((resolve) => {
    try {
      sendNative(UPDATER_HOST, { cmd }, (raw) => {
        if (chrome.runtime.lastError || !raw || typeof raw !== "object") {
          resolve(null);
          return;
        }
        resolve({
          ...(raw as Omit<UpdaterStatus, "runningVersion">),
          runningVersion,
        });
      });
    } catch {
      resolve(null);
    }
  });
}

export function hasBlockingUpdateView(
  views: readonly chrome.runtime.ExtensionContext[],
  sender?: chrome.runtime.MessageSender,
): boolean {
  if (!views.length) return false;
  if (views.length > 1) return true;
  const view = views[0]!;
  if (sender?.documentId) return view.documentId !== sender.documentId;

  // A toolbar click can arrive without a document ID. Only the sole
  // popup with the exact sender URL can stand in for that missing ID.
  // The standalone settings tab shares the URL and must never qualify.
  return (
    !sender?.url ||
    !!sender.tab ||
    view.contextType !== "POPUP" ||
    view.documentUrl !== sender.url
  );
}

async function hasOpenExtensionUi(
  sender?: chrome.runtime.MessageSender,
): Promise<boolean> {
  if (!chrome.runtime.getContexts) return false;
  const contexts = await chrome.runtime
    .getContexts({
      contextTypes: ["POPUP", "SIDE_PANEL"],
    })
    .catch(() => null);
  return contexts === null || hasBlockingUpdateView(contexts, sender);
}

async function hasActiveRun(): Promise<boolean> {
  const session = await readSession();
  if (session.runner) return true;
  const now = Date.now();
  return session.activeRuns.some(
    (run) =>
      !run.terminal &&
      !run.claimed &&
      now - run.startedAt < ACTIVE_RUN_STALE_MS,
  );
}

export function getUpdaterStatus(): Promise<UpdaterStatus | null> {
  return callHost("status");
}

/**
 * Safely activates a staged update (or `reset_to_release`) under `RUNNER_LOCK`
 * only when no Pi investigation, runner tab, capture, or blocking UI is active.
 */
export async function tryActivateStagedUpdate(
  isBusy: () => boolean,
  options: {
    sender?: chrome.runtime.MessageSender;
    resetToRelease?: boolean;
    automatic?: boolean;
    deferReloadMs?: number;
  } = {},
): Promise<{ ok: boolean; deferred?: boolean; message?: string }> {
  if (!UPDATER_ENABLED) return { ok: false, message: "Updater disabled." };
  if (updateActivating) {
    return {
      ok: false,
      deferred: true,
      message: "Reloading update.",
    };
  }
  const resetToRelease = Boolean(options.resetToRelease);

  return navigator.locks.request(
    RUNNER_LOCK,
    { ifAvailable: true },
    async (lock) => {
      if (!lock) {
        return {
          ok: false,
          deferred: true,
          message: "Waiting for background task to finish.",
        };
      }
      if (isBusy() || (await hasActiveRun())) {
        return {
          ok: false,
          deferred: true,
          message: "Waiting for active work to finish.",
        };
      }
      if (await hasOpenExtensionUi(options.sender)) {
        return {
          ok: false,
          deferred: true,
          message: "Close the other Cubby panel or popup to reload.",
        };
      }

      setUpdateActivating(true);
      let reloadScheduled = false;
      try {
        if (isBusy() || (await hasActiveRun())) {
          return { ok: false, deferred: true, message: "Busy." };
        }
        const result = await callHost(
          resetToRelease ? "reset_to_release" : "activate",
        );
        const diskUpdateReady =
          !resetToRelease &&
          result?.ok &&
          result.status === "nothing_staged" &&
          Boolean(
            result.installedVersion &&
            result.installedVersion !== result.runningVersion,
          );
        if (
          !result?.ok ||
          (result.status !== "activated" && !diskUpdateReady)
        ) {
          return {
            ok: false,
            message: result?.message ?? "Could not activate update.",
          };
        }
        if (options.automatic && diskUpdateReady && result.installedVersion) {
          // Record the attempted disk reload in persistent storage so a copy
          // loaded from another directory (e.g. local dist/) never loops.
          await markAutoReloaded(
            result.runningVersion,
            result.installedVersion,
          );
        }
        if (options.deferReloadMs !== undefined) {
          reloadScheduled = true;
          setTimeout(() => {
            try {
              chrome.runtime.reload();
            } catch {
              setUpdateActivating(false);
            }
          }, options.deferReloadMs);
        } else {
          chrome.runtime.reload();
        }
        return { ok: true };
      } finally {
        if (!reloadScheduled) setUpdateActivating(false);
      }
    },
  );
}

// Persist only a deferred automatic attempt across service-worker eviction.
// A popup's manual check never opts a different build into this retry.
const retryKey = "deferredCaptureUpdate";
const autoReloadedKey = "autoReloadedCaptureVersion";

async function readAutoReloaded(): Promise<{
  from: string;
  to: string;
} | null> {
  const entry = (await chrome.storage.local.get(autoReloadedKey))[
    autoReloadedKey
  ];
  return entry &&
    typeof entry === "object" &&
    "from" in entry &&
    "to" in entry &&
    typeof entry.from === "string" &&
    typeof entry.to === "string"
    ? { from: entry.from, to: entry.to }
    : null;
}

async function markAutoReloaded(from: string, to: string): Promise<void> {
  await chrome.storage.local.set({ [autoReloadedKey]: { from, to } });
}

async function syncAutoReloaded(
  runningVersion: string,
): Promise<{ from: string; to: string } | null> {
  const entry = await readAutoReloaded();
  if (!entry) return null;
  if (entry.to === runningVersion || entry.from !== runningVersion) {
    await chrome.storage.local.remove(autoReloadedKey);
    return null;
  }
  return entry;
}

export async function deferredUpdate(): Promise<{
  version: string;
  reason: string;
} | null> {
  if (!UPDATER_ENABLED) return null;
  const entry = (await chrome.storage.session.get(retryKey))[retryKey];
  return entry &&
    typeof entry === "object" &&
    "version" in entry &&
    "reason" in entry &&
    typeof entry.version === "string" &&
    typeof entry.reason === "string"
    ? { version: entry.version, reason: entry.reason }
    : null;
}

async function activateAutomatic(version: string, isBusy: () => boolean) {
  const result = await tryActivateStagedUpdate(isBusy, { automatic: true });
  if (result.deferred) {
    await chrome.storage.session.set({
      [retryKey]: { version, reason: result.message ?? "Busy." },
    });
  } else {
    await chrome.storage.session.remove(retryKey);
  }
}

export async function retryDeferredUpdate(isBusy: () => boolean) {
  const pending = await deferredUpdate();
  if (!pending || isUpdateActivating() || isBusy()) return;
  const current = await getUpdaterStatus();
  if (!current?.ok) return;
  const attempted = await syncAutoReloaded(current.runningVersion);
  const matchesStaged = current.stagedVersion === pending.version;
  const matchesInstalledOnly =
    !current.stagedVersion && current.installedVersion === pending.version;
  if (
    current.runningVersion === pending.version ||
    (!matchesStaged && !matchesInstalledOnly) ||
    (matchesInstalledOnly &&
      attempted?.from === current.runningVersion &&
      attempted.to === pending.version)
  ) {
    await chrome.storage.session.remove(retryKey);
    return;
  }
  await activateAutomatic(pending.version, isBusy);
}

/** Checks for a newer release, stages it, and activates immediately if idle. */
export async function checkAndMaybeActivateUpdate(
  isBusy: () => boolean,
  options: { autoActivate?: boolean } = {},
): Promise<UpdaterStatus | null> {
  if (!UPDATER_ENABLED) return null;
  const checked = await callHost("check");
  if (!checked?.ok) return checked;
  const attempted = await syncAutoReloaded(checked.runningVersion);
  const stagedTarget =
    checked.stagedVersion && checked.stagedVersion !== checked.runningVersion
      ? checked.stagedVersion
      : null;
  const installedTarget =
    !checked.stagedVersion &&
    checked.installedVersion &&
    checked.installedVersion !== checked.runningVersion &&
    !(
      attempted?.from === checked.runningVersion &&
      attempted.to === checked.installedVersion
    )
      ? checked.installedVersion
      : null;
  const targetVersion = stagedTarget ?? installedTarget;
  if (options.autoActivate !== false && targetVersion) {
    await activateAutomatic(targetVersion, isBusy);
  }
  return checked;
}
