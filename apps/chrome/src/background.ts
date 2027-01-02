/**
 * The service worker: wires Chrome events to the companion's features.
 *
 * - Tab activations, loads, and in-page (SPA) route changes:
 *   1. Offline 0ms `✓` badge from ETag-synced SHA-256 `knownIndex` (zero network).
 *   2. Local deterministic pre-filter on settled HTTPS pages (zero network on
 *      non-order pages); passive capture fires only on confirmed finished orders.
 *   3. Local-only `+` checkout badge on unrecognized checkout pages.
 * - Alarms: config sync with heartbeat, and Pi durable agent command polling.
 * - Messages from the popup (extension pages only) and Cubby web bridge.
 * - A native port and command doorbell can keep the Chrome worker alive.
 */
import type { BillingStop } from "@cubby/schemas/browser-companion";
import type {
  BridgeReply,
  ChromeBridgeStatus,
} from "@cubby/schemas/values/browser-bridge";
import {
  checkResearchHandoff,
  expireResearchHandoffs,
  forgetResearchHandoff,
} from "./research-handoff.ts";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import {
  bareUrl,
  cubby,
  isHttpsUrl,
  isPendingOrderClip,
  type ClipDestination,
  type ClipIntent,
  type InvestigateRequest,
  type InvestigateResponse,
  type QuickActionRequest,
  type QuickActionResponse,
  type RunInterventionResponse,
  type RunStatusResponse,
  type SearchResponse,
} from "./api.ts";
import {
  buildSeedObservationForTab,
  captureUrlInBackground,
  recoverInterruptedWork,
  releaseFinishedRun,
  relinquishTab,
  hasBusyEvidenceSlots,
  humanUrl,
  isEvidenceRunnerTab,
  lastCommandPollKey,
  openForMember,
  waitingSite,
  runAgentCommands,
  shouldPollCommandsOnTasksAlarm,
  wakeAgentCommandsBurst,
  waitForLoad,
  waitForTabDom,
} from "./background-tasks.ts";
import { BROWSER_TARGET, UPDATER_ENABLED } from "./capture-origins.ts";
import {
  clipBundle,
  clipDirectMedia,
  clipRunScope,
  clipTab,
  passiveClipMarkerKey,
  readBundle,
  readBundleDocument,
  usableConnection,
  type ClipResult,
  type ClipTargets,
} from "./clip.ts";
import {
  checkWaits,
  endWait,
  onWaitsChanged,
  passWaits,
  pressedNotice,
  readRun,
  showWait,
  type MemberWait,
} from "./member-wait.ts";
import {
  onReadingTabsChanged,
  PageRead,
  READ_STOPPED,
  stopReading,
} from "./page-overlay.ts";
import { syncPresence } from "./tab-presence.ts";
import {
  disconnectCommandDoorbell,
  isCommandDoorbellHealthy,
  syncCommandDoorbell,
} from "./command-doorbell.ts";
import {
  carrierEligibility,
  hasHostPermission,
  isConfigUsableForSettledPage,
  isDenied,
  isKnownUrlOffline,
  sendHeartbeat,
  syncConfig,
} from "./config-sync.ts";
import { hostOf, isDeniedUrl, safeOrderDetailUrl } from "./deny-list.ts";
import {
  inspectBundle,
  receiptFingerprint,
  reviewKind,
  showsOrder,
} from "./inspect.ts";
import { turnPage } from "./turn-page.ts";
import type {
  Detected,
  WorkerRequest,
  WorkerStep,
  WorkerStepMessage,
} from "./messages.ts";
import { isQuietHoursNow } from "./quiet-hours.ts";
import {
  activeGrantId,
  ensureDefaultConnection,
  isActiveGrant,
  newConnection,
  isAllowedCaptureOrigin,
  MEMBER_WAITS,
  markActiveRunTerminal,
  prepareStorage,
  readSession,
  readState,
  recordPassiveFingerprint,
  rotateBrowserInstallation,
  runningExtensionVersion,
  sameConnection,
  upsertActiveRun,
  writeConnection,
  type ActiveRun,
  type CachedConfig,
  type Connection,
  type ExtensionState,
} from "./state.ts";
import {
  checkAndMaybeActivateUpdate,
  deferredUpdate,
  retryDeferredUpdate,
  getUpdaterStatus,
  isUpdateActivating,
  onUpdateActivatingChange,
  tryActivateStagedUpdate,
} from "./updater.ts";

const CONFIG_ALARM = "cubby-config";
const TASKS_ALARM = "cubby-tasks";
/** How long a page or an in-page route change settles before it is read. */
const SETTLE_MS = 600;
/** Bounded MutationObserver settle window for slow-hydrating SPAs. */
const DOM_QUIET_MS = 400;
const DOM_MAX_WAIT_MS = 6_000;
/** A receipt passive capture sent is not sent again within this window. */
const PASSIVE_DEDUPE_MS = 6 * 60 * 60_000;
const MAX_PASSIVE_SENT = 200;

const MENU_SAVE_PAGE = "cubby-save-page";
const MENU_SAVE_IMAGE = "cubby-save-image";
const MENU_SAVE_PDF = "cubby-save-pdf";
const MENU_RETRY_RECEIPT = "cubby-retry-unconfirmed-receipt";
const RETRY_RECEIPT_TITLE = "Retry unconfirmed Cubby receipt";
const UNCONFIRMED_RECEIPT = `Check Runs and Purchases in Cubby. If the receipt was not saved, right-click and choose “${RETRY_RECEIPT_TITLE}”.`;
const MENUS: chrome.contextMenus.CreateProperties[] = [
  { id: MENU_SAVE_PAGE, title: "Save page to Cubby", contexts: ["page"] },
  {
    id: MENU_RETRY_RECEIPT,
    title: RETRY_RECEIPT_TITLE,
    contexts: ["page"],
  },
  { id: MENU_SAVE_IMAGE, title: "Save image to Cubby", contexts: ["image"] },
  {
    id: MENU_SAVE_PDF,
    title: "Save PDF to Cubby",
    contexts: ["link"],
    targetUrlPatterns: ["*://*/*.pdf", "*://*/*.pdf?*"],
  },
];
const NATIVE_HOST_NAME = "com.cubby.capture";

function setupContextMenus() {
  if (
    typeof chrome.contextMenus?.removeAll !== "function" ||
    typeof chrome.contextMenus?.create !== "function"
  )
    return;
  try {
    chrome.contextMenus.removeAll(() => {
      if (chrome.runtime.lastError) return;
      // Reading the error is what keeps Chrome from logging it.
      for (const menu of MENUS)
        chrome.contextMenus.create?.(menu, () => chrome.runtime.lastError);
    });
  } catch {
    // Context menus unavailable in this environment.
  }
}

async function reinjectBridgeIntoCubbyTabs() {
  if (
    typeof chrome.tabs?.query !== "function" ||
    typeof chrome.scripting?.executeScript !== "function"
  )
    return;
  const tabs = await chrome.tabs.query({}).catch(() => []);
  for (const tab of tabs) {
    if (
      tab.id === undefined ||
      tab.incognito ||
      !tab.url ||
      !URL.canParse(tab.url)
    )
      continue;
    const origin = new URL(tab.url).origin;
    if (!isAllowedCaptureOrigin(origin)) continue;
    await chrome.scripting
      .executeScript({
        target: { tabId: tab.id },
        files: ["cubby-bridge.js"],
      })
      .catch(() => {});
  }
}

