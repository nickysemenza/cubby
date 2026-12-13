/**
 * The service worker: wires Chrome events to the companion's features.
 *
 * - Tab loads: deterministic receipt capture on approved order pages, quiet
 *   Your Orders backfill when Cubby enables it, the local-only checkout badge,
 *   and a nudge for the background runner.
 * - Alarms: config sync with heartbeat, and the background runner.
 * - Context menus: "Set as Cubby Product cover photo" and "Send to Cubby".
 * - Downloads: a finished PDF lights the toolbar badge for a 1-click send.
 * - Messages from the popup (extension pages only).
 *
 * Nothing here keeps the worker alive on purpose; every feature resumes from
 * storage on the next event.
 */
import type { CaptureConfig, Handoff, MissingOrder } from "./api.ts";
import {
  findMissingOrders,
  isOrderListPage,
  nudgeRunner,
  openTab,
  quietBackfill,
  recoverInterruptedWork,
  runBackgroundTasks,
  syncMissingOrders,
} from "./background-tasks.ts";
import { captureOnce } from "./capture.ts";
import { clipTab, commitCover, pickCover, sendDownload } from "./clip.ts";
import {
  compactPageBundle,
  coverCandidates,
  looksLikeCheckout,
} from "./compact-bundle.ts";
import {
  domainApproved,
  hasBroadAccess,
  isDenied,
  sendHeartbeat,
  syncConfig,
  vendorAccountForUrl,
} from "./config-sync.ts";
import {
  bareUrl,
  cubby,
  isHttpsUrl,
  pdfTitle,
  type ResumeHandoffResponse,
} from "./api.ts";
import { hostOf } from "./deny-list.ts";
import type { WorkerRequest } from "./messages.ts";
import { orderNumber, retailerForOrderPage } from "./retailers.ts";
import {
  prepareStorage,
  readSession,
  readState,
  type CachedConfig,
  setPendingDownload,
  writeSession,
} from "./state.ts";

const CONFIG_ALARM = "cubby-config";
const TASKS_ALARM = "cubby-tasks";
const COVER_MENU = "cubby-cover";
const SEND_MENU = "cubby-send";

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
    retailerForOrderPage(url) ||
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

async function onTabLoaded(tabId: number, tab: chrome.tabs.Tab) {
  const url = tab.url;
  if (!url) return;
  const { runner, backfill } = await readSession();
  // The runner's and the missing-orders sync's own tabs are theirs to read.
  if (runner?.tabId === tabId || backfill?.workerTabId === tabId) return;
  if (retailerForOrderPage(url)) await captureOnce(tabId, url);
  else if (isOrderListPage(url)) {
    const state = await readState();
    const config = state.config?.config;
    if (config && vendorAccountForUrl(config, url)?.quietBackfill.value)
      await quietBackfill(tabId, url);
  } else await checkoutBadge(tabId, url);
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status !== "complete") return;
  void onTabLoaded(tabId, tab).catch(() => {});
  nudgeRunner();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  // Un-pausing, or a policy that just turned capture on, reads the order page
  // already open so the member need not reload it.
  const capturing = (value: unknown) =>
    new Set(
      ((value as CachedConfig | undefined)?.config.vendorAccounts ?? [])
        .filter((account) => account.passiveCapture?.value)
        .map((account) => account.vendorAccountId),
    );
  const before = capturing(changes["config"]?.oldValue);
  const turnedOn =
    Boolean(changes["config"]?.newValue) &&
    [...capturing(changes["config"]?.newValue)].some((id) => !before.has(id));
  const resumed = changes["paused"]?.newValue === false;
  if (!turnedOn && !resumed) return;
  void chrome.tabs
    .query({ active: true, currentWindow: true })
    .then(([tab]) => {
      if (tab?.id !== undefined && tab.url && retailerForOrderPage(tab.url))
        void captureOnce(tab.id, tab.url);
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
      const result = await clipTab(tab.id!, "auto");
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
    await setPendingDownload({
      id: item.id,
      filename: item.filename.split(/[\\/]/u).pop() || "document.pdf",
      url,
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

async function detect(tabId: number) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const state = await readState();
  if (!tab?.url || isDenied(tab.url, state)) return null;
  if (/\.pdf$/iu.test(new URL(tab.url).pathname))
    return {
      kind: "pdf" as const,
      title: pdfTitle(tab.title, tab.url),
      // A signed PDF link keeps its token in the query; Cubby's context
      // lookup gets the origin and path alone.
      pageUrl: bareUrl(tab.url) ?? new URL(tab.url).origin,
      identifiers: {},
      image: null,
      orderId: null,
    };
  const [injected] = await chrome.scripting
    .executeScript({
      target: { tabId },
      func: compactPageBundle,
      args: [{ text: 0, recipeHtml: 0 }],
    })
    .catch(() => []);
  const bundle = injected?.result;
  if (!bundle || isDenied(bundle.pageUrl, state)) return null;
  return {
    kind: retailerForOrderPage(tab.url) ? ("order" as const) : bundle.kind,
    title: bundle.title,
    pageUrl: bundle.pageUrl,
    identifiers: bundle.identifiers,
    image: bundle.candidateImageUrls[0] ?? null,
    orderId: orderNumber(tab.url) || null,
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
    case "capture-now": {
      const tab = await chrome.tabs.get(request.tabId).catch(() => null);
      if (!tab?.url || !retailerForOrderPage(tab.url)) return null;
      return captureOnce(request.tabId, tab.url, "retry");
    }
    case "clip":
      return clipTab(request.tabId, request.destination, request.targets);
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
    case "sync-missing": {
      // Only orders Cubby just reported missing for this very page.
      const found = await findMissingOrders(request.tabId);
      if (!found.ok) return found;
      const wanted = new Set(request.orders.map((order) => order.orderId));
      const orders: MissingOrder[] = found.orders.filter((order) =>
        wanted.has(order.orderId),
      );
      void syncMissingOrders(request.tabId, found.listUrl, orders).catch(
        () => {},
      );
      return { ok: true, started: orders.length };
    }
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
