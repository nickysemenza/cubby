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
 *
 * Nothing here keeps the worker alive on purpose; every feature resumes from
 * storage on the next event.
 */
import { browserHistoryProfile } from "@cubby/schemas/browser-evidence";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import {
  bareUrl,
  cubby,
  isHttpsUrl,
  type ClipDestination,
  type ClipIntent,
  type InvestigateRequest,
  type InvestigateResponse,
  type PageContext,
  type QuickActionRequest,
  type QuickActionResponse,
  type RunDecisionRequest,
  type RunDecisionResponse,
  type RunInterventionRequest,
  type RunInterventionResponse,
  type RunScreenshotRequest,
  type RunScreenshotResponse,
  type RunStatusResponse,
  type RunUndoRequest,
  type RunUndoResponse,
  type SearchResponse,
  type StatementDiffRequest,
  type StatementDiffResponse,
} from "./api.ts";
import {
  observationNavigation,
  buildSeedObservationForTab,
  captureUrlInBackground,
  enrollOrderHistoryInBackground,
  inspectUrlInBackground,
  recoverInterruptedWork,
  releaseFinishedRun,
  hasBusyEvidenceSlots,
  isEvidenceRunnerTab,
  runAgentCommands,
  wakeAgentCommandsBurst,
  waitForTabDom,
} from "./background-tasks.ts";
import {
  inspectEvidenceAccess,
  readEvidenceDocument,
  supportsBrowserEvidence,
} from "./background-evidence.ts";
import { BROWSER_TARGET, UPDATER_ENABLED } from "./capture-origins.ts";
import {
  clipBundle,
  clipDirectMedia,
  clipTab,
  readBundle,
  usableConnection,
  type ClipTargets,
} from "./clip.ts";
import {
  disconnectCommandDoorbell,
  syncCommandDoorbell,
} from "./command-doorbell.ts";
import { archiveChunk } from "./page-archive.ts";
import { MAX_NATIVE_FRAME_BYTES } from "./corpus-snapshot.ts";
import {
  carrierEligibility,
  orderCheckAccess,
  hasHostPermission,
  isConfigFresh,
  isConfigUsableForSettledPage,
  isCubbyOrigin,
  isDenied,
  isKnownUrlOffline,
  sendHeartbeat,
  syncConfig,
} from "./config-sync.ts";
import {
  hostOf,
  isDeniedUrl,
  isSharedCommercePage,
  safeOrderDetailUrl,
} from "./deny-list.ts";
import type { PageBundle } from "./compact-bundle.ts";
import {
  inspectBundle,
  receiptFingerprint,
  reviewKind,
  showsOrder,
  type PageInspection,
} from "./inspect.ts";
import {
  canonicalAutoHistoryUrl,
  matchesKnownAccountOrders,
} from "./order-history.ts";
import type { DebugSnapshot, Detected, WorkerRequest } from "./messages.ts";
import { isQuietHoursNow } from "./quiet-hours.ts";
import {
  extractVisibleStatementRows,
  type ExtractedStatementRow,
} from "./statement-extract.ts";
import {
  appendActivity,
  canAutoResumeOrderHistory,
  dismissActiveRun,
  evidencePaused,
  effectiveTrackingOrigins,
  isOrderHistoryAccountOptedOut,
  isOrderHistoryManuallyPaused,
  isOrderHistoryOptedOut,
  orderHistoryProfiles,
  ensureDefaultConnection,
  isAllowedCaptureOrigin,
  markActiveRunTerminal,
  prepareStorage,
  readSession,
  readState,
  recordPassiveFingerprint,
  rotateBrowserInstallation,
  runningExtensionVersion,
  sameConnection,
  selectActiveRun,
  updateOrderHistoryProfile,
  upsertActiveRun,
  writeConnection,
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
      const ignore = () => {
        if (chrome.runtime.lastError) return;
      };
      chrome.contextMenus.create?.(
        {
          id: MENU_SAVE_PAGE,
          title: "Save page to Cubby",
          contexts: ["page"],
        },
        ignore,
      );
      chrome.contextMenus.create?.(
        {
          id: MENU_SAVE_IMAGE,
          title: "Save image to Cubby",
          contexts: ["image"],
        },
        ignore,
      );
      chrome.contextMenus.create?.(
        {
          id: MENU_SAVE_PDF,
          title: "Save PDF to Cubby",
          contexts: ["link"],
          targetUrlPatterns: ["*://*/*.pdf", "*://*/*.pdf?*"],
        },
        ignore,
      );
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
  await runnerReady;
  setupContextMenus();
  await reinjectBridgeIntoCubbyTabs();
  const state = await readState();
  if (!isQuietHoursNow(state.config?.config.quietHours))
    await refreshConfig({ waitForCommands: UPDATER_ENABLED });
  connectNativeHost();
  void syncCommandDoorbell().catch(() => {});
  void checkAndMaybeActivateUpdate(isUpdaterBusy).catch(() => {});
}

async function refreshConfig({
  waitForCommands = false,
} = {}): Promise<boolean> {
  await runnerReady;
  const connection =
    (await readState()).connection ?? (await ensureDefaultConnection());
  if (!connection || connection.refusedAt) return false;
  const sync = await syncConfig(connection, { force: true });
  if (sync.status !== "ok") return false;
  if (BROWSER_TARGET === "chrome")
    void syncCommandDoorbell({ retryUnsupported: true }).catch(() => {});
  await sendHeartbeat(connection);
  const state = await readState();
  if (!isQuietHoursNow(state.config?.config.quietHours)) {
    // Scheduled activation takes the same lock as the poll. Let this poll
    // finish first, while keeping interactive refreshes responsive.
    const poll = runAgentCommands().catch(() => {});
    if (waitForCommands) await poll;
  }
  return true;
}

chrome.runtime.onInstalled.addListener(() => {
  void startup().catch(() => {});
});
chrome.runtime.onStartup.addListener(() => {
  void startup().catch(() => {});
});
// Every worker start, not only install and browser start.
const runnerReady = prepareStorage().then(recoverInterruptedWork);
void ensureCaptureAlarms().catch(() => {});

// The default toolbar badge survives closing Capture. A tab's own saved or
// suggested item takes priority until the tab clears its badge.
let badgeRevision = 0;
async function refreshCarrierBadge() {
  const revision = ++badgeRevision;
  await runnerReady;
  const { connection, config } = await readState();
  const grantId =
    connection &&
    !connection.refusedAt &&
    !connection.signedOut &&
    config?.config.grant.id;
  const automaticOrigins = config?.config.automaticSetup?.trackingOrigins;
  const paused =
    grantId &&
    (
      await Promise.all(
        (await effectiveTrackingOrigins(grantId, automaticOrigins)).map(
          (origin) => evidencePaused(grantId, origin),
        ),
      )
    ).some(Boolean);
  if (revision !== badgeRevision) return;
  await chrome.action.setBadgeText({ text: paused ? "!" : "" });
}
if (BROWSER_TARGET === "chrome") {
  void refreshCarrierBadge().catch(() => {});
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
          key === "packagesPaused" ||
          key.startsWith("trackingOrigins:") ||
          key.startsWith("trackingChoice:") ||
          key.startsWith("historyOff:") ||
          key.startsWith("historyPaused:") ||
          key.startsWith("parcelChecksPaused:") ||
          key.startsWith("evidencePause:") ||
          key.startsWith("evidencePauseAuto:"),
      )
    )
      void refreshCarrierBadge().catch(() => {});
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

void runnerReady
  .then(() => {
    connectNativeHost();
    return syncCommandDoorbell();
  })
  .catch(() => {});

