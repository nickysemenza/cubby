/**
 * The MV3-safe background runner and the stateless order-list sync, for any
 * store.
 *
 * Neither assumes a long-lived worker. The runner wakes on `chrome.alarms`
 * (one minute or more apart) and on tab loads, claims one task at a time from
 * `POST /api/capture/tasks/next`, and holds the claim only as long as Cubby's
 * `claimExpiresAt`. The tab it opens is written to `chrome.storage.session`,
 * so a worker that restarts mid-task closes the orphaned tab and reports the
 * task `skipped` on its next wake.
 *
 * Guardrails: at most one quiet background tab at a time (a Web Lock shared
 * with the order-list sync), 3–5 s between tasks, a local cap of
 * `backgroundDailyCap` tabs in any rolling 24 hours (kept in
 * `chrome.storage.local`, so neither a browser restart nor midnight resets
 * it; a quiet backfill's detail pages count too), 15 s to load, read-only,
 * and an immediate close with `needs_human` on a sign-in, CAPTCHA or
 * bot-challenge page. Before any script runs in a task's tab, the URL it
 * landed on must still be on the task's `expectedHost` (and, for a Product,
 * the same page); a redirect anywhere else closes the tab unread. An order
 * task's page must then show `expectedOrderId` alone. After each read, the
 * live tab and the URL the page reported are checked again, so a late
 * navigation sends nothing. Every task goes through the one clip coordinator
 * (`trigger: "background"`, `taskId`); a receipt Cubby holds for review is
 * reported `held_for_review`, never `completed`.
 *
 * The order-list sync reads the same-row order numbers and detail links on
 * the order list the member has open, asks Cubby which orders it lacks,
 * holds without lines or could enrich, and reads only those detail pages,
 * through the links the list itself carries. It keeps no list of orders or
 * links; the next visit asks Cubby again. Its tab is tracked apart from
 * server tasks, and a worker restart marks the sync interrupted so the popup
 * offers to retry.
 */
import {
  bareUrl,
  cubby,
  type CaptureConfig,
  type CaptureTask,
  type ClipIntent,
  type MissingOrdersRequest,
  type MissingOrdersResponse,
  type TaskClaimRequest,
  type TaskClaimResponse,
  type TaskFailureReason,
  type TaskOutcome,
  type TaskReportRequest,
  type TaskReportResponse,
} from "./api.ts";
import { clipTab, readBundle, type ClipResult } from "./clip.ts";
import { isChallengePage } from "./compact-bundle.ts";
import {
  deniedDomains,
  domainApproved,
  hasHostPermission,
  isDenied,
  storePolicy,
  syncConfig,
} from "./config-sync.ts";
import { displayDomain, hostOf, safeOrderDetailUrl } from "./deny-list.ts";
import { inspectBundle, orderKey, showsOrder } from "./inspect.ts";
import {
  appendActivity,
  orderListKey,
  readSession,
  readState,
  sameConnection,
  writeSession,
  type Connection,
  type ExtensionState,
} from "./state.ts";

