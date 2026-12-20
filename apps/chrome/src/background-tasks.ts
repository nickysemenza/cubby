/**
 * Guarded background-tab helpers and the Pi durable agent command loop.
 *
 * Neither assumes a long-lived worker: every open tab is recorded in
 * `chrome.storage.session` so a worker restart closes orphaned tabs and fails
 * any in-flight Pi agent command cleanly.
 *
 * Guardrails:
 * - One interactive runner, plus bounded evidence tabs scoped to origin/profile.
 * - Tucked into a single collapsed green "Cubby" tab group when non-active.
 * - Content-aware load readiness + bounded `MutationObserver` settle.
 * - Immediate abort on sign-in, CAPTCHA, denied domain, Cubby origin, or
 *   cross-host/root redirect, verified both before and after DOM reads and
 *   media staging.
 */
import {
  BROWSER_COMMAND_MAX_IMAGES,
  BROWSER_COMMAND_MAX_LINKS,
  BROWSER_COMMAND_NAVIGATION_LINKS,
  BROWSER_COMMAND_MAX_TEXT_CHARS,
} from "@cubby/schemas/values/browser-capture";
import type { WorkerRequest } from "./messages.ts";
import { browserJsonLdSummary } from "@cubby/schemas/values/browser-order";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { verifiedPageUrl } from "@cubby/schemas/values/safe-page-url";
import {
  BROWSER_EVIDENCE_VERSION,
  BROWSER_EVIDENCE_MAX_PAGE,
  singleParcelExcerpt,
  parcelIdentifierSource,
  browserReceiptCharges,
  browserEvidenceDestination,
  browserEvidenceResponse,
  browserEvidenceUrlMatches,
  type BrowserHistoryProfile,
  type BrowserCaptureMs,
  browserCaptureMs,
  type BrowserEvidenceClaim,
  type BrowserEvidenceRequest,
  type BrowserEvidenceResult,
} from "@cubby/schemas/browser-evidence";

import {
  readEvidenceDocument,
  supportsBrowserEvidence,
} from "./background-evidence.ts";
import {
  bareUrl,
  cubby,
  isHttpsUrl,
  type ClipDestination,
  type ClipIntent,
  type RunStatusResponse,
} from "./api.ts";
import { BROWSER_NAME, BROWSER_TARGET } from "./capture-origins.ts";
import { clipTab, readBundle, type ClipTargets } from "./clip.ts";
import {
  isChallengePage,
  waitForStableDom,
  type PageBundle,
} from "./compact-bundle.ts";
import { keepArchive, savePageArchive, settleImages } from "./page-archive.ts";
import {
  CORPUS_HTML_BUDGET,
  CORPUS_PATH_PATTERN,
  corpusPageUrl,
  readCorpusHtml,
  type CorpusSnapshot,
} from "./corpus-snapshot.ts";
import {
  carrierEligibility,
  orderCheckAccess,
  deniedDomains,
  hasHostPermission,
  isCubbyOrigin,
  isDenied,
} from "./config-sync.ts";
import {
  displayDomain,
  hostOf,
  isSharedCommercePage,
  orderLinkDomain,
  safeOrderDetailUrl,
  verificationDestination,
} from "./deny-list.ts";
import { inspectBundle, showsOrder, orderKey, reviewKind } from "./inspect.ts";
import { stageEachImage } from "./media-upload.ts";
import { isQuietHoursNow } from "./quiet-hours.ts";
import {
  type orderProfile,
  RUNNER_LOCK,
  evidenceScopeLock,
  orderEnrollments,
  orderHistoryProfiles,
  observedHistoryPages,
  rememberHistoryPage,
  evidencePauseKey,
  evidencePaused,
  effectiveCarriers,
  appendActivity,
  readSession,
  readState,
  sameConnection,
  rememberVerificationTab,
  verificationTabs,
  writeRunnerSession,
  type IdleObservation,
  type RunnerTab,
  type Connection,
  type ExtensionState,
} from "./state.ts";
import { isUpdateActivating } from "./updater.ts";

const LOAD_TIMEOUT = 15_000;
// Reserve one slot for an explicit check or retry even while both unattended
// slots are leased. All slots share the same origin/profile locks.
const BACKGROUND_EVIDENCE_SLOTS = [0, 1] as const;
const INTERACTIVE_EVIDENCE_SLOT = 2;
const EVIDENCE_SLOTS = [
  ...BACKGROUND_EVIDENCE_SLOTS,
  INTERACTIVE_EVIDENCE_SLOT,
];
type EvidenceSlot = (typeof EVIDENCE_SLOTS)[number];
const busyEvidenceSlots = new Set<EvidenceSlot>();
export const hasBusyEvidenceSlots = () => busyEvidenceSlots.size > 0;
const evidenceTabKey = (slot: EvidenceSlot) => `evidenceRunner:${slot}`;
const evidenceTabs = new Map<number, { slot: EvidenceSlot; owned: boolean }>();
export const isEvidenceRunnerTab = (tabId: number) => evidenceTabs.has(tabId);
let evidenceRecovery: Promise<void> | undefined;
const COMMAND_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** URLs that mean the site wants a person: sign-in, CAPTCHA, challenge. */
function humanUrl(
  rawUrl: string | undefined,
): "captcha" | "login_required" | null {
  if (!rawUrl) return null;
  try {
    const { pathname, hostname } = new URL(rawUrl);
    if (
      /captcha|\/(?:checkpoint|challenge)\b/iu.test(pathname) ||
      /^challenges\./iu.test(hostname)
    )
      return "captcha";
    return /\/(?:signin|sign-in|login|log-in)\b/iu.test(pathname) ||
      /^(?:login|signin|auth|accounts|sso|idp)\./u.test(hostname)
      ? "login_required"
      : null;
  } catch {
    return null;
  }
}

/**
 * Waits for `tabId` to reach either `status === "complete"` OR content-aware
 * readiness (interactive DOM with substantive primary content after 2.5 s so
 * slow third-party ad pixels never stall reads for 15 s). Null on timeout or
 * tab close. Call before starting navigation so no completion is missed.
 */
function waitForLoad(
  tabId: number,
  url: string,
  timeout = LOAD_TIMEOUT,
  probe = true,
  sourceDocument?: string,
) {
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
      if (sourceDocument) {
        const current = await currentDocument(tabId);
        if (
          !current ||
          current.documentId === sourceDocument ||
          current.url !== tab.url
        )
          return;
      }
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
      if (!probe) return;
      void probeReady();
      probeInterval = setInterval(() => void probeReady(), 1_000);
    }, 2_500);
    const timer = setTimeout(() => finish(null), timeout);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    void chrome.tabs
      .get(tabId)
      .then((tab) => {
        if (
          !sourceDocument &&
          tab.status === "complete" &&
          !tab.pendingUrl &&
          tab.url === url
        )
          finish(tab);
      })
      .catch(() => finish(null));
  });
}

/**
 * Tucks a background capture tab into a single collapsed green "Cubby" tab
 * group in its window so background fetches never clutter the tab strip.
 */
async function tuckTabInCubbyGroup(
  tabId: number,
  mayGroup?: (tabId: number) => boolean,
) {
  await navigator.locks.request("cubby-tab-group", async () => {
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
      if (tab.active || (mayGroup && !mayGroup(tabId))) return;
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
  });
}

// Raw URLs live only in memory. Session fingerprints bind a later
// command to exactly the document and links the Run already observed.
type RunPage = IdleObservation & {
  tabId: number;
  url: string;
  grantId: string;
  lastConfirmed: number;
};
let activatedDuringRecovery: Set<number> | undefined = new Set();
let runPage: RunPage | undefined;
let agentTab: number | undefined;

// Once a member visits the tab, returning to another tab never hands it back.
chrome.tabs.onActivated.addListener(({ tabId }) => {
  activatedDuringRecovery?.add(tabId);
  const evidence = evidenceTabs.get(tabId);
  if (evidence) {
    evidence.owned = false;
    void chrome.storage.session
      .remove(evidenceTabKey(evidence.slot))
      .catch(() => {});
  }
  if (agentTab !== tabId) return;
  agentTab = undefined;
  void navigator.locks.request(RUNNER_LOCK, async () => {
    if (runPage?.tabId === tabId) {
      runPage = undefined;
      await writeRunnerSession(null);
    }
  });
});

async function currentDocument(tabId: number) {
  const [frame] = await chrome.scripting
    .executeScript({
      target: { tabId },
      func: () => location.href,
    })
    .catch(() => []);
  return frame?.documentId
    ? { documentId: frame.documentId, url: frame.result }
    : null;
}

async function stillOwnDocument(tabId: number, documentId?: string) {
  if (agentTab !== tabId) return false;
  if (!documentId) return true;
  const current = await currentDocument(tabId);
  return agentTab === tabId && current?.documentId === documentId;
}

async function takeRunPage(command?: ClaimedAgentCommand, grantId?: string) {
  const page = runPage;
  if (!page) return;
  runPage = undefined;
  const tab = await chrome.tabs.get(page.tabId).catch(() => null);
  if (
    agentTab === page.tabId &&
    tab &&
    !tab.active &&
    !tab.pendingUrl &&
    tab.url === page.url
  ) {
    const targetHash = command ? await sha256Hex(command.url) : "";
    const same =
      command &&
      command.runShortcode === page.run &&
      grantId === page.grantId &&
      ((command.kind === "reread" && targetHash === page.reportedHash) ||
        (command.kind === "follow" &&
          page.linkHashes.includes(targetHash) &&
          new URL(command.url).origin === new URL(page.url).origin));
    if (await stillOwnDocument(page.tabId, page.documentId)) {
      if (same) return page;
      await closeTab(page.tabId);
    }
  }
  agentTab = undefined;
  await writeRunnerSession(null);
}

export function releaseFinishedRun(run: string, grantId: string) {
  return navigator.locks.request(RUNNER_LOCK, async () => {
    if (runPage?.run === run && runPage.grantId === grantId)
      await takeRunPage();
  });
}

// Most turns finish before this fires. Check only while idle and outside
// the runner lock. A late response must never close a newer observation.
function scheduleRunCheck(page: RunPage) {
  setTimeout(() => void checkIdleRun(page), 20_000);
}

async function checkIdleRun(page: RunPage) {
  if (runPage !== page) return;
  const state = await readState();
  const connection = state.connection;
  if (
    connection &&
    resolveActiveAgentGrantId(connection, state) === page.grantId &&
    !isDenied(page.url, state) &&
    (await hasHostPermission(page.url))
  ) {
    const result = await cubby<RunStatusResponse>(
      connection,
      `runs/${encodeURIComponent(page.run)}`,
      { expectedGrantId: page.grantId },
    ).catch(() => null);
    if (runPage !== page) return;
    if (
      result?.ok &&
      result.body.runShortcode === page.run &&
      result.body.status === "running"
    ) {
      page.lastConfirmed = Date.now();
      scheduleRunCheck(page);
      // A long analysis can outlast the short polling window. Use this
      // existing status read to pick up queued work before the next alarm.
      if (
        BROWSER_TARGET !== "safari" &&
        burstUntil <= Date.now() &&
        result.body.stage === "waiting_for_chrome" &&
        result.body.steps?.some((step) => step.status === "pending")
      ) {
        await runAgentCommands(
          3,
          { type: "check-now", grantId: page.grantId },
          "continuation",
        ).catch(() => 0);
      }
      return;
    }
    if (
      (!result || result.status === 0 || result.status >= 500) &&
      Date.now() - page.lastConfirmed < 90_000
    ) {
      scheduleRunCheck(page);
      return;
    }
  }
  await navigator.locks.request(RUNNER_LOCK, async () => {
    if (runPage === page) await takeRunPage();
  });
}

