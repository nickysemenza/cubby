/**
 * The service worker: wires Chrome events to the companion's features.
 *
 * - Tab loads and in-page (SPA) route changes: passive order capture on an
 *   approved store when `passiveOrderCapture` is on, quiet order-list
 *   backfill when `quietOrderListBackfill` is on, the local-only checkout
 *   badge elsewhere, and a nudge for the background runner.
 * - Alarms: config sync with heartbeat, and the background runner.
 * - Messages from the popup (extension pages only).
 *
 * Nothing here keeps the worker alive on purpose; every feature resumes from
 * storage on the next event.
 */
import {
  bareUrl,
  cubby,
  isHttpsUrl,
  type ClipDestination,
  type ClipIntent,
} from "./api.ts";
import {
  captureUrlInBackground,
  findMissingOrders,
  inspectUrlInBackground,
  nudgeRunner,
  quietBackfill,
  recoverInterruptedWork,
  runAgentCommands,
  runBackgroundTasks,
  startOrderSync,
  wakeAgentCommandsBurst,
} from "./background-tasks.ts";
import {
  clipBundle,
  clipDirectMedia,
  clipTab,
  readBundle,
  usableConnection,
  type ClipTargets,
} from "./clip.ts";
import { looksLikeCheckout, waitForStableDom } from "./compact-bundle.ts";
import {
  domainApproved,
  hasBroadAccess,
  hasHostPermission,
  isCubbyOrigin,
  isDenied,
  sendHeartbeat,
  syncConfig,
} from "./config-sync.ts";
import { hostOf } from "./deny-list.ts";
import { inspectBundle, receiptFingerprint, showsOrder } from "./inspect.ts";
import type { DebugSnapshot, Detected, WorkerRequest } from "./messages.ts";
import { isQuietHoursNow } from "./quiet-hours.ts";
import {
  isAllowedCaptureOrigin,
  parseConnectionCode,
  prepareStorage,
  readSession,
  readState,
  sameConnection,
  writeConnection,
  type CachedConfig,
  type Connection,
  type ExtensionState,
  writeSession,
} from "./state.ts";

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

async function startup() {
  await prepareStorage();
  setupContextMenus();
  if (!(await chrome.alarms.get(CONFIG_ALARM)))
    await chrome.alarms.create(CONFIG_ALARM, { periodInMinutes: 15 });
  if (!(await chrome.alarms.get(TASKS_ALARM)))
    await chrome.alarms.create(TASKS_ALARM, { periodInMinutes: 1 });
  const state = await readState();
  if (!isQuietHoursNow(state.config?.config.quietHours)) await refreshConfig();
  connectNativeHost();
}

async function refreshConfig() {
  const { connection } = await readState();
  if (!connection || connection.refusedAt) return;
  const sync = await syncConfig(connection, { force: true });
  if (sync.status === "ok") await sendHeartbeat(connection);
}

chrome.runtime.onInstalled.addListener(() => {
  void startup().catch(() => {});
});
chrome.runtime.onStartup.addListener(() => {
  void startup().catch(() => {});
});
// Every worker start, not only install and browser start.
void prepareStorage()
  .then(recoverInterruptedWork)
  .then(() => {
    connectNativeHost();
  })
  .catch(() => {});

chrome.alarms.onAlarm.addListener((alarm) => {
  void (async () => {
    const state = await readState();
    // Honor Cubby's server-defined quiet hours on background alarm ticks so
    // overnight polling never wakes Neon. Manual actions always run anytime.
    if (isQuietHoursNow(state.config?.config.quietHours)) return;
    if (alarm.name === CONFIG_ALARM) await refreshConfig();
    if (alarm.name === TASKS_ALARM) {
      await runAgentCommands();
      await runBackgroundTasks();
    }
  })().catch(() => {});
});

chrome.contextMenus?.onClicked?.addListener((info, tab) => {
  const tabId = tab?.id;
  if (tabId === undefined) return;
  void (async () => {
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
  })().catch(() => {});
});