// A worker can restart without an install or browser startup event. Missing
// alarms must recover even if a tab stalls during bridge injection.
async function ensureCaptureAlarms() {
  if (!(await chrome.alarms.get(CONFIG_ALARM)))
    await chrome.alarms.create(CONFIG_ALARM, { periodInMinutes: 15 });
  if (!(await chrome.alarms.get(TASKS_ALARM)))
    await chrome.alarms.create(TASKS_ALARM, { periodInMinutes: 1 });
}

async function startup() {
  await ensureRunnerReady();
  setupContextMenus();
  try {
    await reinjectBridgeIntoCubbyTabs();
    const state = await readState();
    if (!isQuietHoursNow(state.config?.config.quietHours))
      await refreshConfig({ waitForCommands: UPDATER_ENABLED });
  } finally {
    connectNativeHost();
    void syncCommandDoorbell().catch(() => {});
    await checkAndMaybeActivateUpdate(isUpdaterBusy).catch((error: unknown) =>
      console.warn("Capture update check failed.", error),
    );
  }
}

async function refreshConfig({
  waitForCommands = false,
} = {}): Promise<boolean> {
  await ensureRunnerReady();
  const connection =
    (await readState()).connection ?? (await ensureDefaultConnection());
  if (!connection || connection.refusedAt) return false;
  const sync = await syncConfig(connection, { force: true });
  if (sync.status !== "ok") return false;
  if (BROWSER_TARGET === "chrome")
    void syncCommandDoorbell({ retryUnsupported: true }).catch(() => {});
  // Scheduled activation takes the same lock as the poll. Let this poll
  // finish first, while an open popup waits only for the config.
  const poll = sendHeartbeat(connection)
    .then(async () => {
      const state = await readState();
      if (!isQuietHoursNow(state.config?.config.quietHours))
        await runAgentCommands();
    })
    .catch(() => {});
  if (waitForCommands) await poll;
  return true;
}

// Every worker start, not only install and browser start.
let runnerReady: Promise<void> | undefined;
function ensureRunnerReady() {
  return (runnerReady ??= prepareStorage()
    .catch((error: unknown) => {
      console.warn("Couldn’t prepare Capture storage.", error);
      throw error;
    })
    .then(async () => {
      try {
        await recoverInterruptedWork();
      } catch (error) {
        console.warn("Couldn’t recover interrupted Capture work.", error);
        throw error;
      }
    })
    .catch((error: unknown) => {
      runnerReady = undefined;
      throw error;
    }));
}

function setupCaptureAlarms() {
  void ensureCaptureAlarms().catch((error: unknown) =>
    console.warn("Couldn’t set up Capture alarms.", error),
  );
}

function startCapture() {
  setupCaptureAlarms();
  void startup().catch((error: unknown) =>
    console.warn("Capture startup failed.", error),
  );
}

chrome.runtime.onInstalled.addListener(startCapture);
chrome.runtime.onStartup.addListener(startCapture);
setupCaptureAlarms();

// The default toolbar badge and tab-group presence survive closing Capture.
// A tab's own saved or suggested item takes priority until that tab clears it.
if (BROWSER_TARGET === "chrome") {
  onReadingTabsChanged(() => void syncPresence().catch(() => {}));
  chrome.tabGroups?.onRemoved?.addListener(() => {
    void syncPresence().catch(() => {});
  });
  void ensureRunnerReady()
    .then(() => syncPresence())
    .catch(() => {});
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if ("connection" in changes || "config" in changes || "paused" in changes) {
      if (changes["paused"]?.newValue === true) disconnectCommandDoorbell();
      else void syncCommandDoorbell().catch(() => {});
    }
    if (
      Object.keys(changes).some(
        (key) =>
          key === "connection" ||
          key === "config" ||
          key === "paused" ||
          key === "packagesPaused" ||
          key.startsWith("trackingChoice:") ||
          key.startsWith("evidencePause:"),
      )
    )
      void syncPresence().catch(() => {});
  });
  onUpdateActivatingChange((activating) => {
    if (activating) disconnectCommandDoorbell();
    else void syncCommandDoorbell().catch(() => {});
  });
  if (typeof globalThis.addEventListener === "function") {
    globalThis.addEventListener("online", () => {
      void syncCommandDoorbell({
        retryUnsupported: true,
        immediate: true,
      }).catch(() => {});
    });
  }
}

void ensureRunnerReady()
  .then(() => {
    connectNativeHost();
    return syncCommandDoorbell();
  })
  .catch(() => {});

chrome.alarms.onAlarm.addListener((alarm) => {
  void (async () => {
    if (alarm.name === TASKS_ALARM) await expireResearchHandoffs();
    const state = await readState();
    if (alarm.name === CONFIG_ALARM) {
      // A host update can interrupt the port without restarting this worker.
      await ensureRunnerReady();
      connectNativeHost();
    }
    // Honor Cubby's server-defined quiet hours on background alarm ticks so
    // overnight polling never wakes Neon. Manual actions always run anytime.
    if (isQuietHoursNow(state.config?.config.quietHours)) {
      // They arrive only over the doorbell overnight, so restore it if its
      // retries ran out. An open connection makes this a no-op.
      if (alarm.name === CONFIG_ALARM)
        await syncCommandDoorbell({ retryUnsupported: true });
      return;
    }
    if (alarm.name === CONFIG_ALARM) {
      // A failed server refresh must not suppress local updater recovery.
      try {
        await refreshConfig({ waitForCommands: UPDATER_ENABLED });
      } finally {
        await checkAndMaybeActivateUpdate(isUpdaterBusy);
      }
    }
    if (alarm.name === TASKS_ALARM) {
      await ensureRunnerReady();
      void syncCommandDoorbell().catch(() => {});
      followWaits();
      try {
        const current = await readState();
        const grantId = current.connection
          ? activeGrantId(current.connection, current)
          : null;
        const doorbellHealthy =
          grantId !== null && isCommandDoorbellHealthy(grantId);
        let lastCommandPollAt: number | null = null;
        if (doorbellHealthy) {
          const key = lastCommandPollKey(grantId);
          const raw = (await chrome.storage.local.get(key))[key];
          lastCommandPollAt =
            typeof raw === "number" && Number.isFinite(raw) ? raw : null;
        }
        if (
          shouldPollCommandsOnTasksAlarm({ doorbellHealthy, lastCommandPollAt })
        )
          await runAgentCommands();
      } finally {
        await retryDeferredUpdate(isUpdaterBusy);
      }
    }
  })().catch((error: unknown) =>
    console.warn("Capture alarm failed.", alarm.name, error),
  );
});

// Passive page hints must not replace a failed manual save on the same page.
const manualSaveErrors = new Set<number>();

async function applyClipTabBadge(
  tabId: number,
  outcome: ClipResult,
  alreadyKnown = false,
) {
  if (!outcome.ok) {
    await applyTabBadge(tabId, "problem", outcome.message);
  } else if (isPendingOrderClip(outcome.response)) {
    if (!alreadyKnown)
      await applyTabBadge(tabId, "clear", "Cubby is working on this order");
  } else {
    await applyTabBadge(tabId, "known");
  }
}

