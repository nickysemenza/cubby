/**
 * On-demand Chrome native updater client (`com.cubby.capture.updater`).
 *
 * Compiled out (`UPDATER_ENABLED = false`) in ordinary `pnpm build` and
 * Playwright test profiles so tests never touch the host binary.
 *
 * Coordinates activation strictly from the extension side:
 * - Downloads/verification happen in the native host via `sendNativeMessage`.
 * - Atomic `RENAME_SWAP` + `chrome.runtime.reload()` only happen when idle
 *   (no active Pi run, no runner tab, no in-flight clip/capture, and no open
 *   Side Panel or popup unless triggered explicitly by the member).
 * - Preserves bounded passive-capture dedupe across intentional reloads since
 *   `chrome.runtime.reload()` clears `chrome.storage.session`.
 */
import { BUILD_ID, UPDATER_ENABLED } from "./capture-origins.ts";
import { readSession, writeSession } from "./state.ts";

const UPDATER_HOST = "com.cubby.capture.updater";
const RUNNER_LOCK = "cubby-runner";
const PASSIVE_DEDUPE_MS = 6 * 60 * 60_000;
const RELOAD_GUARD_MS = 5 * 60_000;

export type UpdaterStatus = {
  ok: boolean;
  updaterVersion?: number;
  status?: string;
  message?: string;
  installedVersion?: string;
  installedBuildId?: string;
  source?: "release" | "dev";
  releaseFloor?: string;
  holdLocal?: boolean;
  stagedVersion?: string;
  stagedSource?: "release" | "dev";
  stagedBuildId?: string;
  stagedSha256?: string;
  latestKnownRelease?: string;
  hasPrevious?: boolean;
  extensionPath?: string;
  runningVersion: string;
  runningBuildId: string;
};

type NativeUpdaterRequest = {
  cmd:
    | "status"
    | "check"
    | "stage_release_force"
    | "activate"
    | "activate_force"
    | "set_hold"
    | "reset_to_release"
    | "restore_previous";
  hold?: boolean;
  expectedBuildId?: string;
  expectedSha256?: string;
};

let updateActivating = false;
/** True during the brief atomic-swap + reload window so new captures defer cleanly. */
export function isUpdateActivating(): boolean {
  return updateActivating;
}

type RawNativeReply = Omit<UpdaterStatus, "runningVersion" | "runningBuildId">;

function callHost(req: NativeUpdaterRequest): Promise<UpdaterStatus | null> {
  const sendNative = chrome.runtime.sendNativeMessage;
  if (!UPDATER_ENABLED || typeof sendNative !== "function") {
    return Promise.resolve(null);
  }
  const runningVersion = chrome.runtime.getManifest().version;
  return new Promise((resolve) => {
    try {
      sendNative(UPDATER_HOST, req, (raw) => {
        if (chrome.runtime.lastError || !raw || typeof raw !== "object") {
          resolve(null);
          return;
        }
        const reply = raw as RawNativeReply;
        resolve({
          ...reply,
          runningVersion,
          runningBuildId: BUILD_ID,
        });
      });
    } catch {
      resolve(null);
    }
  });
}

async function cacheStatus(status: UpdaterStatus | null) {
  if (!status) return;
  await chrome.storage.local
    .set({ updaterStatus: status })
    .catch(() => undefined);
}

/** Restores passive dedupe hashes saved right before an intentional reload. */
export async function restoreDedupeAfterReload(): Promise<void> {
  if (!UPDATER_ENABLED) return;
  const stored = await chrome.storage.local
    .get(["reloadPassiveSent", "lastReloadAttempt"])
    .catch(() => ({}) as Record<string, unknown>);
  const saved = stored["reloadPassiveSent"] as
    | Record<string, number>
    | undefined;
  if (saved && typeof saved === "object") {
    const now = Date.now();
    const existing = (await readSession()).passiveSent ?? {};
    const merged: Record<string, number> = { ...existing };
    for (const [key, at] of Object.entries(saved)) {
      if (typeof at === "number" && now - at < PASSIVE_DEDUPE_MS) {
        merged[key] = Math.max(merged[key] ?? 0, at);
      }
    }
    await writeSession("passiveSent", merged).catch(() => undefined);
    await chrome.storage.local.remove("reloadPassiveSent").catch(() => {});
  }
  const attempt = stored["lastReloadAttempt"] as
    | { buildId?: string }
    | undefined;
  if (attempt?.buildId && attempt.buildId === BUILD_ID) {
    // Reload succeeded into the expected build; clear the anti-loop guard.
    await chrome.storage.local.remove("lastReloadAttempt").catch(() => {});
  }
}

