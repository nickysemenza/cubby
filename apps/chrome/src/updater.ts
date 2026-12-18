/**
 * On-demand Chrome native updater client (`com.cubby.capture.updater`).
 *
 * Compiled out (`UPDATER_ENABLED = false`) in ordinary `pnpm build` and
 * Playwright test profiles so tests never touch the host binary.
 */
import { UPDATER_ENABLED } from "./capture-origins.ts";
import { readSession, RUNNER_LOCK } from "./state.ts";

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
/** True during the brief atomic-swap + reload window so new captures defer cleanly. */
export function isUpdateActivating(): boolean {
  return updateActivating;
}

function callHost(cmd: NativeCmd): Promise<UpdaterStatus | null> {
  const sendNative = chrome.runtime.sendNativeMessage;
  if (!UPDATER_ENABLED || typeof sendNative !== "function") {
    return Promise.resolve(null);
  }
  const runningVersion = chrome.runtime.getManifest().version;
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

async function hasOpenExtensionUi(
  excludeDocumentId?: string | null,
): Promise<boolean> {
  const getContexts = (
    chrome.runtime as unknown as {
      getContexts?: (filter: {
        contextTypes: string[];
      }) => Promise<Array<{ documentId?: string }>>;
    }
  ).getContexts;
  if (typeof getContexts !== "function") return false;
  const contexts = await getContexts({
    contextTypes: ["POPUP", "SIDE_PANEL"],
  }).catch(() => []);
  if (!excludeDocumentId) return contexts.length > 0;
  return contexts.some((ctx) => ctx.documentId !== excludeDocumentId);
}

async function hasActiveRun(): Promise<boolean> {
  const session = await readSession();
  if (session.runner) return true;
  const now = Date.now();
  return session.activeRuns.some(
    (run) => !run.terminal && now - run.startedAt < ACTIVE_RUN_STALE_MS,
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
    initiatorDocumentId?: string | null;
    resetToRelease?: boolean;
  } = {},
): Promise<{ ok: boolean; deferred?: boolean; message?: string }> {
  if (!UPDATER_ENABLED) return { ok: false, message: "Updater disabled." };
  const initiatorDocumentId = options.initiatorDocumentId ?? null;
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
      if (await hasOpenExtensionUi(initiatorDocumentId)) {
        return {
          ok: false,
          deferred: true,
          message: "Close the other Cubby panel or popup to reload.",
        };
      }

      updateActivating = true;
      try {
        if (isBusy() || (await hasActiveRun())) {
          return { ok: false, deferred: true, message: "Busy." };
        }
        const result = await callHost(
          resetToRelease ? "reset_to_release" : "activate",
        );
        if (!result?.ok || result.status !== "activated") {
          return {
            ok: false,
            message: result?.message ?? "Could not activate update.",
          };
        }
        chrome.runtime.reload();
        return { ok: true };
      } finally {
        updateActivating = false;
      }
    },
  );
}

// Persist only a deferred automatic attempt across service-worker eviction.
// A popup's manual check never opts a different build into this retry.
const retryKey = "deferredCaptureUpdate";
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
  const result = await tryActivateStagedUpdate(isBusy);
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
  if (
    current.stagedVersion !== pending.version ||
    current.runningVersion === pending.version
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
  if (
    options.autoActivate !== false &&
    checked.stagedVersion &&
    checked.stagedVersion !== checked.runningVersion
  ) {
    await activateAutomatic(checked.stagedVersion, isBusy);
  }
  return checked;
}