async function passiveRunBlocksRetry(
  connection: Connection,
  grantId: string,
  fingerprint: string,
  tabId: number,
  retryUnconfirmed: boolean,
): Promise<boolean> {
  const marker = passiveClipMarkerKey(grantId, fingerprint);
  const saved = (await chrome.storage.local.get(marker))[marker] as
    | ActiveRun
    | number
    | null
    | undefined;
  if (retryUnconfirmed && saved !== null) return true;
  if (typeof saved === "number") {
    if (Date.now() - saved < PASSIVE_DEDUPE_MS) return true;
    await chrome.storage.local.remove(marker);
    return false;
  }
  const { activeRuns } = await readSession();
  const sessionRun = activeRuns.find(
    (run) => !run.terminal && run.passiveFingerprint === fingerprint,
  );
  if (retryUnconfirmed && !sessionRun) return false;
  const existingRun = saved ?? sessionRun;
  if (!existingRun && saved === null) {
    await applyTabBadge(tabId, "problem", UNCONFIRMED_RECEIPT);
    return true;
  }
  if (!existingRun) return false;
  if (
    saved &&
    !activeRuns.some((run) => run.runShortcode === saved.runShortcode)
  )
    await upsertActiveRun(saved, grantId);
  // A session write may have succeeded when the local copy failed. Repair it
  // while we still have the Run, before relying on it for another retry decision.
  if (saved === null && !retryUnconfirmed)
    await chrome.storage.local.set({ [marker]: existingRun });
  const statusRes = await readRun(
    connection,
    existingRun.runShortcode,
    grantId,
  );
  if (!statusRes) return true;
  if (statusRes.ok) {
    if (statusRes.body.status === "running") {
      if (retryUnconfirmed)
        await chrome.storage.local.set({ [marker]: existingRun });
      return true;
    }
    if (statusRes.body.status === "completed") {
      await chrome.storage.local.set({ [marker]: Date.now() });
    }
    await finishActiveRun(
      existingRun.runShortcode,
      statusRes.body.status,
      grantId,
    );
    if (statusRes.body.status === "completed") return true;
    if (!retryUnconfirmed) await chrome.storage.local.remove(marker);
    return false;
  }
  if (statusRes.status === 404) {
    // A missing Run does not establish whether it saved the receipt.
    await chrome.storage.local.set({ [marker]: null });
    await markActiveRunTerminal(existingRun.runShortcode, grantId);
    if (retryUnconfirmed) return false;
    await applyTabBadge(tabId, "problem", UNCONFIRMED_RECEIPT);
    return true;
  }
  return true;
}

chrome.contextMenus?.onClicked?.addListener((info, tab) => {
  const tabId = tab?.id;
  if (tabId === undefined || tab?.incognito || isUpdateActivating()) return;
  const { menuItemId, srcUrl, linkUrl } = info;
  if (menuItemId === MENU_RETRY_RECEIPT) {
    const url = info.pageUrl ?? tab?.url;
    if (url)
      void onPageSettled(tabId, url, true).catch((error: unknown) => {
        console.warn("Capture couldn’t retry the unconfirmed receipt.", error);
      });
    return;
  }
  void manualRead(tabId, async (read) => {
    let outcome: ClipResult;
    if (menuItemId === MENU_SAVE_PAGE)
      outcome = await clipTab({
        tabId,
        destination: "auto",
        trigger: "manual",
        read,
      });
    else if (menuItemId === MENU_SAVE_IMAGE && srcUrl)
      outcome = await clipDirectMedia({
        tabId,
        pageUrl: info.pageUrl ?? tab?.url,
        mediaUrl: srcUrl,
        mediaKind: "image",
        read,
      });
    else if (menuItemId === MENU_SAVE_PDF && linkUrl)
      outcome = await clipDirectMedia({
        tabId,
        pageUrl: info.pageUrl ?? tab?.url,
        mediaUrl: linkUrl,
        mediaKind: "pdf",
        read,
      });
    else return;
    if (outcome.ok) manualSaveErrors.delete(tabId);
    else manualSaveErrors.add(tabId);
    await applyClipTabBadge(tabId, outcome);
  }).catch(async (error: unknown) => {
    console.warn("Capture couldn’t save from the context menu.", error);
    manualSaveErrors.add(tabId);
    await applyTabBadge(tabId, "problem");
  });
});

/**
 * Instant 0ms offline badge check against the ETag-synced SHA-256 `knownIndex`.
 * Sends zero network requests; returns true when the tab matched a known record.
 */
async function refreshOfflineBadge(
  tabId: number,
  url: string | undefined,
): Promise<boolean> {
  const state = await readState();
  const config = state.config?.config;
  if (
    !url ||
    state.paused ||
    !state.connection ||
    state.connection.refusedAt ||
    !config ||
    isDenied(url, state) ||
    onCubby(url, state.connection.origin)
  ) {
    await applyTabBadge(tabId, "clear");
    return false;
  }
  const known = await isKnownUrlOffline(config, url);
  if (manualSaveErrors.has(tabId)) return known;
  if (known) {
    await applyTabBadge(tabId, "known", "In Cubby");
    return true;
  }
  await applyTabBadge(tabId, "clear");
  return false;
}

const BADGES = {
  known: ["✓", "#15803d"],
  problem: ["!", "#b45309"],
  order: ["+", "#2563eb"],
} as const;
const BADGE_TITLES = {
  known: "In Cubby",
  problem: "Couldn’t save to Cubby",
  order: "Save this order to Cubby",
  clear: "Cubby Capture",
} as const;

async function applyTabBadge(
  tabId: number,
  badge: keyof typeof BADGES | "clear",
  title?: string,
) {
  const { action } = chrome;
  const [text, color] = badge === "clear" ? [] : BADGES[badge];
  await action
    .setBadgeText({
      tabId,
      text: text ?? (BROWSER_TARGET === "chrome" ? null : ""),
    })
    .catch(() => {});
  if (color)
    await action.setBadgeBackgroundColor({ tabId, color }).catch(() => {});
  await action
    .setTitle({ tabId, title: title ?? BADGE_TITLES[badge] })
    .catch(() => {});
}

/** Fingerprints in flight in this worker, so one receipt is sent once. */
const passiveInFlight = new Set<string>();
let activeManualClips = 0;
/** A read the member asked for: the page shows it, and no update interrupts. */
async function manualRead<T>(
  tabId: number,
  run: (read: PageRead) => Promise<T>,
) {
  activeManualClips++;
  const read = new PageRead({ why: "Saving the page you requested" }).show(
    tabId,
  );
  try {
    return await run(read);
  } finally {
    void read.end().then(() => showWait(tabId));
    activeManualClips -= 1;
  }
}
const isUpdaterBusy = () =>
  activeManualClips > 0 || passiveInFlight.size > 0 || hasBusyEvidenceSlots();

/** Whether passive capture sent this receipt recently; records it if not. */
async function claimFingerprint(fingerprint: string) {
  if (isUpdateActivating() || passiveInFlight.has(fingerprint)) return false;
  const now = Date.now();
  const sent = (await readSession()).passiveSent ?? {};
  if (isUpdateActivating() || passiveInFlight.has(fingerprint)) return false;
  const at = sent[fingerprint];
  if (at !== undefined && now - at < PASSIVE_DEDUPE_MS) return false;
  passiveInFlight.add(fingerprint);
  return true;
}

async function recordFingerprint(fingerprint: string, grantId: string) {
  return recordPassiveFingerprint(
    fingerprint,
    grantId,
    PASSIVE_DEDUPE_MS,
    MAX_PASSIVE_SENT,
  );
}

/** Whether `url` is on the connected Cubby itself, which is never captured. */
function onCubby(url: string, origin: string | undefined) {
  return Boolean(origin && URL.canParse(url) && new URL(url).origin === origin);
}

/** The connection and grant a passive capture started under. */
type PassiveBinding = { connection: Connection; grantId: string };

/** The current connection as a passive capture binds to it, or null. */
async function passiveBinding(
  connection: Connection,
): Promise<PassiveBinding | null> {
  const { connection: live, config, paused } = await readState();
  const grantId = config?.config.grant.id;
  if (paused || !live || live.refusedAt || !grantId) return null;
  return sameConnection(live, connection) ? { connection, grantId } : null;
}