async function keepAgentTab(
  guarded: Extract<GuardedTabOutcome, { ok: true }>,
  observed: Awaited<ReturnType<typeof currentDocument>>,
  command: ClaimedAgentCommand,
  grantId: string,
  reportedUrl: string,
  links: { href: string }[],
) {
  if (
    !observed?.url ||
    observed.url !== guarded.settledTab.url ||
    agentTab !== guarded.tabId
  )
    return;
  const observation: IdleObservation = {
    run: command.runShortcode,
    documentId: observed.documentId,
    locationHash: await sha256Hex(observed.url),
    reportedHash: await sha256Hex(reportedUrl),
    linkHashes: await Promise.all(links.map((link) => sha256Hex(link.href))),
  };
  if (agentTab !== guarded.tabId) return;
  const startedAt = Date.now();
  const saved = await writeRunnerSession(
    {
      tabId: guarded.tabId,
      taskId: "between-turns",
      grantId,
      startedAt,
      observation,
    },
    grantId,
  );
  if (!saved || agentTab !== guarded.tabId) return;
  runPage = {
    ...observation,
    tabId: guarded.tabId,
    url: observed.url,
    grantId,
    lastConfirmed: startedAt,
  };
  scheduleRunCheck(runPage);
}

async function finishAgentTab(tabId?: number) {
  if (tabId !== undefined && runPage?.tabId === tabId) return;
  if (
    tabId !== undefined &&
    !(await chrome.tabs.get(tabId).catch(() => null))?.active &&
    agentTab === tabId
  )
    await closeTab(tabId);
  agentTab = undefined;
  await writeRunnerSession(null);
}

/**
 * Opens `url` in a new tab by way of `about:blank`, so the tab exists (and
 * is recorded) before the site's first request. Resolves once it loads.
 */