/** The local-only first-visit checkout badge. Sends nothing anywhere. */
async function checkoutBadge(tabId: number, url: string) {
  const state = await readState();
  const config = state.config?.config;
  if (
    !config?.settings.checkoutBadgeDetection ||
    state.paused ||
    !state.connection ||
    state.connection.refusedAt ||
    isDenied(url, state) ||
    domainApproved(config, url) ||
    !(await hasBroadAccess())
  )
    return;
  const [result] = await chrome.scripting
    .executeScript({ target: { tabId }, func: looksLikeCheckout })
    .catch(() => []);
  if (!result?.result) return;
  await chrome.action.setBadgeText({ tabId, text: "+" }).catch(() => {});
  await chrome.action
    .setBadgeBackgroundColor({ tabId, color: "#2563eb" })
    .catch(() => {});
  await chrome.action
    .setTitle({ tabId, title: "Looks like an order — save it to Cubby" })
    .catch(() => {});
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
    await chrome.action.setBadgeText({ tabId, text: "" }).catch(() => {});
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

/** Whether passive capture sent this receipt recently; records it if not. */
async function claimFingerprint(fingerprint: string) {
  if (passiveInFlight.has(fingerprint)) return false;
  const now = Date.now();
  const sent = (await readSession()).passiveSent ?? {};
  const at = sent[fingerprint];
  if (at !== undefined && now - at < PASSIVE_DEDUPE_MS) return false;
  passiveInFlight.add(fingerprint);
  return true;
}

async function recordFingerprint(fingerprint: string) {
  const now = Date.now();
  const sent = (await readSession()).passiveSent ?? {};
  const kept = Object.entries(sent)
    .filter(([, at]) => now - at < PASSIVE_DEDUPE_MS)
    .sort(([, left], [, right]) => right - left)
    .slice(0, MAX_PASSIVE_SENT - 1);
  await writeSession("passiveSent", {
    ...Object.fromEntries(kept),
    [fingerprint]: now,
  });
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

/**
 * The effective capture policy for `url` from `state`, or null when nothing
 * may read it: paused, not connected, denied, or its store not approved.
 */
function passivePolicy(state: ExtensionState, url: string) {
  const config = state.config?.config;
  if (
    state.paused ||
    !state.connection ||
    state.connection.refusedAt ||
    !config ||
    isDenied(url, state) ||
    !domainApproved(config, url)
  )
    return null;
  return {
    passiveCapture: config.settings.passiveOrderCapture,
    quietBackfill: config.settings.quietOrderListBackfill,
  };
}

/**
 * Why a passive capture may no longer send, or null when it may: the same
 * connection and grant, not paused, the page not denied, its store still
 * approved with passive capture on, and the tab still on `url` showing
 * `orderId` alone.
 */
async function passiveStillValid(
  binding: PassiveBinding,
  tabId: number,
  url: string,
  orderId: string,
): Promise<string | null> {
  // Always revalidate consent against Cubby (using If-None-Match ETag) so a
  // store turned off or unapproved in the last 60s never uses stale consent.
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
  if (!passivePolicy(state, url)?.passiveCapture) return "disabled";
  const live = await chrome.tabs.get(tabId).catch(() => null);
  if (live?.url !== url || live.pendingUrl) return "navigated";
  const bundle = await readBundle(tabId, true).catch(() => null);
  if (!bundle || !showsOrder(await inspectBundle(bundle), orderId))
    return "The page shows a different order.";
  const after = await chrome.tabs.get(tabId).catch(() => null);
  return after?.url === url && !after.pendingUrl ? null : "navigated";
}

/**
 * Reads a settled page on an approved store and, when it is a finished
 * order (one unambiguous order number and receipt signals, never a list,
 * cart, checkout form, sign-in or challenge page), sends it once with
 * `trigger: "passive"`. An order list there runs quiet backfill instead.
 * Cubby's own pages are never read.
 *
 * Answers the URL to read once more when the page showed no order yet (an
 * app still hydrating), or null. `expectedUrl` is that retry's URL: a tab
 * that has moved on since is left alone.
 */
async function onPageSettled(
  tabId: number,
  expectedUrl?: string,
): Promise<{ url: string; domSignature?: string } | null> {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const url = tab?.url;
  if (!url || tab.status !== "complete" || tab.pendingUrl) return null;
  if (expectedUrl !== undefined && url !== expectedUrl) return null;
  const { runner, backfill } = await readSession();
  // The runner's and the order-list sync's own tabs are theirs to read.
  if (runner?.tabId === tabId || backfill?.workerTabId === tabId) return null;
  const cached = await readState();
  if (!cached.config || isDenied(url, cached)) return null;
  if (onCubby(url, cached.connection?.origin)) return null;
  // A stale "not approved" only ever reads less; it shows the local badge.
  if (!domainApproved(cached.config.config, url)) {
    await checkoutBadge(tabId, url);
    return null;
  }
  // Everything that allows a read is decided on config fresh from Cubby
  // (ETag-revalidated, never a stale 60s cache), so a store paused, denied,
  // unapproved or turned off there is never read.
  const connection = await usableConnection({ force: true });
  if (!connection || !(await hasHostPermission(url))) return null;
  if (onCubby(url, connection.origin)) return null;
  const binding = await passiveBinding(connection);
  if (!binding) return null;
  const policy = passivePolicy(await readState(), url);
  if (!policy?.passiveCapture && !policy?.quietBackfill) return null;
  const bundle = await readBundle(tabId).catch(() => null);
  if (!bundle) return null;
  const inspection = await inspectBundle(bundle);
  if (inspection.kind === "order_list") {
    if (policy.quietBackfill) await quietBackfill(tabId, url);
    return null;
  }
  if (
    inspection.challenge ||
    inspection.checkoutForm ||
    inspection.conflictingOrderIds
  )
    return null;
  if (
    !policy.passiveCapture ||
    inspection.kind !== "order" ||
    !inspection.orderId ||
    !inspection.receiptSignals
  ) {
    // Pages already classified as products, recipes or PDFs do not need SPA
    // hydration waiting; generic shells or incomplete order pages do.
    const mayHydrateOrder =
      inspection.kind === "page" || inspection.kind === "order";
    return policy.passiveCapture && mayHydrateOrder
      ? {
          url,
          ...(bundle.domSignature !== undefined
            ? { domSignature: bundle.domSignature }
            : {}),
        }
      : null;
  }
  const fingerprint = await receiptFingerprint(inspection);
  if (!fingerprint || !(await claimFingerprint(fingerprint))) return null;
  const orderId = inspection.orderId;
  try {
    // The tab must still show the page that was read.
    const now = await chrome.tabs.get(tabId).catch(() => null);
    if (now?.url !== url) return null;
    const result = await clipBundle(connection, tabId, bundle, {
      destination: "order",
      intent: "save",
      trigger: "passive",
      connection,
      expectedHost: hostOf(url),
      expectedOrderId: orderId,
      // Right after the read and again after the pictures are staged: the
      // whole passive policy still holds, on the same connection and grant,
      // and the tab still shows this page and this order alone.
      stillValid: () => passiveStillValid(binding, tabId, url, orderId),
    });
    if (result.ok) await recordFingerprint(fingerprint);
    await setBadge(tabId, result.ok);
  } finally {
    passiveInFlight.delete(fingerprint);
  }
  return null;
}

/**
 * One settle pipeline per tab: the latest load, route change or title change
 * bumps the tab's generation and cancels any earlier timer or DOM wait. When
 * the initial read finds a hydrating SPA shell with no order yet, a bounded
 * `MutationObserver` wait (`DOM_MAX_WAIT_MS` max, resolving `DOM_QUIET_MS`
 * after mutations settle) triggers one clean re-read without polling.
 */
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
    if (!tab || tab.url !== current.url || tab.pendingUrl) return;
    const state = await readState();
    if (!passivePolicy(state, current.url)?.passiveCapture) return;
    const [res] = await chrome.scripting
      .executeScript({
        target: { tabId },
        func: waitForStableDom,
        args: [
          {
            quietMs: DOM_QUIET_MS,
            maxWaitMs: remaining,
            waitForMutation: true,
            ...(current.domSignature !== undefined
              ? { previousSignature: current.domSignature }
              : {}),
          },
        ],
      })
      .catch(() => []);
    if (tabGeneration.get(tabId) !== gen) return;
    const outcome = res?.result;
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

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  // A full load completes; an in-page route change (history.pushState)
  // reports its new URL on an already complete tab, and an app that renders
  // late often retitles it.
  const settled = tab.status === "complete";
  const routeChange = changeInfo.url !== undefined && settled;
  const retitled = changeInfo.title !== undefined && settled;
  if (changeInfo.status !== "complete" && !routeChange && !retitled) return;
  scheduleSettled(tabId);
  if (changeInfo.status === "complete") nudgeRunner();
});