/** Whether passive capture is permitted on `url` under `state`. */
function passiveAllowed(state: ExtensionState, url: string): boolean {
  return Boolean(
    !state.paused &&
    state.connection &&
    !state.connection.refusedAt &&
    state.config?.config &&
    !isDenied(url, state) &&
    !onCubby(url, state.connection.origin),
  );
}

/**
 * Why a passive capture may no longer send, or null when it may: the same
 * connection and grant, not paused, the page not denied, and the tab still
 * on `url` showing `orderId` alone.
 */
async function passiveStillValid(
  binding: PassiveBinding,
  tabId: number,
  url: string,
  orderId: string,
): Promise<string | null> {
  const state = await readState();
  if (
    !state.connection ||
    !sameConnection(state.connection, binding.connection) ||
    state.config?.config.grant.id !== binding.grantId
  )
    return "disconnected";
  if (!passiveAllowed(state, url)) return "disabled";
  const live = await chrome.tabs.get(tabId).catch(() => null);
  if (live?.incognito || live?.url !== url || live.pendingUrl)
    return "navigated";
  const bundle = await readBundle(tabId, "probe").catch(() => null);
  if (!bundle) return "The page is no longer readable.";
  const inspection = await inspectBundle(bundle);
  if (
    !showsOrder(inspection, orderId) ||
    inspection.passiveDecision.action !== "capture"
  )
    return "The page no longer shows a qualifying receipt for this order.";
  const after = await chrome.tabs.get(tabId).catch(() => null);
  return !after?.incognito && after?.url === url && !after.pendingUrl
    ? null
    : "navigated";
}

/**
 * Evaluates a settled HTTPS tab locally first (zero network traffic on
 * ordinary pages):
 * - Updates the offline `✓` badge from `knownIndex`.
 * - Runs a cheap `"probe"` DOM read + deterministic Rust `PassiveDecision`
 *   on any site.
 * - `"suggest"` lights a local `+` badge (zero network).
 * - `"capture"` upgrades to a full `"evidence"` read, re-verifies eligibility,
 *   ETag-revalidates config, and clips.
 */
async function onPageSettled(
  tabId: number,
  expectedUrl?: string,
  retryUnconfirmed = false,
): Promise<{ url: string; domSignature?: string } | null> {
  await ensureRunnerReady();
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const url = tab?.url;
  if (!url || tab.incognito || tab.status !== "complete" || tab.pendingUrl)
    return null;
  if (expectedUrl !== undefined && url !== expectedUrl) return null;
  const { runner } = await readSession();
  if (runner?.tabId === tabId || isEvidenceRunnerTab(tabId)) return null;
  if (await checkResearchHandoff(tabId, url)) return null;
  await showWait(tabId);

  const isKnown = await refreshOfflineBadge(tabId, url);
  let cached = await readState();
  if (
    !cached.paused &&
    cached.connection &&
    !cached.connection.refusedAt &&
    !isDeniedUrl(url) &&
    !onCubby(url, cached.connection.origin) &&
    !isConfigUsableForSettledPage(cached.config)
  ) {
    // Cached config is missing or stale; refresh via ETag before reading the
    // DOM, so a disabled browser stops. Paths that send data revalidate again.
    const live = await usableConnection();
    if (!live) return null;
    cached = await readState();
  }
  if (!passiveAllowed(cached, url)) return null;
  if (!(await hasHostPermission(url))) return null;

  const probe = await readBundle(tabId, "probe").catch(() => null);
  if (!probe) return null;
  const probeInspection = await inspectBundle(probe);
  const { kind } = probeInspection;
  if (!probe.challenge && probe.readiness?.ready !== false && !humanUrl(url))
    followWaits(
      passWaits(tabId, url, kind === "order" || kind === "order_list"),
    );
  const decision = probeInspection.passiveDecision;

  if (decision.action !== "capture") {
    if (
      decision.action === "suggest" &&
      !isKnown &&
      !manualSaveErrors.has(tabId)
    ) {
      await applyTabBadge(
        tabId,
        "order",
        "Looks like an order — save it to Cubby",
      );
    }
    const mayHydrateOrder =
      probe.readiness?.ready === false ||
      probeInspection.kind === "order" ||
      (probeInspection.kind === "page" && decision.action === "suggest");
    return mayHydrateOrder
      ? {
          url,
          ...(probe.domSignature !== undefined
            ? { domSignature: probe.domSignature }
            : {}),
        }
      : null;
  }

  await captureSettledReceipt({
    tabId,
    url,
    expectedOrderId: decision.orderId,
    isKnown,
    retryUnconfirmed,
  });
  return null;
}

async function captureSettledReceipt({
  tabId,
  url,
  expectedOrderId,
  isKnown,
  retryUnconfirmed,
}: {
  tabId: number;
  url: string;
  expectedOrderId: string;
  isKnown: boolean;
  retryUnconfirmed: boolean;
}): Promise<void> {
  // Confirmed qualifying receipt locally: now ask Cubby whether this browser is
  // still enabled, before a full evidence read or staging any media.
  const connection = await usableConnection({ force: true });
  if (!connection || onCubby(url, connection.origin)) return;
  const binding = await passiveBinding(connection);
  if (!binding) return;
  if (!passiveAllowed(await readState(), url)) return;

  const bundle = await readBundle(tabId, "evidence").catch(() => null);
  if (!bundle) return;
  const inspection = await inspectBundle(bundle);
  if (
    inspection.passiveDecision.action !== "capture" ||
    !inspection.orderId ||
    !showsOrder(inspection, expectedOrderId)
  ) {
    return;
  }

  const fingerprint = await receiptFingerprint(bundle, inspection);
  if (!fingerprint || !(await claimFingerprint(fingerprint))) return;
  const orderId = inspection.orderId;
  try {
    if (
      await passiveRunBlocksRetry(
        connection,
        binding.grantId,
        fingerprint,
        tabId,
        retryUnconfirmed,
      )
    )
      return;
    const now = await chrome.tabs.get(tabId).catch(() => null);
    if (now?.url !== url) return;
    if (retryUnconfirmed) {
      const decision = await chrome.scripting
        .executeScript({
          target: { tabId },
          func: () =>
            globalThis.confirm(
              "Retry this receipt only if you checked Runs and Purchases in Cubby and confirmed it was not saved and no Run is still working on it. Retry now?",
            ),
        })
        .catch(() => null);
      if (decision?.[0]?.result !== true) {
        await applyTabBadge(tabId, "problem", UNCONFIRMED_RECEIPT);
        return;
      }
    }
    const result = await clipBundle(connection, tabId, bundle, {
      destination: "order",
      intent: "save",
      trigger: "passive",
      retryUnconfirmedPassive: retryUnconfirmed,
      connection,
      expectedGrantId: binding.grantId,
      expectedHost: hostOf(url),
      expectedOrderId: orderId,
      stillValid: () => passiveStillValid(binding, tabId, url, orderId),
    });
    const marker = passiveClipMarkerKey(binding.grantId, fingerprint);
    if (
      result.ok &&
      !isPendingOrderClip(result.response) &&
      (await recordFingerprint(fingerprint, binding.grantId))
    ) {
      if (retryUnconfirmed)
        await chrome.storage.local.set({ [marker]: Date.now() });
      else await chrome.storage.local.remove(marker);
    }
    if (
      (!result.ok || result.bookkeepingWarning) &&
      (await chrome.storage.local.get(marker))[marker] === null
    ) {
      await applyTabBadge(tabId, "problem", UNCONFIRMED_RECEIPT);
    } else {
      await applyClipTabBadge(tabId, result, isKnown);
    }
  } finally {
    passiveInFlight.delete(fingerprint);
  }
}

const settling = new Map<number, ReturnType<typeof setTimeout>>();
const tabGeneration = new Map<number, number>();