async function openTab(
  url: string,
  active: boolean,
  onCreated?: (tabId: number) => Promise<boolean | void>,
  probe = true,
  previous?: RunPage,
  mayNavigate?: (tabId: number) => boolean,
): Promise<{ tabId: number; loaded: Promise<chrome.tabs.Tab | null> } | null> {
  if (previous) {
    const { tabId, documentId } = previous;
    if ((await onCreated?.(tabId)) === false) return null;
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (
      !tab ||
      agentTab !== tabId ||
      tab.active ||
      tab.pendingUrl ||
      tab.url !== previous.url
    )
      return null;
    if ((await sha256Hex(url)) === previous.reportedHash)
      return { tabId, loaded: Promise.resolve(tab) };
    const loaded = waitForLoad(tabId, url, LOAD_TIMEOUT, probe, documentId);
    // Bind the navigation to the observed document, even across same-URL reloads.
    const [sent] = await chrome.scripting
      .executeScript({
        target: { tabId, documentIds: [documentId] },
        func: (from: string, to: string) => {
          if (location.href !== from) return false;
          location.assign(to);
          return true;
        },
        args: [previous.url, url],
      })
      .catch(() => []);
    if (!sent?.result) return null;
    return { tabId, loaded };
  }
  const tab = await chrome.tabs.create({ url: "about:blank", active });
  if (tab.id === undefined) return null;
  const tabId = tab.id;
  if (!active && !mayNavigate) await tuckTabInCubbyGroup(tabId);
  if ((await onCreated?.(tabId)) === false) return null;
  if (!active && mayNavigate && mayNavigate(tabId))
    await tuckTabInCubbyGroup(tabId, mayNavigate);
  for (let waited = 0; waited < 1_000; waited += 50) {
    const current = await chrome.tabs.get(tabId).catch(() => null);
    if (!current || current.status === "complete") break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (mayNavigate && !mayNavigate(tabId)) return null;
  const loaded = waitForLoad(tabId, url, LOAD_TIMEOUT, probe);
  await chrome.tabs.update(tabId, { url }).catch(() => {});
  return { tabId, loaded };
}

async function closeTab(tabId: number) {
  await chrome.tabs.remove(tabId).catch(() => {});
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

async function restoreIdleObservation(runner: RunnerTab) {
  const { tabId, observation, grantId, startedAt } = runner;
  if (!observation || !grantId) return;
  const state = await readState();
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (
    !state.connection ||
    resolveActiveAgentGrantId(state.connection, state) !== grantId ||
    !tab?.url ||
    tab.active ||
    tab.pendingUrl ||
    tab.incognito ||
    activatedDuringRecovery?.has(tabId) ||
    isDenied(tab.url, state) ||
    !(await hasHostPermission(tab.url)) ||
    (await sha256Hex(tab.url)) !== observation.locationHash
  )
    return;
  const current = await currentDocument(tabId);
  if (
    current?.documentId !== observation.documentId ||
    current.url !== tab.url ||
    activatedDuringRecovery?.has(tabId)
  )
    return;
  agentTab = tabId;
  runPage = {
    ...observation,
    tabId,
    url: tab.url,
    grantId,
    lastConfirmed: startedAt,
  };
  if (Date.now() - startedAt >= 90_000) await takeRunPage();
  else scheduleRunCheck(runPage);
}

/** Closes a background tab left by a worker that stopped mid-observation. */
async function recoverRunner(
  connection: Connection | null,
  options: { reportNetwork?: boolean; currentGrantId?: string | null } = {},
) {
  const { runner } = await readSession();
  if (!runner) return;
  if (runner.taskId === "between-turns" && runner.observation) {
    await restoreIdleObservation(runner);
    // Lost ownership is not permission to close a member's tab.
    if (!runPage) await writeRunnerSession(null);
    return;
  }
  if (
    (runner.taskId !== "between-turns" &&
      !runner.taskId.startsWith("agent:")) ||
    (await chrome.tabs.get(runner.tabId).catch(() => null))?.active === false
  )
    await closeTab(runner.tabId);
  await writeRunnerSession(null);
  const sameGrant =
    !runner.grantId || runner.grantId === options.currentGrantId;
  if (
    BROWSER_TARGET !== "safari" &&
    options.reportNetwork !== false &&
    connection &&
    !connection.refusedAt &&
    !connection.signedOut &&
    sameGrant &&
    runner.taskId.startsWith("agent:") &&
    runner.claimToken
  ) {
    const commandId = runner.taskId.slice("agent:".length);
    if (COMMAND_ID.test(commandId)) {
      await reportAgentCommandResult(
        connection,
        commandId,
        {
          outcome: "failed",
          claimToken: runner.claimToken,
          errorCode: "tab_closed",
          errorMessage: `${BROWSER_NAME} extension restarted during observation.`,
        },
        runner.grantId ?? options.currentGrantId ?? undefined,
      );
    }
  }
}

function recoverEvidenceTabs() {
  if (!supportsBrowserEvidence) return Promise.resolve();
  return (evidenceRecovery ??= (async () => {
    const keys = EVIDENCE_SLOTS.map(evidenceTabKey);
    const stored = await chrome.storage.session.get(keys);
    for (const key of keys) {
      const tabId: unknown = stored[key];
      if (typeof tabId !== "number") continue;
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (tab?.active === false && !activatedDuringRecovery?.has(tabId))
        await closeTab(tabId);
      await chrome.storage.session.remove(key);
    }
  })().catch((error: unknown) => {
    evidenceRecovery = undefined;
    throw error;
  }));
}

/**
 * Cleans up after a worker that stopped mid-command. Runs on every worker
 * start; a no-op while a live command holds the lock.
 */
export function recoverInterruptedWork(): Promise<void> {
  return Promise.all([
    recoverEvidenceTabs(),
    navigator.locks.request(
      RUNNER_LOCK,
      { ifAvailable: true },
      async (lock) => {
        if (!lock) return;
        const { connection, config } = await readState();
        await recoverRunner(connection, {
          reportNetwork: !isQuietHoursNow(config?.config.quietHours),
          currentGrantId: config?.config.grant.id ?? null,
        });
      },
    ),
  ])
    .then(() => undefined)
    .finally(() => {
      activatedDuringRecovery = undefined;
    });
}

/** A host without a leading `www.`, so `www.shop.example` is `shop.example`. */
const bareHost = (host: string | null | undefined) =>
  host?.toLowerCase().replace(/^www\./u, "") ?? null;

const pagePath = (url: URL) => url.pathname.replace(/\/+$/u, "") || "/";

/** `url` is on exactly `landed`'s origin and path. */
function samePage(url: string, landed: URL) {
  if (!URL.canParse(url)) return false;
  const parsed = new URL(url);
  return (
    parsed.origin === landed.origin && pagePath(parsed) === pagePath(landed)
  );
}

async function stillShowsOrder(tabId: number, orderId: string) {
  const bundle = await readBundle(tabId, "context").catch(() => null);
  return Boolean(bundle && showsOrder(await inspectBundle(bundle), orderId));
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
  entries.sort(([aKey], [bKey]) => aKey.localeCompare(bKey));
  return JSON.stringify(entries);
}

/**
 * True when a sanitized snapshot URL's retained non-tracking query keys carry
 * the exact same ordered value arrays as the settled live URL.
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
      loadMs: number;
      settleMs: number;
      settledTab: chrome.tabs.Tab;
      documentId?: string;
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
  grantId?: string | null;
  requireSamePath?: boolean;
  allowRootRedirect?: boolean;
  pinDocument?: boolean;
  quietMs?: number;
  maxWaitMs?: number;
  exactUrl?: (url: string) => boolean;
  allowLoadingParcel?: boolean;
  beforeNavigate?: () => Promise<boolean>;
  command?: ClaimedAgentCommand;
  evidenceTab?: {
    register: (id: number) => Promise<void>;
    owns: (id: number) => boolean;
  };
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
      (options.requireSamePath &&
        pagePath(parsed) !== pagePath(requestedUrl)) ||
      (options.exactUrl && !options.exactUrl(candidateUrl))
    ) {
      return { ok: false, tabId, kind: "host_mismatch", url: candidateUrl };
    }
    return { ok: true, parsed, redirectedToRoot };
  };

  let tabId: number | undefined;
  let runnerRejected = false;
  const loadStart = performance.now();
  const previous = options.evidenceTab
    ? undefined
    : await takeRunPage(options.command, options.grantId ?? undefined);
  const opened = await openTab(
    options.url,
    false,
    async (id) => {
      tabId = id;
      if (options.command && !previous) agentTab = id;
      let saved = true;
      if (options.evidenceTab) {
        await options.evidenceTab.register(id);
      } else {
        saved = await writeRunnerSession(
          {
            tabId: id,
            taskId: options.taskId,
            ...(options.claimToken ? { claimToken: options.claimToken } : {}),
            ...(options.grantId !== undefined
              ? { grantId: options.grantId }
              : {}),
            startedAt: Date.now(),
          },
          options.grantId,
        );
      }
      if (
        !saved ||
        (options.beforeNavigate && !(await options.beforeNavigate()))
      ) {
        runnerRejected = true;
        if (!options.evidenceTab && (!options.command || agentTab === id))
          await closeTab(id);
        return false;
      }
    },
    !options.exactUrl,
    previous,
    options.evidenceTab?.owns,
  );
  if (!opened || runnerRejected)
    return { ok: false, tabId, kind: "open_failed" };
  tabId = opened.tabId;

  let loaded = await opened.loaded;
  const loadMs = Math.round(performance.now() - loadStart);
  // A slow subresource need not block a committed tracking document.
  // Keep every URL, permission, document and parcel check below.
  if (!loaded && options.allowLoadingParcel) {
    const current = await chrome.tabs.get(tabId).catch(() => null);
    if (current?.url?.startsWith("https://") && !current.pendingUrl)
      loaded = current;
  }
  if (!loaded?.url) return { ok: false, tabId, kind: "timeout" };
  const loadedCheck = await checkUrl(loaded.url, tabId);
  if (!loadedCheck.ok) return loadedCheck;

  const pinned = options.pinDocument ? await currentDocument(tabId) : null;
  if (options.pinDocument && (!pinned || pinned.url !== loaded.url))
    return { ok: false, tabId, kind: "open_failed" };
  const documentId =
    pinned?.documentId ??
    (previous && options.command?.kind === "reread"
      ? previous.documentId
      : undefined);
  const settleStart = performance.now();
  if (!options.exactUrl)
    await chrome.scripting
      .executeScript({
        target: { tabId, ...(documentId && { documentIds: [documentId] }) },
        func: waitForStableDom,
        args: [
          {
            quietMs: options.quietMs ?? 350,
            maxWaitMs: options.maxWaitMs ?? 8_500,
          },
        ],
      })
      .catch(() => []);

  const settleMs = Math.round(performance.now() - settleStart);
  const settled = await chrome.tabs.get(tabId).catch(() => null);
  if (!settled?.url) return { ok: false, tabId, kind: "tab_closed" };
  const settledCheck = await checkUrl(settled.url, tabId);
  if (!settledCheck.ok) return settledCheck;

  const domHuman = options.exactUrl ? null : await needsHuman(settled);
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
    loadMs,
    settleMs,
    settledTab: settled,
    ...(documentId && { documentId }),
    settledParsed: settledCheck.parsed,
    redirectedToRoot: settledCheck.redirectedToRoot,
  };
}

/**
 * Shared hydration-aware page read: if the first read shows an incomplete SPA
 * shell (e.g. a slow `/orders/` app still fetching its order list), waits for
 * meaningful primary-region updates within the remaining budget and re-reads.
 */
async function readReadyBundle(
  tabId: number,
  maxExtraWaitMs = 6_000,
  sectionHint: string | null,
  documentId: string | undefined,
  requestedPage?: string,
): Promise<PageBundle | null> {
  const startedAt = Date.now();
  let bundle = await readBundle(
    tabId,
    "investigation",
    sectionHint,
    documentId,
    requestedPage,
  ).catch(() => null);
  if (!bundle) return null;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!bundle.readiness || bundle.readiness.ready || bundle.challenge) break;
    const remaining = maxExtraWaitMs - (Date.now() - startedAt);
    if (remaining < 500) break;
    const [waitRes] = await chrome.scripting
      .executeScript({
        target: { tabId, ...(documentId && { documentIds: [documentId] }) },
        func: waitForStableDom,
        args: [
          {
            quietMs: 350,
            maxWaitMs: remaining,
            waitForMutation: true,
            ...(bundle.domSignature !== undefined
              ? { previousSignature: bundle.domSignature }
              : {}),
          },
        ],
      })
      .catch(() => []);
    const outcome = waitRes?.result;
    if (!outcome) break;
    const next = await readBundle(
      tabId,
      "investigation",
      sectionHint,
      documentId,
      requestedPage,
    ).catch(() => null);
    if (!next) break;
    bundle = next;
    if (outcome.ready || bundle.readiness?.ready) break;
  }
  return bundle;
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
  exactDocument?: { id: string; url: string };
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
  if (options.exactDocument) {
    const current = await currentDocument(options.tabId);
    if (
      after?.url !== options.exactDocument.url ||
      after.pendingUrl ||
      current?.documentId !== options.exactDocument.id ||
      current.url !== options.exactDocument.url
    )
      return { ok: false, kind: "navigated" };
  }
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
  corpus = false,
  archive = false,
): Promise<InspectUrlResult<TSnapshot | CorpusSnapshot>> {
  const state = await readState();
  if (isCubbyOrigin(url, state.connection))
    return { ok: false, message: "Cubby doesn’t inspect its own pages." };
  if (!isHttpsUrl(url) || isDenied(url, state))
    return { ok: false, message: "Cubby doesn’t read this address." };
  if (!(await hasHostPermission(url)))
    return {
      ok: false,
      message: `Grant ${BROWSER_NAME} access to ${displayDomain(url)} in the extension first.`,
    };
  return navigator.locks.request(
    RUNNER_LOCK,
    { ifAvailable: true },
    async (lock): Promise<InspectUrlResult<TSnapshot | CorpusSnapshot>> => {
      if (!lock)
        return { ok: false, message: "Another capture is already running." };
      const initialState = await readState();
      const initialGrantId = initialState.config?.config.grant.id ?? null;
      const responseUrl = corpus ? corpusPageUrl : bareUrl;
      const requestedUrl = corpus ? (corpusPageUrl(url) ?? "") : url;
      let tabId: number | undefined;
      try {
        const guarded = await openGuardedBackgroundTab({
          url,
          taskId: "inspect-url",
          grantId: initialGrantId,
          allowRootRedirect: true,
          pinDocument: corpus,
        });
        tabId = guarded.tabId;
        if (!guarded.ok) {
          if (guarded.kind === "human") {
            return {
              ok: true,
              requestedUrl,
              landedUrl: responseUrl(guarded.url),
              needsHuman: guarded.reason ?? "login_required",
              redirectedToRoot: Boolean(guarded.redirectedToRoot),
              redirectedHost: Boolean(guarded.redirectedHost),
              snapshot: null,
            };
          }
          if (guarded.kind === "host_mismatch") {
            return {
              ok: true,
              requestedUrl,
              landedUrl: responseUrl(guarded.url),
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
        let snapshot: TSnapshot | CorpusSnapshot | null;
        let archiveFile: Awaited<ReturnType<typeof savePageArchive>> = null;
        let exactDocument: { id: string; url: string } | undefined;
        let grantAllowsRead: (() => Promise<boolean>) | undefined;
        if (corpus) {
          const { documentId, settledTab } = guarded;
          const href = settledTab.url;
          const pageUrl = corpusPageUrl(href);
          if (
            !documentId ||
            !href ||
            !pageUrl ||
            settledTab.incognito ||
            settledTab.pendingUrl
          )
            return {
              ok: false,
              message: "Page is unavailable for corpus capture.",
            };
          exactDocument = { id: documentId, url: href };
          const target = { tabId: guarded.tabId, documentIds: [documentId] };
          grantAllowsRead = async () => {
            if (!(await hasHostPermission(href))) return false;
            const live = await readState();
            return Boolean(
              initialGrantId &&
              live.config?.config.grant.id === initialGrantId &&
              sameConnection(live.connection, initialState.connection) &&
              live.connection &&
              !live.connection.refusedAt &&
              !live.connection.signedOut &&
              !isDenied(href, live),
            );
          };
          if (!(await grantAllowsRead()))
            return { ok: false, message: "Access changed during inspection." };
          if (archive) {
            archiveFile = await savePageArchive(
              guarded.tabId,
              documentId,
              href,
              grantAllowsRead,
              await permittedGallery(guarded.tabId, documentId, href),
            );
            if (!archiveFile)
              return {
                ok: false,
                message: "Chrome could not archive this page.",
              };
          }
          const capture = await readCorpusSnapshot(
            target,
            documentId,
            href,
            pageUrl,
            Boolean(archiveFile),
          );
          if (!capture.ok) return capture;
          snapshot = capture.snapshot;
        } else {
          snapshot = await readDebug(guarded.tabId);
        }
        const post = await verifyPostReadDocument({
          tabId: guarded.tabId,
          expectedHost: guarded.expectedHost,
          settledParsed: guarded.settledParsed,
          ...(exactDocument ? { exactDocument } : {}),
          ...(!exactDocument && snapshot?.pageUrl
            ? { snapshotUrl: snapshot.pageUrl }
            : {}),
        });
        if (!post.ok) {
          if (post.kind === "human") {
            return {
              ok: true,
              requestedUrl,
              landedUrl: responseUrl(post.url),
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
        if (grantAllowsRead && !(await grantAllowsRead()))
          return { ok: false, message: "Access changed during inspection." };
        if (snapshot?.challenge) {
          return {
            ok: true,
            requestedUrl,
            landedUrl: responseUrl(snapshot.pageUrl),
            needsHuman: "login_required",
            redirectedToRoot: guarded.redirectedToRoot,
            redirectedHost: false,
            snapshot: null,
          };
        }
        return {
          ok: true,
          requestedUrl,
          landedUrl: responseUrl(snapshot?.pageUrl ?? guarded.settledTab.url),
          needsHuman: null,
          redirectedToRoot: guarded.redirectedToRoot,
          redirectedHost: false,
          ...(archiveFile && grantAllowsRead
            ? {
                archive: {
                  ...keepArchive(archiveFile.blob, grantAllowsRead),
                  images: archiveFile.images,
                },
              }
            : {}),
          snapshot,
        };
      } catch {
        return { ok: false, message: "Couldn’t inspect that page." };
      } finally {
        if (tabId !== undefined) await closeTab(tabId);
        await writeRunnerSession(null);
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
      message: `Grant ${BROWSER_NAME} access to ${displayDomain(options.url)} in the extension first.`,
    };
  return navigator.locks.request(
    RUNNER_LOCK,
    { ifAvailable: true },
    async (lock): Promise<DirectCaptureResult> => {
      if (!lock)
        return { ok: false, message: "Another capture is already running." };
      const preState = await readState();
      const initiatingGrantId = preState.config?.config.grant.id ?? null;
      if (
        preState.paused ||
        !sameConnection(preState.connection, connection) ||
        preState.connection?.refusedAt ||
        preState.connection?.signedOut ||
        !initiatingGrantId
      ) {
        return { ok: false, message: "Connect Cubby first." };
      }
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
          grantId: initiatingGrantId,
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
                  ? `The site showed a challenge. Open the page in ${BROWSER_NAME} first.`
                  : `Sign in to the site in ${BROWSER_NAME} first.`,
            };
          }
          if (guarded.kind === "root_redirect") {
            return {
              ok: false,
              needsHuman: true,
              message: `The site redirected to its homepage. Open it in ${BROWSER_NAME} to sign in first.`,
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
          expectedGrantId: initiatingGrantId,
          expectedHost: guarded.expectedHost,
          stillValid: async (readUrl) => {
            const liveState = await readState();
            if (
              liveState.paused ||
              !sameConnection(liveState.connection, connection) ||
              liveState.connection?.refusedAt ||
              liveState.connection?.signedOut ||
              liveState.config?.config.grant.id !== initiatingGrantId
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
        await writeRunnerSession(null);
      }
    },
  );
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
  evidence?: unknown;
  receiptPreview?: boolean;
  receiptCharges?: boolean;
  profilePause?: boolean;
  parcelReview?: boolean;
};

async function reportAgentCommandResult(
  connection: Connection,
  commandId: string,
  payload:
    | {
        outcome: "completed";
        captureMs?: BrowserCaptureMs;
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
          labelEvidenceComplete?: true;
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
  expectedGrantId?: string | null,
): Promise<boolean> {
  if (!COMMAND_ID.test(commandId)) return false;
  const res = await cubby<{ accepted: boolean }>(
    connection,
    `commands/${commandId}/result`,
    {
      method: "POST",
      body: payload,
      ...(expectedGrantId ? { expectedGrantId } : {}),
    },
  ).catch(() => null);
  return Boolean(res?.ok && res.body.accepted);
}

const AGENT_UNSAFE_LINK_LABEL =
  /\b(?:sign\s*(?:in|out)|log\s*(?:in|out)|cancel|return|refund|delete|remove|reorder|buy\s+again|add\s+to\s+cart|checkout|submit|confirm|approve|subscribe|pay\s+now|save\s+changes)\b/iu;

function sanitizeObservedUrl(rawUrl: string | undefined): string | undefined {
  if (!rawUrl) return undefined;
  return bareUrl(rawUrl) ?? undefined;
}

/** The isolated reader drops tracking parameters and rejects lossy links.
 * Apply both the local grant boundary and the server's exact URL policy. */
function canonicalAgentHref(
  rawHref: string,
  pageUrl: string,
  extraDenied: readonly string[],
  orderId?: string,
) {
  if (!safeOrderDetailUrl(rawHref, pageUrl, extraDenied, "observed", orderId))
    return null;
  return verifiedPageUrl(rawHref);
}

function agentLinksFromBundle(
  bundle: PageBundle,
  extraDenied: readonly string[],
) {
  const seen = new Set<string>();
  // Document citations may include collapsed content. Only the visible
  // navigation reader checks interactivity and can grant a follow reference.
  const links: {
    ref: string;
    label: string;
    textOffset?: number;
    href: string;
    kind: "product" | "other";
  }[] = [];
  for (const link of bundle.links ?? []) {
    if (links.length >= BROWSER_COMMAND_NAVIGATION_LINKS && !link.photo)
      continue;
    const cleanHref = canonicalAgentHref(
      link.href,
      bundle.pageUrl,
      extraDenied,
      bundle.orderRows.find(
        (row) => !row.conflictingDetail && row.detailUrl === link.href,
      )?.orderId,
    );
    if (!cleanHref || seen.has(cleanHref)) continue;
    seen.add(cleanHref);
    const parsed = new URL(cleanHref);
    const label = (link.text || parsed.pathname).slice(0, 240);
    if (AGENT_UNSAFE_LINK_LABEL.test(label)) continue;
    // Keep the reader's landmark order. Pi interprets the label. The
    // repair writer still distinguishes product links for URL evidence.
    links.push({
      ref: `l${links.length + 1}`,
      label,
      ...(link.textOffset !== undefined && { textOffset: link.textOffset }),
      href: cleanHref,
      kind: link.product ? "product" : "other",
    });
    if (links.length === BROWSER_COMMAND_MAX_LINKS) break;
  }
  return links;
}

async function agentBindingStillValid(
  connection: Connection,
  targetUrl: string,
  expectedGrantId?: string | null,
): Promise<boolean> {
  const liveState = await readState();
  if (
    liveState.paused ||
    !sameConnection(liveState.connection, connection) ||
    liveState.connection?.refusedAt ||
    liveState.connection?.signedOut ||
    (expectedGrantId !== undefined &&
      (!expectedGrantId ||
        liveState.config?.config.grant.id !== expectedGrantId))
  )
    return false;
  if (isCubbyOrigin(targetUrl, connection) || isDenied(targetUrl, liveState))
    return false;
  return true;
}

function reportGuardedAgentFailure(
  connection: Connection,
  commandId: string,
  claimToken: string,
  guarded: Extract<GuardedTabOutcome, { ok: false }>,
  expectedGrantId?: string | null,
): Promise<boolean> {
  const safeObserved = sanitizeObservedUrl(guarded.url);
  if (guarded.kind === "human") {
    const isCaptcha = guarded.reason === "captcha";
    return reportAgentCommandResult(
      connection,
      commandId,
      {
        outcome: "failed",
        claimToken,
        errorCode: isCaptcha ? "captcha" : "login_required",
        errorMessage: isCaptcha
          ? "Store displayed a CAPTCHA or bot check."
          : "Store redirected to sign-in.",
        ...(safeObserved ? { observedUrl: safeObserved } : {}),
      },
      expectedGrantId,
    );
  }
  if (guarded.kind === "root_redirect") {
    return reportAgentCommandResult(
      connection,
      commandId,
      {
        outcome: "failed",
        claimToken,
        errorCode: "login_required",
        errorMessage:
          "Store redirected to its homepage (sign-in likely required).",
        ...(safeObserved ? { observedUrl: safeObserved } : {}),
      },
      expectedGrantId,
    );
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
  return reportAgentCommandResult(
    connection,
    commandId,
    {
      outcome: "failed",
      claimToken,
      errorCode,
      errorMessage,
      ...(safeObserved ? { observedUrl: safeObserved } : {}),
    },
    expectedGrantId,
  );
}

/** A seeded tab and a subsequent Chrome read must agree about which
 * order the page can prove, including when no detail links are usable. */
async function observationContent(
  bundle: PageBundle,
  postState: Awaited<ReturnType<typeof readState>>,
  safeUrl: string,
  rawImages: readonly string[],
) {
  const inspection = await inspectBundle(bundle);
  const kind = reviewKind(inspection);
  const fullText = bundle.compactText ?? "";
  const jsonLdSummary = browserJsonLdSummary(bundle.jsonLd, kind === "order");
  const { links, visibleOrders } = observationNavigation(
    bundle,
    inspection,
    postState,
    safeUrl,
    rawImages,
  );
  return {
    kind,
    headings: (bundle.headings ?? []).slice(0, 30),
    text: fullText.slice(0, BROWSER_COMMAND_MAX_TEXT_CHARS),
    tables: (bundle.tables ?? []).slice(0, 12).map((table, index) => {
      const rowAssets = (bundle.tableAssets ?? []).flatMap((asset) => {
        if (asset.table !== index) return [];
        const linkRefs = links
          .filter((link) => asset.hrefs.includes(link.href))
          .map((link) => link.ref);
        const i = asset.imageSrc ? rawImages.indexOf(asset.imageSrc) : -1;
        if (!linkRefs.length && i < 0) return [];
        return [
          {
            row: asset.row,
            linkRefs,
            ...(i >= 0 ? { imageRef: "i" + (i + 1) } : {}),
          },
        ];
      });
      return rowAssets.length ? { ...table, rowAssets } : table;
    }),
    identifiers: bundle.identifiers ?? {},
    ...(jsonLdSummary ? { jsonLdSummary } : {}),
    ...(bundle.labelEvidenceComplete
      ? { labelEvidenceComplete: true as const }
      : {}),
    links,
    ...(visibleOrders.length ? { visibleOrders } : {}),
    truncated: fullText.length >= BROWSER_COMMAND_MAX_TEXT_CHARS,
  };
}

// Keep local diagnostics on the same final link budget and row checks as Pi.
export function observationNavigation(
  bundle: PageBundle,
  inspection: Awaited<ReturnType<typeof inspectBundle>>,
  postState: ExtensionState,
  safeUrl: string,
  rawImages?: readonly string[],
) {
  const denied = deniedDomains(postState.config?.config);
  const links = agentLinksFromBundle(bundle, denied);
  const visibleOrders = pairVisibleOrderLinks(
    bundle,
    inspection,
    links,
    postState,
    safeUrl,
    denied,
    rawImages,
  );
  return { links, visibleOrders };
}

function pairVisibleOrderLinks(
  bundle: PageBundle,
  inspection: Awaited<ReturnType<typeof inspectBundle>>,
  links: ReturnType<typeof agentLinksFromBundle>,
  postState: Awaited<ReturnType<typeof readState>>,
  pageUrl: string,
  extraDenied: readonly string[],
  rawImages?: readonly string[],
): { orderId: string; linkRef: string; imageRefs?: string[] }[] {
  if (inspection.kind !== "order_list" || !inspection.visibleOrders.length)
    return [];
  // Two-pass pairing across ALL visible rows (not just the first 60) so a
  // collision with a later row is always rejected instead of keeping a
  // colliding URL.
  const candidates: { orderId: string; cleanHref: string }[] = [];
  const orderIdsByHref = new Map<string, Set<string>>();
  for (const row of inspection.visibleOrders) {
    const cleanHref = canonicalAgentHref(
      row.detailUrl,
      pageUrl,
      extraDenied,
      row.orderId,
    );
    if (!cleanHref || isDenied(cleanHref, postState)) continue;
    const orderId = row.orderId;
    const normKey = orderKey(orderId);
    if (!normKey) continue;
    const set = orderIdsByHref.get(cleanHref) ?? new Set<string>();
    set.add(normKey);
    orderIdsByHref.set(cleanHref, set);
    candidates.push({ orderId, cleanHref });
  }

  const refByHref = new Map<string, string>();
  for (const l of links) refByHref.set(l.href, l.ref);
  const byId = new Map<
    string,
    {
      orderId: string;
      linkRef: string;
      imageRefs?: string[];
    }
  >();
  for (const { orderId, cleanHref } of candidates) {
    if (byId.size >= 60) break;
    if ((orderIdsByHref.get(cleanHref)?.size ?? 0) !== 1) continue;
    const normKey = orderKey(orderId);
    if (orderId.length > 64 || byId.has(normKey)) continue;
    // A printed row may corroborate a visible reference, never create
    // one outside this read's section, visibility or interaction checks.
    const ref = refByHref.get(cleanHref);
    if (!ref) continue;
    byId.set(normKey, { orderId, linkRef: ref });
  }
  if (rawImages) {
    // Do not turn a shared reference into a unique one by filtering a card.
    const rows = bundle.orderRows ?? [];
    const omitted = new Set(
      rows.flatMap((row) =>
        row.conflictingDetail || !byId.has(orderKey(row.orderId))
          ? (row.imageSrcs ?? [])
          : [],
      ),
    );
    for (const row of rows) {
      const card = byId.get(orderKey(row.orderId));
      if (!card || !row.imageSrcs?.length) continue;
      const refs = row.imageSrcs.flatMap((src) => {
        const index = rawImages.indexOf(src);
        return index >= 0 && !omitted.has(src) && bareUrl(src)
          ? [`i${index + 1}`]
          : [];
      });
      if (refs.length) card.imageRefs = refs;
    }
  }
  return [...byId.values()];
}

function observationImages(bundle: PageBundle) {
  // Keep the existing staging order and reserve space for row references.
  const ranked = bundle.candidateImageUrls ?? [];
  const urls = new Set(ranked.slice(0, 4));
  for (const asset of bundle.tableAssets ?? []) {
    if (
      asset.imageSrc &&
      bareUrl(asset.imageSrc) &&
      asset.imageSrc.length <= 2048
    )
      urls.add(asset.imageSrc);
  }
  for (const url of ranked) urls.add(url);
  return [...urls].slice(0, BROWSER_COMMAND_MAX_IMAGES);
}

// Keep all observed references, but upload at most four photos from the browser.
async function stageObservedImages(
  connection: Connection,
  rawImages: readonly string[],
  pageUrl: string,
  grantId: string,
  phases?: BrowserCaptureMs["imagePhases"],
) {
  if (!rawImages.length) return [];
  return stageEachImage(
    connection,
    rawImages.slice(0, 4),
    pageUrl,
    4,
    () => agentBindingStillValid(connection, pageUrl, grantId),
    grantId,
    phases,
  ).catch(() => []);
}

function buildObservedImages(
  bundle: PageBundle,
  rawImages: readonly string[],
  stagedKeys: readonly (string | null | undefined)[],
) {
  return rawImages
    .map((rawSrc, idx) => {
      const cleanSrc = bareUrl(rawSrc);
      if (!cleanSrc) return null;
      const dims =
        bundle.candidateImageMetadata?.[
          bundle.candidateImageUrls.indexOf(rawSrc)
        ];
      return {
        ref: `i${idx + 1}`,
        src: cleanSrc,
        alt:
          bundle.tableAssets?.find((asset) => asset.imageSrc === rawSrc)?.alt ||
          dims?.alt ||
          bundle.evidenceDoc?.images.find(
            (image) => bundle.evidenceImageSources?.[image.id] === rawSrc,
          )?.alt ||
          "",
        width: dims?.width ?? 0,
        height: dims?.height ?? 0,
        ...(stagedKeys[idx] ? { stagedMediaKey: stagedKeys[idx] } : {}),
      };
    })
    .filter((img): img is NonNullable<typeof img> => img !== null);
}

function resolveActiveAgentGrantId(
  connection: Connection,
  state: Awaited<ReturnType<typeof readState>>,
): string | null {
  const grantId = state.config?.config.grant.id ?? null;
  if (
    state.paused ||
    !sameConnection(state.connection, connection) ||
    state.connection?.refusedAt ||
    state.connection?.signedOut ||
    !grantId
  ) {
    return null;
  }
  return grantId;
}

async function executeClaimedAgentCommand(
  connection: Connection,
  command: ClaimedAgentCommand,
  initiatingGrantId: string,
): Promise<boolean> {
  const claimToken = command.claimToken;
  const initialState = await readState();
  if (
    resolveActiveAgentGrantId(connection, initialState) !== initiatingGrantId
  ) {
    return false;
  }
  if (
    !verifiedPageUrl(command.url) ||
    hostOf(command.url) !== command.expectedHost ||
    isCubbyOrigin(command.url, connection) ||
    isDenied(command.url, initialState)
  ) {
    return reportAgentCommandResult(
      connection,
      command.id,
      {
        outcome: "failed",
        claimToken,
        errorCode: "denied_domain",
        errorMessage: "Page is outside the approved read-only scope.",
      },
      initiatingGrantId,
    );
  }
  if (!(await hasHostPermission(command.url))) {
    return reportAgentCommandResult(
      connection,
      command.id,
      {
        outcome: "failed",
        claimToken,
        errorCode: "origin_not_approved",
        errorMessage: `${BROWSER_NAME} does not have host permission for ${displayDomain(command.url)}.`,
      },
      initiatingGrantId,
    );
  }

  return observeAgentPage(connection, command, initiatingGrantId);
}

// Resolve only declared image candidates in the worker under the same
// deny policy as media staging. The injected reader rechecks the live slot.
async function permittedGallery(
  tabId: number,
  documentId: string,
  href: string,
) {
  const [read] = await chrome.scripting.executeScript({
    target: { tabId, documentIds: [documentId] },
    func: (expected: string) => {
      if (location.href !== expected) return [];
      const urls = new Set<string>();
      for (const image of document.images) {
        if (urls.size >= 40) break;
        if (
          !image.alt.trim() ||
          !image.closest("a[href]") ||
          image.naturalWidth > 2 ||
          image.naturalHeight > 2 ||
          !image.checkVisibility({
            opacityProperty: true,
            visibilityProperty: true,
          })
        )
          continue;
        const src =
          image.dataset.src || image.dataset.lazySrc || image.dataset.imgurl;
        const url = src && src.length <= 2000 ? URL.parse(src) : null;
        if (url?.protocol === "https:") urls.add(url.href);
      }
      return [...urls];
    },
    args: [href],
  });
  if (!read?.result?.length || read.documentId !== documentId) return [];
  const state = await readState();
  return isDenied(href, state)
    ? []
    : read.result.filter((src) => !isDenied(src, state));
}

async function observeAgentPage(
  connection: Connection,
  command: ClaimedAgentCommand,
  initiatingGrantId: string,
) {
  const { claimToken } = command;
  let tabId: number | undefined;
  try {
    const guarded = await openGuardedBackgroundTab({
      url: command.url,
      command,
      taskId: `agent:${command.id}`,
      claimToken,
      grantId: initiatingGrantId,
      quietMs: 350,
      maxWaitMs: BROWSER_TARGET === "safari" ? 6_000 : 8_500,
    });
    tabId = guarded.tabId;
    if (
      !(await agentBindingStillValid(
        connection,
        command.url,
        initiatingGrantId,
      ))
    )
      return false;
    if (!guarded.ok) {
      return await reportGuardedAgentFailure(
        connection,
        command.id,
        claimToken,
        guarded,
        initiatingGrantId,
      );
    }

    if (agentTab !== guarded.tabId)
      return await reportGuardedAgentFailure(
        connection,
        command.id,
        claimToken,
        { ok: false, kind: "tab_closed" },
        initiatingGrantId,
      );
    const observed =
      BROWSER_TARGET === "safari" ? null : await currentDocument(guarded.tabId);
    const readStart = performance.now();
    const documentId = guarded.documentId ?? observed?.documentId;
    // Only an inactive, leased document may resolve linked gallery photos.
    // Never scroll the member's page or broaden the upload budget.
    if (
      documentId &&
      guarded.settledTab.url &&
      !guarded.settledTab.active &&
      !guarded.documentId
    ) {
      const permitted = await permittedGallery(
        guarded.tabId,
        documentId,
        guarded.settledTab.url,
      ).catch(() => []);
      if (
        permitted.length &&
        agentTab === guarded.tabId &&
        (await agentBindingStillValid(
          connection,
          command.url,
          initiatingGrantId,
        ))
      )
        await chrome.scripting
          .executeScript({
            target: { tabId: guarded.tabId, documentIds: [documentId] },
            func: settleImages,
            args: [guarded.settledTab.url, "linked", permitted],
          })
          .catch(() => undefined);
    }
    const bundle = await readReadyBundle(
      guarded.tabId,
      BROWSER_TARGET === "safari" ? 3_500 : 5_000,
      command.kind === "reread" ? command.sectionHint : null,
      documentId,
      command.url,
    );
    const readMs = Math.round(performance.now() - readStart);
    if (!bundle) {
      return await reportAgentCommandResult(
        connection,
        command.id,
        {
          outcome: "failed",
          claimToken,
          errorCode: "other",
          errorMessage: "Could not read DOM bundle from page.",
        },
        initiatingGrantId,
      );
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
        return await reportAgentCommandResult(
          connection,
          command.id,
          {
            outcome: "failed",
            claimToken,
            errorCode: isCaptcha ? "captcha" : "login_required",
            errorMessage: isCaptcha
              ? "Store displayed a CAPTCHA or bot check."
              : "Store redirected to sign-in.",
            ...(safeObserved ? { observedUrl: safeObserved } : {}),
          },
          initiatingGrantId,
        );
      }
      return await reportAgentCommandResult(
        connection,
        command.id,
        {
          outcome: "failed",
          claimToken,
          errorCode: post.kind === "denied" ? "denied_domain" : "host_changed",
          errorMessage:
            post.kind === "denied"
              ? "Page redirected to a denied or forbidden host."
              : "Page navigated away during observation.",
        },
        initiatingGrantId,
      );
    }

    if (bundle.challenge) {
      const safeObserved = sanitizeObservedUrl(
        guarded.settledTab.url ?? bundle.pageUrl,
      );
      return await reportAgentCommandResult(
        connection,
        command.id,
        {
          outcome: "failed",
          claimToken,
          errorCode: "login_required",
          errorMessage: "Store displayed a sign-in wall or challenge.",
          ...(safeObserved ? { observedUrl: safeObserved } : {}),
        },
        initiatingGrantId,
      );
    }

    if (
      !(await agentBindingStillValid(
        connection,
        bundle.pageUrl,
        initiatingGrantId,
      ))
    ) {
      return false;
    }

    const imagePhases: NonNullable<BrowserCaptureMs["imagePhases"]> = {};
    const imageStart = performance.now();
    const rawImages = observationImages(bundle);
    const stagedKeys = await stageObservedImages(
      connection,
      rawImages,
      bundle.pageUrl,
      initiatingGrantId,
      imagePhases,
    );
    const captureMs = browserCaptureMs.safeParse({
      load: guarded.loadMs,
      settle: guarded.settleMs,
      read: readMs,
      ...(Object.keys(imagePhases).length && { imagePhases }),
      images: rawImages.length ? Math.round(performance.now() - imageStart) : 0,
    });

    if (
      !(await agentBindingStillValid(
        connection,
        bundle.pageUrl,
        initiatingGrantId,
      ))
    ) {
      return false;
    }
    const postStage = await verifyPostReadDocument({
      tabId: guarded.tabId,
      expectedHost: guarded.expectedHost,
      settledParsed: guarded.settledParsed,
      snapshotUrl: bundle.pageUrl,
    });
    if (!postStage.ok) {
      return await reportAgentCommandResult(
        connection,
        command.id,
        {
          outcome: "failed",
          claimToken,
          errorCode:
            postStage.kind === "denied" ? "denied_domain" : "host_changed",
          errorMessage: "Page navigated away while staging media.",
        },
        initiatingGrantId,
      );
    }

    const images = buildObservedImages(bundle, rawImages, stagedKeys);

    const postState = await readState();
    const page = await observationContent(
      bundle,
      postState,
      bundle.pageUrl,
      rawImages,
    );
    const incomplete =
      bundle.readiness && !bundle.readiness.ready
        ? {
            reason: bundle.readiness.reason,
            textChars: bundle.readiness.primaryChars,
            linkCount: bundle.readiness.linkCount,
            retryable: true,
          }
        : undefined;

    if (!(await stillOwnDocument(guarded.tabId, observed?.documentId)))
      return await reportGuardedAgentFailure(
        connection,
        command.id,
        claimToken,
        { ok: false, kind: "tab_closed" },
        initiatingGrantId,
      );
    const ok = await reportAgentCommandResult(
      connection,
      command.id,
      {
        outcome: "completed",
        claimToken,
        // A suspended device can outlive the timing budget. Keep the observation.
        ...(captureMs.success && { captureMs: captureMs.data }),
        observation: {
          url: verifiedPageUrl(command.url) ?? bundle.pageUrl,
          finalUrl: bundle.pageUrl,
          origin: new URL(bundle.pageUrl).origin,
          title: (bundle.title || guarded.settledTab.title || "").slice(0, 400),
          ...page,
          images,
          ...(incomplete ? { incomplete } : {}),
          challenge: { detected: false },
          truncated: Boolean(command.sectionHint) || page.truncated,
          observedAt: new Date().toISOString(),
        },
      },
      initiatingGrantId,
    );
    if (ok) {
      await appendActivity(
        connection,
        {
          key: `agent-cmd:${command.id}`,
          kind: "background",
          at: new Date().toISOString(),
          title: `Observed ${displayDomain(bundle.pageUrl)} for ${command.runShortcode}`,
          outcome: "saved",
          detail: bundle.title || command.url,
        },
        initiatingGrantId,
      );
    }
    if (ok)
      await keepAgentTab(
        guarded,
        observed,
        command,
        initiatingGrantId,
        bundle.pageUrl,
        page.links,
      );
    return ok;
  } catch (error) {
    if (
      !(await agentBindingStillValid(
        connection,
        command.url,
        initiatingGrantId,
      ))
    )
      return false;
    return await reportAgentCommandResult(
      connection,
      command.id,
      {
        outcome: "failed",
        claimToken,
        errorCode: "other",
        errorMessage:
          error instanceof Error
            ? error.message.slice(0, 500)
            : `Unexpected ${BROWSER_NAME} observation error.`,
      },
      initiatingGrantId,
    );
  } finally {
    await finishAgentTab(tabId);
  }
}

export type SeededTabObservation = {
  url: string;
  finalUrl: string;
  origin: string;
  title: string;
  kind: "order" | "order_list" | "product" | "recipe" | "pdf" | "page";
  headings: string[];
  text: string;
  tables: { caption?: string; rows: string[][] }[];
  identifiers: Record<string, string>;
  labelEvidenceComplete?: true;
  jsonLdSummary?: string;
  links: {
    ref: string;
    label: string;
    textOffset?: number;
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
  visibleOrders?: { orderId: string; linkRef: string; imageRefs?: string[] }[];
  incomplete?: {
    reason: string;
    textChars: number;
    linkCount: number;
    retryable: boolean;
  };
  challenge: { detected: boolean; reason?: "login_required" | "captcha" };
  truncated: boolean;
  observedAt: string;
};

/**
 * Builds a sanitized, server-validatable `BrowserCommandObservation` directly
 * from the member's currently open tab so Pi investigations start instantly
 * without reopening the page in a background tab. Returns null whenever the
 * tab is denied, incomplete, challenged, or drifted away from `expectedUrl`.
 */
export async function buildSeedObservationForTab(
  connection: Connection,
  tabId: number,
  expectedUrl?: string | null,
  expectedGrantId?: string | null,
): Promise<SeededTabObservation | null> {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab?.url || tab.pendingUrl) return null;
  const preState = await readState();
  const initiatingGrantId = preState.config?.config.grant.id ?? null;
  if (
    !sameConnection(preState.connection, connection) ||
    preState.connection?.refusedAt ||
    preState.connection?.signedOut ||
    !initiatingGrantId ||
    (expectedGrantId && initiatingGrantId !== expectedGrantId) ||
    preState.paused ||
    isDenied(tab.url, preState)
  ) {
    return null;
  }
  // Retain the storefront boundary even if the supplied URL has lost
  // a fragment or tracking parameter. Opaque links still require exact proof.
  const history = isSharedCommercePage(tab.url)
    ? expectedUrl || tab.url
    : undefined;
  const bundle = await readBundle(
    tabId,
    "investigation",
    null,
    undefined,
    history,
  ).catch(() => null);
  if (!bundle || bundle.challenge) return null;
  if (bundle.readiness && !bundle.readiness.ready) return null;
  const safeUrl = sanitizeObservedUrl(bundle.pageUrl);
  if (!safeUrl) return null;
  if (expectedUrl) {
    const safeExpected = sanitizeObservedUrl(expectedUrl);
    if (safeExpected && safeExpected !== safeUrl) return null;
  }
  const postTab = await chrome.tabs.get(tabId).catch(() => null);
  if (!postTab?.url || postTab.url !== tab.url || postTab.pendingUrl) {
    return null;
  }
  const rawImages = observationImages(bundle);
  const stagedKeys = await stageObservedImages(
    connection,
    rawImages,
    safeUrl,
    initiatingGrantId,
  );
  const images = buildObservedImages(bundle, rawImages, stagedKeys);
  const postState = await readState();
  if (
    !sameConnection(postState.connection, connection) ||
    postState.connection?.refusedAt ||
    postState.connection?.signedOut ||
    postState.config?.config.grant.id !== initiatingGrantId ||
    isDenied(safeUrl, postState)
  ) {
    return null;
  }
  return {
    url: safeUrl,
    finalUrl: safeUrl,
    origin: new URL(safeUrl).origin,
    title: (bundle.title || tab.title || "").slice(0, 400),
    ...(await observationContent(bundle, postState, safeUrl, rawImages)),
    images,
    challenge: { detected: false },
    observedAt: new Date().toISOString(),
  };
}

async function exchangeEvidence(
  connection: Connection,
  grantId: string,
  evidence: BrowserEvidenceRequest,
) {
  const result = await cubby<unknown>(connection, "evidence", {
    method: "POST",
    body: evidence,
    expectedGrantId: grantId,
  }).catch(() => null);
  const parsed = browserEvidenceResponse.safeParse(
    result?.ok ? result.body : null,
  );
  return parsed.success ? parsed.data : null;
}

// A numeric page can change only the index's page selector. Never accept
// extra parameters, an opaque cursor or a path supplied by the document.
function historyPages(index: string, page: number) {
  return [
    ...["page", "p", "pageNumber", "page_number"].map(
      (key) => index + "?" + key + "=" + page,
    ),
    index.replace(/\/$/u, "") + "/page/" + page,
  ];
}

async function executeEvidenceClaim(
  connection: Connection,
  grantId: string,
  claim: BrowserEvidenceClaim,
  capabilities: AgentCommandClaimResponse,
  slot: EvidenceSlot,
  selectedEvidence: boolean,
) {
  const allowReceipt = capabilities.receiptPreview === true;
  const allowReceiptCharges = capabilities.receiptCharges === true;
  const parcelReview = capabilities.parcelReview === true;
  const destination = browserEvidenceDestination(claim.target);
  if (!destination) return;
  const reportUrl = destination.href;
  const order = claim.target.kind === "missing_order" ? claim.target : null;
  const legacyPaging =
    !!order &&
    !order.history &&
    browserEvidenceDestination({ ...order, page: 2 }) !== null;
  const localProfile = async () =>
    (await orderHistoryProfiles(grantId)).find(
      (entry) =>
        entry.vendorAccount === order?.vendorAccount &&
        entry.accountIdentityDigest === order.accountIdentityDigest,
    );
  const profile = order?.history ? await localProfile() : undefined;
  if (
    order?.history &&
    (!claim.automatic ||
      !profile ||
      new URL(profile.historyUrl).origin !== order.history.origin ||
      (await sha256Hex(profile.historyUrl)) !== order.history.key)
  )
    return;
  const fingerprint = (page: number, link: string) =>
    sha256Hex(
      JSON.stringify([
        grantId,
        claim.run,
        order?.vendorAccount,
        order?.orderNumber,
        order?.accountIdentityDigest,
        order?.history?.key,
        page,
        link,
      ]),
    );
  async function observedPage(index: string, page: number) {
    if (page === 1) return index;
    const pages = await observedHistoryPages();
    const matches = [];
    for (const link of historyPages(index, page)) {
      if (pages[await fingerprint(page, link)]) matches.push(link);
    }
    return matches.length === 1 ? matches[0] : undefined;
  }
  const observed =
    profile && order
      ? await observedPage(profile.historyUrl, order.page)
      : destination.href;
  const url = observed ?? destination.href;
  async function enrolled() {
    if (!order) return false;
    if (order.history)
      return (
        !!profile && (await localProfile())?.historyUrl === profile.historyUrl
      );
    return (await orderEnrollments(grantId)).some(
      (entry) =>
        "origin" in entry &&
        entry.origin === new URL(url).origin &&
        entry.accountIdentityDigest === order.accountIdentityDigest,
    );
  }
  const exactUrl = (candidate: string) =>
    profile
      ? candidate === url
      : browserEvidenceUrlMatches(claim.target, candidate);
  const lease = {
    version: BROWSER_EVIDENCE_VERSION,
    run: claim.run,
    lease: claim.lease,
  };
  const scope =
    claim.target.kind === "missing_order"
      ? claim.target.accountIdentityDigest
      : new URL(url).origin;
  const localGrant = async (pausedHere = false) => {
    const state = await readState();
    return (
      (!claim.automatic ||
        pausedHere ||
        !(await evidencePaused(grantId, scope))) &&
      ((!claim.automatic && !order?.history) ||
        (order && (await enrolled())) ||
        (claim.target.kind === "carrier_tracking" &&
          (await effectiveCarriers(grantId)).includes(claim.target.carrier))) &&
      Date.parse(claim.expiresAt) > Date.now() &&
      (!claim.automatic ||
        selectedEvidence ||
        !isQuietHoursNow(state.config?.config.quietHours)) &&
      resolveActiveAgentGrantId(connection, state) === grantId
    );
  };
  const localAccess = async () =>
    (await localGrant()) &&
    (await agentBindingStillValid(connection, url, grantId));

  let ownedTab: number | undefined;
  let handedOff = false;
  const owns = (tabId: number) => evidenceTabs.get(tabId)?.owned === true;
  const stillOwnsTab = () => ownedTab === undefined || owns(ownedTab);
  const check = async () => {
    if (
      !stillOwnsTab() ||
      !(await localAccess()) ||
      !(await hasHostPermission(url))
    )
      return false;
    const result = await exchangeEvidence(connection, grantId, {
      ...lease,
      action: "check",
    });
    return (
      result?.action === "check" &&
      result.accepted &&
      (await localAccess()) &&
      stillOwnsTab()
    );
  };
  const outcome = {
    acknowledged: false,
    verified: false,
    localNotice: false,
    moreHistory: false,
  };
  let paused = false;
  const report = async (
    result: Exclude<BrowserEvidenceResult, { kind: "carrier_tracking" }>,
    explanation?: string,
  ) => {
    if (!(await localGrant(paused)) || (!handedOff && !stillOwnsTab())) return;
    const ack = await exchangeEvidence(connection, grantId, {
      ...lease,
      action: "report",
      ...(paused &&
        order &&
        capabilities.profilePause === true && { profilePaused: true as const }),
      result,
    });
    if (ack?.action !== "report" || !ack.accepted) {
      if (paused && order && (await localGrant(true))) {
        const detail =
          "Order checks paused. Cubby could not confirm this report. Verify the account in Capture settings.";
        await appendActivity(
          connection,
          {
            key: "evidence:" + claim.run,
            kind: "background",
            at: new Date().toISOString(),
            title: displayDomain(url) + " · " + detail,
            outcome: "needs_human",
            detail,
            entityShortcode: claim.run,
          },
          grantId,
        );
        outcome.localNotice = true;
      }
      return;
    }
    outcome.acknowledged = true;
    if (!(await localGrant(paused))) return;
    const receipt =
      result.kind === "missing_order" ? result.receipt : undefined;
    // The server acknowledges the last page but retains a scan_limit refusal.
    const scanLimit =
      result.kind === "missing_order" &&
      !result.orderFound &&
      result.hasNextPage &&
      claim.target.kind === "missing_order" &&
      claim.target.page >= BROWSER_EVIDENCE_MAX_PAGE;
    outcome.moreHistory =
      result.kind === "missing_order" && result.hasNextPage && !scanLimit;
    outcome.verified =
      !scanLimit &&
      result.kind !== "refused" &&
      (result.kind !== "parcel_page" || !!ack.verifiedStatus);
    const detail =
      paused && order
        ? "Order checks paused. " +
          (result.kind === "refused" && result.reason === "permission"
            ? "Restore site access. "
            : "") +
          (ack.retryAfter
            ? "Verify this account to retry this order after " +
              new Date(ack.retryAfter).toLocaleTimeString() +
              "."
            : "This check ended. Verify this account for future checks.")
        : result.kind === "refused" && result.reason === "permission"
          ? "Check site access in Capture settings."
          : result.kind === "parcel_page"
            ? (ack.verifiedStatus?.replaceAll("_", " ") ??
              "Couldn’t verify the current parcel status")
            : paused
              ? "Tracking paused. " +
                (explanation ? explanation.replace(/\.+$/u, "") + ". " : "") +
                "Check the carrier’s tracking page in Chrome, then resume tracking in Capture."
              : result.kind === "refused"
                ? "Check stopped: " + (explanation ?? result.reason)
                : result.orderFound
                  ? receipt
                    ? "Receipt preview"
                    : "Order found"
                  : scanLimit
                    ? "History scan limit reached. Order still unresolved."
                    : result.hasNextPage
                      ? "Checking more orders"
                      : "Not found on the pages checked";
    await appendActivity(
      connection,
      {
        key: "evidence:" + claim.run,
        retryCarrier:
          claim.automatic &&
          result.kind === "refused" &&
          (paused || result.reason === "unavailable") &&
          claim.target.kind === "carrier_tracking"
            ? claim.target.carrier
            : null,
        kind: "background",
        at: new Date().toISOString(),
        title: displayDomain(url) + " · " + detail,
        outcome: outcome.verified ? "saved" : "needs_human",
        detail,
        entityShortcode: claim.run,
        ...(receipt
          ? {
              total: receipt.totalMinor / 100,
              productCount: receipt.lines.length,
              previews: [
                ...receipt.lines.map((line) => ({
                  title:
                    line.quantity +
                    " × " +
                    line.title +
                    " · $" +
                    ((line.unitMinor * line.quantity) / 100).toFixed(2),
                })),
                ...browserReceiptCharges(receipt).map(({ label, amount }) => ({
                  title:
                    label +
                    " · " +
                    (amount < 0 ? "−" : "") +
                    "$" +
                    Math.abs(amount).toFixed(2),
                })),
              ],
            }
          : {}),
      },
      grantId,
    );
  };
  const refuse = async (
    reason: Extract<BrowserEvidenceResult, { kind: "refused" }>["reason"],
    explanation?: string,
  ) => {
    // Persist the pause before relinquishing the tab or sending the report.
    if (
      claim.automatic &&
      (reason === "challenge" ||
        reason === "permission" ||
        (order && reason === "identity"))
    ) {
      if (!(await localGrant()) || !stillOwnsTab()) return;
      await chrome.storage.local.set({
        [evidencePauseKey(grantId, scope)]: true,
      });
      paused = true;
    }
    if (
      reason === "challenge" &&
      ownedTab !== undefined &&
      (await localGrant(paused)) &&
      owns(ownedTab)
    ) {
      const tab = await chrome.tabs.get(ownedTab).catch(() => null);
      const state = await readState();
      if (
        tab?.url &&
        !tab.active &&
        !tab.pendingUrl &&
        !isCubbyOrigin(tab.url, state.connection) &&
        verificationDestination(
          url,
          tab.url,
          deniedDomains(state.config?.config),
        ) &&
        (humanUrl(tab.url) || !isDenied(tab.url, state)) &&
        owns(ownedTab)
      ) {
        // Relinquish the runner before surfacing the live page. No URL or
        // tracking number is saved, and a member's own tab is never adopted.
        await chrome.storage.session.remove(evidenceTabKey(slot));
        handedOff = true;
        await chrome.tabs.ungroup?.(ownedTab).catch(() => {});
        await rememberVerificationTab(
          grantId,
          ownedTab,
          tab.url,
          claim.target.kind === "carrier_tracking" ? "carrier" : "order",
          paused ? scope : undefined,
        );
      }
    }
    await report({ kind: "refused", reason }, explanation);
  };

  if (!observed) {
    await refuse(
      "unavailable",
      "The next history link needs to be verified again.",
    );
    return outcome;
  }
  if (!(await localAccess()) || !(await hasHostPermission(url))) {
    await refuse("permission");
    return outcome;
  }
  const reviewingParcel = claim.target.kind === "carrier_tracking";
  if (reviewingParcel && !parcelReview) {
    await refuse("unavailable", "Parcel review is unavailable on this server");
    return outcome;
  }
  // Only borrow a matching history document. Never navigate, register for
  // crash cleanup or close a member's tab. The reader checks account identity.
  if (order && BROWSER_TARGET === "chrome") {
    const tabs = await chrome.tabs.query({ url: new URL(url).origin + "/*" });
    const [{ runner }, handoffs] = await Promise.all([
      readSession(),
      verificationTabs(grantId),
    ]);
    for (const tab of tabs) {
      if (
        !tab.id ||
        tab.id === agentTab ||
        tab.id === runner?.tabId ||
        isEvidenceRunnerTab(tab.id) ||
        handoffs.some((entry) => entry.tabId === tab.id) ||
        tab.pendingUrl ||
        tab.status !== "complete" ||
        !tab.url ||
        !exactUrl(tab.url)
      )
        continue;
      if ((await observe(tab)) !== "miss") return outcome;
    }
  }
  await observe();
  return outcome;

  function canTryFreshHistory(
    reason:
      | Extract<BrowserEvidenceResult, { kind: "refused" }>["reason"]
      | undefined,
  ) {
    return reason !== "challenge" && reason !== "permission";
  }

  async function verifyContinuation(link: string | null) {
    if (!order || !link || order.page >= BROWSER_EVIDENCE_MAX_PAGE) return true;
    const page = order.page + 1;
    const links = profile ? historyPages(profile.historyUrl, page) : null;
    const valid = links
      ? links.includes(link)
      : browserEvidenceUrlMatches({ ...order, page }, link);
    if (!valid) {
      await refuse("redirect");
      return false;
    }
    if (!links) return true;
    if (!(await localGrant()) || !stillOwnsTab()) return false;
    const alternatives = await Promise.all(
      links.map((candidate) => fingerprint(page, candidate)),
    );
    return rememberHistoryPage(
      alternatives[links.indexOf(link)]!,
      alternatives,
      grantId,
    );
  }

  async function observe(history?: chrome.tabs.Tab): Promise<"miss" | void> {
    if (!url) return;
    try {
      const guarded =
        history?.id !== undefined
          ? { ok: true as const, tabId: history.id }
          : await openGuardedBackgroundTab({
              url,
              taskId: `evidence:${claim.run}`,
              claimToken: claim.lease,
              grantId,
              exactUrl,
              allowLoadingParcel: reviewingParcel,
              allowRootRedirect: claim.target.kind === "carrier_tracking",
              beforeNavigate: check,
              evidenceTab: {
                owns,
                async register(id) {
                  ownedTab = id;
                  const evidence = { slot, owned: true };
                  evidenceTabs.set(id, evidence);
                  await chrome.storage.session.set({
                    [evidenceTabKey(slot)]: id,
                  });
                  const tab = await chrome.tabs.get(id).catch(() => null);
                  if (tab?.active) evidence.owned = false;
                },
              },
            });
      if (!guarded.ok) {
        const stopReason = ():
          | Extract<BrowserEvidenceResult, { kind: "refused" }>["reason"]
          | null => {
          switch (guarded.kind) {
            case "open_failed":
              return null;
            case "human":
              return "challenge";
            case "timeout":
            case "tab_closed":
              return "timeout";
            case "denied":
              return "permission";
            default:
              return "redirect";
          }
        };
        const reason = stopReason();
        if (reason) await refuse(reason);
        return;
      }
      // Recheck authorization after navigation before inspecting the document.
      if (!(await check())) return;
      const unchanged = async (id: string | undefined, href: string) => {
        const current = await currentDocument(guarded.tabId);
        return !!id && current?.documentId === id && current.url === href;
      };
      const authorizedDocument = async () => {
        const live = await chrome.tabs.get(guarded.tabId).catch(() => null);
        if (!stillOwnsTab() || (!history && live?.active)) return null;
        if (
          [live?.pendingUrl, live?.url].some((href) => href && humanUrl(href))
        ) {
          await refuse("challenge");
          return null;
        }
        if (
          !live?.url ||
          live.pendingUrl ||
          !exactUrl(live.url) ||
          (history && history.url !== live.url)
        ) {
          if (history) return "miss" as const;
          await refuse(
            "redirect",
            live?.pendingUrl
              ? "Page still navigating"
              : "Outside the approved destination",
          );
          return null;
        }
        if (isDenied(live.url, await readState())) {
          await refuse("permission");
          return null;
        }
        if (!(await localAccess()) || !(await hasHostPermission(live.url)))
          return null;
        return { ...live, url: live.url };
      };
      let expanded = false;
      let disclosureIssue: string | undefined;
      // Give a late summary its own opportunity to expand and verify the new view.
      const reads = reviewingParcel ? 6 : 3;
      type Refusal =
        | Extract<
            Awaited<ReturnType<typeof readEvidenceDocument>>,
            { kind: "refused" }
          >
        | undefined;
      const canHydrate = (attempt: number, observation: Refusal) => {
        if (observation?.disclosureIssue)
          disclosureIssue = observation.disclosureIssue;
        if (
          reviewingParcel &&
          (!observation || observation.parcelIssue === "missing")
        )
          return attempt < reads - 1;
        return (
          attempt < 2 &&
          (!observation ||
            ["unavailable", "identity"].includes(observation.reason))
        );
      };
      const explainStop = (observation: Refusal) => {
        switch (observation?.parcelIssue) {
          case "missing":
            return expanded
              ? (observation.disclosureIssue ??
                  "No tracking number found after opening details")
              : disclosureIssue
                ? "No tracking number found. " + disclosureIssue
                : "No tracking number found";
          case "multiple":
            return "More than one tracking number";
          case "different":
            return "Different tracking number";
          default:
            return observation?.accessIssue;
        }
      };
      const readPage = async (
        url: string,
        active: boolean | undefined,
        attempt: number,
      ) => {
        if (!stillOwnsTab()) return {};
        const [read] = await chrome.scripting
          .executeScript({
            target: { tabId: guarded.tabId },
            func: readEvidenceDocument,
            args: [
              url,
              claim.target,
              allowReceipt,
              !expanded && active === false && attempt < reads - 1,
              parcelIdentifierSource,
              legacyPaging,
              profile && isSharedCommercePage(profile.historyUrl)
                ? profile.historyUrl
                : null,
              claim.target.kind === "missing_order"
                ? (orderLinkDomain(url) ?? null)
                : null,
            ],
          })
          .catch(() => []);
        const observation = read?.result;
        if (observation?.kind === "expanded") {
          expanded = true;
          // Reuse the normal hydration wait and lease check before reading again.
          return { observation: undefined, documentId: undefined };
        }
        return { observation, documentId: read?.documentId };
      };

      for (let attempt = 0; attempt < reads; attempt += 1) {
        const live = await authorizedDocument();
        if (live === "miss") return "miss";
        if (!live) return;
        const read = await readPage(live.url, live.active, attempt);
        const { observation } = read;
        if (!observation || observation.kind === "refused") {
          if (history && canTryFreshHistory(observation?.reason)) {
            const page = await authorizedDocument();
            if (page) return "miss";
            return;
          }
          if (canHydrate(attempt, observation)) {
            await new Promise((resolve) => setTimeout(resolve, 1_000));
            if (!(await check())) return;
            continue;
          }
          await refuse(
            observation?.reason ?? "unavailable",
            explainStop(observation),
          );
          return;
        }
        const after = await authorizedDocument();
        if (after === "miss") return "miss";
        if (!after || after.url !== live.url) return;
        if (!(await unchanged(read.documentId, live.url))) {
          if (history) return "miss";
          await refuse("unavailable");
          return;
        }
        if (observation.kind === "parcel_page") {
          if (
            !singleParcelExcerpt(
              observation.excerpt,
              observation.trackingNumber,
            )
          ) {
            await refuse(
              "unavailable",
              "Couldn’t isolate a single tracking number",
            );
            return;
          }
          await report({
            ...observation,
            finalUrl: new URL(after.url).origin,
          });
          return;
        }
        if (observation.kind !== "order") return;
        if (claim.target.kind !== "missing_order") return;
        if (history && !observation.orderFound) return "miss";
        if (!(await verifyContinuation(observation.nextPageUrl))) return;
        await report({
          kind: "missing_order",
          // Enrolled histories report only the origin. Chrome checked
          // the document against the saved address and exact page above.
          finalUrl: reportUrl,
          accountIdentityDigest: observation.identity,
          orderFound: observation.orderFound,
          // A legacy preview cannot account for printed charges.
          ...(allowReceipt &&
          observation.receipt &&
          (allowReceiptCharges || !observation.receipt.chargesMinor)
            ? { receipt: observation.receipt }
            : {}),
          hasNextPage: observation.nextPageUrl !== null,
          ...(claim.target.history &&
            observation.nextPageUrl &&
            claim.target.page < BROWSER_EVIDENCE_MAX_PAGE && {
              nextPage: claim.target.page + 1,
            }),
        });
        return;
      }
    } finally {
      if (!history && ownedTab !== undefined) {
        try {
          if (!handedOff) {
            const tab = await chrome.tabs.get(ownedTab).catch(() => null);
            if (tab?.active === false && owns(ownedTab))
              await closeTab(ownedTab);
            await chrome.storage.session.remove(evidenceTabKey(slot));
          }
        } finally {
          evidenceTabs.delete(ownedTab);
        }
      }
    }
  }
}

async function evidenceScope(
  grantId: string,
  state: ExtensionState,
  selected?: BrowserHistoryProfile,
) {
  const previous: Partial<
    Record<`${Parameters<typeof orderProfile>[1]}Profile`, string>
  > = {};
  const histories = [];
  // Resolve the exact saved profile again on every page. A stale Settings
  // button cannot follow a changed enrollment or enable other origins.
  const entries = selected
    ? await orderHistoryProfiles(grantId)
    : await orderEnrollments(grantId);
  for (const entry of entries) {
    if (
      selected &&
      ("site" in entry ||
        entry.vendorAccount !== selected.vendorAccount ||
        entry.accountIdentityDigest !== selected.accountIdentityDigest ||
        entry.historyUrl !== selected.historyUrl)
    )
      continue;
    const url = "site" in entry ? entry.origin : entry.historyUrl;
    if ((await orderCheckAccess(grantId, state, entry)) !== "eligible")
      continue;
    if ("site" in entry) {
      previous[`${entry.site}Profile`] = entry.accountIdentityDigest;
      continue;
    }
    histories.push({
      vendorAccount: entry.vendorAccount,
      accountIdentityDigest: entry.accountIdentityDigest,
      history: { origin: new URL(url).origin, key: await sha256Hex(url) },
    });
  }
  const carriers = selected
    ? []
    : (await carrierEligibility(grantId, state)).sites
        .filter((entry) => entry.status === "eligible")
        .map((entry) => entry.site);
  return { histories, carriers, previous };
}

function dispatchEvidence(
  slot: EvidenceSlot,
  connection: Connection,
  grantId: string,
  claim: BrowserEvidenceClaim,
  capabilities: AgentCommandClaimResponse,
  selectedEvidence: boolean,
) {
  const origin = browserEvidenceDestination(claim.target)?.origin;
  if (!origin) return Promise.resolve(undefined);
  const profile =
    claim.target.kind === "missing_order"
      ? claim.target.accountIdentityDigest
      : "";
  // A leased claim may arrive for a busy scope. Wait only while there is
  // time to observe it. The server can retry an unreported lease on expiry.
  const wait = Date.parse(claim.expiresAt) - Date.now() - LOAD_TIMEOUT;
  if (!(wait > 0)) return Promise.resolve(undefined);
  const signal = AbortSignal.timeout(wait);
  return navigator.locks
    .request(evidenceScopeLock(origin, profile), { signal }, () =>
      executeEvidenceClaim(
        connection,
        grantId,
        claim,
        capabilities,
        slot,
        selectedEvidence,
      ),
    )
    .catch((error: unknown) => {
      if (error !== signal.reason) throw error;
      console.debug("Browser evidence deferred", { reason: "scope_busy" });
      return undefined;
    });
}

type EvidenceScope = Awaited<ReturnType<typeof evidenceScope>>;

function matchesRequestedEvidence(
  claim: BrowserEvidenceClaim,
  history: EvidenceScope["histories"][number] | undefined,
  resumeHistory: BrowserEvidenceClaim["run"] | undefined,
  resumeParcel: string | undefined,
) {
  if (resumeParcel) return claim.target.kind === "carrier_tracking";
  if (!history) return true;
  return (
    claim.automatic === true &&
    (!resumeHistory || resumeHistory === claim.run) &&
    claim.target.kind === "missing_order" &&
    claim.target.vendorAccount === history.vendorAccount &&
    claim.target.accountIdentityDigest === history.accountIdentityDigest &&
    claim.target.history?.key === history.history.key &&
    claim.target.history.origin === history.history.origin
  );
}

function evidencePoll(
  scope: EvidenceScope | undefined,
  checkHistory: EvidenceScope["histories"][number] | undefined,
  resumeHistory: BrowserEvidenceClaim["run"] | undefined,
  resumeParcel: string | undefined,
  discoveryDue: boolean,
  draining: boolean,
) {
  const authorized =
    !!scope &&
    Boolean(
      scope.histories.length ||
      scope.carriers.length ||
      Object.keys(scope.previous).length,
    );
  const discover = discoveryDue && authorized;
  const evidenceRequest = {
    version: BROWSER_EVIDENCE_VERSION,
    action: "claim",
    ...(checkHistory
      ? { checkHistory: { ...checkHistory, resume: resumeHistory } }
      : resumeParcel
        ? { resumeParcel, carriers: scope?.carriers }
        : authorized &&
          scope && {
            carriers: scope.carriers,
            ...scope.previous,
          }),
  };
  const pendingOnly =
    !checkHistory && !resumeParcel && !discover && (authorized || draining);
  return {
    discover,
    body: {
      parcelLinks: true,
      parcelPaths: true,
      parcelReview: true,
      receiptCharges: true,
      profilePause: true,
      // Older Workers ignore this outer field without losing Pi commands.
      ...(!checkHistory &&
        !resumeParcel &&
        scope?.histories.length && {
          histories: scope.histories,
        }),
      // A rolled-back Worker strips pendingEvidence and can still claim Pi commands.
      ...(pendingOnly
        ? { pendingEvidence: evidenceRequest }
        : { evidence: evidenceRequest }),
    },
  };
}

/**
 * Poll and run pending Pi commands under the interactive lock. Evidence
 * uses its own slots, so independent observations can continue while Pi
 * uses the runner. Safari retains its one-command suspension boundary.
 */
export async function runAgentCommands(
  maxCommands = BROWSER_TARGET === "safari" ? 1 : 5,
  requested?: Extract<WorkerRequest, { type: "check-now" }>,
  poll: "normal" | "interactive" | "continuation" = "normal",
  notifiedGrant?: string,
): Promise<number> {
  const { grantId: requestedGrant, resumeParcel, history } = requested ?? {};
  if (history && resumeParcel) return 0;
  const selectedEvidence = Boolean(history || resumeParcel);
  const expectedGrant = requestedGrant ?? notifiedGrant;
  await recoverEvidenceTabs();
  const limit =
    BROWSER_TARGET === "safari"
      ? Math.min(maxCommands, 1)
      : history
        ? BROWSER_EVIDENCE_MAX_PAGE
        : maxCommands;
  const state = await readState();
  const connection = state.connection;
  if (!connection) return 0;
  const grantId = resolveActiveAgentGrantId(connection, state);
  if (!grantId || (expectedGrant && expectedGrant !== grantId)) return 0;

  const lastKey = "lastTracking:" + grantId;
  const discoveryDue =
    poll === "normal" &&
    (requestedGrant === grantId ||
      Date.now() -
        Number((await chrome.storage.local.get(lastKey))[lastKey] ?? 0) >=
        15 * 60_000);
  let pendingHistory = false;
  let reported = 0;
  let resumeHistory: BrowserEvidenceClaim["run"] | undefined;

  for (let i = 0; i < limit; i += 1) {
    if (isUpdateActivating()) break;
    const next = await navigator.locks.request(
      RUNNER_LOCK,
      selectedEvidence || notifiedGrant
        ? { signal: AbortSignal.timeout(5000) }
        : { ifAvailable: true },
      async (lock) => {
        if (!lock || isUpdateActivating()) return;
        const current = await readState();
        if (resolveActiveAgentGrantId(connection, current) !== grantId) return;

        const availableSlots =
          requestedGrant === grantId
            ? [INTERACTIVE_EVIDENCE_SLOT, ...BACKGROUND_EVIDENCE_SLOTS]
            : BACKGROUND_EVIDENCE_SLOTS;
        if (
          poll === "continuation" &&
          isQuietHoursNow(current.config?.config.quietHours)
        )
          return;
        const slot =
          supportsBrowserEvidence && poll === "normal"
            ? availableSlots.find(
                (candidate) => !busyEvidenceSlots.has(candidate),
              )
            : undefined;
        const scope =
          slot !== undefined &&
          (selectedEvidence ||
            !isQuietHoursNow(current.config?.config.quietHours))
            ? await evidenceScope(grantId, current, history)
            : undefined;
        if (resumeParcel && !scope?.carriers.length) return;
        const checkHistory = history && scope?.histories[0];
        if (history && !checkHistory) return;
        const { discover, body } = evidencePoll(
          scope,
          checkHistory,
          resumeHistory,
          resumeParcel,
          discoveryDue && !pendingHistory,
          i > 0,
        );
        if (slot !== undefined) busyEvidenceSlots.add(slot);
        let done: ReturnType<typeof dispatchEvidence> | undefined;
        try {
          const res = await cubby<AgentCommandClaimResponse>(
            connection,
            "commands/next",
            {
              method: "POST",
              body: slot === undefined ? {} : body,
              expectedGrantId: grantId,
            },
          ).catch(() => null);
          if (!res?.ok) {
            if (checkHistory) throw new Error("Account check unavailable");
            return;
          }
          if (res.body.command) {
            if (selectedEvidence) return;
            const acknowledged = await executeClaimedAgentCommand(
              connection,
              res.body.command,
              grantId,
            );
            return {
              kind: "command" as const,
              acknowledged,
              more: res.body.pendingCount > 0,
            };
          }
          if (slot === undefined) return;
          const evidence = browserEvidenceResponse.safeParse(res.body.evidence);
          if (!evidence.success || evidence.data.action !== "claim") return;
          const claim = evidence.data.claim;
          // The server returns one lease at a time. A concurrent poll or an
          // outstanding server lease may hide a busy site's next item.
          if (
            discover &&
            !selectedEvidence &&
            !claim &&
            !evidence.data.busy &&
            busyEvidenceSlots.size === 1
          )
            await chrome.storage.local.set({ [lastKey]: Date.now() });
          // A regular poll may already own the continuation. A valid empty
          // reply ends this click without erasing acknowledged page reports.
          if (!claim && resumeHistory)
            return { kind: "no_continuation" as const };
          if (!claim) return;
          if (
            !matchesRequestedEvidence(
              claim,
              checkHistory,
              resumeHistory,
              resumeParcel,
            )
          )
            return;
          // Carry the reservation through observation and tab cleanup after
          // releasing the interactive lock.
          done = dispatchEvidence(
            slot,
            connection,
            grantId,
            claim,
            res.body,
            selectedEvidence,
          ).finally(() => busyEvidenceSlots.delete(slot));
          return { kind: "evidence" as const, done, run: claim.run };
        } finally {
          if (slot !== undefined && !done) busyEvidenceSlots.delete(slot);
        }
      },
    );
    if (!next) {
      if (resumeHistory)
        throw new Error("Order history continuation unconfirmed");
      break;
    }
    if (next.kind === "no_continuation") break;
    if (next.kind === "command") {
      if (next.acknowledged) {
        reported += 1;
        // The alarm also handles servers without command notifications.
        // Stay responsive while Pi interprets the page and chooses the next.
        if (BROWSER_TARGET !== "safari") {
          if (burstUntil <= Date.now())
            scheduleAgentBurst(30_000, "continuation");
          if (!next.more || i + 1 === limit) scheduleFollowUp();
        }
      }
      if (!next.more) break;
      continue;
    }
    const outcome = await next.done;
    if (outcome?.acknowledged || outcome?.localNotice) reported += 1;
    else if (history) throw new Error("Order history report unconfirmed");
    if (!outcome?.verified || resumeParcel) break;
    if (history) {
      if (!outcome.moreHistory) break;
      resumeHistory = next.run;
      continue;
    }
    // Prefer an already approved continuation. Once it finishes, keep a
    // due sweep open for the next eligible parcel within this poll's budget.
    pendingHistory = outcome.moreHistory;
  }
  return reported;
}

// Pi queues a grouped read's next child only after accepting the previous
// report. Try once without shifting regular polls or extending interactive
// access. The continuation path checks quiet hours and skips discovery.
let followUpTimer: ReturnType<typeof setTimeout> | undefined;
function scheduleFollowUp() {
  if (followUpTimer !== undefined) clearTimeout(followUpTimer);
  followUpTimer = setTimeout(() => {
    followUpTimer = undefined;
    void runAgentCommands(3, undefined, "continuation").catch(() => 0);
  }, 350);
}

let burstTimer: ReturnType<typeof setTimeout> | null = null;
let burstUntil = 0;

/**
 * Short-poll for Pi browser commands every 2.5 s for up to 90 s while an
 * interactive Purchase repair Run is active (falling back to alarms whenever
 * the MV3 worker suspends).
 */
export function wakeAgentCommandsBurst(durationMs = 90_000) {
  // A Pi wake needs only commands. Leave account and parcel discovery to
  // normal polls so slow site permission checks cannot delay the first read.
  scheduleAgentBurst(durationMs, "interactive");
}

function scheduleAgentBurst(
  durationMs: number,
  poll: "interactive" | "continuation",
) {
  burstUntil = Math.max(burstUntil, Date.now() + durationMs);
  const tick = async () => {
    burstTimer = null;
    if (Date.now() < burstUntil)
      burstTimer = setTimeout(() => void tick(), 2_500);
    const ran = await runAgentCommands(
      BROWSER_TARGET === "safari" ? 1 : 3,
      undefined,
      poll,
    ).catch(() => 0);
    if (ran > 0) {
      burstUntil = Math.max(
        burstUntil,
        Date.now() + (poll === "continuation" ? 30_000 : 60_000),
      );
    }
    if (burstTimer === null && Date.now() < burstUntil) {
      burstTimer = setTimeout(() => void tick(), 2_500);
    }
  };
  if (burstTimer !== null) clearTimeout(burstTimer);
  if (poll === "continuation") burstTimer = setTimeout(() => void tick(), 2500);
  else void tick();
}

async function readCorpusSnapshot(
  target: { tabId: number; documentIds: string[] },
  documentId: string,
  href: string,
  pageUrl: string,
  archived: boolean,
) {
  const [read] = await chrome.scripting.executeScript({
    target,
    func: readCorpusHtml,
    args: [href, CORPUS_PATH_PATTERN, CORPUS_HTML_BUDGET],
  });
  const [challenge] = await chrome.scripting.executeScript({
    target,
    func: isChallengePage,
  });
  if (
    read?.documentId !== documentId ||
    challenge?.documentId !== documentId ||
    typeof challenge.result !== "boolean"
  ) {
    return {
      ok: false as const,
      message: "The page navigated away during inspection.",
    };
  }
  if (challenge.result) {
    return {
      ok: true as const,
      snapshot: { pageUrl, challenge: true, html: "" },
    };
  } else if (
    archived &&
    read.result &&
    "error" in read.result &&
    read.result.error === "oversize"
  ) {
    return {
      ok: true as const,
      snapshot: { pageUrl, challenge: false, html: "" },
    };
  } else if (read.result && "html" in read.result) {
    return {
      ok: true as const,
      snapshot: { pageUrl, challenge: false, html: read.result.html },
    };
  } else {
    return {
      ok: false as const,
      message:
        read.result?.error === "oversize"
          ? "Page exceeded the corpus capture size or nesting limit."
          : "Page is unavailable for corpus capture.",
    };
  }
}