chrome.tabs.onRemoved.addListener((tabId) => {
  cancelSettling(tabId);
  tabGeneration.delete(tabId);
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  // Un-pausing, or a policy that just turned capture on, reads the order page
  // already open so the member need not reload it.
  const capturing = (value: unknown) => {
    const config = (value as CachedConfig | undefined)?.config;
    if (!config) return "";
    return JSON.stringify([
      config.settings.passiveOrderCapture,
      config.approvedDomains,
    ]);
  };
  const policyChanged =
    Boolean(changes["config"]?.newValue) &&
    capturing(changes["config"]?.oldValue) !==
      capturing(changes["config"]?.newValue);
  const resumed = changes["paused"]?.newValue === false;
  if (!policyChanged && !resumed) return;
  void chrome.tabs
    .query({ active: true, currentWindow: true })
    .then(([tab]) => {
      if (tab?.id !== undefined) scheduleSettled(tab.id);
    })
    .catch(() => {});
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
  if (!tab?.url || isDenied(tab.url, state)) return null;
  if (/\.pdf$/iu.test(new URL(tab.url).pathname)) return null;
  const bundle = await readBundle(tabId, true).catch(() => null);
  if (!bundle) return null;
  const inspection = await inspectBundle(bundle);
  return {
    kind: inspection.kind,
    title: bundle.title,
    pageUrl: bundle.pageUrl,
    canonicalUrl: isHttpsUrl(bundle.canonicalUrl) ? bundle.canonicalUrl : null,
    identifiers: inspection.identifiers,
    image: bundle.candidateImageUrls[0] ?? null,
    // Two different order numbers on one page name no single order.
    orderId: inspection.orderId,
    candidateOrderIds: inspection.candidateOrderIds,
    orderLocatorUrl: inspection.orderLocatorUrl,
    visibleOrderCount: inspection.visibleOrders.length,
  };
}

/** Builds a readable debug snapshot of what Cubby parses from `tabId`. */
async function inspectDebug(tabId: number): Promise<DebugSnapshot | null> {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const state = await readState();
  if (!tab?.url || isDenied(tab.url, state)) return null;
  const bundle = await readBundle(tabId, false).catch(() => null);
  if (!bundle) return null;
  const inspection = await inspectBundle(bundle);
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
  const rawImages =
    bundle.candidateImageDebug && bundle.candidateImageDebug.length
      ? bundle.candidateImageDebug
      : bundle.candidateImageUrls.slice(0, 6).map((url) => ({
          url,
          width: 0,
          height: 0,
          source: "candidate",
        }));
  const images = rawImages
    .map((img) => {
      const safe = bareUrl(img.url);
      return safe ? { ...img, url: safe } : null;
    })
    .filter((img): img is NonNullable<typeof img> => img !== null);
  return {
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
    lineEvidenceCount: inspection.lineEvidence.length,
    compactTextChars: bundle.compactText.length,
    evidenceBlockCount: blocks.length,
    evidenceLinkCount: links.length,
    evidenceImageCount: docImages.length,
    images,
    evidencePreview,
    compactTextPreview: bundle.compactText.slice(0, 4_000),
  };
}

type BridgeResponse =
  | { ok: true; data: unknown }
  | { ok: false; error: string; needsHuman?: boolean };

async function bridgeConnect(
  data: Record<string, unknown>,
  senderOrigin: string | null,
  manifestVersion: string,
): Promise<BridgeResponse> {
  const code =
    typeof data["connectionCode"] === "string" ? data["connectionCode"] : "";
  const parsed = parseConnectionCode(code);
  if (!parsed) return { ok: false, error: "Not a valid connection code." };
  // Same-origin guard: a Cubby web tab can only pair the extension to its
  // own origin and cannot silently overwrite an active connection to another
  // Cubby deployment.
  if (senderOrigin && parsed.origin !== senderOrigin)
    return {
      ok: false,
      error: "Connection code origin does not match this Cubby page.",
    };
  if (senderOrigin) {
    const existing = (await readState()).connection;
    if (existing && !existing.refusedAt && existing.origin !== senderOrigin)
      return {
        ok: false,
        error:
          "Cubby Capture is already connected to another Cubby deployment. Disconnect it in the extension first.",
      };
  }
  const candidate: Connection = {
    ...parsed,
    refusedAt: null,
    refusal: null,
  };
  // Verify the code against Cubby before replacing any existing connection.
  const probe = await cubby<{
    grant?: { deviceLabel?: string | null };
    member?: { name?: string | null };
  }>(candidate, "config").catch(() => null);
  if (!probe)
    return { ok: false, error: "Couldn’t reach Cubby to verify the code." };
  if (probe.revoked)
    return { ok: false, error: "That connection code was already revoked." };
  if (!probe.ok)
    return { ok: false, error: "Couldn’t verify that connection code." };
  const bound: Connection = {
    ...candidate,
    deviceLabel: probe.body?.grant?.deviceLabel ?? null,
  };
  const wrote = await writeConnection(
    bound,
    senderOrigin ? { onlyForOrigin: senderOrigin } : {},
  );
  if (!wrote)
    return {
      ok: false,
      error:
        "Cubby Capture is already connected to another Cubby deployment. Disconnect it in the extension first.",
    };
  const sync = await syncConfig(bound, { force: true });
  if (sync.status === "ok") await sendHeartbeat(bound);
  return {
    ok: true,
    data: {
      connected: true,
      version: manifestVersion,
      deviceLabel: bound.deviceLabel,
      memberName: probe.body?.member?.name ?? null,
    },
  };
}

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
  const manifestVersion = chrome.runtime.getManifest().version;

  switch (command) {
    case "ping": {
      const state = await readState();
      const config = state.config?.config ?? null;
      const active = Boolean(state.connection && !state.connection.refusedAt);
      const originMatches =
        senderOrigin === null ||
        !state.connection ||
        state.connection.origin === senderOrigin;
      if (!originMatches) {
        return {
          ok: true,
          data: {
            installed: true,
            version: manifestVersion,
            connected: false,
            origin: null,
            deviceLabel: null,
            memberName: null,
            paused: false,
            approvedDomains: [],
          },
        };
      }
      return {
        ok: true,
        data: {
          installed: true,
          version: manifestVersion,
          connected: active,
          origin: state.connection?.origin ?? null,
          deviceLabel:
            state.connection?.deviceLabel ?? config?.grant.deviceLabel ?? null,
          memberName: config?.member.name ?? null,
          paused: state.paused,
          approvedDomains: config?.approvedDomains ?? [],
        },
      };
    }

    case "connect":
      return bridgeConnect(data, senderOrigin, manifestVersion);

    case "runTasks": {
      const denied = await originMismatchError(senderOrigin);
      if (denied) return denied;
      const rawAccount = data["vendorAccountId"];
      let vendorAccountId: string | undefined;
      if (rawAccount !== undefined) {
        if (
          typeof rawAccount !== "string" ||
          !/^VACCT-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4,8}$/u.test(rawAccount)
        )
          return { ok: false, error: "Invalid vendor account id." };
        vendorAccountId = rawAccount;
      }
      const summary = await runBackgroundTasks({
        ...(vendorAccountId ? { vendorAccountId } : {}),
        force: true,
        maxTasks: 5,
      });
      return { ok: true, data: summary };
    }

    case "wakeAgentCommands": {
      const denied = await originMismatchError(senderOrigin);
      if (denied) return denied;
      wakeAgentCommandsBurst(90_000);
      return { ok: true, data: { polling: true } };
    }

    case "captureUrl": {
      const denied = await originMismatchError(senderOrigin);
      if (denied) return denied;
      return bridgeCaptureUrl(data);
    }

    case "inspectActiveTab": {
      // Only exposed over local nativeMessaging (never web pages).
      if (senderOrigin !== null)
        return { ok: false, error: "Not permitted from web pages." };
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

    case "inspectUrl": {
      // Strictly read-only, exposed only over local nativeMessaging (never web pages).
      if (senderOrigin !== null)
        return { ok: false, error: "Not permitted from web pages." };
      const url = typeof data["url"] === "string" ? data["url"] : "";
      if (!url) return { ok: false, error: "Missing url." };
      const result = await inspectUrlInBackground(url, inspectDebug);
      return result.ok
        ? { ok: true, data: result }
        : { ok: false, error: result.message };
    }

    default:
      return { ok: false, error: `Unknown bridge command: ${command}` };
  }
}