function cancelSettling(tabId: number) {
  clearTimeout(settling.get(tabId));
  settling.delete(tabId);
  tabGeneration.set(tabId, (tabGeneration.get(tabId) ?? 0) + 1);
}

async function waitAndRetrySpa(
  tabId: number,
  initial: { url: string; domSignature?: string },
  gen: number,
) {
  const startedAt = Date.now();
  let remaining = DOM_MAX_WAIT_MS;
  let current = initial;
  for (let attempt = 0; attempt < 3 && remaining >= DOM_QUIET_MS; attempt++) {
    if (tabGeneration.get(tabId) !== gen) return;
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab || tab.incognito || tab.url !== current.url || tab.pendingUrl)
      return;
    const state = await readState();
    if (!passiveAllowed(state, current.url)) return;
    const outcome = await waitForTabDom(tabId, {
      quietMs: DOM_QUIET_MS,
      maxWaitMs: remaining,
      waitForMutation: true,
      previousSignature: current.domSignature,
    });
    if (tabGeneration.get(tabId) !== gen) return;
    if (!outcome || outcome.url !== current.url || !outcome.mutated) return;
    const again = await onPageSettled(tabId, current.url).catch(() => null);
    if (!again) return;
    current = again;
    remaining = DOM_MAX_WAIT_MS - (Date.now() - startedAt);
  }
}

function scheduleSettled(tabId: number) {
  cancelSettling(tabId);
  const gen = tabGeneration.get(tabId)!;
  const timer = setTimeout(() => {
    if (tabGeneration.get(tabId) !== gen) return;
    settling.delete(tabId);
    void onPageSettled(tabId)
      .then((again) => {
        if (again && tabGeneration.get(tabId) === gen)
          return waitAndRetrySpa(tabId, again, gen);
      })
      .catch(() => {});
  }, SETTLE_MS);
  settling.set(tabId, timer);
}

chrome.tabs.onActivated.addListener(({ tabId }) => {
  void chrome.tabs
    .get(tabId)
    .then(async (tab) => {
      if (tab.incognito) {
        await applyTabBadge(tabId, "clear");
        return;
      }
      await refreshOfflineBadge(tabId, tab.url);
    })
    .catch(() => {});
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.url !== undefined || changeInfo.status === "loading")
    manualSaveErrors.delete(tabId);
  if (tab.incognito) {
    cancelSettling(tabId);
    void applyTabBadge(tabId, "clear").catch(() => {});
    return;
  }
  if (changeInfo.url !== undefined || changeInfo.status === "complete") {
    void refreshOfflineBadge(tabId, changeInfo.url ?? tab.url).catch(() => {});
  }
  const settled = tab.status === "complete";
  const routeChange = changeInfo.url !== undefined && settled;
  const retitled = changeInfo.title !== undefined && settled;
  if (changeInfo.status !== "complete" && !routeChange && !retitled) return;
  scheduleSettled(tabId);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void forgetResearchHandoff(tabId).catch(() => {});
  cancelSettling(tabId);
  tabGeneration.delete(tabId);
  manualSaveErrors.delete(tabId);
  void syncPresence().catch(() => {});
});

chrome.storage.onChanged.addListener((changes, area) => {
  const waits = area === "session" && changes[MEMBER_WAITS];
  if (waits)
    void onWaitsChanged(
      waits.oldValue as MemberWait[],
      waits.newValue as MemberWait[],
    ).catch(() => {});
  if (area !== "local") return;
  // The ETag names the config's content, its index included.
  const etagOf = (value: unknown) => (value as CachedConfig | undefined)?.etag;
  const configChanged =
    Boolean(changes["config"]?.newValue) &&
    etagOf(changes["config"]?.oldValue) !== etagOf(changes["config"]?.newValue);
  const resumed = changes["paused"]?.newValue === false;
  if (!configChanged && !resumed) return;
  void (async () => {
    try {
      const [tab] = await chrome.tabs.query({
        active: true,
        currentWindow: true,
      });
      if (tab?.id !== undefined && !tab.incognito) {
        void refreshOfflineBadge(tab.id, tab.url).catch(() => {});
        scheduleSettled(tab.id);
      }
    } catch {
      // Tab query can reject if the browser window closes mid-event.
    }
  })();
});

/** Fetches what a Run asks for next once its wait is over. */
const followWaits = (answered = checkWaits()) =>
  void answered
    .then((goesOn) => goesOn && wakeAgentCommandsBurst(90_000))
    .catch(() => {});

const openNotice = (notice: string) =>
  void pressedNotice(notice)
    .then((url) => (url ? openForMember(url) : undefined))
    .catch(() => {});
chrome.notifications?.onClicked.addListener(openNotice);
chrome.permissions.onAdded.addListener(() => {
  // Chrome adds the interface only now that the member turned notices on.
  chrome.notifications?.onClicked.addListener(openNotice);
  void refreshConfig().catch(() => {});
});
chrome.permissions.onRemoved.addListener(() => {
  void refreshConfig().catch(() => {});
});

/** Tells an open popup what the worker is doing for it now. */
function tellStep(tabId: number, step: WorkerStep, page = 1) {
  const told: WorkerStepMessage = { type: "step", tabId, step, page };
  void chrome.runtime.sendMessage(told).catch(() => {});
}

async function detect(tabId: number): Promise<Detected | null> {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const state = await readState();
  if (!tab?.url || tab.incognito || isDenied(tab.url, state)) return null;
  if (/\.pdf$/iu.test(new URL(tab.url).pathname)) return null;
  if (tab.status === "loading") tellStep(tabId, "load");
  const partial =
    tab.status === "loading" && !(await waitForLoad(tabId, tab.url, 8_000));
  tellStep(tabId, "read");
  const bundle = await readBundle(tabId, "context").catch(() => null);
  if (!bundle) return null;
  const inspection = await inspectBundle(bundle);
  const bare = {
    partial,
    title: "",
    pageUrl: bundle.pageUrl,
    canonicalUrl: null,
    identifiers: [],
    image: null,
    orderId: null,
    candidateOrderIds: [],
    orderLocatorUrl: null,
  };
  if (inspection.challenge) return { ...bare, kind: "page", challenge: true };
  // Competing order IDs name no one order, so the store account answers.
  if (inspection.kind === "order" && reviewKind(inspection) === "order_list")
    return { ...bare, kind: "order_list", title: bundle.title };
  const allowSnippet =
    inspection.kind === "product" ||
    inspection.kind === "recipe" ||
    inspection.kind === "order" ||
    inspection.identifiers.length > 0;
  const snippet = allowSnippet
    ? bundle.compactText.replace(/\s+/gu, " ").trim().slice(0, 600)
    : "";
  const visibleOrderIds =
    inspection.kind === "order_list"
      ? inspection.visibleOrders.map((row) => row.orderId).slice(0, 60)
      : [];
  return {
    ...bare,
    kind: inspection.kind,
    title: bundle.title,
    canonicalUrl: isHttpsUrl(bundle.canonicalUrl) ? bundle.canonicalUrl : null,
    identifiers: inspection.identifiers,
    image: bundle.candidateImageUrls[0] ?? null,
    orderId: inspection.orderId,
    candidateOrderIds: inspection.candidateOrderIds,
    orderLocatorUrl: inspection.orderLocatorUrl,
    ...(visibleOrderIds.length ? { visibleOrderIds } : {}),
    passiveDecision: inspection.passiveDecision,
    ...(snippet ? { snippet } : {}),
  };
}

type BridgeResponse = BridgeReply<unknown>;

const CLIP_DESTINATION_SET = new Set<string>(
  Object.keys({
    auto: true,
    order: true,
    product: true,
    recipe: true,
    outing: true,
  } satisfies Record<ClipDestination, true>),
);