const RUNNER_LOCK = "cubby-runner";
const LOAD_TIMEOUT = 15_000;
const MAX_TASKS_PER_WAKE = 3;
const MIN_POLL_GAP = 60_000;
const TASK_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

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
      /\/(?:signin|sign-in|login|log-in|challenge)\b|captcha/iu.test(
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

/** Why a URL alone shows the site wants a person, before the page is read. */
function humanUrl(rawUrl: string | undefined) {
  if (!isSignInUrl(rawUrl)) return null;
  return /captcha|challenge/iu.test(rawUrl ?? "")
    ? "captcha"
    : "login_required";
}

/**
 * Why the loaded tab wants a person: a CAPTCHA or bot challenge, a sign-in
 * page, or null when it is the page that was asked for. Only call it on a
 * page the extension may read: it runs a script there.
 */
async function needsHuman(
  tab: chrome.tabs.Tab,
): Promise<"captcha" | "login_required" | null> {
  const captcha = /captcha|challenge/iu.test(tab.url ?? "");
  const fromUrl = humanUrl(tab.url);
  if (fromUrl) return fromUrl;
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

const DAY_MS = 24 * 60 * 60_000;
/** More than any `backgroundDailyCap` Cubby issues. */
const MAX_CLAIMS_KEPT = 100;

/**
 * When each task tab of the last 24 hours opened, newest last. An entry dated
 * ahead of the clock still counts, so setting the clock back frees nothing.
 */
async function recentClaims(now = Date.now()): Promise<number[]> {
  const stored = (await chrome.storage.local.get("runnerClaims"))[
    "runnerClaims"
  ];
  return (Array.isArray(stored) ? stored : [])
    .filter((at): at is number => typeof at === "number" && at > now - DAY_MS)
    .slice(-MAX_CLAIMS_KEPT);
}

/** Counts a task tab against the rolling cap the moment it opens. */
async function recordClaim(claimedAt: number) {
  const claims = await recentClaims(claimedAt);
  await chrome.storage.local.set({
    runnerClaims: [...claims, claimedAt].slice(-MAX_CLAIMS_KEPT),
  });
}

/** Closes a task tab left by a worker that stopped mid-task. */
async function recoverRunner(connection: Connection | null) {
  const { runner } = await readSession();
  if (!runner) return;
  await closeTab(runner.tabId);
  await writeSession("runner", null);
  // Only a task Cubby issued is reported; its id is always a UUID.
  if (connection && TASK_ID.test(runner.taskId))
    await report(connection, runner.taskId, {
      outcome: "skipped",
      reason: "other",
      detail: "worker_restarted",
    });
}

/**
 * Closes a missing-orders sync's tab left by a worker that stopped mid-sync,
 * and marks the sync interrupted so the popup offers to retry. Only called
 * while holding the runner lock, which a live sync always holds.
 */
async function recoverBackfill() {
  const { backfill } = await readSession();
  if (!backfill?.running) return;
  if (backfill.workerTabId !== undefined) await closeTab(backfill.workerTabId);
  const { workerTabId: _closed, ...rest } = backfill;
  await writeSession("backfill", {
    ...rest,
    running: false,
    interrupted: true,
  });
}

/**
 * Cleans up after a worker that stopped mid-task or mid-sync. Runs on every
 * worker start; a no-op while a live task or sync holds the lock.
 */
export function recoverInterruptedWork(): Promise<void> {
  return navigator.locks.request(
    RUNNER_LOCK,
    { ifAvailable: true },
    async (lock) => {
      if (!lock) return;
      const { connection } = await readState();
      await recoverRunner(connection);
      await recoverBackfill();
    },
  );
}

/** A host without a leading `www.`, so `www.shop.example` is `shop.example`. */
const bareHost = (host: string | null | undefined) =>
  host?.toLowerCase().replace(/^www\./u, "") ?? null;

const pagePath = (url: URL) => url.pathname.replace(/\/+$/u, "") || "/";

/**
 * Whether a URL the task's tab landed on is still the task's page: on the
 * task's `expectedHost` (redirects to another host fail), and for a Product,
 * or an order task without an expected order number, the same path. An order
 * task's identity is otherwise checked on the page itself, by the order
 * number it shows.
 */
function verifyTaskUrl(task: CaptureTask, finalUrl: string): boolean {
  if (!URL.canParse(finalUrl) || !URL.canParse(task.url)) return false;
  const landed = new URL(finalUrl);
  if (
    landed.protocol !== "https:" ||
    bareHost(landed.hostname) !== bareHost(task.expectedHost)
  )
    return false;
  if (task.kind === "order_detail" && task.expectedOrderId) return true;
  return pagePath(landed) === pagePath(new URL(task.url));
}

/**
 * Why a task's tab is no longer the task's page once it has been read, or
 * null when it still is. The page can move on while a script reads it (a
 * late redirect, a script or a click), so both the live tab and the URL the
 * page reported for itself must still be the readable page the task landed
 * on: same store host and same path, even where an order task let the
 * landing path differ from the task URL.
 */
async function strayedAfterRead(
  task: CaptureTask,
  tabId: number,
  landedUrl: string,
  readUrl: string,
): Promise<TaskResult | null> {
  const live = await chrome.tabs.get(tabId).catch(() => null);
  const state = await readState();
  const urls = [live?.url, live?.pendingUrl, readUrl].filter(
    (url): url is string => Boolean(url),
  );
  if (urls.some((url) => isDenied(url, state)))
    return { outcome: "skipped", reason: "denied_domain" };
  const landedPath = pagePath(new URL(landedUrl));
  const stayed = (url: string) =>
    verifyTaskUrl(task, url) && pagePath(new URL(url)) === landedPath;
  if (!live?.url || !urls.every(stayed))
    return {
      outcome: "failed",
      reason: "identity_mismatch",
      detail: "navigated",
    };
  return null;
}

/**
 * Whether this browser runs `task`. An order task follows its store's
 * effective `backgroundFetch` (the VendorAccount's value, which already folds
 * in the member default), so an account turned on overrides a default that
 * is off and the other way round.
 */
function taskEnabled(config: CaptureConfig, task: CaptureTask) {
  if (task.kind === "product_enrichment")
    return config.settings.backgroundProductEnrichment;
  const account = config.vendorAccounts.find(
    (candidate) => candidate.vendorAccountId === task.vendorAccountId,
  );
  return account
    ? account.backgroundFetch.value
    : storePolicy(config, task.url).backgroundFetch;
}

/**
 * Why `task` may not run now, from the current state, or null when it may:
 * its mode must be on (the member default or the account's override), its
 * store approved for capture in Cubby, and its page not denied. Checked
 * before the tab opens and again before anything is sent.
 */
function taskBlocked(
  state: ExtensionState,
  task: CaptureTask,
): TaskResult | null {
  const config = state.config?.config;
  if (state.paused || !config || !taskEnabled(config, task))
    return { outcome: "skipped", reason: "other", detail: "disabled" };
  if (isDenied(task.url, state))
    return { outcome: "skipped", reason: "denied_domain" };
  if (!domainApproved(config, task.url))
    return { outcome: "skipped", reason: "other", detail: "not_approved" };
  return null;
}

/**
 * Whether the page in `tabId` still shows exactly `orderId`: read again
 * after the pictures were staged, so a page that changed order in the
 * meantime sends nothing.
 */
async function stillShowsOrder(tabId: number, orderId: string) {
  const bundle = await readBundle(tabId, true).catch(() => null);
  return Boolean(bundle && showsOrder(await inspectBundle(bundle), orderId));
}

/** Whether any order task could run: the default or any one account. */
const orderFetchEnabled = (config: CaptureConfig) =>
  config.settings.backgroundOrderFetch ||
  config.vendorAccounts.some((account) => account.backgroundFetch.value);

/** What a clip's answer tells Cubby about its task. */
function clipOutcome(result: ClipResult): TaskResult {
  if (result.ok)
    return result.response.stage === "needs_review"
      ? { outcome: "failed", reason: "held_for_review" }
      : { outcome: "completed" };
  switch (result.reason) {
    case "identity_mismatch":
      return { outcome: "failed", reason: "identity_mismatch", detail: "page" };
    case "navigated":
      return {
        outcome: "failed",
        reason: "identity_mismatch",
        detail: "navigated",
      };
    case "denied":
      return { outcome: "skipped", reason: "denied_domain" };
    case "unavailable":
      return { outcome: "failed", reason: "network", detail: result.message };
    default:
      return { outcome: "failed", reason: "other", detail: result.message };
  }
}

/**
 * Runs one claimed task in a quiet tab. What it read goes to Cubby first,
 * through the one clip coordinator; the result says what to report.
 */
async function runTask(
  connection: Connection,
  task: CaptureTask,
): Promise<TaskResult> {
  const blocked = taskBlocked(await readState(), task);
  if (blocked) return blocked;
  if (!verifyTaskUrl(task, task.url))
    return { outcome: "skipped", reason: "other", detail: "unverified_url" };
  if (!(await hasHostPermission(task.url)))
    return {
      outcome: "skipped",
      reason: "other",
      detail: "no_host_permission",
    };

  const opened = await openTab(task.url, false, async (tabId) => {
    const startedAt = Date.now();
    await writeSession("runner", { tabId, taskId: task.id, startedAt });
    await recordClaim(startedAt);
  });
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
    // Everything below reads only the URL until the page is known to be on
    // the task's store; no script runs anywhere else.
    const fromUrl = humanUrl(loaded.url);
    if (fromUrl) return { outcome: "needs_human", reason: fromUrl };
    if (isDenied(loaded.url, await readState()))
      return { outcome: "skipped", reason: "denied_domain" };
    if (!verifyTaskUrl(task, loaded.url))
      return {
        outcome: "failed",
        reason: "identity_mismatch",
        detail: "redirected",
      };
    const human = await needsHuman(loaded);
    if (human) return { outcome: "needs_human", reason: human };
    // The challenge check ran a script; the page may have moved since.
    const movedEarly = await strayedAfterRead(
      task,
      tabId,
      loaded.url,
      loaded.url,
    );
    if (movedEarly) return movedEarly;
    let strayed: TaskResult | null = null;
    const landedUrl = loaded.url;
    const expectedOrderId =
      task.kind === "order_detail" ? task.expectedOrderId : null;
    const result = await clipTab({
      tabId,
      destination: task.kind === "product_enrichment" ? "product" : "order",
      trigger: "background",
      taskId: task.id,
      connection,
      expectedHost: task.expectedHost,
      expectedOrderId,
      targets:
        task.kind === "product_enrichment"
          ? { targetProductId: task.targetShortcode }
          : { targetPurchaseId: task.targetShortcode },
      // Nothing is staged or clipped unless the task is still allowed, and
      // the tab and what was read are still the task's own page, showing
      // the task's order.
      stillValid: async (readUrl) => {
        strayed =
          taskBlocked(await readState(), task) ??
          (await strayedAfterRead(task, tabId, landedUrl, readUrl));
        if (
          !strayed &&
          expectedOrderId &&
          !(await stillShowsOrder(tabId, expectedOrderId))
        )
          strayed = {
            outcome: "failed",
            reason: "identity_mismatch",
            detail: "page",
          };
        return strayed
          ? (strayed.detail ?? strayed.reason ?? "navigated")
          : null;
      },
    });
    return strayed ?? clipOutcome(result);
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
      await recoverBackfill();
      if (!connection || connection.refusedAt || paused) return;
      const sync = await syncConfig(connection);
      if (sync.status !== "ok") return;
      const { settings } = sync.config.config;
      const orders = orderFetchEnabled(sync.config.config);
      if (!orders && !settings.backgroundProductEnrichment) return;
      lastPoll = Date.now();
      for (let index = 0; index < MAX_TASKS_PER_WAKE; index++) {
        if ((await recentClaims()).length >= settings.backgroundDailyCap)
          return;
        if ((await readState()).paused) return;
        // Cubby reads granted origins from the heartbeat, not from here.
        const claim: TaskClaimRequest = {
          kinds: [
            ...(orders ? ["order_detail" as const] : []),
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
            sync.config.config.vendorAccounts.find(
              (account) => account.vendorAccountId === task.vendorAccountId,
            )?.vendorName ?? displayDomain(task.url);
          await appendActivity(connection, {
            key: "task:" + task.id,
            kind: "background",
            at: new Date().toISOString(),
            title: `${name} needs you to sign in`,
            outcome: "needs_human",
            detail: result.reason ?? "",
          });
        }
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

/** One order of an order list, with the detail link the list itself carries. */
type ListedOrder = { orderId: string; detailUrl: string; intent: ClipIntent };

/** One order on the current order list that Cubby already holds. */
type MatchedListOrder = {
  orderId: string;
  purchaseShortcode: string;
  status: MissingOrdersResponse["items"][number]["status"];
};

export type MissingOrdersResult =
  | {
      ok: true;
      /** Orders with a same-row detail link on the page. */
      visible: number;
      /** Missing orders, then orders Cubby holds without lines. */
      syncOrderIds: string[];
      /** Count of orders not yet recorded in Cubby at all. */
      missingCount: number;
      /** Count of orders already linked to a Purchase that still lack items. */
      unitemizedCount: number;
      /** Itemized orders whose lines lack Product links or photos. */
      enrichOrderIds: string[];
      /** Orders on this page already linked to a Cubby Purchase (ephemeral). */
      matched: MatchedListOrder[];
      /** Whether Cubby resolved a unique store Vendor for this order list. */
      vendorResolved: boolean;
      held: number;
      /** Whether quiet backfill is on for this store. */
      quiet: boolean;
      /** The order list page read, as `orderListKey` gives it. */
      listUrl: string;
    }
  | { ok: false; message: string };

/**
 * Reads the order list open in `tabId` and asks Cubby which of its orders
 * are missing, unitemized or enrichable. The detail links stay here; Cubby
 * gets the page's origin and path and the order numbers alone.
 */
async function scanOrderList(
  tabId: number,
  pinnedBinding?: Binding,
): Promise<
  | {
      ok: true;
      result: Extract<MissingOrdersResult, { ok: true }>;
      orders: Map<string, ListedOrder>;
    }
  | { ok: false; message: string }
> {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const state = await readState();
  const connection = pinnedBinding?.connection ?? state.connection;
  const paused = state.paused;
  const listUrl = orderListKey(tab?.url);
  const pageUrl = bareUrl(tab?.url);
  const hostname = tab?.url ? hostOf(tab.url) : null;
  if (!tab?.url || !listUrl || !pageUrl || !hostname)
    return { ok: false, message: "Open an order list first." };
  if (!connection || connection.refusedAt || paused)
    return { ok: false, message: "Connect Cubby first." };
  if (pinnedBinding && (await bindingBroken(pinnedBinding)))
    return { ok: false, message: "Connect Cubby first." };
  const sync = await syncConfig(connection);
  if (sync.status !== "ok") return { ok: false, message: "Cubby unreachable." };
  if (pinnedBinding && (await bindingBroken(pinnedBinding)))
    return { ok: false, message: "Connect Cubby first." };
  if (isDenied(tab.url, state) || !(await hasHostPermission(tab.url)))
    return { ok: false, message: "Cubby doesn’t read this page." };
  const config = sync.config.config;
  const bundle = await readBundle(tabId, true).catch(() => null);
  const visible = bundle ? (await inspectBundle(bundle)).visibleOrders : [];
  const quiet =
    domainApproved(config, tab.url) &&
    storePolicy(config, tab.url).quietBackfill;
  const empty = {
    ok: true as const,
    visible: 0,
    syncOrderIds: [],
    missingCount: 0,
    unitemizedCount: 0,
    enrichOrderIds: [],
    matched: [] as MatchedListOrder[],
    vendorResolved: false,
    held: 0,
    quiet,
    listUrl,
  };
  // Only same-origin HTTPS detail links the list itself carries, that only
  // show a page: never an action, sign-in, secret or email in the link.
  const origin = new URL(tab.url).origin;
  const listed = visible.filter(
    (row) =>
      URL.canParse(row.detailUrl) &&
      new URL(row.detailUrl).origin === origin &&
      !isDenied(row.detailUrl, state) &&
      safeOrderDetailUrl(
        row.detailUrl,
        tab.url!,
        deniedDomains(state.config?.config),
      ),
  );
  if (!listed.length) return { ok: true, result: empty, orders: new Map() };
  const request: MissingOrdersRequest = {
    url: pageUrl,
    hostname,
    orderIds: listed.map((row) => row.orderId).slice(0, 100),
  };
  const answer = await cubby<MissingOrdersResponse>(
    connection,
    "missing-orders",
    { body: request },
  ).catch(() => null);
  if (!answer?.ok || !Array.isArray(answer.body.items))
    return {
      ok: false,
      message: answer?.body.message ?? "Cubby couldn’t check orders.",
    };
  const byKey = new Map(listed.map((row) => [orderKey(row.orderId), row]));
  const orders = new Map<string, ListedOrder>();
  const pick = (ids: readonly string[], intent: ClipIntent) =>
    ids.flatMap((id) => {
      const row = byKey.get(orderKey(id));
      if (!row || orders.has(orderKey(id))) return [];
      orders.set(orderKey(id), { ...row, intent });
      return [row.orderId];
    });
  const missing = pick(answer.body.missingOrderIds, "save");
  const unitemized = pick(answer.body.unitemizedOrderIds, "itemize");
  const enrich = pick(answer.body.enrichableOrderIds, "enrich");
  const matched: MatchedListOrder[] = answer.body.items.flatMap((item) =>
    item.purchaseShortcode
      ? [
          {
            orderId: item.orderId,
            purchaseShortcode: item.purchaseShortcode,
            status: item.status,
          },
        ]
      : [],
  );
  return {
    ok: true,
    orders,
    result: {
      ...empty,
      visible: listed.length,
      syncOrderIds: [...missing, ...unitemized],
      missingCount: missing.length,
      unitemizedCount: unitemized.length,
      enrichOrderIds: enrich,
      matched,
      vendorResolved: answer.body.vendor !== null,
      held: answer.body.heldOrderIds.length,
    },
  };
}

/** Asks Cubby which orders on the open order list it lacks or could enrich. */
export async function findMissingOrders(
  tabId: number,
): Promise<MissingOrdersResult> {
  const scan = await scanOrderList(tabId);
  return scan.ok ? scan.result : scan;
}

/**
 * Re-reads the order list open in `tabId`, asks Cubby again, and syncs
 * (`sync`: save missing, itemize unitemized) or enriches (`enrich`) the
 * orders it still reports, limited to `wanted` when given.
 */
export async function startOrderSync(
  tabId: number,
  mode: "sync" | "enrich",
  wanted: readonly string[] | null,
  quiet: { dailyCap: number } | null = null,
): Promise<{ ok: true; started: number } | { ok: false; message: string }> {
  // Bound before the asynchronous order-list scan AND before waiting on the
  // runner lock: a connection switch during the scan or queue never inherits
  // this batch's discovered orders.
  const binding = await currentBinding();
  if (!binding) return { ok: false, message: "Connect Cubby first." };
  const scan = await scanOrderList(tabId, binding);
  if (!scan.ok) return scan;
  if (await bindingBroken(binding))
    return { ok: false, message: "Connect Cubby first." };
  const ids =
    mode === "sync" ? scan.result.syncOrderIds : scan.result.enrichOrderIds;
  const keys = wanted ? new Set(wanted.map(orderKey)) : null;
  const orders = ids
    .filter((id) => !keys || keys.has(orderKey(id)))
    .map((id) => scan.orders.get(orderKey(id))!)
    .filter(Boolean);
  if (!orders.length) return { ok: true, started: 0 };
  const run = syncOrders(
    binding,
    tabId,
    scan.result.listUrl,
    mode,
    orders,
    quiet,
  );
  if (quiet) await run.catch(() => {});
  else void run.catch(() => {});
  return { ok: true, started: orders.length };
}

/** The connection a batch started under: its key, origin and grant. */
type Binding = { connection: Connection; grantId: string };

/** The current connection as a batch binds to it, or null. */
async function currentBinding(): Promise<Binding | null> {
  const { connection, config, paused } = await readState();
  const grantId = config?.config.grant.id;
  if (!connection || connection.refusedAt || paused || !grantId) return null;
  return { connection, grantId };
}

/**
 * Why a batch's connection no longer holds: paused, disconnected, switched
 * to another account or key, or revoked. Null while it does.
 */
async function bindingBroken(binding: Binding): Promise<string | null> {
  const { connection, config, paused } = await readState();
  if (paused) return "paused";
  if (
    !connection ||
    connection.refusedAt ||
    !sameConnection(connection, binding.connection) ||
    config?.config.grant.id !== binding.grantId
  )
    return "disconnected";
  return null;
}

/** `url` is on exactly `landed`'s origin and path. */
function samePage(url: string, landed: URL) {
  if (!URL.canParse(url)) return false;
  const parsed = new URL(url);
  return (
    parsed.origin === landed.origin && pagePath(parsed) === pagePath(landed)
  );
}

/**
 * Reads each order's detail page, through the link its list row carries, in
 * one reusable background tab, and clips it with the order's intent
 * (`trigger: "manual"` for a sync the member clicked, `"backfill"` for a
 * quiet backfill). Each link is checked again before it opens: same store,
 * HTTPS, and no action, sign-in, secret or email in it. A page that lands
 * elsewhere or shows another
 * order is never clipped, and the page is checked again after its pictures
 * are staged: same origin and path it landed on, same order shown. Stops at
 * the first sign-in or challenge page. The batch is bound to the connection
 * it started under: a disconnect, account switch, revocation or pause stops
 * it at once, and nothing is ever sent under a replacement connection: the
 * binding is taken before the batch waits on the runner lock and checked
 * the moment it gets it. A
 * quiet backfill, which the member did not start, also counts each detail
 * page against the rolling `dailyCap` the background runner keeps, and
 * stops when it is reached.
 */
function syncOrders(
  binding: Binding,
  sourceTabId: number,
  listUrl: string,
  mode: "sync" | "enrich",
  orders: ListedOrder[],
  quiet: { dailyCap: number } | null,
): Promise<{ synced: number; stopped: string | null }> {
  return navigator.locks.request(RUNNER_LOCK, async () => {
    // The connection may have changed while the batch waited on the lock.
    const lostWaiting = await bindingBroken(binding);
    if (lostWaiting) return { synced: 0, stopped: lostWaiting };
    if (!orders.length) return { synced: 0, stopped: null };
    const { connection } = binding;
    let stopped: string | null = null;
    let tabId: number | undefined;
    // Counts only, never order numbers or links. The sync's own tab is
    // recorded here, never as a server task in `runner`.
    const progress = {
      tabId: sourceTabId,
      listUrl,
      mode,
      total: orders.length,
      done: 0,
      succeeded: 0,
      failed: 0,
      running: true,
    };
    const save = () =>
      writeSession("backfill", {
        ...progress,
        ...(tabId !== undefined && progress.running
          ? { workerTabId: tabId }
          : {}),
      });
    const failed = async (index: number) => {
      progress.done = index + 1;
      progress.failed += 1;
      await save();
      if (index + 1 < orders.length) await pause();
    };
    await save();
    try {
      for (const [index, order] of orders.entries()) {
        const broken = await bindingBroken(binding);
        if (broken) {
          stopped = broken;
          break;
        }
        // Checked again right before the link opens, against the deny list
        // as it is now.
        if (
          !safeOrderDetailUrl(
            order.detailUrl,
            listUrl,
            deniedDomains((await readState()).config?.config),
          )
        ) {
          await failed(index);
          continue;
        }
        if (quiet) {
          if ((await recentClaims()).length >= quiet.dailyCap) {
            stopped = "daily_cap";
            break;
          }
          await recordClaim(Date.now());
        }
        const host = hostOf(order.detailUrl);
        let loading: Promise<chrome.tabs.Tab | null>;
        if (tabId === undefined) {
          const opened = await openTab(order.detailUrl, false, async (id) => {
            tabId = id;
            await save();
          });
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
        const fromUrl = humanUrl(loaded.url);
        if (
          !fromUrl &&
          (isDenied(loaded.url, await readState()) ||
            bareHost(hostOf(loaded.url)) !== bareHost(host))
        ) {
          // Redirected off the store: never read it.
          await failed(index);
          continue;
        }
        if (fromUrl || (await needsHuman(loaded))) {
          stopped = "sign_in_required";
          await appendActivity(connection, {
            key: "backfill:" + sourceTabId,
            kind: "background",
            at: new Date().toISOString(),
            title: `${displayDomain(listUrl)} needs you to sign in`,
            outcome: "needs_human",
            detail: "Sign in to the store, then sync again.",
          });
          break;
        }
        const pageTab = tabId;
        const landed = new URL(loaded.url);
        const result = await clipTab({
          tabId: pageTab,
          destination: "order",
          intent: order.intent,
          // A quiet backfill Cubby enabled is `backfill`; a sync the member
          // clicked in the popup is `manual`.
          trigger: quiet ? "backfill" : "manual",
          expectedHost: host,
          expectedOrderId: order.orderId,
          connection,
          // Right after the read and again after staging: still this batch's
          // connection, still the page it landed on, still this order.
          stillValid: async (readUrl) => {
            const lost = await bindingBroken(binding);
            if (lost) return lost;
            const live = await chrome.tabs.get(pageTab).catch(() => null);
            const state = await readState();
            const urls = [live?.url, live?.pendingUrl, readUrl].filter(
              (url): url is string => Boolean(url),
            );
            if (
              !live?.url ||
              urls.some((url) => isDenied(url, state)) ||
              !urls.every((url) => samePage(url, landed))
            )
              return "navigated";
            return (await stillShowsOrder(pageTab, order.orderId))
              ? null
              : "The page shows a different order.";
          },
        });
        const lost = await bindingBroken(binding);
        if (lost) {
          stopped = lost;
          break;
        }
        if (result.ok) progress.succeeded += 1;
        else progress.failed += 1;
        progress.done = index + 1;
        await save();
        if (index + 1 < orders.length) await pause();
      }
    } finally {
      if (tabId !== undefined) await closeTab(tabId);
      progress.running = false;
      // Another connection's popup never sees this batch's progress.
      if (await bindingBroken(binding).then((lost) => lost === "disconnected"))
        await writeSession("backfill", null);
      else
        await writeSession("backfill", {
          ...progress,
          ...(stopped ? { stopped } : {}),
        });
    }
    return { synced: progress.succeeded, stopped };
  });
}

const quietRuns = new Map<string, number>();
/**
 * With quiet backfill on for an approved store, a loaded order list syncs
 * its missing and unitemized orders by itself.
 */
export async function quietBackfill(tabId: number, url: string) {
  const key = tabId + url;
  if (Date.now() - (quietRuns.get(key) ?? 0) < 10 * 60_000) return;
  quietRuns.set(key, Date.now());
  const found = await findMissingOrders(tabId);
  if (!found.ok || !found.quiet || !found.syncOrderIds.length) return;
  const dailyCap =
    (await readState()).config?.config.settings.backgroundDailyCap ?? 0;
  await startOrderSync(tabId, "sync", found.syncOrderIds, { dailyCap });
}
