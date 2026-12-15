/**
 * On-demand Chrome native updater client (`com.cubby.capture.updater`).
 *
 * Compiled out (`UPDATER_ENABLED = false`) in ordinary `pnpm build` and
 * Playwright test profiles so tests never touch the host binary.
 */
import { UPDATER_ENABLED } from "./capture-origins.ts";
import { readSession } from "./state.ts";

const UPDATER_HOST = "com.cubby.capture.updater";
const RUNNER_LOCK = "cubby-runner";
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

async function hasOpenExtensionUi(allowPopup: boolean): Promise<boolean> {
  const getContexts = (
    chrome.runtime as unknown as {
      getContexts?: (filter: { contextTypes: string[] }) => Promise<unknown[]>;
    }
  ).getContexts;
  if (typeof getContexts !== "function") return false;
  const types = allowPopup ? ["SIDE_PANEL"] : ["POPUP", "SIDE_PANEL"];
  const contexts = await getContexts({ contextTypes: types }).catch(() => []);
  return contexts.length > 0;
}

async function hasActiveRun(): Promise<boolean> {
  const session = await readSession();
  if (session.runner) return true;
  const run = session.activeRun;
  if (!run || run.terminal) return false;
  return Date.now() - run.startedAt < ACTIVE_RUN_STALE_MS;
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
  options: { allowOpenPopup?: boolean; resetToRelease?: boolean } = {},
): Promise<{ ok: boolean; deferred?: boolean; message?: string }> {
  if (!UPDATER_ENABLED) return { ok: false, message: "Updater disabled." };
  const allowOpenPopup = Boolean(options.allowOpenPopup);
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
      if (await hasOpenExtensionUi(allowOpenPopup)) {
        return {
          ok: false,
          deferred: true,
          message: "Deferred while popup or Side Panel is open.",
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
    await tryActivateStagedUpdate(isBusy, { allowOpenPopup: false });
  }
  return checked;
}