const CLIP_INTENT_SET = new Set<string>(
  Object.keys({
    save: true,
    itemize: true,
    enrich: true,
  } satisfies Record<ClipIntent, true>),
);

function parseBridgePayload(payload: unknown): Record<string, unknown> {
  return payload && typeof payload === "object"
    ? (payload as Record<string, unknown>)
    : {};
}

async function bridgeCaptureUrl(
  data: Record<string, unknown>,
): Promise<BridgeResponse> {
  const rawUrl = data["url"];
  const url = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!url) {
    return {
      ok: false,
      error: "Missing url in payload.",
    };
  }
  const destRaw = data["destination"];
  const destination: ClipDestination =
    typeof destRaw === "string" && CLIP_DESTINATION_SET.has(destRaw)
      ? (destRaw as ClipDestination)
      : "auto";
  const intentRaw = data["intent"];
  const intent: ClipIntent | undefined =
    typeof intentRaw === "string" && CLIP_INTENT_SET.has(intentRaw)
      ? (intentRaw as ClipIntent)
      : undefined;
  const targets: ClipTargets = {};
  if (typeof data["targetProductId"] === "string")
    targets.targetProductId = data["targetProductId"];
  let expectedOrderId: string | undefined;
  if (data["expectedOrderId"] !== undefined) {
    if (typeof data["expectedOrderId"] !== "string") {
      return { ok: false, error: "Invalid expectedOrderId." };
    }
    const trimmed = data["expectedOrderId"].trim();
    if (trimmed.length === 0 || trimmed.length > 64) {
      return { ok: false, error: "Invalid expectedOrderId length." };
    }
    expectedOrderId = trimmed;
  }
  const outcome = await captureUrlInBackground({
    url,
    destination,
    ...(intent ? { intent } : {}),
    ...(Object.keys(targets).length ? { targets } : {}),
    ...(expectedOrderId ? { expectedOrderId } : {}),
    openVisible: data["openVisible"] === true,
  });
  return outcome.ok
    ? { ok: true, data: outcome }
    : {
        ok: false,
        error: outcome.message,
        ...(outcome.needsHuman ? { needsHuman: true } : {}),
      };
}

async function ensureOriginMatches(
  senderOrigin: string,
): Promise<BridgeResponse | null> {
  const state = await readState();
  if (
    !state.connection ||
    state.connection.refusedAt ||
    state.connection.origin !== senderOrigin
  ) {
    return {
      ok: false,
      error: "Cubby Capture is not connected to this Cubby origin.",
    };
  }
  return null;
}

async function buildBridgeStatus(
  command: "ping" | "nudgeSync",
  senderOrigin?: string,
): Promise<BridgeResponse> {
  let state = await readState();
  if (
    state.connection &&
    !state.connection.refusedAt &&
    (senderOrigin === undefined || state.connection.origin === senderOrigin) &&
    (state.connection.signedOut || !state.config)
  ) {
    await refreshConfig().catch(() => false);
    state = await readState();
  }
  if (command === "nudgeSync") return { ok: true, data: { synced: true } };
  // Another Cubby learns only that Capture is installed.
  const { connection } = state;
  const seen =
    senderOrigin === undefined ||
    !connection ||
    connection.origin === senderOrigin
      ? state
      : null;
  const config = seen?.config?.config;
  return {
    ok: true,
    data: {
      installed: true,
      version: runningExtensionVersion(),
      connected: Boolean(
        config && connection && !connection.refusedAt && !connection.signedOut,
      ),
      origin: seen?.connection?.origin ?? null,
      grantId: config?.grant.id ?? null,
      deviceLabel:
        seen?.connection?.deviceLabel ?? config?.grant.deviceLabel ?? null,
      memberName: config?.member.name ?? null,
      paused: seen?.paused ?? false,
    } satisfies ChromeBridgeStatus,
  };
}

async function wakeAgentCommandsFromBridge(): Promise<BridgeResponse> {
  wakeAgentCommandsBurst(90_000);
  await ensureCaptureAlarms().catch(() => {});
  return { ok: true, data: { polling: true } };
}

async function inspectChecks(): Promise<BridgeResponse> {
  const state = await readState();
  const { connection, config } = state;
  const grantId = config?.config.grant.id;
  const disconnected = {
    ok: false as const,
    error: "No active browser connection.",
  };
  if (!connection || connection.refusedAt || connection.signedOut || !grantId)
    return disconnected;
  const [update, tasksAlarm, configAlarm] = await Promise.all([
    deferredUpdate(),
    chrome.alarms.get(TASKS_ALARM),
    chrome.alarms.get(CONFIG_ALARM),
  ]);
  const { sites } = await carrierEligibility(grantId, state);
  const current = await readState();
  if (!isActiveGrant(current, connection, grantId)) return disconnected;
  return {
    ok: true,
    data: {
      ...(update ? { deferredUpdate: update } : {}),
      alarms: {
        tasks: tasksAlarm?.scheduledTime ?? null,
        config: configAlarm?.scheduledTime ?? null,
      },
      browserPaused: current.paused,
      quietHours: isQuietHoursNow(current.config?.config.quietHours),
      sites: sites.map(({ origin, status }) => ({ origin, status })),
    },
  };
}

async function activateUpdateFromNativeHost(): Promise<BridgeResponse> {
  const result = await tryActivateStagedUpdate(isUpdaterBusy, {
    deferReloadMs: 50,
  });
  if (!result.ok) {
    return {
      ok: false,
      error: result.message ?? "Could not activate update.",
      ...(result.deferred ? { deferred: true } : {}),
    };
  }
  return { ok: true, data: { reloading: true } };
}

/** Handles public commands relayed by `cubby-bridge.ts` from a Cubby web tab. */
async function handleWebBridgeCommand(
  command: string,
  payload: unknown,
  senderOrigin: string,
): Promise<BridgeResponse> {
  const data = parseBridgePayload(payload);
  switch (command) {
    case "nudgeSync":
    case "ping":
      return buildBridgeStatus(command, senderOrigin);

    case "wakeAgentCommands": {
      const denied = await ensureOriginMatches(senderOrigin);
      if (denied) return denied;
      return wakeAgentCommandsFromBridge();
    }

    case "captureUrl": {
      const denied = await ensureOriginMatches(senderOrigin);
      if (denied) return denied;
      return bridgeCaptureUrl(data);
    }

    case "inspectChecks":
      return { ok: false, error: "Not permitted from web pages." };

    case "activateUpdate":
      return {
        ok: false,
        error: "Only the local native host can activate updates.",
      };

    default:
      return { ok: false, error: `Unknown bridge command: ${command}` };
  }
}

/** Handles local-only commands from the `com.cubby.capture` native host socket. */
async function handleNativeHostCommand(
  command: string,
  payload: unknown,
): Promise<BridgeResponse> {
  const data = parseBridgePayload(payload);
  switch (command) {
    case "nudgeSync":
    case "ping":
      return buildBridgeStatus(command);

    case "wakeAgentCommands":
      return wakeAgentCommandsFromBridge();

    case "captureUrl":
      return bridgeCaptureUrl(data);

    case "inspectChecks":
      return inspectChecks();

    case "activateUpdate":
      return activateUpdateFromNativeHost();

    default:
      return { ok: false, error: `Unknown bridge command: ${command}` };
  }
}

let nativePort: chrome.runtime.NativePort | null = null;
let nativeHostMissing = false;

