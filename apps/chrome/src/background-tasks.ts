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
  isHttpsUrl,
  type CaptureConfig,
  type CaptureTask,
  type ClipDestination,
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
import {
  clipTab,
  readBundle,
  type ClipResult,
  type ClipTargets,
} from "./clip.ts";
import {
  isChallengePage,
  waitForStableDom,
  type PageBundle,
} from "./compact-bundle.ts";
import { stageEachImage } from "./media-upload.ts";
import { isQuietHoursNow } from "./quiet-hours.ts";
import {
  deniedDomains,
  domainApproved,
  hasHostPermission,
  isCubbyOrigin,
  isDenied,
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
 * Waits for `tabId` to reach either `status === "complete"` OR content-aware
 * readiness (interactive DOM with substantive primary content after 2.5 s so
 * slow third-party ad pixels never stall reads for 15 s). Null on timeout or
 * tab close. Call before starting navigation so no completion is missed.
 */
function waitForLoad(tabId: number, url: string, timeout = LOAD_TIMEOUT) {
  return new Promise<chrome.tabs.Tab | null>((resolve) => {
    let settled = false;
    const finish = (tab: chrome.tabs.Tab | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(probeStartTimer);
      if (probeInterval !== null) clearInterval(probeInterval);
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
    const probeReady = async () => {
      if (settled) return;
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (
        !tab?.url ||
        tab.url === "about:blank" ||
        !tab.url.startsWith("https://")
      )
        return;
      if (tab.status === "complete") {
        finish(tab);
        return;
      }
      const ready = await chrome.scripting
        .executeScript({
          target: { tabId },
          func: () => {
            if (document.readyState === "loading") return false;
            const len = (document.body?.innerText ?? "").trim().length;
            if (len >= 250) return true;
            return Boolean(
              document.querySelector(
                'script[type="application/ld+json"], main, article',
              ),
            );
          },
        })
        .then((frames) => frames[0]?.result === true)
        .catch(() => false);
      if (ready && !settled) finish(tab);
    };
    let probeInterval: ReturnType<typeof setInterval> | null = null;
    const probeStartTimer = setTimeout(() => {
      void probeReady();
      probeInterval = setInterval(() => void probeReady(), 1_000);
    }, 2_500);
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
 * Tucks a background capture tab into a single collapsed green "Cubby" tab
 * group in its window so background fetches never clutter the tab strip.
 */
async function tuckTabInCubbyGroup(tabId: number) {
  if (
    typeof chrome.tabs.group !== "function" ||
    typeof chrome.tabGroups?.query !== "function" ||
    typeof chrome.tabGroups?.update !== "function"
  )
    return;
  try {
    const tab = await chrome.tabs.get(tabId);
    const existing = await chrome.tabGroups.query({
      title: "Cubby",
      ...(tab.windowId !== undefined ? { windowId: tab.windowId } : {}),
    });
    const groupId = existing[0]?.id;
    const assignedId = await chrome.tabs.group(
      groupId !== undefined ? { tabIds: tabId, groupId } : { tabIds: tabId },
    );
    await chrome.tabGroups.update(assignedId, {
      title: "Cubby",
      color: "green",
      collapsed: true,
    });
  } catch {
    // Gracefully skip grouping where unsupported (e.g. headless or incognito).
  }
}

/**
 * Opens `url` in a new tab by way of `about:blank`, so the tab exists (and
 * is recorded) before the site's first request. Resolves once it loads.
 */
async function openTab(
  url: string,
  active: boolean,
  onCreated?: (tabId: number) => Promise<void>,
): Promise<{ tabId: number; loaded: Promise<chrome.tabs.Tab | null> } | null> {
  const tab = await chrome.tabs.create({ url: "about:blank", active });
  if (tab.id === undefined) return null;
  const tabId = tab.id;
  if (!active) await tuckTabInCubbyGroup(tabId);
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
): Promise<boolean> {
  const detail = result.detail?.trim().slice(0, 300);
  const body: TaskReportRequest = {
    outcome: result.outcome,
    ...(result.reason ? { reason: result.reason } : {}),
    ...(detail ? { detail } : {}),
  };
  const response = await cubby<TaskReportResponse>(
    connection,
    `tasks/${encodeURIComponent(taskId)}/report`,
    { body },
  ).catch(() => null);
  return Boolean(response?.ok && response.body.accepted);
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
async function recoverRunner(
  connection: Connection | null,
  options: { reportNetwork?: boolean } = {},
) {
  const { runner } = await readSession();
  if (!runner) return;
  await closeTab(runner.tabId);
  await writeSession("runner", null);
  // Only a task or agent command Cubby issued is reported; its id is always a UUID.
  if (options.reportNetwork !== false && connection) {
    if (TASK_ID.test(runner.taskId)) {
      await report(connection, runner.taskId, {
        outcome: "skipped",
        reason: "other",
        detail: "worker_restarted",
      });
    } else if (runner.taskId.startsWith("agent:") && runner.claimToken) {
      const commandId = runner.taskId.slice("agent:".length);
      if (TASK_ID.test(commandId)) {
        await reportAgentCommandResult(connection, commandId, {
          outcome: "failed",
          claimToken: runner.claimToken,
          errorCode: "tab_closed",
          errorMessage: "Chrome extension restarted during observation.",
        });
      }
    }
  }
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
      const { connection, config } = await readState();
      await recoverRunner(connection, {
        reportNetwork: !isQuietHoursNow(config?.config.quietHours),
      });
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

/** Whether this browser runs `task`. */
function taskEnabled(config: CaptureConfig, task: CaptureTask) {
  return task.kind === "product_enrichment"
    ? config.settings.backgroundProductEnrichment
    : config.settings.backgroundOrderFetch;
}

/**
 * Why `task` may not run now, from the current state, or null when it may:
 * its mode must be on, its store approved for capture in Cubby, and its page
 * not denied. Checked before the tab opens and again before anything is sent.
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

export type BackgroundRunSummary = {
  ran: number;
  completed: number;
  needsHuman: number;
  failed: number;
  idleReason: string | null;
  quietHours: boolean;
};

/** One wake of the runner. Safe to call often; it runs one at a time. */
export function runBackgroundTasks(
  options: {
    vendorAccountId?: string;
    force?: boolean;
    maxTasks?: number;
  } = {},
): Promise<BackgroundRunSummary> {
  const empty: BackgroundRunSummary = {
    ran: 0,
    completed: 0,
    needsHuman: 0,
    failed: 0,
    idleReason: null,
    quietHours: false,
  };
  return navigator.locks.request(
    RUNNER_LOCK,
    { ifAvailable: true },
    async (lock): Promise<BackgroundRunSummary> => {
      if (!lock) return { ...empty, idleReason: "busy" };
      const { connection, paused, config: cachedConfig } = await readState();
      const quietBeforeSync =
        !options.force && isQuietHoursNow(cachedConfig?.config.quietHours);
      await recoverRunner(connection, { reportNetwork: !quietBeforeSync });
      await recoverBackfill();
      if (!connection || connection.refusedAt || paused)
        return { ...empty, idleReason: "disconnected" };
      if (quietBeforeSync)
        return { ...empty, quietHours: true, idleReason: "quiet_hours" };
      const sync = await syncConfig(
        connection,
        options.force ? { force: true } : {},
      );
      if (sync.status !== "ok") return { ...empty, idleReason: "unavailable" };
      const config = sync.config.config;
      if (!options.force && isQuietHoursNow(config.quietHours))
        return { ...empty, quietHours: true, idleReason: "quiet_hours" };
      const { settings } = config;
      const orders = settings.backgroundOrderFetch;
      if (!orders && !settings.backgroundProductEnrichment)
        return { ...empty, idleReason: "disabled" };
      lastPoll = Date.now();
      const summary: BackgroundRunSummary = { ...empty };
      const limit = Math.min(
        Math.max(1, options.maxTasks ?? MAX_TASKS_PER_WAKE),
        10,
      );
      for (let index = 0; index < limit; index++) {
        if (!options.force && isQuietHoursNow(config.quietHours)) {
          summary.quietHours = true;
          summary.idleReason = "quiet_hours";
          return summary;
        }
        if ((await recentClaims()).length >= settings.backgroundDailyCap) {
          summary.idleReason = "daily_cap";
          return summary;
        }
        if ((await readState()).paused) {
          summary.idleReason = "paused";
          return summary;
        }
        // Cubby reads granted origins from the heartbeat, not from here.
        const claim: TaskClaimRequest = {
          kinds: [
            ...(orders ? ["order_detail" as const] : []),
            ...(settings.backgroundProductEnrichment
              ? ["product_enrichment" as const]
              : []),
          ],
          ...(options.vendorAccountId
            ? { vendorAccountId: options.vendorAccountId }
            : {}),
        };
        const next = await cubby<TaskClaimResponse>(connection, "tasks/next", {
          body: claim,
        }).catch(() => null);
        const task = next?.ok ? next.body.task : null;
        if (!task) {
          summary.idleReason = next?.ok ? next.body.idleReason : "unavailable";
          return summary;
        }
        const result = await runTask(connection, task);
        summary.ran += 1;
        if (result.outcome === "completed") summary.completed += 1;
        else if (result.outcome === "needs_human") summary.needsHuman += 1;
        else summary.failed += 1;
        const reported = await report(connection, task.id, result);
        if (result.outcome === "needs_human") {
          const name = displayDomain(task.url);
          await appendActivity(connection, {
            key: "task:" + task.id,
            kind: "background",
            at: new Date().toISOString(),
            title: reported
              ? result.reason === "captcha"
                ? `${name} paused for 6h (challenge)`
                : `${name} paused for 6h (sign-in needed)`
              : `${name} stopped (couldn’t report challenge)`,
            outcome: "needs_human",
            detail: result.reason ?? "",
          });
          if (!reported) return summary;
        }
        if (index < limit - 1) await pause();
      }
      return summary;
    },
  );
}

export type DirectCaptureResult =
  | {
      ok: true;
      opened?: true;
      tabId?: number;
      shortcode?: string | null;
      stage?: string;
      summary?: string;
      reviewReasons?: string[];
      attachedMediaCount?: number;
    }
  | { ok: false; needsHuman?: boolean; message: string };

const TRACKING_QUERY_KEY =
  /^(?:utm_[a-z0-9_]+|fbclid|gclid|msclkid|mc_cid|mc_eid|ref|ref_|referrer|src|source|from|redirect|redirect_to|next|return_to)$/iu;

/**
 * True when `parsed` is the bare root homepage (`/`) with no meaningful
 * non-tracking query parameters (so `/?order=123` or `/?p=123` is NOT treated
 * as a homepage redirect).
 */
function isPlainHomepageUrl(parsed: URL): boolean {
  if (pagePath(parsed) !== "/") return false;
  for (const key of parsed.searchParams.keys()) {
    if (!TRACKING_QUERY_KEY.test(key)) return false;
  }
  return true;
}

/** Normalized non-tracking query signature for comparing two live tab URLs. */
function meaningfulQueryKey(parsed: URL): string {
  const entries = [...parsed.searchParams.entries()].filter(
    ([key]) => !TRACKING_QUERY_KEY.test(key),
  );
  // Stable key-only sort preserves duplicate-key value ordering, and JSON
  // encoding prevents delimiter collisions between decoded values.
  entries.sort(([aKey], [bKey]) => aKey.localeCompare(bKey));
  return JSON.stringify(entries);
}

/**
 * True when a sanitized snapshot URL's retained non-tracking query keys carry
 * the exact same ordered value arrays as the settled live URL (allowing the
 * bundle's `safeUrl` to drop non-allowlisted keys while rejecting any missing,
 * extra, reordered, or differing values on retained keys).
 */
function snapshotQueryMatches(snapshotUrl: URL, settled: URL): boolean {
  const checked = new Set<string>();
  for (const key of snapshotUrl.searchParams.keys()) {
    if (TRACKING_QUERY_KEY.test(key) || checked.has(key)) continue;
    checked.add(key);
    const snapValues = snapshotUrl.searchParams.getAll(key);
    const settledValues = settled.searchParams.getAll(key);
    if (
      snapValues.length !== settledValues.length ||
      snapValues.some((value, index) => value !== settledValues[index])
    )
      return false;
  }
  return true;
}

export type InspectableSnapshot = {
  pageUrl: string;
  challenge: boolean;
};

export type InspectUrlResult<TSnapshot extends InspectableSnapshot> =
  | {
      ok: true;
      requestedUrl: string;
      landedUrl: string | null;
      needsHuman: "captcha" | "login_required" | null;
      redirectedToRoot: boolean;
      redirectedHost: boolean;
      snapshot: TSnapshot | null;
    }
  | { ok: false; message: string };

type GuardedTabOutcome =
  | {
      ok: true;
      tabId: number;
      expectedHost: string;
      settledTab: chrome.tabs.Tab;
      settledParsed: URL;
      redirectedToRoot: boolean;
    }
  | {
      ok: false;
      tabId?: number;
      kind:
        | "open_failed"
        | "timeout"
        | "tab_closed"
        | "denied"
        | "host_mismatch"
        | "root_redirect"
        | "human";
      url?: string;
      reason?: "captcha" | "login_required";
      redirectedHost?: boolean;
      redirectedToRoot?: boolean;
    };

type PostReadCheck =
  | { ok: true }
  | {
      ok: false;
      kind: "denied" | "navigated" | "human";
      url?: string;
      reason?: "captcha" | "login_required";
      redirectedHost?: boolean;
    };

/**
 * Shared guarded background-tab loader for `inspectUrlInBackground`,
 * `captureUrlInBackground`, and Pi `executeClaimedAgentCommand`.
 * Caller MUST close `result.tabId` (when defined) and clear the `"runner"`
 * session in `finally`.
 */
async function openGuardedBackgroundTab(options: {
  url: string;
  taskId: string;
  claimToken?: string;
  requireSamePath?: boolean;
  allowRootRedirect?: boolean;
  quietMs?: number;
  maxWaitMs?: number;
}): Promise<GuardedTabOutcome> {
  const expectedHost = hostOf(options.url);
  if (!expectedHost || !URL.canParse(options.url))
    return { ok: false, kind: "open_failed" };
  const requestedUrl = new URL(options.url);
  const requestedIsRoot = isPlainHomepageUrl(requestedUrl);

  const checkUrl = async (
    candidateUrl: string,
    tabId: number,
  ): Promise<
    | { ok: true; parsed: URL; redirectedToRoot: boolean }
    | Extract<GuardedTabOutcome, { ok: false }>
  > => {
    const human = humanUrl(candidateUrl);
    if (human) {
      return {
        ok: false,
        tabId,
        kind: "human",
        reason: human,
        url: candidateUrl,
        redirectedHost:
          bareHost(hostOf(candidateUrl)) !== bareHost(expectedHost),
      };
    }
    const liveState = await readState();
    if (
      isDenied(candidateUrl, liveState) ||
      isCubbyOrigin(candidateUrl, liveState.connection)
    ) {
      return { ok: false, tabId, kind: "denied", url: candidateUrl };
    }
    const parsed = URL.canParse(candidateUrl) ? new URL(candidateUrl) : null;
    if (
      !parsed ||
      parsed.protocol !== "https:" ||
      bareHost(parsed.hostname) !== bareHost(expectedHost)
    ) {
      return {
        ok: false,
        tabId,
        kind: "host_mismatch",
        url: candidateUrl,
        redirectedHost: true,
      };
    }
    const redirectedToRoot = !requestedIsRoot && isPlainHomepageUrl(parsed);
    if (redirectedToRoot && !options.allowRootRedirect) {
      return {
        ok: false,
        tabId,
        kind: "root_redirect",
        url: candidateUrl,
        redirectedToRoot: true,
      };
    }
    if (
      options.requireSamePath &&
      pagePath(parsed) !== pagePath(requestedUrl)
    ) {
      return { ok: false, tabId, kind: "host_mismatch", url: candidateUrl };
    }
    return { ok: true, parsed, redirectedToRoot };
  };

  let tabId: number | undefined;
  const opened = await openTab(options.url, false, async (id) => {
    tabId = id;
    await writeSession("runner", {
      tabId: id,
      taskId: options.taskId,
      ...(options.claimToken ? { claimToken: options.claimToken } : {}),
      startedAt: Date.now(),
    });
  });
  if (!opened) return { ok: false, tabId, kind: "open_failed" };
  tabId = opened.tabId;

  const loaded = await opened.loaded;
  if (!loaded?.url) return { ok: false, tabId, kind: "timeout" };
  const loadedCheck = await checkUrl(loaded.url, tabId);
  if (!loadedCheck.ok) return loadedCheck;

  await chrome.scripting
    .executeScript({
      target: { tabId },
      func: waitForStableDom,
      args: [
        {
          quietMs: options.quietMs ?? 350,
          maxWaitMs: options.maxWaitMs ?? 3_000,
        },
      ],
    })
    .catch(() => []);

  const settled = await chrome.tabs.get(tabId).catch(() => null);
  if (!settled?.url) return { ok: false, tabId, kind: "tab_closed" };
  const settledCheck = await checkUrl(settled.url, tabId);
  if (!settledCheck.ok) return settledCheck;

  const domHuman = await needsHuman(settled);
  if (domHuman) {
    return {
      ok: false,
      tabId,
      kind: "human",
      reason: domHuman,
      url: settled.url,
      redirectedHost: false,
      redirectedToRoot: settledCheck.redirectedToRoot,
    };
  }
  return {
    ok: true,
    tabId,
    expectedHost,
    settledTab: settled,
    settledParsed: settledCheck.parsed,
    redirectedToRoot: settledCheck.redirectedToRoot,
  };
}

/**
 * Re-verifies the live tab and sanitized snapshot URL after an async DOM read
 * so a late redirect or in-page query switch can never leak another document.
 */
async function verifyPostReadDocument(options: {
  tabId: number;
  expectedHost: string;
  settledParsed: URL;
  snapshotUrl?: string;
}): Promise<PostReadCheck> {
  const after = await chrome.tabs.get(options.tabId).catch(() => null);
  const postUrls = [after?.url, after?.pendingUrl, options.snapshotUrl].filter(
    (candidate): candidate is string => Boolean(candidate),
  );
  for (const candidate of postUrls) {
    const postHuman = humanUrl(candidate);
    if (postHuman) {
      return {
        ok: false,
        kind: "human",
        reason: postHuman,
        url: candidate,
        redirectedHost:
          bareHost(hostOf(candidate)) !== bareHost(options.expectedHost),
      };
    }
  }
  const postState = await readState();
  if (
    postUrls.some(
      (candidate) =>
        isDenied(candidate, postState) ||
        isCubbyOrigin(candidate, postState.connection),
    )
  ) {
    return { ok: false, kind: "denied" };
  }
  const settledQuery = meaningfulQueryKey(options.settledParsed);
  const livePostUrls = [after?.url, after?.pendingUrl].filter(
    (candidate): candidate is string => Boolean(candidate),
  );
  const liveSameDocument =
    Boolean(after?.url) &&
    livePostUrls.every((candidate) => {
      if (!URL.canParse(candidate)) return false;
      const parsed = new URL(candidate);
      return (
        parsed.protocol === "https:" &&
        bareHost(parsed.hostname) === bareHost(options.expectedHost) &&
        samePage(candidate, options.settledParsed) &&
        meaningfulQueryKey(parsed) === settledQuery
      );
    });
  const snapshotSameDocument =
    !options.snapshotUrl ||
    (URL.canParse(options.snapshotUrl) &&
      (() => {
        const parsed = new URL(options.snapshotUrl);
        return (
          parsed.protocol === "https:" &&
          bareHost(parsed.hostname) === bareHost(options.expectedHost) &&
          samePage(options.snapshotUrl, options.settledParsed) &&
          snapshotQueryMatches(parsed, options.settledParsed)
        );
      })());
  if (!liveSameDocument || !snapshotSameDocument)
    return { ok: false, kind: "navigated" };
  return { ok: true };
}

/**
 * Local-only, strictly read-only inspection of one URL in the collapsed
 * "Cubby" tab group. Never posts to Cubby or stages media; closes the tab in
 * `finally`. Exposed only over local nativeMessaging, never web pages.
 */
export async function inspectUrlInBackground<
  TSnapshot extends InspectableSnapshot,
>(
  url: string,
  readDebug: (tabId: number) => Promise<TSnapshot | null>,
): Promise<InspectUrlResult<TSnapshot>> {
  const state = await readState();
  if (isCubbyOrigin(url, state.connection))
    return { ok: false, message: "Cubby doesn’t inspect its own pages." };
  if (!isHttpsUrl(url) || isDenied(url, state))
    return { ok: false, message: "Cubby doesn’t read this address." };
  if (!(await hasHostPermission(url)))
    return {
      ok: false,
      message: `Grant Chrome access to ${displayDomain(url)} in the extension first.`,
    };
  return navigator.locks.request(
    RUNNER_LOCK,
    { ifAvailable: true },
    async (lock): Promise<InspectUrlResult<TSnapshot>> => {
      if (!lock)
        return { ok: false, message: "Another capture is already running." };
      let tabId: number | undefined;
      try {
        const guarded = await openGuardedBackgroundTab({
          url,
          taskId: "inspect-url",
          allowRootRedirect: true,
        });
        tabId = guarded.tabId;
        if (!guarded.ok) {
          if (guarded.kind === "human") {
            return {
              ok: true,
              requestedUrl: url,
              landedUrl: guarded.url ? bareUrl(guarded.url) : null,
              needsHuman: guarded.reason ?? "login_required",
              redirectedToRoot: Boolean(guarded.redirectedToRoot),
              redirectedHost: Boolean(guarded.redirectedHost),
              snapshot: null,
            };
          }
          if (guarded.kind === "host_mismatch") {
            return {
              ok: true,
              requestedUrl: url,
              landedUrl: guarded.url ? bareUrl(guarded.url) : null,
              needsHuman: null,
              redirectedToRoot: false,
              redirectedHost: true,
              snapshot: null,
            };
          }
          return {
            ok: false,
            message:
              guarded.kind === "timeout"
                ? "The page took too long to load."
                : guarded.kind === "tab_closed"
                  ? "The page closed before inspection."
                  : guarded.kind === "denied"
                    ? "Redirected to a denied domain."
                    : "Couldn’t open background tab.",
          };
        }
        const snapshot = await readDebug(guarded.tabId);
        const post = await verifyPostReadDocument({
          tabId: guarded.tabId,
          expectedHost: guarded.expectedHost,
          settledParsed: guarded.settledParsed,
          ...(snapshot?.pageUrl ? { snapshotUrl: snapshot.pageUrl } : {}),
        });
        if (!post.ok) {
          if (post.kind === "human") {
            return {
              ok: true,
              requestedUrl: url,
              landedUrl: post.url ? bareUrl(post.url) : null,
              needsHuman: post.reason ?? "login_required",
              redirectedToRoot: false,
              redirectedHost: Boolean(post.redirectedHost),
              snapshot: null,
            };
          }
          return {
            ok: false,
            message:
              post.kind === "denied"
                ? "Redirected to a denied domain."
                : "The page navigated away during inspection.",
          };
        }
        if (snapshot?.challenge) {
          return {
            ok: true,
            requestedUrl: url,
            landedUrl: bareUrl(snapshot.pageUrl),
            needsHuman: "login_required",
            redirectedToRoot: guarded.redirectedToRoot,
            redirectedHost: false,
            snapshot: null,
          };
        }
        return {
          ok: true,
          requestedUrl: url,
          landedUrl: bareUrl(snapshot?.pageUrl ?? guarded.settledTab.url ?? ""),
          needsHuman: null,
          redirectedToRoot: guarded.redirectedToRoot,
          redirectedHost: false,
          snapshot,
        };
      } catch {
        return { ok: false, message: "Couldn’t inspect that page." };
      } finally {
        if (tabId !== undefined) await closeTab(tabId);
        await writeSession("runner", null);
      }
    },
  );
}

/**
 * Member-triggered single-URL capture from the Cubby web app or local native
 * host. Opens the page in the collapsed "Cubby" tab group (or visibly when
 * `openVisible` is set), clips it to Cubby, and closes the background tab.
 */
export async function captureUrlInBackground(options: {
  url: string;
  destination: ClipDestination;
  intent?: ClipIntent;
  targets?: ClipTargets;
  expectedOrderId?: string;
  openVisible?: boolean;
}): Promise<DirectCaptureResult> {
  const state = await readState();
  const { connection, paused } = state;
  if (!connection || connection.refusedAt)
    return { ok: false, message: "Connect Cubby Capture first." };
  if (paused) return { ok: false, message: "Cubby Capture is paused." };
  if (isCubbyOrigin(options.url, connection))
    return { ok: false, message: "Cubby doesn’t capture its own pages." };
  if (!isHttpsUrl(options.url) || isDenied(options.url, state))
    return { ok: false, message: "Cubby doesn’t read this address." };
  // Opening a visible tab for sign-in or manual browsing does not read the
  // page, so it works even before Chrome host access is granted.
  if (options.openVisible) {
    const tab = await chrome.tabs.create({ url: options.url, active: true });
    return {
      ok: true,
      opened: true,
      ...(tab.id !== undefined ? { tabId: tab.id } : {}),
    };
  }
  if (!(await hasHostPermission(options.url)))
    return {
      ok: false,
      message: `Grant Chrome access to ${displayDomain(options.url)} in the extension first.`,
    };
  return navigator.locks.request(
    RUNNER_LOCK,
    { ifAvailable: true },
    async (lock): Promise<DirectCaptureResult> => {
      if (!lock)
        return { ok: false, message: "Another capture is already running." };
      let tabId: number | undefined;
      const expectedOrderId = options.expectedOrderId?.trim() || null;
      const requireSamePath = Boolean(
        options.targets?.targetProductId || expectedOrderId,
      );
      const requestedUrl = URL.canParse(options.url)
        ? new URL(options.url)
        : null;
      try {
        const guarded = await openGuardedBackgroundTab({
          url: options.url,
          taskId: "direct-capture",
          requireSamePath,
        });
        tabId = guarded.tabId;
        if (!guarded.ok) {
          if (guarded.kind === "human") {
            return {
              ok: false,
              needsHuman: true,
              message:
                guarded.reason === "captcha"
                  ? "The site showed a challenge. Open the page in Chrome first."
                  : "Sign in to the site in Chrome first.",
            };
          }
          if (guarded.kind === "root_redirect") {
            return {
              ok: false,
              needsHuman: true,
              message:
                "The site redirected to its homepage. Open it in Chrome to sign in first.",
            };
          }
          return {
            ok: false,
            message:
              guarded.kind === "timeout"
                ? "The page took too long to load."
                : guarded.kind === "denied"
                  ? "Redirected to a denied domain."
                  : guarded.kind === "host_mismatch"
                    ? "Redirected away from the expected page; capture aborted."
                    : guarded.kind === "tab_closed"
                      ? "The page navigated away before capture."
                      : "Couldn’t open background tab.",
          };
        }
        const targetTabId = guarded.tabId;
        const clip = await clipTab({
          tabId: targetTabId,
          destination: options.destination,
          trigger: "manual",
          ...(options.intent ? { intent: options.intent } : {}),
          ...(options.targets ? { targets: options.targets } : {}),
          ...(expectedOrderId ? { expectedOrderId } : {}),
          connection,
          expectedHost: guarded.expectedHost,
          stillValid: async (readUrl) => {
            const liveState = await readState();
            if (
              liveState.paused ||
              !sameConnection(liveState.connection, connection)
            )
              return "disconnected";
            const post = await verifyPostReadDocument({
              tabId: targetTabId,
              expectedHost: guarded.expectedHost,
              settledParsed: guarded.settledParsed,
              ...(readUrl ? { snapshotUrl: readUrl } : {}),
            });
            if (!post.ok) return "navigated";
            if (
              requireSamePath &&
              requestedUrl &&
              readUrl &&
              URL.canParse(readUrl) &&
              pagePath(new URL(readUrl)) !== pagePath(requestedUrl)
            )
              return "navigated";
            if (
              expectedOrderId &&
              !(await stillShowsOrder(targetTabId, expectedOrderId))
            )
              return "The page shows a different order.";
            return null;
          },
        });
        if (!clip.ok) return { ok: false, message: clip.message };
        return {
          ok: true,
          shortcode: clip.response.entity?.shortcode ?? null,
          stage: clip.response.stage,
          summary: clip.response.preview.summary,
          ...(clip.response.reviewReasons.length
            ? { reviewReasons: clip.response.reviewReasons }
            : {}),
          attachedMediaCount: clip.response.attachedMedia.length,
        };
      } catch {
        return { ok: false, message: "Couldn’t capture that page." };
      } finally {
        if (tabId !== undefined) await closeTab(tabId);
        await writeSession("runner", null);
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
    domainApproved(config, tab.url) && config.settings.quietOrderListBackfill;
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

// ---- Pi durable agent browser command loop -------------------------------

type ClaimedAgentCommand = {
  id: string;
  claimToken: string;
  runShortcode: string;
  kind: "read" | "reread" | "follow";
  url: string;
  expectedHost: string;
  sectionHint: string | null;
  claimExpiresAt: string;
};

type AgentCommandClaimResponse = {
  command: ClaimedAgentCommand | null;
  pendingCount: number;
};

async function reportAgentCommandResult(
  connection: Connection,
  commandId: string,
  payload:
    | {
        outcome: "completed";
        claimToken: string;
        observation: {
          url: string;
          finalUrl: string;
          origin: string;
          title: string;
          kind: "order" | "order_list" | "product" | "recipe" | "pdf" | "page";
          headings: string[];
          text: string;
          tables: { caption?: string; rows: string[][] }[];
          identifiers: Record<string, string>;
          jsonLdSummary?: string;
          links: {
            ref: string;
            label: string;
            href: string;
            kind: "receipt" | "order" | "product" | "other";
          }[];
          images: {
            ref: string;
            src: string;
            alt: string;
            width: number;
            height: number;
            stagedMediaKey?: string | null;
          }[];
          challenge: {
            detected: boolean;
            reason?: "login_required" | "captcha";
          };
          truncated: boolean;
          observedAt: string;
        };
      }
    | {
        outcome: "failed";
        claimToken: string;
        errorCode:
          | "login_required"
          | "captcha"
          | "denied_domain"
          | "origin_not_approved"
          | "host_changed"
          | "not_found"
          | "timeout"
          | "tab_closed"
          | "network"
          | "other";
        errorMessage: string;
        observedUrl?: string;
      },
): Promise<boolean> {
  if (!TASK_ID.test(commandId)) return false;
  const res = await cubby<{ accepted: boolean }>(
    connection,
    `commands/${commandId}/result`,
    { method: "POST", body: payload },
  ).catch(() => null);
  return Boolean(res?.ok && res.body.accepted);
}

const AGENT_RECEIPT_LABEL =
  /\b(?:view|print|download|open)?\s*(?:receipt|invoice|order summary|billing|packing slip)\b/iu;
const AGENT_ORDER_LABEL =
  /\b(?:order|view order|order details|track|shipment)\b/iu;
const AGENT_PRODUCT_PATH =
  /\/(?:dp|gp\/product|products?|p|ip|items?)\/[^/?#]+/iu;
const AGENT_UNSAFE_LINK_LABEL =
  /\b(?:sign\s*(?:in|out)|log\s*(?:in|out)|cancel|return|refund|delete|remove|reorder|buy\s+again|add\s+to\s+cart|checkout)\b/iu;

function sanitizeObservedUrl(rawUrl: string | undefined): string | undefined {
  if (!rawUrl) return undefined;
  return bareUrl(rawUrl) ?? undefined;
}

function agentLinksFromBundle(
  bundle: PageBundle,
  extraDenied: readonly string[],
) {
  const seen = new Set<string>();
  const raw = [
    ...(bundle.links ?? []),
    ...(bundle.evidenceDoc?.links ?? []).map(({ href, text }) => ({
      href,
      ...(text ? { text } : {}),
    })),
  ];
  const classified: {
    ref: string;
    label: string;
    href: string;
    kind: "receipt" | "order" | "product" | "other";
  }[] = [];
  for (const link of raw) {
    if (
      !safeOrderDetailUrl(link.href, bundle.pageUrl, extraDenied) ||
      seen.has(link.href)
    )
      continue;
    seen.add(link.href);
    const parsed = new URL(link.href);
    const label = (link.text || parsed.pathname).slice(0, 240);
    if (AGENT_UNSAFE_LINK_LABEL.test(label)) continue;
    const kind: "receipt" | "order" | "product" | "other" =
      AGENT_RECEIPT_LABEL.test(label) ||
      /receipt|invoice/iu.test(parsed.pathname)
        ? "receipt"
        : AGENT_PRODUCT_PATH.test(parsed.pathname)
          ? "product"
          : AGENT_ORDER_LABEL.test(label) ||
              /\/orders?\b/iu.test(parsed.pathname)
            ? "order"
            : "other";
    classified.push({ ref: "", label, href: link.href, kind });
  }
  const rank = { receipt: 0, order: 1, product: 2, other: 3 } as const;
  classified.sort((a, b) => rank[a.kind] - rank[b.kind]);
  return classified.slice(0, 40).map((entry, idx) => ({
    ...entry,
    ref: `l${idx + 1}`,
  }));
}

async function agentBindingStillValid(
  connection: Connection,
  targetUrl: string,
): Promise<boolean> {
  const liveState = await readState();
  if (
    liveState.paused ||
    !sameConnection(liveState.connection, connection) ||
    liveState.connection?.refusedAt
  )
    return false;
  if (isCubbyOrigin(targetUrl, connection) || isDenied(targetUrl, liveState))
    return false;
  const cfg = liveState.config?.config;
  if (!cfg || !domainApproved(cfg, targetUrl)) return false;
  return true;
}

function reportGuardedAgentFailure(
  connection: Connection,
  commandId: string,
  claimToken: string,
  guarded: Extract<GuardedTabOutcome, { ok: false }>,
): Promise<boolean> {
  const safeObserved = sanitizeObservedUrl(guarded.url);
  if (guarded.kind === "human") {
    const isCaptcha = guarded.reason === "captcha";
    return reportAgentCommandResult(connection, commandId, {
      outcome: "failed",
      claimToken,
      errorCode: isCaptcha ? "captcha" : "login_required",
      errorMessage: isCaptcha
        ? "Store displayed a CAPTCHA or bot check."
        : "Store redirected to sign-in.",
      ...(safeObserved ? { observedUrl: safeObserved } : {}),
    });
  }
  if (guarded.kind === "root_redirect") {
    return reportAgentCommandResult(connection, commandId, {
      outcome: "failed",
      claimToken,
      errorCode: "login_required",
      errorMessage:
        "Store redirected to its homepage (sign-in likely required).",
      ...(safeObserved ? { observedUrl: safeObserved } : {}),
    });
  }
  const errorCode =
    guarded.kind === "timeout"
      ? "timeout"
      : guarded.kind === "tab_closed"
        ? "tab_closed"
        : guarded.kind === "denied"
          ? "denied_domain"
          : guarded.kind === "host_mismatch"
            ? "host_changed"
            : "other";
  const errorMessage =
    guarded.kind === "timeout"
      ? "Page timed out before becoming readable."
      : guarded.kind === "denied"
        ? "Page redirected to a denied or forbidden host."
        : guarded.kind === "host_mismatch"
          ? "Page redirected to a different host."
          : guarded.kind === "tab_closed"
            ? "Background tab closed before observation finished."
            : "Could not open background tab.";
  return reportAgentCommandResult(connection, commandId, {
    outcome: "failed",
    claimToken,
    errorCode,
    errorMessage,
    ...(safeObserved ? { observedUrl: safeObserved } : {}),
  });
}

async function executeClaimedAgentCommand(
  connection: Connection,
  command: ClaimedAgentCommand,
): Promise<boolean> {
  const claimToken = command.claimToken;
  const initialState = await readState();
  if (
    initialState.paused ||
    !sameConnection(initialState.connection, connection) ||
    initialState.connection?.refusedAt
  ) {
    return false;
  }
  if (
    !isHttpsUrl(command.url) ||
    isCubbyOrigin(command.url, connection) ||
    isDenied(command.url, initialState)
  ) {
    return reportAgentCommandResult(connection, command.id, {
      outcome: "failed",
      claimToken,
      errorCode: "denied_domain",
      errorMessage: "URL is denied or points to Cubby itself.",
    });
  }
  const activeConfig = initialState.config?.config
    ? initialState.config.config
    : await syncConfig(connection)
        .then((res) => (res.status === "ok" ? res.config.config : null))
        .catch(() => null);
  if (!activeConfig || !domainApproved(activeConfig, command.url)) {
    return reportAgentCommandResult(connection, command.id, {
      outcome: "failed",
      claimToken,
      errorCode: "origin_not_approved",
      errorMessage: `Host ${displayDomain(command.url)} is not approved in Cubby settings.`,
    });
  }
  if (!(await hasHostPermission(command.url))) {
    return reportAgentCommandResult(connection, command.id, {
      outcome: "failed",
      claimToken,
      errorCode: "origin_not_approved",
      errorMessage: `Chrome does not have host permission for ${displayDomain(command.url)}.`,
    });
  }

  let tabId: number | undefined;
  try {
    const guarded = await openGuardedBackgroundTab({
      url: command.url,
      taskId: `agent:${command.id}`,
      claimToken,
      quietMs: 400,
      maxWaitMs: 2_500,
    });
    tabId = guarded.tabId;
    if (!(await agentBindingStillValid(connection, command.url))) return false;
    if (!guarded.ok) {
      return reportGuardedAgentFailure(
        connection,
        command.id,
        claimToken,
        guarded,
      );
    }

    const bundle = await readBundle(guarded.tabId);
    if (!bundle) {
      return reportAgentCommandResult(connection, command.id, {
        outcome: "failed",
        claimToken,
        errorCode: "other",
        errorMessage: "Could not read DOM bundle from page.",
      });
    }

    const post = await verifyPostReadDocument({
      tabId: guarded.tabId,
      expectedHost: guarded.expectedHost,
      settledParsed: guarded.settledParsed,
      snapshotUrl: bundle.pageUrl,
    });
    if (!post.ok) {
      const safeObserved = sanitizeObservedUrl(post.url);
      if (post.kind === "human") {
        const isCaptcha = post.reason === "captcha";
        return reportAgentCommandResult(connection, command.id, {
          outcome: "failed",
          claimToken,
          errorCode: isCaptcha ? "captcha" : "login_required",
          errorMessage: isCaptcha
            ? "Store displayed a CAPTCHA or bot check."
            : "Store redirected to sign-in.",
          ...(safeObserved ? { observedUrl: safeObserved } : {}),
        });
      }
      return reportAgentCommandResult(connection, command.id, {
        outcome: "failed",
        claimToken,
        errorCode: post.kind === "denied" ? "denied_domain" : "host_changed",
        errorMessage:
          post.kind === "denied"
            ? "Page redirected to a denied or forbidden host."
            : "Page navigated away during observation.",
      });
    }

    if (bundle.challenge) {
      const safeObserved = sanitizeObservedUrl(
        guarded.settledTab.url ?? bundle.pageUrl,
      );
      return reportAgentCommandResult(connection, command.id, {
        outcome: "failed",
        claimToken,
        errorCode: "login_required",
        errorMessage: "Store displayed a sign-in wall or challenge.",
        ...(safeObserved ? { observedUrl: safeObserved } : {}),
      });
    }

    // Re-verify connection, pause state, and approval policy BEFORE staging
    // media so a revoked/switched connection never uploads or leaks images.
    if (!(await agentBindingStillValid(connection, bundle.pageUrl))) {
      return false;
    }

    // Stage up to 2 verified hero product images so Pi can propose cover photos
    // using member-reserved staged keys without server-side URL fetches.
    // Keep raw signed URLs strictly inside the worker; send only bare URLs back.
    const rawImages = (bundle.candidateImageUrls ?? []).slice(0, 12);
    const stagedKeys =
      rawImages.length > 0
        ? await stageEachImage(
            connection,
            rawImages.slice(0, 2),
            bundle.pageUrl,
            2,
            () => agentBindingStillValid(connection, bundle.pageUrl),
          ).catch(() => [])
        : [];

    // Re-verify binding and live document AFTER async image staging and BEFORE
    // transmitting the observation to Cubby.
    if (!(await agentBindingStillValid(connection, bundle.pageUrl))) {
      return false;
    }
    const postStage = await verifyPostReadDocument({
      tabId: guarded.tabId,
      expectedHost: guarded.expectedHost,
      settledParsed: guarded.settledParsed,
      snapshotUrl: bundle.pageUrl,
    });
    if (!postStage.ok) {
      return reportAgentCommandResult(connection, command.id, {
        outcome: "failed",
        claimToken,
        errorCode:
          postStage.kind === "denied" ? "denied_domain" : "host_changed",
        errorMessage: "Page navigated away while staging media.",
      });
    }

    const images = rawImages
      .map((rawSrc, idx) => {
        const cleanSrc = bareUrl(rawSrc);
        if (!cleanSrc) return null;
        return {
          ref: `i${idx + 1}`,
          src: cleanSrc,
          alt: "",
          width: 0,
          height: 0,
          ...(stagedKeys[idx] ? { stagedMediaKey: stagedKeys[idx] } : {}),
        };
      })
      .filter((img): img is NonNullable<typeof img> => img !== null);

    const postState = await readState();
    const fullText = bundle.compactText ?? "";
    const jsonLdSummary =
      bundle.jsonLd.length > 0
        ? JSON.stringify(bundle.jsonLd).slice(0, 8_000)
        : undefined;

    const ok = await reportAgentCommandResult(connection, command.id, {
      outcome: "completed",
      claimToken,
      observation: {
        url: sanitizeObservedUrl(command.url) ?? bundle.pageUrl,
        finalUrl: bundle.pageUrl,
        origin: new URL(bundle.pageUrl).origin,
        title: (bundle.title || guarded.settledTab.title || "").slice(0, 400),
        kind: bundle.kind,
        headings: (bundle.headings ?? []).slice(0, 30),
        text: fullText.slice(0, 24_000),
        tables: (bundle.tables ?? []).slice(0, 12),
        identifiers: bundle.identifiers ?? {},
        ...(jsonLdSummary ? { jsonLdSummary } : {}),
        links: agentLinksFromBundle(
          bundle,
          deniedDomains(postState.config?.config),
        ),
        images,
        challenge: { detected: false },
        truncated: fullText.length > 24_000,
        observedAt: new Date().toISOString(),
      },
    });
    if (ok) {
      await appendActivity(connection, {
        key: `agent-cmd:${command.id}`,
        kind: "background",
        at: new Date().toISOString(),
        title: `Observed ${displayDomain(bundle.pageUrl)} for ${command.runShortcode}`,
        outcome: "saved",
        detail: bundle.title || command.url,
      });
    }
    return ok;
  } catch (error) {
    if (!(await agentBindingStillValid(connection, command.url))) return false;
    return reportAgentCommandResult(connection, command.id, {
      outcome: "failed",
      claimToken,
      errorCode: "other",
      errorMessage:
        error instanceof Error
          ? error.message.slice(0, 500)
          : "Unexpected Chrome observation error.",
    });
  } finally {
    if (tabId !== undefined) await closeTab(tabId);
    await writeSession("runner", null);
  }
}

/**
 * Claim and execute any pending Pi durable browser commands for this member.
 * Returns how many commands ran.
 */
export async function runAgentCommands(maxCommands = 5): Promise<number> {
  let executed = 0;
  await navigator.locks.request(
    RUNNER_LOCK,
    { ifAvailable: true },
    async (lock) => {
      if (!lock) return;
      const state = await readState();
      const connection = state.connection;
      if (!connection || connection.refusedAt || state.paused) return;
      for (let i = 0; i < maxCommands; i += 1) {
        const res = await cubby<AgentCommandClaimResponse>(
          connection,
          "commands/next",
          { method: "POST", body: {} },
        ).catch(() => null);
        const command = res?.ok ? res.body.command : null;
        if (!command) break;
        await executeClaimedAgentCommand(connection, command);
        executed += 1;
        if (!res?.body.pendingCount) break;
      }
    },
  );
  return executed;
}

let burstTimer: ReturnType<typeof setTimeout> | null = null;
let burstUntil = 0;

/**
 * Short-poll for Pi browser commands every 2.5 s for up to 90 s while an
 * interactive Purchase repair Run is active (falling back to Chrome alarms
 * whenever the MV3 worker suspends).
 */
export function wakeAgentCommandsBurst(durationMs = 90_000) {
  burstUntil = Math.max(burstUntil, Date.now() + durationMs);
  const tick = async () => {
    burstTimer = null;
    const ran = await runAgentCommands(3).catch(() => 0);
    if (ran > 0) {
      // Extend the active session window after each command so multi-step
      // Pi follow-ups (`browser_follow`, `browser_reread`) feel instantaneous.
      burstUntil = Math.max(burstUntil, Date.now() + 60_000);
    }
    if (Date.now() < burstUntil) {
      burstTimer = setTimeout(() => void tick(), 2_500);
    }
  };
  if (burstTimer !== null) clearTimeout(burstTimer);
  void tick();
}