chrome.alarms.onAlarm.addListener((alarm) => {
  void (async () => {
    const state = await readState();
    if (alarm.name === CONFIG_ALARM) {
      // A host update can interrupt the port without restarting this worker.
      await runnerReady;
      connectNativeHost();
    }
    // Honor Cubby's server-defined quiet hours on background alarm ticks so
    // overnight polling never wakes Neon. Manual actions always run anytime.
    if (isQuietHoursNow(state.config?.config.quietHours)) return;
    if (alarm.name === CONFIG_ALARM) {
      // A failed server refresh must not suppress local updater recovery.
      try {
        await refreshConfig({ waitForCommands: UPDATER_ENABLED });
      } finally {
        await checkAndMaybeActivateUpdate(isUpdaterBusy);
      }
    }
    if (alarm.name === TASKS_ALARM) {
      await runnerReady;
      void syncCommandDoorbell().catch(() => {});
      try {
        await runAgentCommands();
      } finally {
        await retryDeferredUpdate(isUpdaterBusy);
      }
    }
  })().catch(() => {});
});

chrome.contextMenus?.onClicked?.addListener((info, tab) => {
  const tabId = tab?.id;
  if (tabId === undefined || tab?.incognito || isUpdateActivating()) return;
  void (async () => {
    if (isUpdateActivating()) return;
    activeManualClips++;
    try {
      if (info.menuItemId === MENU_SAVE_PAGE) {
        const outcome = await clipTab({
          tabId,
          destination: "auto",
          trigger: "manual",
        });
        await setBadge(tabId, outcome.ok);
      } else if (info.menuItemId === MENU_SAVE_IMAGE && info.srcUrl) {
        const outcome = await clipDirectMedia({
          tabId,
          mediaUrl: info.srcUrl,
          mediaKind: "image",
        });
        await setBadge(tabId, outcome.ok);
      } else if (info.menuItemId === MENU_SAVE_PDF && info.linkUrl) {
        const outcome = await clipDirectMedia({
          tabId,
          mediaUrl: info.linkUrl,
          mediaKind: "pdf",
        });
        await setBadge(tabId, outcome.ok);
      }
    } finally {
      activeManualClips = Math.max(0, activeManualClips - 1);
    }
  })().catch(() => {});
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
  if (known) {
    await applyTabBadge(tabId, "known", "In Cubby");
    return true;
  }
  await applyTabBadge(tabId, "clear");
  return false;
}

async function setBadge(tabId: number, ok: boolean) {
  await chrome.action
    .setBadgeText({ tabId, text: ok ? "✓" : "!" })
    .catch(() => {});
  await chrome.action
    .setBadgeBackgroundColor({ tabId, color: ok ? "#15803d" : "#b45309" })
    .catch(() => {});
}

async function applyTabBadge(
  tabId: number,
  badge: "known" | "order" | "clear",
  title?: string,
) {
  if (badge === "clear") {
    await chrome.action
      .setBadgeText({ tabId, text: BROWSER_TARGET === "chrome" ? null : "" })
      .catch(() => {});
    await chrome.action
      .setTitle({ tabId, title: title ?? "Cubby Capture" })
      .catch(() => {});
    return;
  }
  await chrome.action
    .setBadgeText({ tabId, text: badge === "known" ? "✓" : "+" })
    .catch(() => {});
  await chrome.action
    .setBadgeBackgroundColor({
      tabId,
      color: badge === "known" ? "#15803d" : "#2563eb",
    })
    .catch(() => {});
  if (title) await chrome.action.setTitle({ tabId, title }).catch(() => {});
}

/** Fingerprints in flight in this worker, so one receipt is sent once. */
const passiveInFlight = new Set<string>();
let activeManualClips = 0;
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
  await recordPassiveFingerprint(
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
  const sync = await syncConfig(binding.connection, { force: true }).catch(
    () => null,
  );
  if (sync?.status !== "ok") return "disconnected";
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

const AUTO_ENROLL_FAIL_TTL_MS = 6 * 60 * 60_000;
const AUTO_ENROLL_FAIL_KEY = "autoEnrollFailed";
const autoEnrollInFlight = new Set<string>();

async function hasRecentAutoEnrollFailure(origin: string): Promise<boolean> {
  const stored = (await chrome.storage.session.get(AUTO_ENROLL_FAIL_KEY))[
    AUTO_ENROLL_FAIL_KEY
  ] as Record<string, number> | undefined;
  const failedAt = stored?.[origin];
  return (
    typeof failedAt === "number" &&
    Number.isFinite(failedAt) &&
    Date.now() - failedAt < AUTO_ENROLL_FAIL_TTL_MS
  );
}

async function recordAutoEnrollFailure(origin: string): Promise<void> {
  const now = Date.now();
  const stored = ((await chrome.storage.session.get(AUTO_ENROLL_FAIL_KEY))[
    AUTO_ENROLL_FAIL_KEY
  ] ?? {}) as Record<string, number>;
  const kept = Object.fromEntries(
    Object.entries(stored).filter(
      ([, at]) =>
        typeof at === "number" &&
        Number.isFinite(at) &&
        now - at < AUTO_ENROLL_FAIL_TTL_MS,
    ),
  );
  kept[origin] = now;
  await chrome.storage.session.set({ [AUTO_ENROLL_FAIL_KEY]: kept });
}

const LIVE_PROOF_TIMEOUT_MS = 3_000;

async function readLiveOrderProof(
  tabId: number,
  rawUrl: string,
  historyUrl: string,
  accountIdentityDigest?: string,
  documentId?: string,
) {
  const proofArgs: Parameters<typeof readEvidenceDocument> = [
    rawUrl,
    {
      kind: "enroll_order",
      ...(accountIdentityDigest ? { accountIdentityDigest } : {}),
    },
    false,
    "",
    isSharedCommercePage(historyUrl) ? historyUrl : null,
    null,
    true,
  ];
  const execute = chrome.scripting
    .executeScript({
      target: documentId ? { tabId, documentIds: [documentId] } : { tabId },
      func: readEvidenceDocument,
      args: proofArgs,
    })
    .then(([read]) => read ?? null)
    .catch(() => null);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      execute,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), LIVE_PROOF_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function autoEnrollStillAllowed(
  tabId: number,
  rawUrl: string,
  historyUrl: string,
  connection: Connection,
  grantId: string,
  state: ExtensionState,
  vendorAccount?: string,
  options: { alreadyEnrolled?: boolean } = {},
): Promise<boolean> {
  if (
    isUpdateActivating() ||
    activeManualClips > 0 ||
    state.paused ||
    !state.connection ||
    state.connection.refusedAt ||
    state.connection.signedOut ||
    !sameConnection(state.connection, connection) ||
    state.config?.config.grant.id !== grantId ||
    !state.config?.config.automaticSetup ||
    isDenied(historyUrl, state) ||
    onCubby(historyUrl, state.connection.origin)
  ) {
    return false;
  }
  const origin = new URL(historyUrl).origin;
  if (options.alreadyEnrolled) {
    if (
      vendorAccount &&
      ((await isOrderHistoryAccountOptedOut(vendorAccount)) ||
        (await isOrderHistoryManuallyPaused(vendorAccount)))
    ) {
      return false;
    }
  } else if (
    (await isOrderHistoryOptedOut(origin, vendorAccount)) ||
    (vendorAccount && (await isOrderHistoryManuallyPaused(vendorAccount)))
  ) {
    return false;
  }
  if (!(await hasHostPermission(historyUrl))) return false;
  const liveTab = await chrome.tabs.get(tabId).catch(() => null);
  return Boolean(
    liveTab &&
    !liveTab.incognito &&
    !liveTab.pendingUrl &&
    liveTab.url === rawUrl,
  );
}

async function maybeAutoResumeOrderHistory(
  tabId: number,
  rawUrl: string,
  profile: NonNullable<
    Awaited<ReturnType<typeof orderHistoryProfiles>>[number]
  >,
  connection: Connection,
  grantId: string,
  visibleOrderIds: readonly string[],
): Promise<void> {
  const digest = profile.accountIdentityDigest;
  if (
    (await isOrderHistoryAccountOptedOut(profile.vendorAccount)) ||
    (await isOrderHistoryManuallyPaused(profile.vendorAccount)) ||
    !(await canAutoResumeOrderHistory(grantId, digest))
  ) {
    return;
  }
  const proof = await readLiveOrderProof(
    tabId,
    rawUrl,
    profile.historyUrl,
    digest,
  );
  if (
    proof?.result?.kind !== "profile" ||
    proof.result.identity !== digest ||
    !proof.documentId
  ) {
    return;
  }
  if (proof.result.accountProof === "config") {
    const state = await readState();
    const knownHashes = new Set(state.config?.config.knownIndex.hashes ?? []);
    const overlap = await matchesKnownAccountOrders(
      knownHashes,
      profile.vendorAccount,
      visibleOrderIds,
      true,
    );
    if (!overlap.ok) return;
  }
  const documentId = proof.documentId;
  // A resumed profile is polled without another sync, so refresh policy first.
  if (!(await usableConnection())) return;
  const outcome = await updateOrderHistoryProfile(
    grantId,
    profile,
    "resume",
    async (live) => {
      if (
        !(await autoEnrollStillAllowed(
          tabId,
          rawUrl,
          profile.historyUrl,
          connection,
          grantId,
          live,
          profile.vendorAccount,
          { alreadyEnrolled: true },
        ))
      ) {
        return false;
      }
      const latest = await readLiveOrderProof(
        tabId,
        rawUrl,
        profile.historyUrl,
        digest,
        documentId,
      );
      if (
        latest?.result?.kind !== "profile" ||
        latest.result.identity !== digest
      ) {
        return false;
      }
      if (latest.result.accountProof === "config") {
        const knownHashes = new Set(
          live.config?.config.knownIndex.hashes ?? [],
        );
        const overlap = await matchesKnownAccountOrders(
          knownHashes,
          profile.vendorAccount,
          visibleOrderIds,
          true,
        );
        return overlap.ok;
      }
      return true;
    },
    { automatic: true },
  );
  if (outcome !== "updated") return;
  await appendActivity(
    connection,
    {
      key: `auto-resume:${profile.vendorAccount}`,
      kind: "background",
      at: new Date().toISOString(),
      title: `${new URL(profile.historyUrl).hostname} · Order checks resumed`,
      outcome: "saved",
      detail: "Signed-in account verified on visit.",
    },
    grantId,
  );
}

function canAttemptAutoEnroll(
  cached: ExtensionState,
  probe: PageBundle,
  probeInspection: PageInspection,
): {
  connection: Connection;
  grantId: string;
  visibleOrderIds: string[];
} | null {
  const connection = cached.connection;
  const grantId = cached.config?.config.grant.id;
  if (
    !supportsBrowserEvidence ||
    !cached.config?.config.automaticSetup ||
    !connection ||
    connection.refusedAt ||
    connection.signedOut ||
    !grantId ||
    cached.paused ||
    isUpdateActivating() ||
    activeManualClips > 0
  ) {
    return null;
  }
  const visibleOrderIds = probeInspection.visibleOrders.map(
    (row) => row.orderId,
  );
  if (
    probeInspection.kind !== "order_list" ||
    probe.challenge ||
    probeInspection.challenge ||
    probe.passiveContext?.multiRecordView ||
    visibleOrderIds.length < 1
  ) {
    return null;
  }
  return { connection, grantId, visibleOrderIds };
}

async function maybeAutoEnrollOrderHistory(
  tabId: number,
  rawUrl: string,
  cached: ExtensionState,
  probe: PageBundle,
  probeInspection: PageInspection,
): Promise<"retry_spa" | null> {
  const gate = canAttemptAutoEnroll(cached, probe, probeInspection);
  if (!gate) return null;
  const { connection, grantId, visibleOrderIds } = gate;

  const historyUrl = canonicalAutoHistoryUrl(rawUrl);
  if (!historyUrl) return null;
  const origin = new URL(historyUrl).origin;

  const profiles = await orderHistoryProfiles(grantId);
  const exact = profiles.find((entry) => entry.historyUrl === historyUrl);
  if (exact) {
    if (await evidencePaused(grantId, exact.accountIdentityDigest)) {
      await maybeAutoResumeOrderHistory(
        tabId,
        rawUrl,
        exact,
        connection,
        grantId,
        visibleOrderIds,
      );
    }
    return null;
  }
  if (await isOrderHistoryOptedOut(origin)) return null;
  if (profiles.some((entry) => new URL(entry.historyUrl).origin === origin)) {
    return null;
  }
  if (
    autoEnrollInFlight.has(origin) ||
    (await hasRecentAutoEnrollFailure(origin))
  ) {
    return null;
  }

  autoEnrollInFlight.add(origin);
  try {
    const proof = await readLiveOrderProof(tabId, rawUrl, historyUrl);
    if (!proof?.result) return "retry_spa";
    if (proof.result.kind === "refused") {
      return proof.result.reason === "identity" ? "retry_spa" : null;
    }
    if (
      proof.result.kind !== "profile" ||
      !proof.result.identity ||
      !proof.documentId
    ) {
      return "retry_spa";
    }
    const identity = proof.result.identity;
    const documentId = proof.documentId;
    const configOnly = proof.result.accountProof === "config";

    // The settled page may have used an older config; recheck before sending.
    if (
      !(await usableConnection()) ||
      !(await autoEnrollStillAllowed(
        tabId,
        rawUrl,
        historyUrl,
        connection,
        grantId,
        await readState(),
      ))
    ) {
      return null;
    }
    const context = await cubby<PageContext>(connection, "context", {
      body: { url: `${origin}/` },
      expectedGrantId: grantId,
    }).catch(() => null);
    if (!context?.ok) return null;
    const vendorAccount = context.body.vendorAccount?.shortcode;
    if (
      !vendorAccount ||
      (await isOrderHistoryOptedOut(origin, vendorAccount)) ||
      (await isOrderHistoryManuallyPaused(vendorAccount))
    ) {
      await recordAutoEnrollFailure(origin);
      return null;
    }

    const latestState = await readState();
    const knownHashes = new Set(
      latestState.config?.config.knownIndex.hashes ?? [],
    );
    const overlap = await matchesKnownAccountOrders(
      knownHashes,
      vendorAccount,
      visibleOrderIds,
      configOnly,
    );
    if (!overlap.ok) {
      await recordAutoEnrollFailure(origin);
      return null;
    }

    const parsedProfile = browserHistoryProfile.safeParse({
      vendorAccount,
      historyUrl,
      accountIdentityDigest: identity,
    });
    if (!parsedProfile.success) {
      await recordAutoEnrollFailure(origin);
      return null;
    }
    const profile = parsedProfile.data;
    const outcome = await updateOrderHistoryProfile(
      grantId,
      profile,
      "enroll",
      async (live) => {
        if (
          !(await autoEnrollStillAllowed(
            tabId,
            rawUrl,
            historyUrl,
            connection,
            grantId,
            live,
            vendorAccount,
          ))
        ) {
          return false;
        }
        const latest = await readLiveOrderProof(
          tabId,
          rawUrl,
          historyUrl,
          undefined,
          documentId,
        );
        return (
          latest?.result?.kind === "profile" &&
          latest.result.identity === identity
        );
      },
      { automatic: true },
    );
    if (outcome === "updated") {
      await appendActivity(
        connection,
        {
          key: `auto-enroll:${vendorAccount}`,
          kind: "background",
          at: new Date().toISOString(),
          title: `${new URL(historyUrl).hostname} · Order checks turned on`,
          outcome: "saved",
          detail: "Turned on automatically from your signed-in order history.",
        },
        grantId,
      );
    }
    return null;
  } finally {
    autoEnrollInFlight.delete(origin);
  }
}

/**
 * Evaluates a settled HTTPS tab locally first (zero network traffic on
 * ordinary pages):
 * - Updates the offline `✓` badge from `knownIndex`.
 * - Runs a cheap `"probe"` DOM read + deterministic Rust `PassiveDecision`
 *   (no site blocklists).
 * - `"suggest"` lights a local `+` badge (zero network).
 * - `"capture"` upgrades to a full `"evidence"` read, re-verifies eligibility,
 *   ETag-revalidates config, and clips.
 */
async function onPageSettled(
  tabId: number,
  expectedUrl?: string,
): Promise<{ url: string; domSignature?: string } | null> {
  await runnerReady;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const url = tab?.url;
  if (!url || tab.incognito || tab.status !== "complete" || tab.pendingUrl)
    return null;
  if (expectedUrl !== undefined && url !== expectedUrl) return null;
  const { runner } = await readSession();
  if (runner?.tabId === tabId || isEvidenceRunnerTab(tabId)) return null;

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
    // Cached config is missing or stale; refresh via ETag BEFORE reading the
    // DOM so policy changes apply. Paths that send data revalidate again.
    const live = await usableConnection();
    if (!live) return null;
    cached = await readState();
  }
  if (!passiveAllowed(cached, url)) return null;
  if (!(await hasHostPermission(url))) return null;

  const probe = await readBundle(tabId, "probe").catch(() => null);
  if (!probe) return null;
  const probeInspection = await inspectBundle(probe);
  const decision = probeInspection.passiveDecision;

  if (decision.action !== "capture") {
    if (decision.action === "suggest" && !isKnown) {
      await applyTabBadge(
        tabId,
        "order",
        "Looks like an order — save it to Cubby",
      );
    }
    const autoEnroll = await maybeAutoEnrollOrderHistory(
      tabId,
      url,
      cached,
      probe,
      probeInspection,
    ).catch(() => null);
    // Only wait for SPA hydration when the page is still an incomplete shell,
    // an order page that hasn't finished rendering its receipt details, or an
    // order-history page waiting for its account proof to render.
    const mayHydrateOrder =
      autoEnroll === "retry_spa" ||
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

  // Confirmed qualifying receipt locally — now ETag-revalidate consent/deny-list
  // fresh from Cubby before doing a full evidence read or staging any media.
  const connection = await usableConnection({ force: true });
  if (!connection || onCubby(url, connection.origin)) return null;
  const binding = await passiveBinding(connection);
  if (!binding) return null;
  if (!passiveAllowed(await readState(), url)) return null;

  const bundle = await readBundle(tabId, "evidence").catch(() => null);
  if (!bundle) return null;
  const inspection = await inspectBundle(bundle);
  if (
    inspection.passiveDecision.action !== "capture" ||
    !inspection.orderId ||
    !showsOrder(inspection, decision.orderId)
  ) {
    return null;
  }

  const fingerprint = await receiptFingerprint(inspection);
  if (!fingerprint || !(await claimFingerprint(fingerprint))) return null;
  const orderId = inspection.orderId;
  try {
    const now = await chrome.tabs.get(tabId).catch(() => null);
    if (now?.url !== url) return null;
    const result = await clipBundle(connection, tabId, bundle, {
      destination: "order",
      intent: "save",
      trigger: "passive",
      connection,
      expectedGrantId: binding.grantId,
      expectedHost: hostOf(url),
      expectedOrderId: orderId,
      stillValid: () => passiveStillValid(binding, tabId, url, orderId),
    });
    if (result.ok) await recordFingerprint(fingerprint, binding.grantId);
    await setBadge(tabId, result.ok);
  } finally {
    passiveInFlight.delete(fingerprint);
  }
  return null;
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
  cancelSettling(tabId);
  tabGeneration.delete(tabId);
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  const deniedSignature = (value: unknown) => {
    const config = (value as CachedConfig | undefined)?.config;
    if (!config) return "";
    return JSON.stringify([
      config.settings.deniedDomains,
      config.knownIndex.hashes.length,
    ]);
  };
  const policyChanged =
    Boolean(changes["config"]?.newValue) &&
    deniedSignature(changes["config"]?.oldValue) !==
      deniedSignature(changes["config"]?.newValue);
  const resumed = changes["paused"]?.newValue === false;
  if (!policyChanged && !resumed) return;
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

chrome.permissions.onAdded.addListener(() => {
  void refreshConfig().catch(() => {});
});
chrome.permissions.onRemoved.addListener(() => {
  void refreshConfig().catch(() => {});
});

async function detect(tabId: number): Promise<Detected | null> {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const state = await readState();
  if (!tab?.url || tab.incognito || isDenied(tab.url, state)) return null;
  if (/\.pdf$/iu.test(new URL(tab.url).pathname)) return null;
  const bundle = await readBundle(tabId, "context").catch(() => null);
  if (!bundle) return null;
  const inspection = await inspectBundle(bundle);
  if (inspection.challenge) {
    return {
      kind: "page",
      title: "",
      pageUrl: bundle.pageUrl,
      canonicalUrl: null,
      identifiers: [],
      image: null,
      orderId: null,
      candidateOrderIds: [],
      orderLocatorUrl: null,
      passiveDecision: inspection.passiveDecision,
      challenge: true,
    };
  }
  // Route competing order IDs to the account Pi action. Never send
  // speculative candidates, a receipt snippet or a private path in context.
  if (inspection.kind === "order" && reviewKind(inspection) === "order_list") {
    return {
      kind: "order_list",
      title: bundle.title,
      pageUrl: bundle.pageUrl,
      canonicalUrl: null,
      identifiers: [],
      image: null,
      orderId: null,
      candidateOrderIds: [],
      orderLocatorUrl: null,
      passiveDecision: inspection.passiveDecision,
      ...(bundle.passiveContext?.multiRecordView ? { multiRecord: true } : {}),
    };
  }
  // Only include a short text snippet for recognized commerce/recipe pages;
  // generic web apps and multi-record views (mail, docs, portals, statements)
  // never transmit snippets or auto-context payloads.
  const multiRecord = Boolean(bundle.passiveContext?.multiRecordView);
  const allowSnippet =
    !multiRecord &&
    (inspection.kind === "product" ||
      inspection.kind === "recipe" ||
      inspection.kind === "order" ||
      inspection.identifiers.length > 0);
  const snippet = allowSnippet
    ? bundle.compactText.replace(/\s+/gu, " ").trim().slice(0, 600)
    : "";
  const visibleOrderIds =
    inspection.kind === "order_list" &&
    (!multiRecord ||
      (bundle.passiveContext?.orderGrid &&
        inspection.visibleOrders.length >= 2))
      ? inspection.visibleOrders.map((row) => row.orderId).slice(0, 60)
      : [];
  return {
    kind: inspection.kind,
    title: bundle.title,
    pageUrl: bundle.pageUrl,
    canonicalUrl: isHttpsUrl(bundle.canonicalUrl) ? bundle.canonicalUrl : null,
    identifiers: inspection.identifiers,
    image: bundle.candidateImageUrls[0] ?? null,
    orderId: inspection.orderId,
    candidateOrderIds: inspection.candidateOrderIds,
    orderLocatorUrl: inspection.orderLocatorUrl,
    ...(visibleOrderIds.length ? { visibleOrderIds } : {}),
    ...(bundle.pagePrice !== undefined ? { pagePrice: bundle.pagePrice } : {}),
    ...(bundle.pageCurrency ? { pageCurrency: bundle.pageCurrency } : {}),
    passiveDecision: inspection.passiveDecision,
    ...(snippet ? { snippet } : {}),
    ...(multiRecord ? { multiRecord: true } : {}),
  };
}

/** Builds a readable debug snapshot of what Cubby parses from `tabId`. */
async function inspectDebug(tabId: number): Promise<DebugSnapshot | null> {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const state = await readState();
  if (!tab?.url || tab.incognito || isDenied(tab.url, state)) return null;
  // Project the same visible references as a command on this page. Local
  // diagnostics have no lease and cannot follow any of them.
  const bundle = await readBundle(
    tabId,
    "diagnostics",
    null,
    undefined,
    tab.url,
  ).catch(() => null);
  if (!bundle) return null;
  const inspection = await inspectBundle(bundle);
  const pageReviewKind = reviewKind(inspection);
  const evidenceAccess = await inspectEvidenceAccess(
    tabId,
    tab.url,
    pageReviewKind,
  );
  const { links: navigation, visibleOrders } = observationNavigation(
    bundle,
    inspection,
    state,
    bundle.pageUrl,
  );
  const blocks = bundle.evidenceDoc?.blocks ?? [];
  const links = bundle.evidenceDoc?.links ?? [];
  const docImages = bundle.evidenceDoc?.images ?? [];
  const evidencePreview = blocks
    .slice(0, 80)
    .map((block) => {
      const tags = [
        block.groupId ? `#${block.groupId}` : null,
        block.collapsed ? "collapsed" : null,
        block.linkIds?.length ? `links:${block.linkIds.join(",")}` : null,
        block.imageIds?.length ? `imgs:${block.imageIds.join(",")}` : null,
      ]
        .filter(Boolean)
        .join(" ");
      return `[${block.id}${tags ? " " + tags : ""}] ${block.text}`;
    })
    .join("\n")
    .slice(0, 6_000);
  const images = bundle.candidateImageUrls.slice(0, 6).flatMap((raw, index) => {
    const url = bareUrl(raw);
    const meta = bundle.candidateImageMetadata?.[index];
    return url
      ? [
          {
            url,
            width: meta?.width ?? 0,
            height: meta?.height ?? 0,
            source: meta?.source ?? "candidate",
          },
        ]
      : [];
  });
  return {
    ...evidenceAccess,
    title: bundle.title,
    pageUrl: bundle.pageUrl,
    canonicalUrl: isHttpsUrl(bundle.canonicalUrl) ? bundle.canonicalUrl : null,
    kind: inspection.kind,
    orderId: inspection.orderId,
    candidateOrderIds: inspection.candidateOrderIds,
    orderLocatorUrl: inspection.orderLocatorUrl,
    receiptSignals: inspection.receiptSignals,
    checkoutForm: inspection.checkoutForm,
    challenge: inspection.challenge,
    conflictingOrderIds: inspection.conflictingOrderIds,
    identifiers: inspection.identifiers,
    visibleOrderCount: inspection.visibleOrders.length,
    linkedOrderCount: visibleOrders.length,
    evidenceGroupCount: new Set(
      blocks.map((block) => block.groupId).filter(Boolean),
    ).size,
    compactTextChars: bundle.compactText.length,
    evidenceBlockCount: blocks.length,
    evidenceLinkCount: links.length,
    reviewKind: pageReviewKind,
    navigationLinkCount: navigation.length,
    navigationDiagnostics: bundle.navigationDiagnostics,
    anchoredLinkCount: navigation.filter(
      (link) => link.textOffset !== undefined,
    ).length,
    evidenceImageCount: docImages.length,
    images,
    evidencePreview,
    compactTextPreview: bundle.compactText.slice(0, 4_000),
  };
}

type BridgeResponse =
  | { ok: true; data: unknown }
  | { ok: false; error: string; needsHuman?: boolean; deferred?: boolean };

async function bridgeCaptureUrl(
  data: Record<string, unknown>,
): Promise<BridgeResponse> {
  const url = typeof data["url"] === "string" ? data["url"] : "";
  const destRaw = data["destination"];
  const destination: ClipDestination =
    destRaw === "order" ||
    destRaw === "product" ||
    destRaw === "recipe" ||
    destRaw === "auto"
      ? destRaw
      : "auto";
  const intentRaw = data["intent"];
  const intent: ClipIntent | undefined =
    intentRaw === "save" || intentRaw === "itemize" || intentRaw === "enrich"
      ? intentRaw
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

async function originMismatchError(
  senderOrigin: string | null,
): Promise<BridgeResponse | null> {
  if (senderOrigin === null) return null;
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

async function handleBridgeLocalInspect(
  command: "inspectActiveTab" | "inspectUrl",
  data: Record<string, unknown>,
  senderOrigin: string | null,
): Promise<BridgeResponse> {
  if (senderOrigin !== null)
    return { ok: false, error: "Not permitted from web pages." };
  if (command === "inspectActiveTab") {
    const [tab] = await chrome.tabs.query({
      active: true,
      currentWindow: true,
    });
    if (tab?.id === undefined)
      return { ok: false, error: "No active tab found." };
    const state = await readState();
    if (isCubbyOrigin(tab.url, state.connection))
      return { ok: false, error: "Active tab is Cubby itself." };
    const snapshot = await inspectDebug(tab.id);
    if (!snapshot) return { ok: false, error: "Active tab is unreadable." };
    return { ok: true, data: snapshot };
  }
  const url = typeof data["url"] === "string" ? data["url"] : "";
  if (!url) return { ok: false, error: "Missing url." };
  const result = await inspectUrlInBackground(
    url,
    inspectDebug,
    data["corpus"] === true,
    data["archive"] === true,
  );
  return result.ok
    ? { ok: true, data: result }
    : { ok: false, error: result.message };
}

async function inspectChecks(
  senderOrigin: string | null,
): Promise<BridgeResponse> {
  if (senderOrigin !== null)
    return { ok: false, error: "Not permitted from web pages." };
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
  const orders = await Promise.all(
    (await orderHistoryProfiles(grantId)).map(async (entry) => ({
      origin: new URL(entry.historyUrl).origin,
      enrollment: "history" as const,
      status: await orderCheckAccess(grantId, state, entry),
    })),
  );
  const current = await readState();
  if (
    !sameConnection(current.connection, connection) ||
    current.connection?.refusedAt ||
    current.connection?.signedOut ||
    current.config?.config.grant.id !== grantId
  )
    return disconnected;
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
      orders,
      sites: sites.map(({ origin, status }) => ({ origin, status })),
    },
  };
}

/** Handles typed commands from the Cubby web app bridge or local native host. */
async function handleBridgeCommand(
  command: string,
  payload: unknown,
  senderOrigin: string | null,
): Promise<BridgeResponse> {
  const data =
    payload && typeof payload === "object"
      ? (payload as Record<string, unknown>)
      : {};
  const runningVersion = runningExtensionVersion();

  switch (command) {
    case "nudgeSync": {
      const state = await readState();
      if (
        state.connection &&
        !state.connection.refusedAt &&
        (!senderOrigin || state.connection.origin === senderOrigin) &&
        (state.connection.signedOut || !state.config)
      ) {
        await refreshConfig().catch(() => false);
      }
      return { ok: true, data: { synced: true } };
    }

    case "ping": {
      let state = await readState();
      if (
        state.connection &&
        !state.connection.refusedAt &&
        (!senderOrigin || state.connection.origin === senderOrigin) &&
        (state.connection.signedOut || !state.config)
      ) {
        await refreshConfig().catch(() => false);
        state = await readState();
      }
      const config = state.config?.config ?? null;
      const active = Boolean(
        state.connection &&
        !state.connection.refusedAt &&
        !state.connection.signedOut &&
        config,
      );
      const originMatches =
        senderOrigin === null ||
        !state.connection ||
        state.connection.origin === senderOrigin;
      if (!originMatches) {
        return {
          ok: true,
          data: {
            installed: true,
            version: runningVersion,
            connected: false,
            origin: null,
            grantId: null,
            deviceLabel: null,
            memberName: null,
            paused: false,
            deniedDomains: [],
          },
        };
      }
      return {
        ok: true,
        data: {
          installed: true,
          version: runningVersion,
          connected: active,
          origin: state.connection?.origin ?? null,
          grantId: config?.grant.id ?? null,
          deviceLabel:
            state.connection?.deviceLabel ?? config?.grant.deviceLabel ?? null,
          memberName: config?.member.name ?? null,
          paused: state.paused,
          deniedDomains: config?.settings.deniedDomains ?? [],
        },
      };
    }

    case "wakeAgentCommands": {
      const denied = await originMismatchError(senderOrigin);
      if (denied) return denied;
      wakeAgentCommandsBurst(90_000);
      await ensureCaptureAlarms().catch(() => {});
      return { ok: true, data: { polling: true } };
    }

    case "captureUrl": {
      const denied = await originMismatchError(senderOrigin);
      if (denied) return denied;
      return bridgeCaptureUrl(data);
    }

    case "archiveChunk": {
      const chunk = senderOrigin === null ? await archiveChunk(data) : null;
      return chunk
        ? { ok: true, data: chunk }
        : { ok: false, error: "Archive unavailable." };
    }
    case "inspectChecks":
      return inspectChecks(senderOrigin);

    case "inspectActiveTab":
    case "inspectUrl":
      return handleBridgeLocalInspect(command, data, senderOrigin);

    case "activateUpdate":
      return handleBridgeActivateUpdate(senderOrigin);

    case "enrollOrderHistory":
      return senderOrigin === null
        ? enrollOrderHistoryInBackground(data, detect)
        : {
            ok: false,
            error: "Only the local native host can enroll order history.",
          };

    default:
      return { ok: false, error: `Unknown bridge command: ${command}` };
  }
}

async function handleBridgeActivateUpdate(
  senderOrigin: string | null,
): Promise<BridgeResponse> {
  if (senderOrigin !== null) {
    return {
      ok: false,
      error: "Only the local native host can activate updates.",
    };
  }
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
      void handleBridgeCommand(command, msg?.["payload"], null)
        .then((res) => {
          try {
            const reply = { id, ...res };
            const payload = msg?.["payload"] as Record<string, unknown> | null;
            if (
              command === "inspectUrl" &&
              payload?.["corpus"] === true &&
              new TextEncoder().encode(
                JSON.stringify(reply).replace(/[<>&\u2028\u2029]/gu, "______"),
              ).length > MAX_NATIVE_FRAME_BYTES
            ) {
              port.postMessage({
                id,
                ok: false,
                error:
                  "Corpus response exceeded the native message size limit.",
              });
            } else {
              port.postMessage(reply);
            }
          } catch {
            // Port closed while processing.
          }
        })
        .catch((error: unknown) => {
          try {
            port.postMessage({
              id,
              ok: false,
              error: error instanceof Error ? error.message : "Host error.",
            });
          } catch {
            // Port closed.
          }
        });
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
  const denied = [
    ...(state.config?.config.effectiveDeniedDomains ?? []),
    ...(state.config?.config.settings.deniedDomains ?? []),
  ];
  if (safeOrderDetailUrl(parsed.href, parsed.href, denied)) {
    return parsed.href;
  }
  return bareUrl(parsed.href) ?? undefined;
}

async function resolvePopupGrant(
  connection: Connection,
  expectedGrantId?: string,
): Promise<
  | {
      ok: true;
      grantId: string;
      state: Awaited<ReturnType<typeof readState>>;
    }
  | { ok: false; message: string }
> {
  const state = await readState();
  const grantId = state.config?.config.grant.id ?? null;
  if (
    state.paused ||
    !sameConnection(state.connection, connection) ||
    state.connection?.refusedAt ||
    state.connection?.signedOut ||
    !grantId
  ) {
    return { ok: false, message: "Sign in to Cubby first." };
  }
  if (expectedGrantId && expectedGrantId !== grantId) {
    return { ok: false, message: "Cubby account changed." };
  }
  return { ok: true, grantId, state };
}

async function startPopupInvestigate(
  request: Extract<WorkerRequest, { type: "investigate" }>,
): Promise<
  { ok: true; run: InvestigateResponse } | { ok: false; message: string }
> {
  const connection = await usableConnection();
  if (!connection) return { ok: false, message: "Sign in to Cubby first." };
  const bound = await resolvePopupGrant(connection, request.expectedGrantId);
  if (!bound.ok) return bound;
  const initiatingGrantId = bound.grantId;
  const state = bound.state;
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
            request.reconciliation,
            request.includedOnly,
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
  const initialObservation =
    !repeat && request.tabId !== undefined
      ? await buildSeedObservationForTab(
          connection,
          request.tabId,
          safeUrl,
          initiatingGrantId,
        ).catch(() => null)
      : null;
  const postBound = await resolvePopupGrant(connection, initiatingGrantId);
  if (!postBound.ok) return postBound;
  const body = {
    targetKind: request.targetKind,
    shortcode: request.shortcode,
    ...(request.reconciliation && { reconciliation: request.reconciliation }),
    ...(request.includedOnly && { includedOnly: true }),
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
  const res = await cubby<InvestigateResponse>(connection, "investigate", {
    method: "POST",
    body,
    expectedGrantId: initiatingGrantId,
  }).catch(() => null);
  if (!res) return { ok: false, message: "Cubby unreachable." };
  if (res.revoked) return { ok: false, message: "This browser was disabled." };
  if (res.signedOut) return { ok: false, message: "Sign in to Cubby first." };
  if (!res.ok)
    return {
      ok: false,
      message: res.body.message ?? "Couldn’t start investigation.",
    };
  const safeImageUrl =
    request.imageUrl && isHttpsUrl(request.imageUrl)
      ? bareUrl(request.imageUrl)
      : null;
  await upsertActiveRun(
    {
      runShortcode: res.body.runShortcode,
      runUrl: res.body.runUrl,
      targetLabel: request.targetLabel,
      targetKind: request.targetKind,
      targetShortcode: request.shortcode,
      ...(seedScope && (initialObservation || repeat) ? { seedScope } : {}),
      ...(safeImageUrl ? { imageUrl: safeImageUrl } : {}),
      startedAt: Date.now(),
    },
    initiatingGrantId,
  );
  wakeAgentCommandsBurst(90_000);
  return { ok: true, run: res.body };
}

async function readPopupRunStatus(
  runShortcode: string,
): Promise<RunStatusResponse | null> {
  const { connection, paused, config } = await readState();
  const initiatingGrantId = config?.config.grant.id ?? null;
  if (
    !connection ||
    connection.refusedAt ||
    connection.signedOut ||
    !initiatingGrantId
  )
    return null;
  const res = await cubby<RunStatusResponse>(
    connection,
    `runs/${encodeURIComponent(runShortcode)}`,
    { expectedGrantId: initiatingGrantId },
  ).catch(() => null);
  if (!res?.ok) return null;
  if (res.body.status === "running" && !paused) {
    wakeAgentCommandsBurst(30_000);
  } else if (res.body.status !== "running") {
    await releaseFinishedRun(runShortcode, initiatingGrantId);
    await markActiveRunTerminal(runShortcode, initiatingGrantId);
  }
  return res.body;
}

async function decidePopupRunProposal(
  runShortcode: string,
  decision: RunDecisionRequest,
  expectedGrantId?: string,
): Promise<
  { ok: true; result: RunDecisionResponse } | { ok: false; message: string }
> {
  const connection = await usableConnection();
  if (!connection)
    return { ok: false, message: "Cubby is paused or disconnected." };
  const bound = await resolvePopupGrant(connection, expectedGrantId);
  if (!bound.ok) return bound;
  const res = await cubby<RunDecisionResponse>(
    connection,
    `runs/${encodeURIComponent(runShortcode)}/decision`,
    { method: "POST", body: decision, expectedGrantId: bound.grantId },
  ).catch(() => null);
  if (!res) return { ok: false, message: "Cubby unreachable." };
  if (res.revoked) return { ok: false, message: "Reconnect in Cubby." };
  if (!res.ok)
    return {
      ok: false,
      message: res.body.message ?? "Could not record proposal decision.",
    };
  wakeAgentCommandsBurst(60_000);
  return { ok: true, result: res.body };
}

async function respondPopupIntervention(
  runShortcode: string,
  intervention: RunInterventionRequest,
  expectedGrantId?: string,
): Promise<
  { ok: true; result: RunInterventionResponse } | { ok: false; message: string }
> {
  const connection = await usableConnection();
  if (!connection)
    return { ok: false, message: "Cubby is paused or disconnected." };
  const bound = await resolvePopupGrant(connection, expectedGrantId);
  if (!bound.ok) return bound;
  const res = await cubby<RunInterventionResponse>(
    connection,
    `runs/${encodeURIComponent(runShortcode)}/intervention`,
    { method: "POST", body: intervention, expectedGrantId: bound.grantId },
  ).catch(() => null);
  if (!res) return { ok: false, message: "Cubby unreachable." };
  if (res.revoked) return { ok: false, message: "Reconnect in Cubby." };
  if (!res.ok)
    return {
      ok: false,
      message: res.body.message ?? "Could not continue investigation.",
    };
  wakeAgentCommandsBurst(90_000);
  return { ok: true, result: res.body };
}

async function undoPopupRunProposal(
  runShortcode: string,
  undo: RunUndoRequest,
  expectedGrantId?: string,
): Promise<
  { ok: true; result: RunUndoResponse } | { ok: false; message: string }
> {
  const connection = await usableConnection();
  if (!connection)
    return { ok: false, message: "Cubby is paused or disconnected." };
  const bound = await resolvePopupGrant(connection, expectedGrantId);
  if (!bound.ok) return bound;
  const res = await cubby<RunUndoResponse>(
    connection,
    `runs/${encodeURIComponent(runShortcode)}/undo`,
    { method: "POST", body: undo, expectedGrantId: bound.grantId },
  ).catch(() => null);
  if (!res) return { ok: false, message: "Cubby unreachable." };
  if (res.revoked) return { ok: false, message: "Reconnect in Cubby." };
  if (!res.ok)
    return {
      ok: false,
      message: res.body.message ?? "Could not undo changes.",
    };
  return { ok: true, result: res.body };
}

async function activeCaptureTab(tabId: number) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab?.active || tab.incognito || !tab.url || tab.pendingUrl) return null;
  return { ...tab, url: tab.url };
}

async function attachPopupRunScreenshot(
  runShortcode: string,
  tabId: number,
  note?: string,
  expectedGrantId?: string,
): Promise<
  { ok: true; result: RunScreenshotResponse } | { ok: false; message: string }
> {
  const connection = await usableConnection();
  if (!connection)
    return { ok: false, message: "Cubby is paused or disconnected." };
  if (typeof chrome.tabs.captureVisibleTab !== "function") {
    return { ok: false, message: "Screenshot capture is unavailable." };
  }
  const initialBound = await resolvePopupGrant(connection, expectedGrantId);
  if (!initialBound.ok) return initialBound;
  const initiatingGrantId = initialBound.grantId;
  let state = initialBound.state;
  if (!isConfigFresh(state.config)) {
    const synced = await refreshConfig();
    if (!synced) {
      return {
        ok: false,
        message: "Could not refresh Cubby settings before capture.",
      };
    }
    const refreshedBound = await resolvePopupGrant(
      connection,
      initiatingGrantId,
    );
    if (!refreshedBound.ok) return refreshedBound;
    state = refreshedBound.state;
  }
  const tab = await activeCaptureTab(tabId);
  if (!tab) {
    return { ok: false, message: "Switch to the page tab you want to attach." };
  }
  if (
    !isHttpsUrl(tab.url) ||
    isDenied(tab.url, state) ||
    onCubby(tab.url, connection.origin)
  ) {
    return {
      ok: false,
      message: "Screenshots can only be attached from allowed store pages.",
    };
  }
  const detected = await detect(tabId).catch(() => null);
  if (!detected || !isHttpsUrl(detected.pageUrl)) {
    return { ok: false, message: "Could not read this page before capture." };
  }
  if (detected.challenge || detected.multiRecord) {
    return {
      ok: false,
      message: "Skipped screenshot on sign-in or inbox page.",
    };
  }
  let dataUrl = await chrome.tabs
    .captureVisibleTab(tab.windowId, { format: "jpeg", quality: 82 })
    .catch(() => null);
  if (dataUrl && dataUrl.length > 2_700_000) {
    dataUrl = await chrome.tabs
      .captureVisibleTab(tab.windowId, { format: "jpeg", quality: 60 })
      .catch(() => null);
  }
  if (
    !dataUrl ||
    !dataUrl.startsWith("data:image/") ||
    dataUrl.length > 2_750_000
  ) {
    return {
      ok: false,
      message: "Could not capture a screenshot of this tab.",
    };
  }
  const postTab = await chrome.tabs.get(tabId).catch(() => null);
  const postState = await readState();
  if (
    !postTab?.active ||
    postTab.incognito ||
    postTab.url !== tab.url ||
    postTab.pendingUrl ||
    postState.paused ||
    postState.connection?.origin !== connection.origin ||
    postState.connection?.installationId !== connection.installationId ||
    postState.connection?.refusedAt ||
    postState.connection?.signedOut ||
    postState.config?.config.grant.id !== initiatingGrantId ||
    isDenied(postTab.url, postState)
  ) {
    return {
      ok: false,
      message: "Tab changed while capturing screenshot; try again.",
    };
  }
  const body: RunScreenshotRequest = {
    pageUrl: detected.pageUrl,
    ...(detected.title || tab.title
      ? { title: (detected.title || tab.title || "").slice(0, 200) }
      : {}),
    dataUrl,
    ...(note?.trim() ? { note: note.trim().slice(0, 240) } : {}),
  };
  const res = await cubby<RunScreenshotResponse>(
    connection,
    `runs/${encodeURIComponent(runShortcode)}/screenshot`,
    {
      method: "POST",
      body,
      expectedGrantId: initiatingGrantId,
      timeout: 30_000,
    },
  ).catch(() => null);
  if (!res) return { ok: false, message: "Cubby unreachable." };
  if (res.revoked) return { ok: false, message: "Reconnect in Cubby." };
  if (!res.ok)
    return {
      ok: false,
      message: res.body.message ?? "Could not attach screenshot.",
    };
  return { ok: true, result: res.body };
}

async function searchCubbyFromPopup(
  query: string,
  expectedOrigin: string,
  expectedInstallationId: string,
  limit = 8,
  kinds?: Array<
    "product" | "recipe" | "project" | "task" | "location" | "purchase"
  >,
  expectedGrantId?: string,
): Promise<SearchResponse | null> {
  const { connection, config } = await readState();
  const grantId = config?.config.grant.id ?? null;
  if (
    !connection ||
    connection.refusedAt ||
    connection.signedOut ||
    connection.origin !== expectedOrigin ||
    connection.installationId !== expectedInstallationId ||
    !grantId ||
    (expectedGrantId && expectedGrantId !== grantId)
  )
    return null;
  const trimmed = query.trim();
  if (!trimmed) return { results: [] };
  const res = await cubby<SearchResponse>(connection, "search", {
    method: "POST",
    body: {
      query: trimmed,
      limit,
      ...(kinds?.length ? { kinds } : {}),
    },
    expectedGrantId: grantId,
  }).catch(() => null);
  return res?.ok ? res.body : null;
}

async function runPopupQuickAction(
  action: QuickActionRequest,
  expectedGrantId?: string,
): Promise<
  { ok: true; result: QuickActionResponse } | { ok: false; message: string }
> {
  const connection = await usableConnection();
  if (!connection)
    return { ok: false, message: "Cubby is paused or disconnected." };
  const bound = await resolvePopupGrant(connection, expectedGrantId);
  if (!bound.ok) return bound;
  const res = await cubby<QuickActionResponse>(connection, "quick-action", {
    method: "POST",
    body: action,
    expectedGrantId: bound.grantId,
  }).catch(() => null);
  if (!res) return { ok: false, message: "Cubby unreachable." };
  if (res.revoked) return { ok: false, message: "Reconnect in Cubby." };
  if (!res.ok)
    return {
      ok: false,
      message: res.body.message ?? "Quick action failed.",
    };
  return { ok: true, result: res.body };
}

async function runPopupStatementDiff(request: {
  tabId?: number;
  expectedUrl?: string;
  expectedGrantId?: string;
  accountShortcode?: string;
  signMode?: "auto" | "card" | "depository";
}): Promise<
  { ok: true; result: StatementDiffResponse } | { ok: false; message: string }
> {
  const connection = await usableConnection();
  if (!connection)
    return { ok: false, message: "Cubby is paused or disconnected." };
  let state = await readState();
  if (!isConfigFresh(state.config)) {
    await refreshConfig();
    state = await readState();
  }
  const initiatingGrantId = state.config?.config.grant.id ?? null;
  if (
    state.paused ||
    !sameConnection(state.connection, connection) ||
    state.connection?.refusedAt ||
    state.connection?.signedOut ||
    !initiatingGrantId
  ) {
    return { ok: false, message: "Cubby is paused or disconnected." };
  }
  if (
    request.expectedGrantId &&
    request.expectedGrantId !== initiatingGrantId
  ) {
    return { ok: false, message: "Cubby account changed." };
  }

  let transactions: ExtractedStatementRow[] = [];
  let sourceTabUrl: string | null = null;
  if (request.accountShortcode && request.tabId !== undefined) {
    const tab = await activeCaptureTab(request.tabId);
    if (
      !tab ||
      (request.expectedUrl && tab.url !== request.expectedUrl) ||
      !isHttpsUrl(tab.url) ||
      onCubby(tab.url, connection.origin) ||
      isDenied(tab.url, state)
    ) {
      return {
        ok: false,
        message: "Cubby cannot read transactions from this tab.",
      };
    }
    sourceTabUrl = tab.url;
    try {
      const injected = await chrome.scripting.executeScript({
        target: { tabId: request.tabId },
        func: extractVisibleStatementRows,
      });
      const rows = injected?.[0]?.result;
      if (Array.isArray(rows)) {
        transactions = rows.slice(0, 150);
      }
    } catch {
      return {
        ok: false,
        message: "Could not read visible transactions from this page.",
      };
    }
    const postTab = await chrome.tabs.get(request.tabId).catch(() => null);
    if (
      !postTab?.active ||
      !postTab.url ||
      postTab.pendingUrl ||
      postTab.url !== sourceTabUrl
    ) {
      return {
        ok: false,
        message: "Page navigated during extraction; nothing was sent.",
      };
    }
  }

  const postState = await readState();
  if (
    postState.paused ||
    !sameConnection(postState.connection, connection) ||
    postState.connection?.refusedAt ||
    postState.connection?.signedOut ||
    postState.config?.config.grant.id !== initiatingGrantId ||
    (sourceTabUrl && isDenied(sourceTabUrl, postState))
  ) {
    return { ok: false, message: "Cubby is paused or account changed." };
  }

  const body: StatementDiffRequest = {
    ...(request.accountShortcode
      ? { accountShortcode: request.accountShortcode }
      : {}),
    signMode: request.signMode ?? "auto",
    transactions,
  };
  const res = await cubby<StatementDiffResponse>(connection, "statement-diff", {
    method: "POST",
    body,
    expectedGrantId: initiatingGrantId,
    timeout: 15_000,
  }).catch(() => null);
  if (!res) return { ok: false, message: "Cubby unreachable." };
  if (res.revoked) return { ok: false, message: "Reconnect in Cubby." };
  if (!res.ok)
    return {
      ok: false,
      message: res.body.message ?? "Could not compare transactions.",
    };
  return { ok: true, result: res.body };
}

async function handle(
  request: WorkerRequest,
  sender?: chrome.runtime.MessageSender,
): Promise<unknown> {
  switch (request.type) {
    case "clip":
      if (isUpdateActivating()) {
        return {
          ok: false,
          message:
            "Cubby Capture is reloading for an update; try again in a moment.",
        };
      }
      activeManualClips++;
      try {
        return await clipTab({
          tabId: request.tabId,
          destination: request.destination,
          trigger: "manual",
          ...(request.intent ? { intent: request.intent } : {}),
          ...(request.targets ? { targets: request.targets } : {}),
          ...(request.expectedPageUrl
            ? { expectedPageUrl: request.expectedPageUrl }
            : {}),
          ...(request.expectedGrantId
            ? { expectedGrantId: request.expectedGrantId }
            : {}),
          ...(request.expectedTabUrl
            ? {
                stillValid: async () => {
                  const live = await chrome.tabs
                    .get(request.tabId)
                    .catch(() => null);
                  return live &&
                    live.url === request.expectedTabUrl &&
                    !live.pendingUrl
                    ? null
                    : "The page changed before saving.";
                },
              }
            : {}),
        });
      } finally {
        activeManualClips = Math.max(0, activeManualClips - 1);
      }
    case "detect":
      return detect(request.tabId);
    case "inspect-debug":
      return inspectDebug(request.tabId);
    case "set-tab-badge":
      await applyTabBadge(request.tabId, request.badge, request.title);
      return true;
    case "investigate":
      return navigator.locks.request(
        `cubby-investigate:${request.targetKind}:${request.shortcode}`,
        () => startPopupInvestigate(request),
      );
    case "run-status":
      return readPopupRunStatus(request.runShortcode);
    case "run-decision":
      return decidePopupRunProposal(
        request.runShortcode,
        request.decision,
        request.expectedGrantId,
      );
    case "run-intervention":
      return respondPopupIntervention(
        request.runShortcode,
        request.intervention,
        request.expectedGrantId,
      );
    case "run-undo":
      return undoPopupRunProposal(
        request.runShortcode,
        request.undo,
        request.expectedGrantId,
      );
    case "run-screenshot":
      return attachPopupRunScreenshot(
        request.runShortcode,
        request.tabId,
        request.note,
        request.expectedGrantId,
      );
    case "search":
      return searchCubbyFromPopup(
        request.query,
        request.expectedOrigin,
        request.expectedInstallationId,
        request.limit,
        request.kinds,
        request.expectedGrantId,
      );
    case "quick-action":
      return runPopupQuickAction(request.action, request.expectedGrantId);
    case "statement-diff":
      return runPopupStatementDiff(request);
    case "open-url-tab": {
      const state = await readState();
      if (
        !isHttpsUrl(request.url) ||
        isDenied(request.url, state) ||
        (state.connection && onCubby(request.url, state.connection.origin))
      )
        return false;
      await chrome.tabs.create({ url: request.url, active: true });
      return true;
    }
    case "dismiss-active-run":
      await dismissActiveRun(request.runShortcode);
      return true;
    case "select-active-run":
      await selectActiveRun(request.runShortcode);
      return true;
    case "check-now":
      await runnerReady;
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
      const installationId = current?.installationId ?? crypto.randomUUID();
      await writeConnection({
        origin: request.origin,
        installationId,
        deviceLabel: null,
        memberName: null,
        signedOut: false,
        refusedAt: null,
        refusal: null,
      });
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
    void handleBridgeCommand(typed.command, typed.payload, senderOrigin).then(
      reply,
      () => reply({ ok: false, error: "Extension request failed." }),
    );
    return true;
  }
  // All other messages come strictly from the extension's own pages.
  if (!sender.url?.startsWith(chrome.runtime.getURL(""))) return;
  void handle(message as WorkerRequest, sender).then(reply, () => reply(null));
  return true;
});