async function persistDedupeBeforeReload(): Promise<void> {
  const now = Date.now();
  const sent = (await readSession()).passiveSent ?? {};
  const kept = Object.entries(sent)
    .filter(([, at]) => now - at < PASSIVE_DEDUPE_MS)
    .sort(([, left], [, right]) => right - left)
    .slice(0, 200);
  if (kept.length > 0) {
    await chrome.storage.local
      .set({ reloadPassiveSent: Object.fromEntries(kept) })
      .catch(() => undefined);
  }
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

export async function getUpdaterStatus(): Promise<UpdaterStatus | null> {
  const status = await callHost({ cmd: "status" });
  await cacheStatus(status);
  return status;
}

export async function setUpdaterHold(
  hold: boolean,
): Promise<UpdaterStatus | null> {
  const status = await callHost({ cmd: "set_hold", hold });
  await cacheStatus(status);
  return status;
}

const ACTIVE_RUN_STALE_MS = 4 * 60 * 60_000;

/**
 * Checks whether an un-dismissed `session.activeRun` is actually still running
 * by querying Cubby when UI surfaces are closed, marking finished runs terminal
 * so completed investigations never permanently block updates.
 */
async function hasRunningInvestigation(
  isRunStillRunning?: (runShortcode: string) => Promise<boolean>,
): Promise<boolean> {
  const session = await readSession();
  const activeRun = session.activeRun;
  if (!activeRun || activeRun.terminal) return false;
  if (isRunStillRunning) {
    const running = await isRunStillRunning(activeRun.runShortcode).catch(
      () => true,
    );
    if (!running) {
      const fresh = await readSession();
      if (fresh.activeRun?.runShortcode === activeRun.runShortcode) {
        await writeSession("activeRun", { ...fresh.activeRun, terminal: true });
      }
      return false;
    }
    return true;
  }
  if (Date.now() - activeRun.startedAt > ACTIVE_RUN_STALE_MS) {
    await writeSession("activeRun", { ...activeRun, terminal: true });
    return false;
  }
  return true;
}

/**
 * Safely activates a staged update (or `reset_to_release`) under `RUNNER_LOCK`
 * only when no Pi investigation, runner tab, capture, or blocking UI is active.
 */
export async function tryActivateStagedUpdate(
  isBusy: () => boolean,
  options: {
    allowOpenPopup?: boolean;
    resetToRelease?: boolean;
    isRunStillRunning?: (runShortcode: string) => Promise<boolean>;
  } = {},
): Promise<{ ok: boolean; deferred?: boolean; message?: string }> {
  if (!UPDATER_ENABLED) return { ok: false, message: "Updater disabled." };
  const allowOpenPopup = Boolean(options.allowOpenPopup);
  const resetToRelease = Boolean(options.resetToRelease);

  // Perform any network fetch/staging BEFORE holding RUNNER_LOCK or blocking captures.
  let forcedTarget: { buildId: string; sha256: string } | null = null;
  if (resetToRelease) {
    const staged = await callHost({ cmd: "stage_release_force" });
    await cacheStatus(staged);
    if (!staged?.ok || !staged.stagedBuildId || !staged.stagedSha256) {
      return {
        ok: false,
        message: staged?.message ?? "Could not fetch latest release.",
      };
    }
    forcedTarget = {
      buildId: staged.stagedBuildId,
      sha256: staged.stagedSha256,
    };
  }

  // Reconcile any un-dismissed investigation status before taking RUNNER_LOCK.
  if (await hasRunningInvestigation(options.isRunStillRunning)) {
    return {
      ok: false,
      deferred: true,
      message: "Deferred while an investigation is running.",
    };
  }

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
      if (isBusy()) {
        return {
          ok: false,
          deferred: true,
          message: "Waiting for active capture to finish.",
        };
      }
      const session = await readSession();
      if (
        session.runner ||
        (session.activeRun && !session.activeRun.terminal)
      ) {
        return {
          ok: false,
          deferred: true,
          message: "Deferred while an investigation is running.",
        };
      }
      if (await hasOpenExtensionUi(allowOpenPopup)) {
        return {
          ok: false,
          deferred: true,
          message: "Deferred while popup or Side Panel is open.",
        };
      }

      const preStatus = await callHost({ cmd: "status" });
      if (!preStatus?.ok) {
        return { ok: false, message: "Updater host is unavailable." };
      }

      const stagedBuildId = forcedTarget?.buildId ?? preStatus.stagedBuildId;
      const stagedSha256 = forcedTarget?.sha256 ?? preStatus.stagedSha256;
      if (!stagedBuildId) {
        return { ok: false, message: "No update is staged." };
      }
      if (
        forcedTarget &&
        (preStatus.stagedSource !== "release" ||
          preStatus.stagedBuildId !== forcedTarget.buildId ||
          preStatus.stagedSha256 !== forcedTarget.sha256)
      ) {
        return {
          ok: false,
          message: "Staged release changed before activation; please retry.",
        };
      }

      if (!resetToRelease) {
        const stored = await chrome.storage.local
          .get("lastReloadAttempt")
          .catch(() => ({}) as Record<string, unknown>);
        const attempt = stored["lastReloadAttempt"] as
          | { buildId?: string; at?: number }
          | undefined;
        if (
          attempt?.buildId === stagedBuildId &&
          typeof attempt.at === "number" &&
          Date.now() - attempt.at < RELOAD_GUARD_MS
        ) {
          return {
            ok: false,
            message: "Reload was already attempted for this build.",
          };
        }
      }

      // Close the capture gate synchronously before final busy check, dedupe
      // persistence, and atomic disk swap so no new capture can race reload.
      updateActivating = true;
      try {
        if (isBusy()) {
          return { ok: false, deferred: true, message: "Busy." };
        }
        const freshSession = await readSession();
        if (
          freshSession.runner ||
          (freshSession.activeRun && !freshSession.activeRun.terminal)
        ) {
          return {
            ok: false,
            deferred: true,
            message: "Investigation active.",
          };
        }

        await persistDedupeBeforeReload();
        await chrome.storage.local
          .set({
            lastReloadAttempt: {
              buildId: stagedBuildId,
              at: Date.now(),
            },
          })
          .catch(() => undefined);

        const result = await callHost({
          cmd: resetToRelease ? "activate_force" : "activate",
          expectedBuildId: stagedBuildId,
          ...(stagedSha256 ? { expectedSha256: stagedSha256 } : {}),
        });
        if (!result?.ok || result.status !== "activated") {
          await cacheStatus(result);
          return {
            ok: false,
            message: result?.message ?? "Could not activate staged update.",
          };
        }
        await cacheStatus(result);
        // Reload immediately after the atomic swap so worker and UI stay in lockstep.
        chrome.runtime.reload();
        return { ok: true };
      } finally {
        updateActivating = false;
      }
    },
  );
}

/** Checks for a newer signed release, stages it, and activates immediately if idle. */
export async function checkAndMaybeActivateUpdate(
  isBusy: () => boolean,
  options: {
    autoActivate?: boolean;
    isRunStillRunning?: (runShortcode: string) => Promise<boolean>;
  } = {},
): Promise<UpdaterStatus | null> {
  if (!UPDATER_ENABLED) return null;
  const checked = await callHost({ cmd: "check" });
  await cacheStatus(checked);
  if (!checked?.ok) return checked;
  if (
    options.autoActivate !== false &&
    checked.stagedBuildId &&
    checked.stagedBuildId !== BUILD_ID
  ) {
    await tryActivateStagedUpdate(isBusy, {
      allowOpenPopup: false,
      ...(options.isRunStillRunning
        ? { isRunStillRunning: options.isRunStillRunning }
        : {}),
    });
  }
  return checked;
}