function connectNativeHost() {
  if (
    BROWSER_TARGET === "safari" ||
    nativePort ||
    nativeHostMissing ||
    typeof chrome.runtime.connectNative !== "function"
  )
    return;
  try {
    const port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
    nativePort = port;
    port.onMessage.addListener((raw) => {
      const msg =
        raw && typeof raw === "object"
          ? (raw as Record<string, unknown>)
          : null;
      const id = typeof msg?.["id"] === "string" ? msg["id"] : null;
      const command =
        typeof msg?.["command"] === "string" ? msg["command"] : null;
      if (!id || !command) return;
      void handleNativeHostCommand(command, msg?.["payload"])
        .catch((error: unknown) => ({
          ok: false,
          error: error instanceof Error ? error.message : "Host error.",
        }))
        .then((res) => port.postMessage({ id, ...res }))
        // The port closed meanwhile.
        .catch(() => {});
    });
    port.onDisconnect.addListener(() => {
      const reason = chrome.runtime.lastError?.message ?? "";
      nativePort = null;
      if (/not found|forbidden/iu.test(reason)) nativeHostMissing = true;
    });
  } catch {
    nativeHostMissing = true;
  }
}

function sanitizeInvestigateUrl(
  rawUrl: string | undefined,
  state: ExtensionState,
  cubbyOrigin: string,
): string | undefined {
  if (!rawUrl || !isHttpsUrl(rawUrl)) return undefined;
  if (isDenied(rawUrl, state) || onCubby(rawUrl, cubbyOrigin)) return undefined;
  const parsed = new URL(rawUrl);
  parsed.hash = "";
  if (safeOrderDetailUrl(parsed.href, parsed.href)) {
    return parsed.href;
  }
  return bareUrl(parsed.href) ?? undefined;
}

/** The live account a member action may use, or why it can't run. */
async function popupGrant(expectedGrantId?: string) {
  const state = await readState();
  const { connection } = state;
  const grantId = connection ? activeGrantId(connection, state) : null;
  if (!connection || !grantId)
    return { ok: false as const, message: "Cubby is paused or signed out." };
  return expectedGrantId && expectedGrantId !== grantId
    ? { ok: false as const, message: "Cubby account changed." }
    : { ok: true as const, connection, grantId, state };
}

type PopupResult<T> = { ok: true; result: T } | { ok: false; message: string };

/** Sends one member action under the account the popup showed. */
async function popupPost<T>(
  path: string,
  body: unknown,
  expectedGrantId: string | undefined,
  failure: string,
  read?: PageRead,
): Promise<PopupResult<T>> {
  const bound = await popupGrant(expectedGrantId);
  if (!bound.ok) return bound;
  if (read?.stopped) return { ok: false, message: READ_STOPPED };
  const res = await cubby<T>(bound.connection, path, {
    method: "POST",
    body,
    expectedGrantId: bound.grantId,
  }).catch(() => null);
  if (!res) return { ok: false, message: "Cubby unreachable." };
  if (res.revoked) return { ok: false, message: "This browser was disabled." };
  if (res.signedOut) return { ok: false, message: "Sign in to Cubby first." };
  return res.ok
    ? { ok: true, result: res.body }
    : { ok: false, message: res.body.message ?? failure };
}

/** Sends the page in view, and the one after it for as long as Cubby asks. The
 * last answer names the Run that reads them all. */
async function fillFromPages(
  read: PageRead,
  tabId: number,
  action: Extract<QuickActionRequest, { action: "fill_charges" }>,
  expectedGrantId?: string,
): Promise<PopupResult<QuickActionResponse>> {
  const turn = async (
    {
      documentId,
      url,
      bundle,
    }: NonNullable<Awaited<ReturnType<typeof readBundleDocument>>>,
    press: boolean,
  ) => {
    if (read.stopped) return "lost";
    const timeOrigin = documentId ? null : bundle.documentTimeOrigin;
    if (timeOrigin === undefined) return "lost";
    const [injected] = await chrome.scripting
      .executeScript({
        target: { tabId, ...(documentId && { documentIds: [documentId] }) },
        func: turnPage,
        args: [press, url, timeOrigin],
      })
      .catch(() => []);
    return injected?.result ?? "lost";
  };
  const send = (extra: { hasNext: boolean; stopped?: BillingStop }) =>
    popupPost<QuickActionResponse>(
      "quick-action",
      { ...action, ...extra },
      expectedGrantId,
      "Couldn’t save this. Try again.",
      read,
    );
  /** Cubby then works from the pages before, if there are any. */
  const stop = (stopped: BillingStop) =>
    action.after
      ? send({ hasNext: true, stopped })
      : {
          ok: false as const,
          message: "The page changed. Open Capture again.",
        };
  tellStep(tabId, "read");
  // Safari unloads a worker that gets no event for 30 seconds, even while the
  // popup waits for its answer, and the popup would then wait forever.
  const awake = setInterval(
    () => tellStep(tabId, "read", action.after?.page),
    10_000,
  );
  try {
    for (;;) {
      const document = await readBundleDocument(tabId, {
        bindAddress: true,
      }).catch(() => null);
      if (read.stopped) return { ok: false, message: READ_STOPPED };
      if (!document || document.bundle.pageUrl !== action.url)
        return await stop(document ? "address" : "lost");
      action.tables.push(...document.bundle.tables);
      const done = await send({
        hasNext: (await turn(document, false)) === "found",
      });
      if (!done.ok || !done.result.next) return done;
      if (read.stopped) return { ok: false, message: READ_STOPPED };
      action.after = done.result.next;
      tellStep(tabId, "read", action.after.page);
      const turned = await turn(document, true);
      if (turned !== "turned")
        return await stop(turned === "found" ? "lost" : turned);
    }
  } finally {
    clearInterval(awake);
  }
}

async function startPopupInvestigate(
  request: Extract<WorkerRequest, { type: "investigate" }>,
): Promise<PopupResult<InvestigateResponse>> {
  const bound = await popupGrant(request.expectedGrantId);
  if (!bound.ok) return bound;
  const { connection, grantId: initiatingGrantId, state } = bound;
  const safeUrl = sanitizeInvestigateUrl(request.url, state, connection.origin);
  // Keep URLs out of session storage. Cubby still resolves the request
  // under current authority, even when we can skip staging the same seed.
  const seedScope =
    safeUrl && request.tabId !== undefined
      ? await sha256Hex(
          JSON.stringify([
            initiatingGrantId,
            request.targetKind,
            request.shortcode,
            safeUrl,
            request.focusOrderIds,
            request.focusPurchaseShortcodes,
          ]),
        )
      : null;
  const repeat =
    seedScope &&
    (await readSession()).activeRuns.some(
      (run) => !run.terminal && run.seedScope === seedScope,
    );
  // Seed Pi's first observation directly from the active tab when fresh & clean
  // so investigations avoid reopening the page the member is already viewing.
  const { tabId } = request;
  const initialObservation =
    !repeat && tabId !== undefined
      ? await manualRead(tabId, async (read) => {
          const page = await buildSeedObservationForTab(
            connection,
            tabId,
            safeUrl,
            initiatingGrantId,
            read,
          ).catch(() => null);
          return read.stopped ? READ_STOPPED : page;
        })
      : null;
  if (initialObservation === READ_STOPPED)
    return { ok: false, message: READ_STOPPED };
  const body = {
    targetKind: request.targetKind,
    shortcode: request.shortcode,
    // Fill what is missing; never reread orders Cubby already has.
    ...(request.targetKind !== "product"
      ? { reconciliation: { mode: "fill_gaps" } }
      : {}),
    ...(safeUrl ? { url: safeUrl } : {}),
    ...(request.targetKind === "vendor_account" && request.focusOrderIds?.length
      ? { focusOrderIds: request.focusOrderIds.slice(0, 30) }
      : {}),
    ...(request.targetKind === "vendor_account" &&
    request.focusPurchaseShortcodes?.length
      ? {
          focusPurchaseShortcodes: request.focusPurchaseShortcodes.slice(0, 20),
        }
      : {}),
    ...(initialObservation ? { initialObservation } : {}),
    mode: "repair",
  } as InvestigateRequest;
  const res = await popupPost<InvestigateResponse>(
    "investigate",
    body,
    initiatingGrantId,
    "Couldn’t start. Try again.",
  );
  if (!res.ok) return res;
  await upsertActiveRun(
    {
      runShortcode: res.result.runShortcode,
      runUrl: res.result.runUrl,
      targetLabel: request.targetLabel,
      targetKind: request.targetKind,
      targetShortcode: request.shortcode,
      ...(seedScope && (initialObservation || repeat) ? { seedScope } : {}),
      startedAt: Date.now(),
    },
    initiatingGrantId,
  );
  wakeAgentCommandsBurst(90_000);
  return res;
}

