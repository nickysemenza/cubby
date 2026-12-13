/**
 * The MV3-safe background runner and the stateless missing-orders sync.
 *
 * Neither assumes a long-lived worker. The runner wakes on `chrome.alarms`
 * (one minute or more apart) and on tab loads, claims one task at a time from
 * `POST /api/capture/tasks/next`, and holds the claim only as long as Cubby's
 * `claimExpiresAt`. The tab it opens is written to `chrome.storage.session`,
 * so a worker that restarts mid-task closes the orphaned tab and reports the
 * task `skipped` on its next wake.
 *
 * Guardrails: at most one quiet background tab at a time (a Web Lock shared
 * with the missing-orders sync), 3–5 s between tasks, a local daily cap from
 * `backgroundDailyCap`, 15 s to load, read-only, and an immediate close with
 * `needs_human` on a sign-in, CAPTCHA or bot-challenge page.
 *
 * The missing-orders sync reads the order numbers on the Your Orders page the
 * member has open, asks Cubby which it lacks, and reads only those detail
 * pages. It keeps no list of orders; the next visit asks Cubby again.
 */
import {
  cubby,
  type CaptureConfig,
  type CaptureTask,
  type MissingOrder,
  type MissingOrdersRequest,
  type MissingOrdersResponse,
  type TaskClaimRequest,
  type TaskClaimResponse,
  type TaskFailureReason,
  type TaskOutcome,
  type TaskReportRequest,
  type TaskReportResponse,
} from "./api.ts";
import { captureOnce } from "./capture.ts";
import { clipPayload, readBundle, sendClip } from "./clip.ts";
import { isChallengePage, visibleOrderIds } from "./compact-bundle.ts";
import { displayDomain } from "./deny-list.ts";
import {
  hasHostPermission,
  isDenied,
  syncConfig,
  vendorAccountForUrl,
} from "./config-sync.ts";
import {
  orderNumber,
  retailerByKey,
  retailerForOrderPage,
} from "./retailers.ts";
import {
  appendActivity,
  readSession,
  readState,
  writeSession,
  type Connection,
} from "./state.ts";

const RUNNER_LOCK = "cubby-runner";
const LOAD_TIMEOUT = 15_000;
const MAX_TASKS_PER_WAKE = 3;
const MIN_POLL_GAP = 60_000;

const amazon = retailerByKey("amazon");
const ORDER_LIST_PATHS = [
  /^\/gp\/css\/order-history\/?$/u,
  /^\/your-orders\/orders\/?$/u,
  /^\/gp\/your-account\/order-history\/?$/u,
];

/** 3–5 s between pages of one batch. */
const pacing = { min: 3_000, max: 5_000 };
const pause = () =>
  new Promise((resolve) =>
    setTimeout(resolve, pacing.min + Math.random() * (pacing.max - pacing.min)),
  );

/** URLs that mean the site wants a person: sign-in, CAPTCHA, challenge. */
function isSignInUrl(rawUrl: string | undefined) {
  if (!rawUrl) return false;
  try {
    const { pathname, hostname } = new URL(rawUrl);
    return (
      /\/(?:ap\/signin|signin|sign-in|login|challenge|captcha)\b/iu.test(
        pathname,
      ) ||
      /^(?:login|signin|auth|accounts)\./u.test(hostname) ||
      hostname === "challenges.cloudflare.com"
    );
  } catch {
    return false;
  }
}

/**
 * Waits for `tabId` to finish loading `url`; null on timeout or close. Call
 * it before starting the navigation, so no completion is missed.
 */
function waitForLoad(tabId: number, url: string, timeout = LOAD_TIMEOUT) {
  return new Promise<chrome.tabs.Tab | null>((resolve) => {
    let settled = false;
    const finish = (tab: chrome.tabs.Tab | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      resolve(tab);
    };
    const onUpdated: chrome.tabs.TabUpdated = (id, change, tab) => {
      if (
        id === tabId &&
        change.status === "complete" &&
        tab.url !== "about:blank"
      )
        finish(tab);
    };
    const onRemoved = (id: number) => {
      if (id === tabId) finish(null);
    };
    const timer = setTimeout(() => finish(null), timeout);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    void chrome.tabs
      .get(tabId)
      .then((tab) => {
        // Already there: nothing more will load.
        if (tab.status === "complete" && !tab.pendingUrl && tab.url === url)
          finish(tab);
      })
      .catch(() => finish(null));
  });
}

/**
 * Opens `url` in a new tab by way of `about:blank`, so the tab exists (and
 * is recorded) before the site's first request. Resolves once it loads.
 */