let nativePort: chrome.runtime.NativePort | null = null;
let nativeHostMissing = false;

/**
 * Optionally connects to the local `com.cubby.capture` native messaging host
 * so local scripts/agents can talk to the extension without Chrome CDP prompts.
 * Silent no-op when the host is not installed on this machine.
 */
function connectNativeHost() {
  if (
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
            port.postMessage({ id, ...res });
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

async function handle(request: WorkerRequest): Promise<unknown> {
  switch (request.type) {
    case "clip":
      return clipTab({
        tabId: request.tabId,
        destination: request.destination,
        trigger: "manual",
        ...(request.intent ? { intent: request.intent } : {}),
        ...(request.targets ? { targets: request.targets } : {}),
      });
    case "detect":
      return detect(request.tabId);
    case "inspect-debug":
      return inspectDebug(request.tabId);
    case "set-tab-badge":
      await applyTabBadge(request.tabId, request.badge, request.title);
      return true;
    case "missing-orders":
      return findMissingOrders(request.tabId);
    case "sync-orders":
      // Only orders Cubby reports again for this very page, through the
      // links the page itself carries.
      return startOrderSync(request.tabId, request.mode, request.orderIds);
    case "sync-config":
      await refreshConfig();
      return true;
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
  void handle(message as WorkerRequest).then(reply, () => reply(null));
  return true;
});
