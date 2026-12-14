/**
 * The service worker: wires Chrome events to the companion's features.
 *
 * - Tab loads and in-page (SPA) route changes: passive order capture on an
 *   approved store whose effective `passiveCapture` is on, quiet order-list
 *   backfill when Cubby enables it there, the local-only checkout badge
 *   elsewhere, and a nudge for the background runner.
 * - Alarms: config sync with heartbeat, and the background runner.
 * - Context menus: "Set as Cubby Product cover photo" and "Send to Cubby".
 * - Downloads: a finished PDF lights the toolbar badge for a 1-click send.
 * - Messages from the popup (extension pages only).
 *
 * Nothing here keeps the worker alive on purpose; every feature resumes from
 * storage on the next event.
 */
import type { CaptureConfig, Handoff } from "./api.ts";
import {
  bareUrl,
  cubby,
  isHttpsUrl,
  pdfTitle,
  type ResumeHandoffResponse,
} from "./api.ts";
import {
  findMissingOrders,
  nudgeRunner,
  openTab,
  quietBackfill,
  recoverInterruptedWork,
  runBackgroundTasks,
  startOrderSync,
} from "./background-tasks.ts";
import {
  clipBundle,
  clipTab,
  commitCover,
  pickCover,
  readBundle,
  sendDownload,
  usableConnection,
} from "./clip.ts";
import {
  coverCandidates,
  looksLikeCheckout,
  waitForStableDom,
} from "./compact-bundle.ts";
import {
  domainApproved,
  hasBroadAccess,
  hasHostPermission,
  isDenied,
  sendHeartbeat,
  storePolicy,
  syncConfig,
} from "./config-sync.ts";
import { hostOf } from "./deny-list.ts";
import { inspectBundle, receiptFingerprint, showsOrder } from "./inspect.ts";
import type { Detected, WorkerRequest } from "./messages.ts";
import {
  prepareStorage,
  readSession,
  readState,
  sameConnection,
  type CachedConfig,
  type Connection,
  type ExtensionState,
  setPendingDownload,
  writeSession,
} from "./state.ts";

const CONFIG_ALARM = "cubby-config";
const TASKS_ALARM = "cubby-tasks";
const COVER_MENU = "cubby-cover";
const SEND_MENU = "cubby-send";
/** How long a page or an in-page route change settles before it is read. */
const SETTLE_MS = 600;
/** Bounded MutationObserver settle window for slow-hydrating SPAs. */
const DOM_QUIET_MS = 400;
const DOM_MAX_WAIT_MS = 6_000;
/** A receipt passive capture sent is not sent again within this window. */
const PASSIVE_DEDUPE_MS = 6 * 60 * 60_000;
const MAX_PASSIVE_SENT = 200;

async function startup() {
  await prepareStorage();
  if (!(await chrome.alarms.get(CONFIG_ALARM)))
    await chrome.alarms.create(CONFIG_ALARM, { periodInMinutes: 15 });
  if (!(await chrome.alarms.get(TASKS_ALARM)))
    await chrome.alarms.create(TASKS_ALARM, { periodInMinutes: 1 });
  await refreshConfig();
}

async function refreshConfig() {
  const { connection } = await readState();
  if (!connection || connection.refusedAt) return;
  const sync = await syncConfig(connection, { force: true });
  if (sync.status === "ok") await sendHeartbeat(connection);
}

function createMenus() {
  void chrome.contextMenus.removeAll().then(() => {
    chrome.contextMenus.create({
      id: COVER_MENU,
      title: "Set as Cubby Product cover photo",
      contexts: ["image"],
      documentUrlPatterns: ["https://*/*"],
    });
    chrome.contextMenus.create({
      id: SEND_MENU,
      title: "Send to Cubby",
      contexts: ["page", "link"],
      documentUrlPatterns: ["https://*/*"],
    });
  });
}

chrome.runtime.onInstalled.addListener(() => {
  createMenus();
  void startup().catch(() => {});
});
chrome.runtime.onStartup.addListener(() => {
  void startup().catch(() => {});
});
// Every worker start, not only install and browser start.
void prepareStorage()
  .then(recoverInterruptedWork)
  .catch(() => {});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === CONFIG_ALARM) void refreshConfig().catch(() => {});
  if (alarm.name === TASKS_ALARM) void runBackgroundTasks().catch(() => {});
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
  return storePolicy(config, url);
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
      config.vendorAccounts.map((account) => [
        account.vendorAccountId,
        account.passiveCapture?.value,
      ]),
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

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (!tab?.id) return;
  if (info.menuItemId === COVER_MENU && info.srcUrl)
    void pickCover(tab, info.srcUrl)
      .then(async (picked) => {
        await chrome.action
          .setBadgeText({ tabId: tab.id, text: picked.ok ? "1" : "!" })
          .catch(() => {});
        if (picked.ok) await chrome.action.openPopup?.().catch(() => {});
      })
      .catch(() => {});
  if (info.menuItemId === SEND_MENU)
    void (async () => {
      const result = await clipTab({ tabId: tab.id!, destination: "auto" });
      await chrome.action
        .setBadgeText({ tabId: tab.id, text: result.ok ? "✓" : "!" })
        .catch(() => {});
    })().catch(() => {});
});