async function finishActiveRun(
  runShortcode: string,
  status: Exclude<RunStatusResponse["status"], "running">,
  expectedGrantId: string,
) {
  const run = (await readSession()).activeRuns.find(
    (entry) => entry.runShortcode === runShortcode,
  );
  if (status === "completed" && run?.passiveFingerprint) {
    await recordFingerprint(run.passiveFingerprint, expectedGrantId);
  }
  await releaseFinishedRun(runShortcode, expectedGrantId);
  await markActiveRunTerminal(runShortcode, expectedGrantId, status);
}

async function readPopupRunStatus(
  runShortcode: string,
  expectedGrantId: string,
): Promise<RunStatusResponse | null> {
  const state = await readState();
  const { connection, paused } = state;
  if (!connection || !isActiveGrant(state, null, expectedGrantId)) return null;
  followWaits();
  const res = await readRun(connection, runShortcode, expectedGrantId);
  if (!res?.ok) return null;
  if (res.body.status === "running" && !paused) {
    wakeAgentCommandsBurst(30_000);
  } else if (res.body.status !== "running") {
    await finishActiveRun(runShortcode, res.body.status, expectedGrantId);
  }
  return res.body;
}

async function handle(
  request: WorkerRequest,
  sender?: chrome.runtime.MessageSender,
): Promise<unknown> {
  switch (request.type) {
    case "clip": {
      if (isUpdateActivating()) {
        return {
          ok: false,
          message:
            "Cubby Capture is reloading for an update; try again in a moment.",
        };
      }
      const { type: _type, expectedTabUrl, ...clip } = request;
      return manualRead(clip.tabId, (read) =>
        clipTab({
          ...clip,
          read,
          trigger: "manual",
          onStep: (step) => tellStep(clip.tabId, step),
          stillValid: async () => {
            if (!expectedTabUrl) return null;
            const live = await chrome.tabs.get(clip.tabId).catch(() => null);
            return live?.url === expectedTabUrl && !live.pendingUrl
              ? null
              : "The page changed before saving.";
          },
        }),
      );
    }
    case "detect":
      return detect(request.tabId);
    case "set-tab-badge":
      await applyTabBadge(request.tabId, "known", request.title);
      return true;
    case "investigate":
      return navigator.locks.request(
        `cubby-investigate:${request.targetKind}:${request.shortcode}`,
        () => startPopupInvestigate(request),
      );
    case "run-status":
      return readPopupRunStatus(request.runShortcode, request.expectedGrantId);
    case "run-intervention": {
      const res = await popupPost<RunInterventionResponse>(
        `runs/${encodeURIComponent(request.runShortcode)}/intervention`,
        request.intervention,
        request.expectedGrantId,
        "Couldn’t send your answer. Try again.",
      );
      if (res.ok) {
        await endWait(request.runShortcode);
        wakeAgentCommandsBurst(90_000);
      }
      return res;
    }
    case "search":
      return popupPost<SearchResponse>(
        "search",
        { query: request.query, limit: 6, kinds: ["project", "task"] },
        request.expectedGrantId,
        "Couldn’t search Cubby. Try again.",
      );
    case "quick-action": {
      const { action } = request;
      if (action.action === "fill_charges") {
        const { expectedGrantId } = request;
        const res = await manualRead(request.tabId, (read) =>
          fillFromPages(read, request.tabId, action, expectedGrantId),
        );
        if (res.ok && res.result.runShortcode && expectedGrantId)
          await upsertActiveRun(
            {
              runShortcode: res.result.runShortcode,
              runUrl: `/runs/${res.result.runShortcode}`,
              targetLabel: res.result.summary,
              clipScope: await clipRunScope(expectedGrantId, action.url),
              startedAt: Date.now(),
            },
            expectedGrantId,
          );
        return res;
      }
      return popupPost<QuickActionResponse>(
        "quick-action",
        action,
        request.expectedGrantId,
        "Couldn’t save this. Try again.",
      );
    }
    case "open-url-tab": {
      // A disabled browser opens nothing.
      const bound = await popupGrant();
      if (
        !bound.ok ||
        !isHttpsUrl(request.url) ||
        isDenied(request.url, bound.state) ||
        onCubby(request.url, bound.connection.origin)
      )
        return false;
      await openForMember(request.url);
      return true;
    }
    case "waiting-site":
      return waitingSite(request.except);
    case "check-now":
      await ensureRunnerReady();
      return request.grantId ? runAgentCommands(1, request) : null;
    case "sync-config":
      return refreshConfig();
    case "re-enable-browser": {
      const rotated = await rotateBrowserInstallation(request.origin);
      if (!rotated) return false;
      return refreshConfig();
    }
    case "set-dev-origin": {
      if (!isAllowedCaptureOrigin(request.origin)) return false;
      const current =
        (await readState()).connection ?? (await ensureDefaultConnection());
      await writeConnection(
        newConnection(request.origin, current?.installationId),
      );
      return refreshConfig();
    }
    case "updater-status":
      return getUpdaterStatus();
    case "updater-check":
      return checkAndMaybeActivateUpdate(isUpdaterBusy, {
        autoActivate: false,
      });
    case "updater-activate":
      return tryActivateStagedUpdate(isUpdaterBusy, {
        sender,
      });
    case "updater-reset-release":
      return tryActivateStagedUpdate(isUpdaterBusy, {
        sender,
        resetToRelease: true,
      });
  }
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (
    sender.id !== chrome.runtime.id ||
    !message ||
    typeof message !== "object" ||
    !("type" in message)
  )
    return;
  const typed = message as {
    type?: unknown;
    command?: unknown;
    payload?: unknown;
  };
  if (typed.type === "bridge" && typeof typed.command === "string") {
    const tabUrl = sender.tab?.url;
    if (!tabUrl || !URL.canParse(tabUrl)) {
      reply({ ok: false, error: "Origin not allowed." });
      return;
    }
    const senderOrigin = new URL(tabUrl).origin;
    if (!isAllowedCaptureOrigin(senderOrigin)) {
      reply({ ok: false, error: "Origin not allowed." });
      return;
    }
    void handleWebBridgeCommand(
      typed.command,
      typed.payload,
      senderOrigin,
    ).then(reply, () =>
      reply({ ok: false, error: "Extension request failed." }),
    );
    return true;
  }
  // From the overlay Cubby drew. A tab can stop only the read of itself.
  if (typed.type === "stop-reading" && sender.tab?.id !== undefined) {
    stopReading(sender.tab.id);
    relinquishTab(sender.tab.id);
    return;
  }
  // All other messages come strictly from the extension's own pages.
  if (!sender.url?.startsWith(chrome.runtime.getURL(""))) return;
  void handle(message as WorkerRequest, sender).then(reply, () => reply(null));
  return true;
});