export async function openTab(
  url: string,
  active: boolean,
  onCreated?: (tabId: number) => Promise<void>,
): Promise<{ tabId: number; loaded: Promise<chrome.tabs.Tab | null> } | null> {
  const tab = await chrome.tabs.create({ url: "about:blank", active });
  if (tab.id === undefined) return null;
  const tabId = tab.id;
  await onCreated?.(tabId);
  for (let waited = 0; waited < 1_000; waited += 50) {
    const current = await chrome.tabs.get(tabId).catch(() => null);
    if (!current || current.status === "complete") break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const loaded = waitForLoad(tabId, url);
  await chrome.tabs.update(tabId, { url }).catch(() => {});
  return { tabId, loaded };
}

async function closeTab(tabId: number) {
  await chrome.tabs.remove(tabId).catch(() => {});
}

/**
 * Why the loaded tab wants a person: a CAPTCHA or bot challenge, a sign-in
 * page, or null when it is the page that was asked for.
 */
async function needsHuman(
  tab: chrome.tabs.Tab,
): Promise<"captcha" | "login_required" | null> {
  const captcha = /captcha|challenge/iu.test(tab.url ?? "");
  if (isSignInUrl(tab.url)) return captcha ? "captcha" : "login_required";
  if (tab.id === undefined) return null;
  const [result] = await chrome.scripting
    .executeScript({ target: { tabId: tab.id }, func: isChallengePage })
    .catch(() => []);
  if (!result?.result) return null;
  return captcha ? "captcha" : "login_required";
}

/** What a task run tells Cubby: `browserTaskReportInput`. */
type TaskResult = {
  outcome: TaskOutcome;
  reason?: TaskFailureReason;
  /** Local diagnostics, at most 300 characters on the wire. */
  detail?: string;
};

/** `POST /api/capture/tasks/:id/report`, after any clip or receipt. */
async function report(
  connection: Connection,
  taskId: string,
  result: TaskResult,
) {
  const detail = result.detail?.trim().slice(0, 300);
  const body: TaskReportRequest = {
    outcome: result.outcome,
    ...(result.reason ? { reason: result.reason } : {}),
    ...(detail ? { detail } : {}),
  };
  await cubby<TaskReportResponse>(
    connection,
    `tasks/${encodeURIComponent(taskId)}/report`,
    { body },
  ).catch(() => null);
}

type DailyCount = { day: string; count: number };
async function dailyCount(): Promise<DailyCount> {
  const day = new Date().toISOString().slice(0, 10);
  const stored = (await chrome.storage.session.get("runnerDaily"))[
    "runnerDaily"
  ] as DailyCount | undefined;
  return stored?.day === day ? stored : { day, count: 0 };
}

/** Closes a tab left by a worker that stopped mid-task. */
async function recoverRunner(connection: Connection | null) {
  const { runner } = await readSession();
  if (!runner) return;
  await closeTab(runner.tabId);
  await writeSession("runner", null);
  if (connection)
    await report(connection, runner.taskId, {
      outcome: "skipped",
      reason: "other",
      detail: "worker_restarted",
    });
}

/** The task's VendorAccount: Cubby's id first, else the one its URL names. */
function taskAccount(config: CaptureConfig, task: CaptureTask) {
  return (
    config.vendorAccounts.find(
      (account) => account.vendorAccountId === task.vendorAccountId,
    ) ?? vendorAccountForUrl(config, task.url)
  );
}

function taskEnabled(config: CaptureConfig, task: CaptureTask) {
  if (task.kind === "product_enrichment")
    return config.settings.backgroundProductEnrichment;
  if (!config.settings.backgroundOrderFetch) return false;
  const account = taskAccount(config, task);
  return account ? account.backgroundFetch.value : true;
}

/**
 * Runs one claimed task in a quiet tab. What it read goes to Cubby first,
 * through `POST /api/capture/retailer` for a receipt or `POST
 * /api/capture/clip` for anything else; the result says what to report.
 */
async function runTask(
  connection: Connection,
  task: CaptureTask,
): Promise<TaskResult> {
  const state = await readState();
  const config = state.config?.config;
  if (!config || !taskEnabled(config, task))
    return { outcome: "skipped", reason: "other", detail: "disabled" };
  if (isDenied(task.url, state))
    return { outcome: "skipped", reason: "denied_domain" };
  if (!(await hasHostPermission(task.url)))
    return {
      outcome: "skipped",
      reason: "other",
      detail: "no_host_permission",
    };

  const opened = await openTab(task.url, false, (tabId) =>
    writeSession("runner", { tabId, taskId: task.id, startedAt: Date.now() }),
  );
  if (!opened) return { outcome: "failed", reason: "other", detail: "no_tab" };
  const { tabId } = opened;
  try {
    const loaded = await opened.loaded;
    if (!loaded)
      return { outcome: "failed", reason: "network", detail: "load_timeout" };
    // Chrome hides the URL of a site this profile cannot read: the page went
    // somewhere else, typically a sign-in host.
    if (!loaded.url)
      return {
        outcome: "needs_human",
        reason: "login_required",
        detail: "redirected",
      };
    const human = await needsHuman(loaded);
    if (human) return { outcome: "needs_human", reason: human };
    const latest = await readState();
    if (isDenied(loaded.url, latest))
      return { outcome: "skipped", reason: "denied_domain" };
    if (task.kind === "order_detail" && retailerForOrderPage(loaded.url)) {
      const record = await captureOnce(tabId, loaded.url, "background");
      if (record?.outcome === "ingested" || record?.outcome === "replayed")
        return { outcome: "completed" };
      return {
        outcome: "failed",
        // The reader could not verify the page it was sent to.
        reason: record?.outcome === "failed" ? "layout_changed" : "other",
        detail: record?.detail || "receipt_unreadable",
      };
    }
    const bundle = await readBundle(tabId);
    if (!bundle) return { outcome: "skipped", reason: "denied_domain" };
    const sent = await sendClip(
      connection,
      await clipPayload(
        connection,
        bundle,
        task.kind === "product_enrichment" ? "product" : "order",
        task.kind === "product_enrichment"
          ? { targetProductId: task.targetShortcode }
          : { targetPurchaseId: task.targetShortcode },
      ),
    );
    return sent.ok
      ? { outcome: "completed" }
      : { outcome: "failed", reason: "other", detail: sent.message };
  } catch {
    return { outcome: "failed", reason: "other", detail: "runner_error" };
  } finally {
    await closeTab(tabId);
    await writeSession("runner", null);
  }
}

let lastPoll = 0;

/** One wake of the runner. Safe to call often; it runs one at a time. */
export function runBackgroundTasks(): Promise<void> {
  return navigator.locks.request(
    RUNNER_LOCK,
    { ifAvailable: true },
    async (lock) => {
      if (!lock) return;
      const { connection, paused } = await readState();
      await recoverRunner(connection);
      if (!connection || connection.refusedAt || paused) return;
      const sync = await syncConfig(connection);
      if (sync.status !== "ok") return;
      const { settings } = sync.config.config;
      if (
        !settings.backgroundOrderFetch &&
        !settings.backgroundProductEnrichment
      )
        return;
      lastPoll = Date.now();
      for (let index = 0; index < MAX_TASKS_PER_WAKE; index++) {
        const daily = await dailyCount();
        if (daily.count >= settings.backgroundDailyCap) return;
        if ((await readState()).paused) return;
        // Cubby reads granted origins from the heartbeat, not from here.
        const claim: TaskClaimRequest = {
          kinds: [
            ...(settings.backgroundOrderFetch ? ["order_detail" as const] : []),
            ...(settings.backgroundProductEnrichment
              ? ["product_enrichment" as const]
              : []),
          ],
        };
        const next = await cubby<TaskClaimResponse>(connection, "tasks/next", {
          body: claim,
        }).catch(() => null);
        const task = next?.ok ? next.body.task : null;
        if (!task) return;
        const result = await runTask(connection, task);
        await report(connection, task.id, result);
        if (result.outcome === "needs_human") {
          const name =
            taskAccount(sync.config.config, task)?.vendorName ??
            displayDomain(task.url);
          await appendActivity(connection, {
            key: "task:" + task.id,
            kind: "background",
            at: new Date().toISOString(),
            title: `${name} needs you to sign in`,
            outcome: "needs_human",
            detail: result.reason ?? "",
          });
        }
        if (result.outcome !== "skipped")
          await chrome.storage.session.set({
            runnerDaily: { day: daily.day, count: daily.count + 1 },
          });
        if (index < MAX_TASKS_PER_WAKE - 1) await pause();
      }
    },
  );
}

/** A tab load nudges the runner when it has not polled for a minute. */
export function nudgeRunner() {
  if (Date.now() - lastPoll < MIN_POLL_GAP) return;
  lastPoll = Date.now();
  void runBackgroundTasks().catch(() => {});
}

export function isOrderListPage(rawUrl: string | undefined) {
  if (!rawUrl || !URL.canParse(rawUrl)) return false;
  const url = new URL(rawUrl);
  return (
    url.protocol === "https:" &&
    amazon.hosts.includes(url.hostname) &&
    ORDER_LIST_PATHS.some((pattern) => pattern.test(url.pathname))
  );
}

export type MissingOrdersResult =
  | { ok: true; orders: MissingOrder[]; visible: number; quiet: boolean }
  | { ok: false; message: string };

/** Asks Cubby which orders on the open Your Orders page it lacks. */
export async function findMissingOrders(
  tabId: number,
): Promise<MissingOrdersResult> {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const state = await readState();
  const { connection, paused } = state;
  if (!tab?.url || !isOrderListPage(tab.url))
    return { ok: false, message: "Open Your Orders first." };
  if (!connection || connection.refusedAt || paused)
    return { ok: false, message: "Connect Cubby first." };
  const sync = await syncConfig(connection);
  if (sync.status !== "ok") return { ok: false, message: "Cubby unreachable." };
  const account = vendorAccountForUrl(sync.config.config, tab.url);
  if (
    isDenied(tab.url, state) ||
    !account?.passiveCapture.value ||
    !(await hasHostPermission(tab.url))
  )
    return { ok: false, message: "Amazon capture is off for this browser." };
  const [injected] = await chrome.scripting.executeScript({
    target: { tabId },
    func: visibleOrderIds,
    args: [amazon.orderId.source],
  });
  const orderIds = injected?.result ?? [];
  if (!orderIds.length)
    return {
      ok: true,
      orders: [],
      visible: 0,
      quiet: account.quietBackfill.value,
    };
  const request: MissingOrdersRequest = {
    vendorDomain: "amazon.com",
    orderIds: orderIds.slice(0, 100),
  };
  const { ok, body } = await cubby<MissingOrdersResponse>(
    connection,
    "missing-orders",
    { body: request },
  );
  if (!ok || !Array.isArray(body.missingOrders))
    return {
      ok: false,
      message: body.message ?? "Cubby couldn’t check orders.",
    };
  // Only detail pages of orders actually on this page are ever opened.
  const orders = body.missingOrders.filter(
    (order) =>
      orderIds.includes(order.orderId) &&
      retailerForOrderPage(order.detailUrl) !== null &&
      orderNumber(order.detailUrl) === order.orderId,
  );
  return {
    ok: true,
    orders,
    visible: orderIds.length,
    quiet: account.quietBackfill.value,
  };
}

/**
 * Reads each missing order's detail page in one reusable background tab.
 * Stops at the first sign-in or challenge page.
 */
export function syncMissingOrders(
  sourceTabId: number,
  orders: MissingOrder[],
): Promise<{ synced: number; stopped: string | null }> {
  return navigator.locks.request(RUNNER_LOCK, async () => {
    const { connection } = await readState();
    if (!connection || !orders.length) return { synced: 0, stopped: null };
    let synced = 0;
    let stopped: string | null = null;
    let tabId: number | undefined;
    await writeSession("backfill", {
      tabId: sourceTabId,
      done: 0,
      total: orders.length,
      running: true,
    });
    try {
      for (const [index, order] of orders.entries()) {
        if ((await readState()).paused) {
          stopped = "paused";
          break;
        }
        let loading: Promise<chrome.tabs.Tab | null>;
        if (tabId === undefined) {
          const opened = await openTab(order.detailUrl, false, (id) =>
            writeSession("runner", {
              tabId: id,
              taskId: "backfill",
              startedAt: Date.now(),
            }),
          );
          if (!opened) break;
          tabId = opened.tabId;
          loading = opened.loaded;
        } else {
          loading = waitForLoad(tabId, order.detailUrl);
          await chrome.tabs.update(tabId, { url: order.detailUrl });
        }
        const loaded = await loading;
        if (!loaded?.url) {
          stopped = "load_timeout";
          break;
        }
        if (await needsHuman(loaded)) {
          stopped = "sign_in_required";
          await appendActivity(connection, {
            key: "backfill:" + sourceTabId,
            kind: "background",
            at: new Date().toISOString(),
            title: "Amazon needs you to sign in",
            outcome: "needs_human",
            detail: "Sign in to Amazon, then sync again.",
          });
          break;
        }
        const record = await captureOnce(tabId, loaded.url, "background");
        if (record?.outcome === "ingested" || record?.outcome === "replayed")
          synced += 1;
        await writeSession("backfill", {
          tabId: sourceTabId,
          done: index + 1,
          total: orders.length,
          running: index + 1 < orders.length,
        });
        if (index + 1 < orders.length) await pause();
      }
    } finally {
      if (tabId !== undefined) await closeTab(tabId);
      await writeSession("runner", null);
      const { backfill } = await readSession();
      if (backfill)
        await writeSession("backfill", { ...backfill, running: false });
    }
    return { synced, stopped };
  });
}

const quietRuns = new Map<string, number>();
/** With quiet backfill on, a loaded Your Orders page syncs by itself. */
export async function quietBackfill(tabId: number, url: string) {
  const key = tabId + url;
  if (Date.now() - (quietRuns.get(key) ?? 0) < 10 * 60_000) return;
  quietRuns.set(key, Date.now());
  const found = await findMissingOrders(tabId);
  if (found.ok && found.quiet && found.orders.length)
    await syncMissingOrders(tabId, found.orders);
}