chrome.downloads.onChanged.addListener((delta) => {
  if (delta.state?.current !== "complete") return;
  void (async () => {
    const [item] = await chrome.downloads.search({ id: delta.id });
    if (!item) return;
    const url = item.finalUrl || item.url;
    const isPdf =
      item.mime === "application/pdf" || /\.pdf$/iu.test(item.filename);
    const state = await readState();
    const config = state.config?.config;
    if (
      !isPdf ||
      !config?.settings.downloadPdfPrompt ||
      state.paused ||
      !state.connection ||
      state.connection.refusedAt ||
      isDenied(url, state) ||
      (item.referrer && isDenied(item.referrer, state))
    )
      return;
    // Only the download's id, file name and origin are kept: its URL may be
    // signed, and sending looks it up from Chrome's download history.
    const filename = (item.filename.split(/[\\/]/u).pop() ?? "")
      .replace(/\p{Cc}/gu, "")
      .trim()
      .slice(0, 200);
    await setPendingDownload({
      id: item.id,
      filename: filename || "document.pdf",
      origin: isHttpsUrl(url) ? new URL(url).origin : null,
      at: new Date().toISOString(),
    });
    await chrome.action.setBadgeText({ text: "PDF" }).catch(() => {});
    await chrome.action
      .setBadgeBackgroundColor({ color: "#2563eb" })
      .catch(() => {});
  })().catch(() => {});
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
  const empty = {
    canonicalUrl: null,
    identifiers: [],
    image: null,
    orderId: null,
    candidateOrderIds: [],
    orderLocatorUrl: null,
    visibleOrderCount: 0,
  };
  if (/\.pdf$/iu.test(new URL(tab.url).pathname))
    return {
      ...empty,
      kind: "pdf",
      title: pdfTitle(tab.title, tab.url),
      // A signed PDF link keeps its token in the query; Cubby's context
      // lookup gets the origin and path alone.
      pageUrl: bareUrl(tab.url) ?? new URL(tab.url).origin,
    };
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

/**
 * Where a sign-in handoff opens: Cubby's `resumeUrl` when it is an https
 * URL, otherwise the home page of the VendorAccount's own domain.
 */
function handoffUrl(config: CaptureConfig, handoff: Handoff): string | null {
  if (isHttpsUrl(handoff.resumeUrl) && hostOf(handoff.resumeUrl))
    return handoff.resumeUrl;
  const account = config.vendorAccounts.find(
    (candidate) => candidate.vendorAccountId === handoff.vendorAccountId,
  );
  const domain = account?.vendorDomains[0];
  return domain ? `https://${domain}/` : null;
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
    case "cover-candidates": {
      const tab = await chrome.tabs.get(request.tabId).catch(() => null);
      if (!tab?.url || isDenied(tab.url, await readState())) return [];
      const [injected] = await chrome.scripting
        .executeScript({
          target: { tabId: request.tabId },
          func: coverCandidates,
        })
        .catch(() => []);
      return injected?.result ?? [];
    }
    case "pick-cover": {
      const tab = await chrome.tabs.get(request.tabId).catch(() => null);
      return tab ? pickCover(tab, request.srcUrl) : null;
    }
    case "commit-cover":
      return commitCover(request.targetProductId);
    case "discard-cover":
      await writeSession("pendingCover", null);
      return true;
    case "send-download":
      return sendDownload(request.targets ?? {});
    case "dismiss-download":
      await setPendingDownload(null);
      await chrome.action.setBadgeText({ text: "" }).catch(() => {});
      return true;
    case "missing-orders":
      return findMissingOrders(request.tabId);
    case "sync-orders":
      // Only orders Cubby reports again for this very page, through the
      // links the page itself carries.
      return startOrderSync(request.tabId, request.mode, request.orderIds);
    case "resume-handoff": {
      const { connection, config } = await readState();
      const handoff = config?.config.activeHandoffs.find(
        (candidate) => candidate.id === request.id,
      );
      if (!connection || !handoff) return false;
      // Opening the page reads nothing; the member signs in themselves. Only
      // Cubby's verified https URL, or the account's own site, ever opens.
      const target = handoffUrl(config!.config, handoff);
      if (target) await openTab(target, true);
      const result = await cubby<ResumeHandoffResponse>(
        connection,
        `handoffs/${encodeURIComponent(handoff.id)}/resume`,
        { method: "POST" },
      ).catch(() => null);
      const resumed = Boolean(result?.ok && result.body.resumed);
      if (resumed) await syncConfig(connection, { force: true });
      return resumed;
    }
    case "sync-config":
      await refreshConfig();
      return true;
  }
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  // Only the extension's own pages; there are no content scripts.
  if (
    sender.id !== chrome.runtime.id ||
    !sender.url?.startsWith(chrome.runtime.getURL("")) ||
    !message ||
    typeof message !== "object" ||
    !("type" in message)
  )
    return;
  void handle(message as WorkerRequest).then(reply, () => reply(null));
  return true;
});
