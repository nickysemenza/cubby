/**
 * Guarded background-tab helpers and the Pi durable agent command loop.
 *
 * Session storage lets a restarted worker recover owned tabs. It can restore
 * an idle observation, close interrupted runner tabs, and report interrupted
 * commands when the grant and quiet-hours policy allow it. Evidence slots
 * recover independently.
 *
 * Guardrails:
 * - One interactive runner, plus bounded evidence tabs scoped to origin/profile.
 * - Tucked into a single collapsed green "Cubby" tab group when non-active.
 * - Content-aware load readiness + bounded `MutationObserver` settle.
 * - Immediate abort on sign-in, CAPTCHA, denied domain, Cubby origin, or
 *   cross-host/root redirect, verified both before and after DOM reads and
 *   media staging.
 */
import { openResearchHandoff } from "./research-handoff.ts";
import {
  BROWSER_COMMAND_MAX_IMAGES,
  BROWSER_COMMAND_MAX_LINKS,
  BROWSER_COMMAND_MAX_TEXT_CHARS,
} from "@cubby/schemas/values/browser-capture";
import { productResearchRedirectOrigin } from "@cubby/schemas/product-capture-research";
import type { BrowserAgentCommandClaimResponse } from "@cubby/schemas/browser-companion";
import type {
  BrowserAgentCommandClaimOut,
  BrowserAgentCommandReport,
  BrowserCommandLink,
} from "@cubby/schemas/browser-repair";
import type { WorkerRequest } from "./messages.ts";
import { browserHostMatchesDomain } from "@cubby/schemas/values/browser-domains";
import { browserJsonLdSummary } from "@cubby/schemas/values/browser-order";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { verifiedPageUrl } from "@cubby/schemas/values/safe-page-url";
import {
  BROWSER_EVIDENCE_VERSION,
  singleParcelExcerpt,
  parcelIdentifierSource,
  browserEvidenceDestination,
  browserEvidenceResponse,
  browserEvidenceUrlMatches,
  browserTrackingRefreshIntervalMs,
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
  tabWorkKey,
  type DocumentTabWork,
  type TabWork,
} from "./background-tab-work.ts";
import {
  bareUrl,
  cubby,
  isHttpsUrl,
  type ClipDestination,
  type ClipIntent,
} from "./api.ts";
import { BROWSER_NAME, BROWSER_TARGET } from "./capture-origins.ts";
import {
  bareHost,
  clipTab,
  readBundle,
  readBundleDocument,
  type ClipTargets,
} from "./clip.ts";
import {
  compactPageBundle,
  type PageProbe,
  waitForStableDom,
  type PageBundle,
} from "./compact-bundle.ts";
import { loadLinkedPhotos } from "./linked-photos.ts";
import { openPanels } from "./open-panels.ts";
import {
  carrierEligibility,
  hasHostPermission,
  isCubbyOrigin,
  isDenied,
} from "./config-sync.ts";
import {
  displayDomain,
  hostOf,
  isSharedCommercePage,
  safeOrderDetailUrl,
  siteOf,
  storeSite,
  verificationDestination,
} from "./deny-list.ts";
import {
  type PageInspection,
  inspectBundle,
  showsOrder,
  orderKey,
  reviewKind,
} from "./inspect.ts";
import { stageEachImage } from "./media-upload.ts";
import {
  checkWaits,
  mayWait,
  moveWaits,
  readRun,
  waitingTab,
} from "./member-wait.ts";
import { PageRead, READ_STOPPED, runContext } from "./page-overlay.ts";
import { tuckTabInCubbyGroup } from "./tab-presence.ts";
import { isQuietHoursNow } from "./quiet-hours.ts";
import {
  activeGrantId,
  RUNNER_LOCK,
  evidenceScopeLock,
  evidencePauseKey,
  evidencePaused,
  effectiveTrackingOrigins,
  appendActivity,
  readSession,
  readState,
  isActiveGrant,
  rememberVerificationTab,
  SIGN_IN_TAB,
  upsertActiveRun,
  writeRunnerSession,
  type IdleObservation,
  type RunnerTab,
  type Connection,
  type ExtensionState,
} from "./state.ts";
import { isUpdateActivating } from "./updater.ts";

const LOAD_TIMEOUT = 15_000;
// Reserve one slot for an explicit check or retry even while both unattended
// slots are leased. All slots share the same origin locks.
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
export function humanUrl(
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
 * readiness (interactive DOM while subresources are pending). The caller
 * still waits for the primary content to settle. Null on timeout or
 * tab close. Call before starting navigation so no completion is missed.
 */
export function waitForLoad(
  tabId: number,
  url: string,
  timeout = LOAD_TIMEOUT,
  probe = true,
  source?: Pick<RunPage, "documentId" | "url">,
  signal?: AbortSignal,
) {
  if (signal?.aborted) return Promise.resolve(null);
  return new Promise<chrome.tabs.Tab | null>((resolve) => {
    let settled = false;
    const finish = (tab: chrome.tabs.Tab | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (probeInterval !== null) clearInterval(probeInterval);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      signal?.removeEventListener("abort", onAbort);
      resolve(tab);
    };
    const onUpdated: chrome.tabs.TabUpdated = (id, change, tab) => {
      if (
        id === tabId &&
        change.status === "complete" &&
        tab.url !== "about:blank"
      )
        // The page that was open may finish loading as well.
        if (source) void probeReady();
        else finish(tab);
    };
    const onRemoved = (id: number) => {
      if (id === tabId) finish(null);
    };
    const onAbort = () => finish(null);
    const fallbackAt = performance.now() + 2_500;
    const probeReady = async () => {
      if (settled) return;
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (
        !tab?.url ||
        tab.url === "about:blank" ||
        !tab.url.startsWith("https://")
      )
        return;
      if (source) {
        const current = await currentDocument(tabId);
        // A PDF has no document to ask, so its address has to have changed.
        const left = current
          ? current.documentId !== source.documentId && current.url === tab.url
          : tab.status === "complete" && tab.url !== source.url;
        if (!left) return;
      }
      if (tab.status === "complete") {
        finish(tab);
        return;
      }
      const ready = await chrome.scripting
        .executeScript({
          target: { tabId },
          args: [performance.now() < fallbackAt],
          func: (early: boolean) => {
            if (document.readyState === "loading") return false;
            // Start observing an explicit loading state early. An unmarked
            // shell can look complete until hydration replaces its contents.
            if (early)
              return (
                document
                  .querySelector('main, [role="main"], article')
                  ?.getAttribute("aria-busy") === "true"
              );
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
    const probeInterval = probe
      ? setInterval(() => void probeReady(), 500)
      : null;
    const timer = setTimeout(() => finish(null), timeout);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    signal?.addEventListener("abort", onAbort, { once: true });
    void chrome.tabs
      .get(tabId)
      .then((tab) => {
        if (
          !source &&
          tab.status === "complete" &&
          !tab.pendingUrl &&
          tab.url === url
        )
          finish(tab);
      })
      .catch(() => finish(null));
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

/** Gives a tab Cubby opened to the member, which ends any read of it. */
export function relinquishTab(tabId: number) {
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
}

// Once a member visits the tab, returning to another tab never hands it back.
if (typeof chrome !== "undefined") {
  chrome.tabs?.onActivated?.addListener(({ tabId }) => relinquishTab(tabId));
  chrome.tabs?.onRemoved?.addListener((tabId) => {
    void chrome.storage.session.remove(tabWorkKey(tabId)).catch(() => {});
  });
}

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

async function identifyTabWork(tabId: number, url: string, work: TabWork) {
  const document = await currentDocument(tabId);
  if (!document || document.url !== url) return;
  const trace: DocumentTabWork = {
    ...work,
    documentId: document.documentId,
    locationHash: await sha256Hex(url),
  };
  await chrome.storage.session.set({ [tabWorkKey(tabId)]: trace });
  // A tab may have closed while its document identity was being calculated.
  if (!(await chrome.tabs.get(tabId).catch(() => null)))
    await chrome.storage.session.remove(tabWorkKey(tabId));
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
    // A Run stays in one tab while it stays on one site. Only a reread may
    // keep the loaded page.
    const same =
      command &&
      command.runShortcode === page.run &&
      grantId === page.grantId &&
      new URL(command.url).origin === new URL(page.url).origin &&
      (command.kind === "reread") ===
        ((await sha256Hex(command.url)) === page.reportedHash);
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
    activeGrantId(connection, state) === page.grantId &&
    !isDenied(page.url, state) &&
    (await hasHostPermission(page.url))
  ) {
    const result = await readRun(connection, page.run, page.grantId);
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

const signInKey = (site: string) => SIGN_IN_TAB + siteOf(site);

/** The tab left at a site's sign-in page. `landed` hands over the agent tab. */
async function signInTab(
  site: string,
  landed?: string,
  expectedGrantId?: string,
) {
  const state = await readState();
  const grantId = state.connection && activeGrantId(state.connection, state);
  if (!grantId || (expectedGrantId && grantId !== expectedGrantId)) return;
  const key = signInKey(site);
  const hash = (url: string) => sha256Hex(url.replace(/[?#].*/u, ""));
  const { [key]: saved } = await chrome.storage.session.get(key);
  const [id, page, owner] = (saved ?? []) as [number, string, string] | [];
  const tab =
    id && owner === grantId && (await chrome.tabs.get(id).catch(() => null));
  const at = tab && (tab.pendingUrl || tab.url);
  if (at && (await hash(at)) === page) return id;
  if (!landed || !agentTab) return;
  if (isCubbyOrigin(landed, state.connection)) return;
  const left = agentTab;
  await chrome.storage.session.set({
    [key]: [left, await hash(landed), grantId],
  });
  agentTab = undefined;
  await writeRunnerSession(null);
  return left;
}

/** A site whose sign-in page waits in a tab the member is not looking at. */
export async function waitingSite(except: string | null) {
  const state = await readState();
  for (const key of Object.keys(await chrome.storage.session.get(null))) {
    if (!key.startsWith(SIGN_IN_TAB)) continue;
    if (except && key === signInKey(except)) continue;
    const site = `https://${key.slice(SIGN_IN_TAB.length)}`;
    const id = !isDenied(site, state) && (await signInTab(site));
    const tab = id && (await chrome.tabs.get(id).catch(() => null));
    if (tab && !tab.active) return site;
  }
  return null;
}

/** Shows the member the tab waiting at this site, or opens the page. */
export async function openForMember(url: string) {
  const id = (await waitingTab(url)) ?? (await signInTab(url));
  const tab =
    id && (await chrome.tabs.update(id, { active: true }).catch(() => null));
  if (!tab) {
    const opened = await chrome.tabs.create({ url, active: true });
    return moveWaits(url, opened.id!);
  }
  const focused = { focused: true } as const;
  await chrome.windows?.update(tab.windowId!, focused).catch(() => null);
}

async function finishAgentTab(tabId?: number) {
  if (tabId !== undefined && runPage?.tabId === tabId) return;
  await closeUnvisited(tabId, () => agentTab === tabId);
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
    const navigation = new AbortController();
    const loaded = waitForLoad(
      tabId,
      url,
      LOAD_TIMEOUT,
      probe,
      previous,
      navigation.signal,
    );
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
    if (!sent?.result) {
      navigation.abort();
      return null;
    }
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
  const navigation = new AbortController();
  const loaded = waitForLoad(
    tabId,
    url,
    LOAD_TIMEOUT,
    probe,
    undefined,
    navigation.signal,
  );
  try {
    await chrome.tabs.update(tabId, { url });
  } catch {
    navigation.abort();
    return null;
  }
  return { tabId, loaded };
}

async function closeTab(tabId: number) {
  await chrome.tabs.remove(tabId).catch(() => {});
}

/** Closes a tab Cubby opened, unless the member has it or is looking at it. */
async function closeUnvisited(tabId: number | undefined, ours: () => boolean) {
  if (tabId === undefined) return;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (tab?.active === false && ours()) await closeTab(tabId);
}

const pageChallenge: (expectedUrl?: string) => PageProbe = compactPageBundle;

async function restoreIdleObservation(runner: RunnerTab) {
  const { tabId, observation, grantId, startedAt } = runner;
  if (!observation || !grantId) return;
  const state = await readState();
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (
    !state.connection ||
    activeGrantId(state.connection, state) !== grantId ||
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
      await reportAgentFailure(
        connection,
        { id: commandId, claimToken: runner.claimToken },
        runner.grantId ?? options.currentGrantId ?? undefined,
        "tab_closed",
        `${BROWSER_NAME} extension restarted during observation.`,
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
      await closeUnvisited(tabId, () => !activatedDuringRecovery?.has(tabId));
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
export async function recoverInterruptedWork(): Promise<void> {
  const results = await Promise.allSettled([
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
  ]);
  for (const result of results)
    if (result.status === "rejected") throw result.reason;
  activatedDuringRecovery = undefined;
}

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

type DirectCaptureResult =
  | {
      ok: true;
      opened?: true;
      shortcode?: string | null;
      runShortcode?: string;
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
  return pagePath(parsed) === "/" && meaningfulQueryKey(parsed) === "[]";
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

type TabRefusal<Kind> = {
  ok: false;
  tabId?: number;
  kind: Kind;
  url?: string;
  reason?: "captcha" | "login_required";
};
type GuardedTabOutcome =
  | {
      ok: true;
      tabId: number;
      expectedHost: string;
      loadMs: number;
      settleMs: number;
      settledTab: chrome.tabs.Tab;
      observed: Awaited<ReturnType<typeof currentDocument>>;
      documentId?: string;
      settledParsed: URL;
    }
  | TabRefusal<
      | "open_failed"
      | "timeout"
      | "unreadable"
      | "tab_closed"
      | "denied"
      | "host_mismatch"
      | "root_redirect"
      | "human"
    >;

export async function waitForTabDom(
  tabId: number,
  options: Parameters<typeof waitForStableDom>[0],
  documentId?: string,
  hidden = false,
) {
  const target = { tabId, ...(documentId && { documentIds: [documentId] }) };
  const tick = () => (globalThis as { cubbyTick?: () => void }).cubbyTick?.();
  const clock = hidden
    ? setInterval(() => {
        void chrome.scripting
          .executeScript({ target, func: tick })
          .catch(() => {});
      }, 75)
    : undefined;
  try {
    const [wait] = await chrome.scripting
      .executeScript({ target, func: waitForStableDom, args: [options] })
      .catch(() => []);
    return wait?.result;
  } finally {
    clearInterval(clock);
  }
}

/** How long a store's own check of the browser may take to clear. */
const STORE_CHECK_MS = 10_000;

/**
 * Shared guarded background-tab loader for `captureUrlInBackground` and Pi
 * `executeClaimedAgentCommand`.
 * Caller MUST end `read`, close its tab and clear the `"runner"` session in
 * `finally`, also when this throws.
 */
async function openGuardedBackgroundTab(options: {
  url: string;
  read: PageRead;
  taskId: string;
  claimToken?: string;
  grantId?: string | null;
  requireSamePath?: boolean;
  allowRootRedirect?: boolean;
  homepageDiscovery?: boolean;
  maxWaitMs?: number;
  exactUrl?: (url: string) => boolean;
  allowLoadingParcel?: boolean;
  beforeNavigate?: () => Promise<boolean>;
  command?: ClaimedAgentCommand;
  work?: TabWork;
  evidenceTab?: {
    register: (id: number) => Promise<void>;
    owns: (id: number) => boolean;
  };
}): Promise<GuardedTabOutcome> {
  let requestedUrl: URL;
  try {
    requestedUrl = new URL(options.url);
  } catch {
    return { ok: false, kind: "open_failed" };
  }
  const expectedHost = hostOf(requestedUrl);
  if (!expectedHost) return { ok: false, kind: "open_failed" };
  const requestedIsRoot = isPlainHomepageUrl(requestedUrl);
  const storeDomain = options.command?.storeDomain;

  const checkUrl = async (
    candidateUrl: string,
    tabId: number,
  ): Promise<
    { ok: true; parsed: URL } | Extract<GuardedTabOutcome, { ok: false }>
  > => {
    const no = (
      kind: Extract<GuardedTabOutcome, { ok: false }>["kind"],
      reason?: "captcha" | "login_required",
    ) =>
      ({
        ok: false,
        tabId,
        kind,
        ...(reason && { reason }),
        url: candidateUrl,
      }) as const;
    const human = humanUrl(candidateUrl);
    if (
      human &&
      (!options.command?.productResearch || isHttpsUrl(candidateUrl))
    )
      return no("human", human);
    if (isDenied(candidateUrl, await readState())) return no("denied");
    const parsed = URL.canParse(candidateUrl) ? new URL(candidateUrl) : null;
    if (
      parsed?.protocol !== "https:" ||
      (bareHost(parsed.hostname) !== bareHost(expectedHost) &&
        !(
          storeDomain && browserHostMatchesDomain(parsed.hostname, storeDomain)
        ))
    )
      return no("host_mismatch");
    if (human) return no("human", human);
    if (
      !options.allowRootRedirect &&
      !requestedIsRoot &&
      isPlainHomepageUrl(parsed)
    )
      return no("root_redirect");
    if (
      (options.requireSamePath &&
        pagePath(parsed) !== pagePath(requestedUrl)) ||
      (options.exactUrl && !options.exactUrl(candidateUrl))
    )
      return no("host_mismatch");
    return { ok: true, parsed };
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
      options.read.show(id);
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

  let documentId =
    previous && options.command?.kind === "reread"
      ? previous.documentId
      : undefined;
  const settleStart = performance.now();
  const probeCheck = (id: number, expectedUrl?: string) =>
    chrome.scripting
      .executeScript({
        target: { tabId: id },
        func: pageChallenge,
        ...(expectedUrl !== undefined && { args: [expectedUrl] }),
      })
      .catch(() => []);
  const settle = async (
    id: number,
    at: string,
    again = true,
  ): Promise<GuardedTabOutcome> => {
    const arrived = await checkUrl(at, id);
    if (!arrived.ok) return arrived;
    if (options.work && (options.evidenceTab?.owns(id) ?? agentTab === id)) {
      // Diagnostics are independent of execution and never confer ownership.
      await identifyTabWork(id, at, options.work).catch(() => {});
    }
    if (!options.exactUrl)
      await waitForTabDom(
        id,
        {
          quietMs: 350,
          maxWaitMs: options.maxWaitMs ?? 8_500,
          ...(options.command && { stillMs: 3_000 }),
          navigationOnly:
            options.homepageDiscovery === true &&
            requestedIsRoot &&
            !requestedUrl.hash &&
            isPlainHomepageUrl(arrived.parsed) &&
            !arrived.parsed.hash,
        },
        documentId,
        true,
      );

    const settleMs = Math.round(performance.now() - settleStart);
    const settled = await chrome.tabs.get(id).catch(() => null);
    if (!settled?.url) return { ok: false, tabId: id, kind: "tab_closed" };
    let settledCheck = await checkUrl(settled.url, id);
    if (!settledCheck.ok) return settledCheck;

    // Pin the document that passed the challenge check, even on same-URL reloads.
    const research = options.command?.productResearch;
    const [probe] =
      options.exactUrl && !research
        ? []
        : await probeCheck(id, research ? settled.url : undefined);
    if (research && !probe?.result) {
      const now = await chrome.tabs.get(id).catch(() => null);
      if (again && now?.url && now.url !== settled.url)
        return settle(id, now.url, false);
      return { ok: false, tabId: id, kind: "unreadable" };
    }
    // It went on to another page after its address was read.
    const here = probe?.result?.url ?? settled.url;
    if (here !== settled.url) {
      if (again) return settle(id, here, false);
      settledCheck = await checkUrl(here, id);
      if (!settledCheck.ok) return settledCheck;
    }
    const domHuman = probe?.result?.reason;
    if (domHuman) {
      return {
        ok: false,
        tabId: id,
        kind: "human",
        reason: domHuman,
        url: here,
      };
    }
    return {
      ok: true,
      tabId: id,
      expectedHost: settledCheck.parsed.hostname,
      loadMs,
      settleMs,
      settledTab: { ...settled, url: here },
      observed:
        probe?.documentId && probe.result
          ? { documentId: probe.documentId, url: probe.result.url }
          : null,
      ...(documentId && { documentId }),
      settledParsed: settledCheck.parsed,
    };
  };
  let outcome = await settle(tabId, loaded.url);
  // Until the member takes the tab over or presses Stop.
  const ours = () => agentTab === tabId && !options.read.stopped;
  // A store can check the browser by itself and then let it through. Wait for
  // that before asking the member. Cubby never answers a check.
  while (
    !outcome.ok &&
    outcome.reason === "captcha" &&
    options.command &&
    !options.command.productResearch &&
    !options.read.stopped &&
    performance.now() - settleStart < STORE_CHECK_MS
  ) {
    await new Promise((resolve) => setTimeout(resolve, 300));
    const now = await chrome.tabs.get(tabId).catch(() => null);
    if (!now?.url) return { ok: false, tabId, kind: "tab_closed" };
    let there = await checkUrl(now.url, tabId);
    const [probe] = there.ok && ours() ? await probeCheck(tabId) : [];
    const { url, reason } = probe?.result ?? {};
    // It may have gone on to another address in between.
    if (url && url !== now.url) there = await checkUrl(url, tabId);
    if (!ours()) return { ok: false, tabId, kind: "tab_closed" };
    if (!there.ok && there.reason !== "captcha") return there;
    if (!there.ok || !url || reason === "captcha") continue;
    if (reason) return { ok: false, tabId, kind: "human", reason, url };
    // What a reread was to look at again is gone. This page took its place.
    documentId = undefined;
    outcome = await settle(tabId, url);
  }
  return outcome;
}

// A thin page can still hydrate after the initial settle window.
async function readReadyBundle(
  tabId: number,
  remainingMs: number,
  documentId: string | undefined,
  requestedPage?: string,
  listingDomain?: string,
  researchUrl?: string,
): Promise<PageBundle | null> {
  const read = async () =>
    (
      await readBundleDocument(tabId, {
        mode: "investigation",
        documentId,
        requestedPage,
        listingDomain,
        bindAddress: researchUrl,
        stopOnChallenge: researchUrl !== undefined,
      }).catch(() => null)
    )?.bundle ?? null;
  const deadline = performance.now() + remainingMs;
  let bundle = await read();
  for (let attempt = 0; attempt < 2; attempt++) {
    const maxWaitMs = Math.floor(deadline - performance.now());
    // A heading alone, with nothing to follow, can still wait for its items.
    const bare =
      attempt === 0 &&
      bundle !== null &&
      bundle.kind !== "pdf" &&
      bundle.compactText.length < 200 &&
      !bundle.positions?.length &&
      !bundle.tables.length;
    if (
      !bundle?.readiness ||
      (bundle.readiness.ready && !bare) ||
      bundle.challenge ||
      maxWaitMs < 500
    )
      break;
    const wait = await waitForTabDom(
      tabId,
      {
        quietMs: 350,
        maxWaitMs,
        stillMs: bare ? 2_500 : 1_500,
        waitForMutation: true,
        previousSignature: bundle.domSignature,
      },
      documentId,
      true,
    );
    if (!wait) break;
    const next = await read();
    if (!next) break;
    bundle = next;
    if (wait.ready || !wait.mutated) break;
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
  approvedResearchUrl?: ((url: string) => boolean) | undefined;
}): Promise<{ ok: true } | TabRefusal<"denied" | "navigated" | "human">> {
  const after = await chrome.tabs.get(options.tabId).catch(() => null);
  const postUrls = [after?.url, after?.pendingUrl, options.snapshotUrl].filter(
    (candidate): candidate is string => Boolean(candidate),
  );
  for (const candidate of postUrls) {
    const postHuman = humanUrl(candidate);
    if (postHuman && (!options.approvedResearchUrl || isHttpsUrl(candidate)))
      return { ok: false, kind: "human", reason: postHuman, url: candidate };
  }
  const postState = await readState();
  if (postUrls.some((candidate) => isDenied(candidate, postState)))
    return { ok: false, kind: "denied" };
  if (options.approvedResearchUrl) {
    const leftStore = postUrls.find(
      (candidate) =>
        URL.parse(candidate)?.origin !== options.settledParsed.origin,
    );
    if (leftStore && !options.approvedResearchUrl(leftStore))
      return { ok: false, kind: "navigated", url: leftStore };
  }
  const settledQuery = meaningfulQueryKey(options.settledParsed);
  const sameDocument = (
    candidate: string | undefined,
    sameQuery: (url: URL) => boolean,
  ) => {
    const parsed = candidate ? URL.parse(candidate) : null;
    return (
      parsed?.protocol === "https:" &&
      bareHost(parsed.hostname) === bareHost(options.expectedHost) &&
      samePage(parsed.href, options.settledParsed) &&
      sameQuery(parsed)
    );
  };
  const live = (url: string | undefined) =>
    sameDocument(url, (parsed) => meaningfulQueryKey(parsed) === settledQuery);
  return live(after?.url) &&
    (!after?.pendingUrl || live(after.pendingUrl)) &&
    (!options.snapshotUrl ||
      sameDocument(options.snapshotUrl, (parsed) =>
        snapshotQueryMatches(parsed, options.settledParsed),
      ))
    ? { ok: true }
    : { ok: false, kind: "navigated" };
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
    await openForMember(options.url);
    return { ok: true, opened: true };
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
      if (isUpdateActivating())
        return {
          ok: false,
          message: "Cubby Capture is reloading an update.",
        };
      const preState = await readState();
      const initiatingGrantId = activeGrantId(connection, preState);
      if (!initiatingGrantId)
        return { ok: false, message: "Connect Cubby first." };
      const read = new PageRead({
        why: "Saving the page you requested",
        storeName: displayDomain(options.url),
      });
      const expectedOrderId = options.expectedOrderId?.trim() || null;
      const requireSamePath = Boolean(
        options.targets?.targetProductId || expectedOrderId,
      );
      const requestedUrl = new URL(options.url);
      try {
        const guarded = await openGuardedBackgroundTab({
          url: options.url,
          read,
          taskId: "direct-capture",
          grantId: initiatingGrantId,
          requireSamePath,
        });
        if (read.stopped) return { ok: false, message: READ_STOPPED };
        if (!guarded.ok) {
          const { kind, reason } = guarded;
          const needsHuman = kind === "human" || kind === "root_redirect";
          return {
            ok: false,
            ...(needsHuman && { needsHuman }),
            message:
              kind === "human"
                ? reason === "captcha"
                  ? `The site showed a challenge. Open the page in ${BROWSER_NAME} first.`
                  : `Sign in to the site in ${BROWSER_NAME} first.`
                : kind === "root_redirect"
                  ? `The site redirected to its homepage. Open it in ${BROWSER_NAME} to sign in first.`
                  : kind === "timeout"
                    ? "The page took too long to load."
                    : kind === "denied"
                      ? "Redirected to a denied domain."
                      : kind === "host_mismatch"
                        ? "Redirected away from the expected page; capture aborted."
                        : kind === "tab_closed"
                          ? "The page navigated away before capture."
                          : "Couldn’t open background tab.",
          };
        }
        const targetTabId = guarded.tabId;
        const clip = await clipTab({
          tabId: targetTabId,
          read,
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
            if (activeGrantId(connection, liveState) !== initiatingGrantId)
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
          ...(clip.response.runShortcode && {
            runShortcode: clip.response.runShortcode,
          }),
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
        void read.end();
        await closeUnvisited(read.tabId, () => !read.stopped);
        await writeRunnerSession(null);
      }
    },
  );
}

// ---- Pi durable agent browser command loop -------------------------------

type ClaimedAgentCommand = NonNullable<BrowserAgentCommandClaimOut["command"]>;

async function reportAgentCommandResult(
  connection: Connection,
  commandId: string,
  payload: BrowserAgentCommandReport,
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

/** The isolated reader drops tracking parameters and rejects lossy links.
 * Apply both the local grant boundary and the server's exact URL policy. */
function canonicalAgentHref(
  rawHref: string,
  pageUrl: string,
  orderId?: string,
  listingDomain?: string,
) {
  if (!safeOrderDetailUrl(rawHref, pageUrl, orderId, listingDomain))
    return null;
  return verifiedPageUrl(rawHref);
}

function agentLinksFromBundle(bundle: PageBundle, listingDomain?: string) {
  const seen = new Set<string>();
  // Document citations may include collapsed content. Only the visible
  // navigation reader checks interactivity and can grant a follow reference.
  const links: BrowserCommandLink[] = [];
  const linkRefs = new Map<number, string>();
  for (const [index, link] of (bundle.links ?? []).entries()) {
    const cleanHref = canonicalAgentHref(
      link.href,
      bundle.pageUrl,
      bundle.orderRows.find(
        (row) => !row.conflictingDetail && row.detailUrl === link.href,
      )?.orderId,
      listingDomain,
    );
    if (!cleanHref || seen.has(cleanHref)) continue;
    seen.add(cleanHref);
    const parsed = new URL(cleanHref);
    const label = (link.text || parsed.pathname).slice(0, 240);
    if (AGENT_UNSAFE_LINK_LABEL.test(label)) continue;
    const ref = `l${links.length + 1}`;
    // Keep the page's own order. Pi interprets the label. The
    // repair writer still distinguishes product links for URL evidence.
    links.push({
      ref,
      label,
      href: cleanHref,
      kind: link.product ? "product" : "other",
    });
    linkRefs.set(index, ref);
    if (links.length === BROWSER_COMMAND_MAX_LINKS) break;
  }
  return { links, linkRefs };
}

async function agentBindingStillValid(
  connection: Connection,
  targetUrl: string,
  expectedGrantId: string,
): Promise<boolean> {
  const liveState = await readState();
  return (
    activeGrantId(connection, liveState) === expectedGrantId &&
    !isCubbyOrigin(targetUrl, connection) &&
    !isDenied(targetUrl, liveState)
  );
}

const pageFailures = {
  captcha: ["captcha", "Store displayed a CAPTCHA or bot check."],
  login_required: ["login_required", "Store requires sign-in."],
  root_redirect: [
    "login_required",
    "Store redirected to its homepage (sign-in likely required).",
  ],
  timeout: ["timeout", "Page timed out before becoming readable."],
  tab_closed: [
    "tab_closed",
    "Background tab closed before observation finished.",
  ],
  // Pi reads these words, and may otherwise ask for the same page again.
  stopped: [
    "tab_closed",
    "The member stopped this read. Do not open this page again in this Run.",
  ],
  denied: ["denied_domain", "Page redirected to a denied or forbidden host."],
  host_mismatch: ["host_changed", "Page redirected to a different host."],
  navigated: ["host_changed", "Page navigated away during observation."],
  human: ["host_changed", "Page asked for a person while staging media."],
  open_failed: ["other", "Could not open background tab."],
  unreadable: ["other", "Could not read DOM bundle from page."],
} as const;

/** A seeded tab and a subsequent Chrome read must agree about which
 * order the page can prove, including when no detail links are usable. */
function observationContent(
  inspection: PageInspection,
  bundle: PageBundle,
  postState: Awaited<ReturnType<typeof readState>>,
  safeUrl: string,
  rawImages: readonly string[],
  listingDomain?: string,
) {
  const kind = reviewKind(inspection);
  const text = bundle.compactText.slice(0, BROWSER_COMMAND_MAX_TEXT_CHARS);
  const jsonLdSummary = browserJsonLdSummary(bundle.jsonLd, kind === "order");
  const { links, linkRefs } = agentLinksFromBundle(
    bundle,
    kind === "order" ? listingDomain : undefined,
  );
  const visibleOrders = pairVisibleOrderLinks(
    inspection,
    links,
    postState,
    safeUrl,
  );
  // Resolve by the exact selected URL, before stripping image variant queries.
  const imageRefs = new Map(rawImages.map((url, i) => [url, "i" + (i + 1)]));
  const hasEnds =
    kind === "order" &&
    bundle.readiness?.ready === true &&
    !bundle.textCut &&
    text.length === bundle.compactText.length;
  const positions = bundle.positions?.flatMap((point) => {
    const { offset } = point;
    if (offset > text.length || /[\uDC00-\uDFFF]/u.test(text.charAt(offset)))
      return [];
    const ref =
      "link" in point
        ? linkRefs.get(point.link)
        : imageRefs.get(bundle.candidateImageUrls[point.image] ?? "");
    const end = hasEnds ? point.end : undefined;
    return ref ? [{ offset, end, ref }] : [];
  });
  return {
    kind,
    ...(positions?.length ? { positions } : {}),
    headings: (bundle.headings ?? []).slice(0, 30),
    text,
    tables: (bundle.tables ?? []).slice(0, 12).map((table, index) => {
      const rowAssets = (bundle.tableAssets ?? []).flatMap((asset) => {
        if (asset.table !== index) return [];
        const assetLinkRefs = links
          .filter((link) => asset.hrefs.includes(link.href))
          .map((link) => link.ref);
        const i = asset.imageSrc ? rawImages.indexOf(asset.imageSrc) : -1;
        if (!assetLinkRefs.length && i < 0) return [];
        return [
          {
            row: asset.row,
            linkRefs: assetLinkRefs,
            ...(i >= 0 ? { imageRef: "i" + (i + 1) } : {}),
          },
        ];
      });
      return rowAssets.length ? { ...table, rowAssets } : table;
    }),
    identifiers: bundle.identifiers,
    ...(jsonLdSummary ? { jsonLdSummary } : {}),
    ...(kind === "order" && bundle.collapsedItems?.length
      ? { collapsedItems: bundle.collapsedItems }
      : {}),
    ...(bundle.labelEvidenceComplete
      ? { labelEvidenceComplete: true as const }
      : {}),
    links,
    ...(visibleOrders.length ? { visibleOrders } : {}),
    truncated: bundle.textCut ?? false,
  };
}

function pairVisibleOrderLinks(
  inspection: Awaited<ReturnType<typeof inspectBundle>>,
  links: BrowserCommandLink[],
  postState: Awaited<ReturnType<typeof readState>>,
  pageUrl: string,
): { orderId: string; linkRef: string }[] {
  if (inspection.kind !== "order_list" || !inspection.visibleOrders.length)
    return [];
  // WASM's navigable_orders already rejects conflicting IDs and raw URLs.
  // Distinct URLs can still collapse to one visible ref after normalization.
  // Resolve every collision before limiting the result.
  const refs = new Map(links.map(({ href, ref }) => [href, ref]));
  const owners = new Map<string, string | null>();
  for (const { orderId, detailUrl } of inspection.visibleOrders) {
    const href = canonicalAgentHref(detailUrl, pageUrl, orderId);
    if (!href || isDenied(href, postState) || !orderKey(orderId)) continue;
    const ref = refs.get(href);
    if (ref) owners.set(ref, owners.has(ref) ? null : orderId);
  }
  return [...owners]
    .flatMap(([linkRef, orderId]) =>
      orderId && orderId.length <= 64 ? [{ orderId, linkRef }] : [],
    )
    .slice(0, 60);
}

function observationImages(bundle: PageBundle, inspection: PageInspection) {
  // Keep the existing staging order and reserve space for row references.
  const ranked = bundle.candidateImageUrls;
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
  if (reviewKind(inspection) === "order")
    for (const { imageSrc } of bundle.collapsedPhotos ?? [])
      if (imageSrc.length <= 2048 && bareUrl(imageSrc)) urls.add(imageSrc);
  return [...urls].slice(0, BROWSER_COMMAND_MAX_IMAGES);
}

// A single receipt can supply a cover per item. Keep other previews small.
async function stageObservedImages(
  inspection: PageInspection,
  connection: Connection,
  rawImages: readonly string[],
  pageUrl: string,
  grantId: string,
  read: PageRead,
  phases?: BrowserCaptureMs["imagePhases"],
) {
  if (!rawImages.length) return [];
  read.setPhase("Saving photos…");
  return stageEachImage(
    connection,
    rawImages,
    pageUrl,
    reviewKind(inspection) === "order" ? undefined : 4,
    async () =>
      (await agentBindingStillValid(connection, pageUrl, grantId)) &&
      !read.stopped,
    grantId,
    phases,
  ).catch(() => []);
}

function buildObservedImages(
  bundle: PageBundle,
  rawImages: readonly string[],
  stagedKeys: readonly (string | null | undefined)[],
) {
  return rawImages.flatMap((rawSrc, idx) => {
    const src = bareUrl(rawSrc);
    if (!src) return [];
    const index = bundle.candidateImageUrls.indexOf(rawSrc);
    const dims = bundle.candidateImageMetadata?.[index];
    const asset = bundle.tableAssets?.find((item) => item.imageSrc === rawSrc);
    const alt =
      asset?.alt ||
      dims?.alt ||
      (!asset &&
        index < 0 &&
        bundle.collapsedPhotos?.find((photo) => photo.imageSrc === rawSrc)
          ?.alt) ||
      "";
    return [
      {
        ref: `i${idx + 1}`,
        src,
        alt,
        width: dims?.width ?? 0,
        height: dims?.height ?? 0,
        ...(stagedKeys[idx] ? { stagedMediaKey: stagedKeys[idx] } : {}),
      },
    ];
  });
}

type AgentErrorCode = Extract<
  BrowserAgentCommandReport,
  { outcome: "failed" }
>["errorCode"];

function reportAgentFailure(
  connection: Connection,
  { id, claimToken }: Pick<ClaimedAgentCommand, "id" | "claimToken">,
  grantId: string | undefined,
  errorCode: AgentErrorCode,
  errorMessage: string,
  url?: string,
  redirectOrigin?: string,
) {
  const observedUrl = url ? (bareUrl(url) ?? undefined) : undefined;
  return reportAgentCommandResult(
    connection,
    id,
    {
      outcome: "failed",
      claimToken,
      errorCode,
      errorMessage,
      ...(observedUrl && { observedUrl }),
      ...(redirectOrigin && { redirectOrigin }),
    },
    grantId,
  );
}

type BackgroundFailureKind =
  | keyof typeof pageFailures
  | "denied_domain"
  | "origin_not_approved"
  | ["other", string];

function commandStoreLabel(command: ClaimedAgentCommand): string {
  return command.storeName?.trim() || displayDomain(command.url);
}

/** Formats store + subject for extension activity, staying readable on older servers too. */
function commandActivityTitle(command: ClaimedAgentCommand): string {
  const store = commandStoreLabel(command);
  const label = command.target?.label?.trim();
  if (!label) return `${store} · ${command.runShortcode}`;
  const storeLower = store.toLowerCase();
  const labelLower = label.toLowerCase();
  if (
    labelLower === storeLower ||
    (labelLower.startsWith(storeLower) &&
      /^[\s·\-—:,(]/u.test(label.slice(store.length)))
  ) {
    return label;
  }
  return `${store} · ${label}`;
}

/** Plain, token-free reason shown in extension activity when a background read fails. */
function plainBackgroundFailureReason(
  why: BackgroundFailureKind,
  command: ClaimedAgentCommand,
  url?: string,
): string {
  if (Array.isArray(why)) return "Couldn’t read page";
  switch (why) {
    case "host_mismatch": {
      if (
        isHttpsUrl(url) &&
        new URL(url).origin !== new URL(command.url).origin
      ) {
        const host = displayDomain(url);
        return host ? `Redirected to ${host}` : "Redirected to another site";
      }
      return "Redirected to an unexpected page";
    }
    case "navigated":
      return "Page navigated away while reading";
    case "human":
      return "Store asked for verification while reading";
    case "login_required":
      return "Store requires sign-in";
    case "root_redirect":
      return "Store redirected to homepage (sign-in needed)";
    case "captcha":
      return "Store showed a verification check";
    case "denied":
    case "denied_domain":
      return "Blocked address";
    case "origin_not_approved":
      return `No site permission for ${displayDomain(command.url)}`;
    case "timeout":
      return "Page timed out";
    case "tab_closed":
      return "Tab closed before reading finished";
    case "stopped":
      return "Stopped by you";
    case "open_failed":
      return "Couldn’t open background tab";
    case "unreadable":
      return "Couldn’t read page";
  }
}

function recordCommandFailureActivity(
  connection: Connection,
  command: ClaimedAgentCommand,
  grantId: string,
  why: BackgroundFailureKind,
  url?: string,
) {
  // Sign-in and verification checks are surfaced by the dedicated wait/question UI.
  if (why === "login_required" || why === "root_redirect" || why === "captcha")
    return Promise.resolve(false);
  return appendActivity(
    connection,
    {
      key: `agent-cmd:${command.id}`,
      kind: "background",
      at: new Date().toISOString(),
      title: commandActivityTitle(command),
      outcome: "failed",
      detail: plainBackgroundFailureReason(why, command, url),
      entityShortcode: command.runShortcode,
    },
    grantId,
  );
}

async function executeClaimedAgentCommand(
  connection: Connection,
  command: ClaimedAgentCommand,
  initiatingGrantId: string,
): Promise<boolean> {
  const initialState = await readState();
  if (activeGrantId(connection, initialState) !== initiatingGrantId) {
    return false;
  }
  const fail = async (
    code: Extract<AgentErrorCode, "denied_domain" | "origin_not_approved">,
    message: string,
  ) => {
    const reported = await reportAgentFailure(
      connection,
      command,
      initiatingGrantId,
      code,
      message,
    );
    await recordCommandFailureActivity(
      connection,
      command,
      initiatingGrantId,
      code,
    );
    return reported;
  };
  const verifiedUrl = verifiedPageUrl(command.url);
  if (
    !verifiedUrl ||
    hostOf(command.url) !== command.expectedHost ||
    isCubbyOrigin(command.url, connection) ||
    isDenied(command.url, initialState)
  )
    return fail(
      "denied_domain",
      "Page is outside the approved read-only scope.",
    );
  if (!(await hasHostPermission(command.url)))
    return fail(
      "origin_not_approved",
      `${BROWSER_NAME} does not have host permission for ${displayDomain(command.url)}.`,
    );

  const observe = (pressed?: string[]) =>
    observeAgentPage(
      connection,
      command,
      verifiedUrl,
      initiatingGrantId,
      pressed,
    );
  const outcome = await observe();
  // A button led to another page. Load this one again and press nothing.
  return typeof outcome === "boolean"
    ? outcome
    : (await observe(outcome.pressed)) === true;
}

/** The most panels one read opens, and names in its record. */
const MAX_OPENED = 40;

/**
 * Opens the page's closed item panels, waits for what they show and names
 * them. `left` says that a button led to another page. Ends once the member
 * has the tab or presses Stop.
 */
async function showPanels(
  tabId: number,
  documentId: string,
  url: string,
  stillOurs: () => Promise<boolean>,
  read?: PageRead,
) {
  const opened: string[] = [];
  // A panel can hold another, and a long list can load in parts.
  for (let round = 0; round < 4 && (await stillOurs()); round++) {
    const left = MAX_OPENED - opened.length;
    const [panels] = await chrome.scripting
      .executeScript({
        target: { tabId, documentIds: [documentId] },
        func: openPanels,
        args: [url, left],
      })
      .catch(() => []);
    if (!panels?.result?.opened.length) break;
    read?.setPhase("Opening page details…");
    opened.push(...panels.result.opened);
    await waitForTabDom(
      tabId,
      {
        quietMs: 350,
        maxWaitMs: 2_500,
        waitForMutation: panels.result.waiting,
      },
      documentId,
      true,
    );
  }
  if (!opened.length) return { opened, left: false };
  read?.setPhase("Cubby is reading this page");
  const [now] = await chrome.scripting
    .executeScript({
      target: { tabId, documentIds: [documentId] },
      func: () => location.href,
    })
    .catch(() => []);
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  return { opened, left: now?.result !== url || !!tab?.pendingUrl };
}

// Resolve only declared image candidates in the worker under the same
// address checks as media staging. The injected reader rechecks the live slot.
async function permittedGallery(
  tabId: number,
  documentId: string,
  href: string,
  skipImages = false,
) {
  if (skipImages) return [];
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

/**
 * Opens the panels and linked gallery photos of an inactive, leased document.
 * Never scrolls the member's page or broadens the budget. Names the panels it
 * opened, or takes those that an earlier try already `pressed`.
 */
async function prepareHiddenPage(
  {
    tabId,
    settledTab,
    documentId: grantedDocumentId,
  }: Extract<GuardedTabOutcome, { ok: true }>,
  documentId: string | undefined,
  command: ClaimedAgentCommand,
  pressed: string[] | undefined,
  stillOurs: () => Promise<boolean>,
  read?: PageRead,
) {
  const { url } = settledTab;
  if (
    !documentId ||
    grantedDocumentId ||
    command.productResearch ||
    !url ||
    settledTab.active
  )
    return undefined;
  const panels = pressed
    ? { opened: pressed, left: false }
    : await showPanels(tabId, documentId, url, stillOurs, read);
  if (panels.left) return panels;
  const permitted = await permittedGallery(
    tabId,
    documentId,
    url,
    command.skipImages,
  ).catch(() => []);
  if (permitted.length && (await stillOurs()))
    await chrome.scripting
      .executeScript({
        target: { tabId, documentIds: [documentId] },
        func: loadLinkedPhotos,
        args: [url, permitted],
      })
      .catch(() => undefined);
  return panels;
}

function observationReadiness(bundle: PageBundle) {
  const { readiness } = bundle;
  if (!readiness || readiness.ready) return {};
  return {
    incomplete: {
      reason: readiness.reason,
      textChars: readiness.primaryChars,
      linkCount: readiness.linkCount,
      retryable: true,
    },
  };
}

async function researchReadFailure(
  tabId: number,
  url: string,
  documentId?: string,
) {
  const [probe] = await chrome.scripting
    .executeScript({
      target: { tabId, ...(documentId && { documentIds: [documentId] }) },
      func: pageChallenge,
      args: [url],
    })
    .catch(() => []);
  if (probe?.result?.url !== url) return "unreadable";
  return probe.result.reason ?? "unreadable";
}

function observationFailure(
  refusal: TabRefusal<"denied" | "navigated" | "human">,
  identifyHuman = true,
) {
  return refusal.kind === "human" && identifyHuman
    ? (refusal.reason ?? "login_required")
    : refusal.kind;
}

async function observeAgentPage(
  connection: Connection,
  command: ClaimedAgentCommand,
  verifiedUrl: string,
  initiatingGrantId: string,
  pressed?: string[],
) {
  const { claimToken } = command;
  const fail = async (
    kind: keyof typeof pageFailures | ["other", string],
    url?: string,
  ) => {
    await read.end();
    const why = read.stopped ? "stopped" : kind;
    const [errorCode, errorMessage] =
      typeof why === "string" ? pageFailures[why] : why;
    if (errorCode === "captcha" || errorCode === "login_required") {
      const tabId = await signInTab(command.url, url, initiatingGrantId);
      const { runShortcode: run, url: page } = command;
      if (tabId)
        await mayWait({
          run,
          grantId: initiatingGrantId,
          url: page,
          tabId,
          why: read.context?.why,
          ...(command.productResearch && { productResearch: true as const }),
          ...(errorCode === "captcha" && { only: "tab" }),
          ...(kind === "root_redirect" && { only: "orders" }),
        });
    }
    // Only a real landing origin change (`host_mismatch`) carries `redirectOrigin`.
    // Mid-read navigation (`navigated`) and media-stage challenges (`human`) also
    // map to `host_changed` but must never trigger origin redirect back-off.
    const redirectOrigin =
      why === "host_mismatch" &&
      isHttpsUrl(url) &&
      new URL(url).origin !== new URL(command.url).origin
        ? productResearchRedirectOrigin.safeParse(new URL(url).origin).data
        : undefined;
    const reported = await reportAgentFailure(
      connection,
      command,
      initiatingGrantId,
      errorCode,
      errorMessage,
      command.productResearch ? undefined : url,
      redirectOrigin,
    );
    await recordCommandFailureActivity(
      connection,
      command,
      initiatingGrantId,
      why,
      url,
    );
    return reported;
  };
  const stillBound = (url: string) =>
    agentBindingStillValid(connection, url, initiatingGrantId);
  const read = new PageRead(
    runContext(
      connection.origin,
      command.runShortcode,
      command.productResearch
        ? "Checking product details against your order"
        : "Checking your store records",
      commandStoreLabel(command),
    ),
  );
  try {
    const guarded = await openGuardedBackgroundTab({
      url: command.url,
      read,
      command,
      taskId: `agent:${command.id}`,
      homepageDiscovery: command.kind === "read" && !command.productResearch,
      exactUrl: productResearchAddressCheck(command),
      claimToken,
      grantId: initiatingGrantId,
      work: {
        grantId: initiatingGrantId,
        run: command.runShortcode,
        commandId: command.id,
        step:
          command.kind === "reread"
            ? "Reread page"
            : command.kind === "follow"
              ? "Follow link"
              : "Read page",
        ...(command.target && { target: command.target }),
      },
      maxWaitMs: BROWSER_TARGET === "safari" ? 6_000 : 8_500,
    });
    if (!(await stillBound(command.url))) return false;
    if (!guarded.ok)
      return await fail(
        guarded.kind === "human"
          ? (guarded.reason ?? "login_required")
          : guarded.kind,
        guarded.url,
      );

    if (agentTab !== guarded.tabId) return await fail("tab_closed");
    const observed =
      BROWSER_TARGET === "safari"
        ? null
        : (guarded.observed ?? (await currentDocument(guarded.tabId)));
    const readStart = performance.now();
    const documentId = guarded.documentId ?? observed?.documentId;
    const panels = await prepareHiddenPage(
      guarded,
      documentId,
      command,
      pressed,
      async () =>
        (await stillBound(command.url)) &&
        !read.stopped &&
        agentTab === guarded.tabId,
      read,
    );
    if (panels?.left && agentTab === guarded.tabId) {
      await read.end();
      return read.stopped
        ? await fail("tab_closed")
        : { pressed: panels.opened };
    }
    const bundle = await readReadyBundle(
      guarded.tabId,
      BROWSER_TARGET === "safari" ? 3_500 : 5_000,
      documentId,
      command.url,
      command.listingDomain,
      command.productResearch ? guarded.settledParsed.href : undefined,
    );
    const readMs = Math.round(performance.now() - readStart);
    if (agentTab !== guarded.tabId) return await fail("tab_closed");
    const { tabId, expectedHost, settledParsed } = guarded;
    if (!bundle && !command.productResearch) return await fail("unreadable");
    const stillThere = () =>
      verifyPostReadDocument({
        tabId,
        expectedHost,
        settledParsed,
        ...(bundle && { snapshotUrl: bundle.pageUrl }),
        approvedResearchUrl: productResearchAddressCheck(command),
      });
    const post = await stillThere();
    if (!post.ok) return await fail(observationFailure(post), post.url);
    if (!bundle)
      return await fail(
        await researchReadFailure(tabId, settledParsed.href, documentId),
      );
    if (bundle.challenge)
      return await fail(
        bundle.challengeReason ?? "login_required",
        guarded.settledTab.url ?? bundle.pageUrl,
      );

    if (!(await stillBound(bundle.pageUrl))) return false;

    const imagePhases: NonNullable<BrowserCaptureMs["imagePhases"]> = {};
    const imageStart = performance.now();
    const inspection = await inspectBundle(bundle);
    const rawImages =
      command.skipImages || command.productResearch
        ? []
        : observationImages(bundle, inspection);
    const stagedKeys = await stageObservedImages(
      inspection,
      connection,
      rawImages,
      bundle.pageUrl,
      initiatingGrantId,
      read,
      imagePhases,
    );
    const captureMs = browserCaptureMs.safeParse({
      load: guarded.loadMs,
      settle: guarded.settleMs,
      read: readMs,
      ...(Object.keys(imagePhases).length && { imagePhases }),
      images: rawImages.length ? Math.round(performance.now() - imageStart) : 0,
    });

    if (!(await stillBound(bundle.pageUrl))) return false;
    const postStage = await stillThere();
    if (!postStage.ok)
      return await fail(
        observationFailure(postStage, Boolean(command.productResearch)),
        postStage.url,
      );

    const images = buildObservedImages(bundle, rawImages, stagedKeys);

    const postState = await readState();
    const page = observationContent(
      inspection,
      bundle,
      postState,
      bundle.pageUrl,
      rawImages,
      command.listingDomain,
    );
    await read.end();
    if (!(await stillOwnDocument(guarded.tabId, observed?.documentId)))
      return await fail("tab_closed");
    const ok = await reportAgentCommandResult(
      connection,
      command.id,
      {
        outcome: "completed",
        claimToken,
        // A suspended device can outlive the timing budget. Keep the observation.
        ...(captureMs.success && { captureMs: captureMs.data }),
        observation: {
          url: verifiedUrl,
          finalUrl: bundle.pageUrl,
          origin: new URL(bundle.pageUrl).origin,
          title: (bundle.title || guarded.settledTab.title || "").slice(0, 400),
          ...page,
          images,
          ...observationReadiness(bundle),
          ...(panels?.opened.length && { opened: panels.opened }),
          challenge: { detected: false },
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
          title: commandActivityTitle(command),
          outcome: "saved",
          detail: bundle.title || displayDomain(command.url),
          entityShortcode: command.runShortcode,
        },
        initiatingGrantId,
      );
      await keepAgentTab(
        guarded,
        observed,
        command,
        initiatingGrantId,
        bundle.pageUrl,
      );
    }
    return ok;
  } catch (error) {
    if (!(await stillBound(command.url))) return false;
    return await fail([
      "other",
      error instanceof Error
        ? error.message.slice(0, 500)
        : `Unexpected ${BROWSER_NAME} observation error.`,
    ]);
  } finally {
    void read.end();
    await finishAgentTab(read.tabId);
  }
}

function productResearchAddressCheck(command: ClaimedAgentCommand) {
  if (!command.productResearch) return undefined;
  const allowed = [command.url, command.productResearchHistory].flatMap((url) =>
    url ? [new URL(url)] : [],
  );
  return (candidate: string) => {
    const page = URL.parse(candidate);
    return (
      !!page &&
      allowed.some(
        (address) =>
          samePage(page.href, address) &&
          page.hash === address.hash &&
          meaningfulQueryKey(page) === meaningfulQueryKey(address),
      )
    );
  };
}

/**
 * Builds a sanitized, server-validatable `BrowserCommandObservation` directly
 * from the member's currently open tab so Pi investigations start instantly
 * without reopening the page in a background tab. Returns null whenever the
 * tab is denied, incomplete, challenged, or drifted away from `expectedUrl`.
 */
export async function buildSeedObservationForTab(
  connection: Connection,
  tabId: number,
  expectedUrl: string | null | undefined,
  expectedGrantId: string,
  read: PageRead,
) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab?.url || tab.pendingUrl) return null;
  const preState = await readState();
  const initiatingGrantId = activeGrantId(connection, preState);
  if (
    !initiatingGrantId ||
    initiatingGrantId !== expectedGrantId ||
    isDenied(tab.url, preState)
  ) {
    return null;
  }
  // Retain the storefront boundary even if the supplied URL has lost
  // a fragment or tracking parameter. Opaque links still require exact proof.
  const history = isSharedCommercePage(tab.url)
    ? expectedUrl || tab.url
    : undefined;
  // No Run has started, so Cubby has not named the store's site yet.
  const listingDomain = storeSite(hostOf(tab.url) ?? "") ?? undefined;
  const bundle = await readBundle(
    tabId,
    "investigation",
    undefined,
    history,
    listingDomain,
  ).catch(() => null);
  if (!bundle || bundle.challenge) return null;
  if (bundle.readiness && !bundle.readiness.ready) return null;
  const safeUrl = bareUrl(bundle.pageUrl) ?? undefined;
  if (!safeUrl) return null;
  if (expectedUrl) {
    const safeExpected = bareUrl(expectedUrl) ?? undefined;
    if (safeExpected && safeExpected !== safeUrl) return null;
  }
  const postTab = await chrome.tabs.get(tabId).catch(() => null);
  if (!postTab?.url || postTab.url !== tab.url || postTab.pendingUrl) {
    return null;
  }
  const inspection = await inspectBundle(bundle);
  const rawImages = observationImages(bundle, inspection);
  const stagedKeys = await stageObservedImages(
    inspection,
    connection,
    rawImages,
    safeUrl,
    initiatingGrantId,
    read,
  );
  const images = buildObservedImages(bundle, rawImages, stagedKeys);
  const postState = await readState();
  if (
    !isActiveGrant(postState, connection, initiatingGrantId) ||
    isDenied(safeUrl, postState)
  )
    return null;
  return {
    url: safeUrl,
    finalUrl: safeUrl,
    origin: new URL(safeUrl).origin,
    title: (bundle.title || tab.title || "").slice(0, 400),
    ...observationContent(
      inspection,
      bundle,
      postState,
      safeUrl,
      rawImages,
      listingDomain,
    ),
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

async function executeEvidenceClaim(
  connection: Connection,
  grantId: string,
  claim: BrowserEvidenceClaim,
  slot: EvidenceSlot,
  selectedEvidence: boolean,
) {
  const { target } = claim;
  const destination = browserEvidenceDestination(target);
  if (!destination) return;
  const { trackingNumber } = target;
  const { href: url, origin: scope } = destination;
  const initialAutomaticOrigins = (await readState()).config?.config
    .automaticSetup?.trackingOrigins;
  if (
    !(await effectiveTrackingOrigins(initialAutomaticOrigins)).includes(scope)
  )
    return;
  const exactUrl = (candidate: string) =>
    browserEvidenceUrlMatches(target, candidate);
  const lease = {
    version: BROWSER_EVIDENCE_VERSION,
    run: claim.run,
    lease: claim.lease,
  };
  const work: TabWork = {
    grantId,
    run: claim.run,
    step: "Check delivery progress",
    ...(claim.shipment && {
      target: { label: "Shipment", shortcode: claim.shipment.shortcode },
      lastCarrierEventDay: claim.shipment.lastEventDay,
    }),
  };
  const localGrant = async (pausedHere = false) => {
    const state = await readState();
    return (
      (pausedHere || !(await evidencePaused(grantId, scope))) &&
      (
        await effectiveTrackingOrigins(
          state.config?.config.automaticSetup?.trackingOrigins,
        )
      ).includes(scope) &&
      Date.parse(claim.expiresAt) > Date.now() &&
      (selectedEvidence || !isQuietHoursNow(state.config?.config.quietHours)) &&
      activeGrantId(connection, state) === grantId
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
  };
  let paused = false;
  const report = async (
    result: Extract<BrowserEvidenceResult, { kind: "parcel_page" | "refused" }>,
    explanation?: string,
  ) => {
    if (!(await localGrant(paused)) || (!handedOff && !stillOwnsTab())) return;
    const ack = await exchangeEvidence(connection, grantId, {
      ...lease,
      action: "report",
      result,
    });
    if (ack?.action !== "report" || !ack.accepted) return;
    outcome.acknowledged = true;
    if (!(await localGrant(paused))) return;
    outcome.verified = result.kind === "parcel_page" && !!ack.verifiedStatus;
    const checkedAt = Date.now();
    const status = result.kind === "parcel_page" ? ack.verifiedStatus : null;
    const refreshMs = status ? browserTrackingRefreshIntervalMs(status) : null;
    const next =
      refreshMs === null
        ? status === "delivered"
          ? "Automatic checks ended"
          : null
        : "Earliest next check " +
          new Date(checkedAt + refreshMs).toLocaleString() +
          (status === "out_for_delivery"
            ? " (out for delivery)"
            : " (parcel still open)");
    const detail =
      result.kind === "parcel_page"
        ? (ack.verifiedStatus?.replaceAll("_", " ") ??
          "Couldn’t verify the current parcel status")
        : result.reason === "permission"
          ? paused
            ? "Restore site access, then resume tracking in Capture settings."
            : "Check site access in Capture settings."
          : paused
            ? "Tracking paused. " +
              (explanation ? explanation.replace(/\.+$/u, "") + ". " : "") +
              "Check the carrier’s tracking page in Chrome, then resume tracking in Capture."
            : "Check stopped: " + (explanation ?? result.reason);
    await appendActivity(
      connection,
      {
        key: "evidence:" + claim.run,
        retryOrigin:
          result.kind === "refused" &&
          (paused || result.reason === "unavailable")
            ? scope
            : null,
        kind: "background",
        at: new Date(checkedAt).toISOString(),
        title: displayDomain(url) + " · " + detail,
        outcome: outcome.verified ? "saved" : "needs_human",
        detail: next ?? detail,
        entityShortcode: claim.run,
      },
      grantId,
    );
  };
  const refuse = async (
    reason: Extract<BrowserEvidenceResult, { kind: "refused" }>["reason"],
    explanation?: string,
  ) => {
    // Persist the pause before relinquishing the tab or sending the report.
    if (reason === "challenge" || reason === "permission") {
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
        verificationDestination(url, tab.url) &&
        (humanUrl(tab.url) || !isDenied(tab.url, state)) &&
        owns(ownedTab)
      ) {
        // Relinquish the runner before surfacing the live page. No URL or
        // tracking number is saved, and a member's own tab is never adopted.
        await chrome.storage.session.remove(evidenceTabKey(slot));
        handedOff = true;
        await chrome.tabs.ungroup?.(ownedTab).catch(() => {});
        await identifyTabWork(ownedTab, tab.url, work).catch(() => {});
        await rememberVerificationTab(grantId, ownedTab, tab.url, scope);
      }
    }
    await report({ kind: "refused", reason }, explanation);
  };

  if (!(await localAccess()) || !(await hasHostPermission(url))) {
    await refuse("permission");
    return outcome;
  }
  await observe();
  return outcome;

  async function observe() {
    const trackingLabel = (
      await readState()
    ).config?.config.trackingSites?.find(
      (site) => site.origin === scope,
    )?.label;
    const read = new PageRead(
      runContext(
        connection.origin,
        claim.run,
        "Checking delivery progress",
        trackingLabel || displayDomain(url),
      ),
    );
    try {
      const guarded = await openGuardedBackgroundTab({
        url,
        read,
        taskId: `evidence:${claim.run}`,
        claimToken: claim.lease,
        grantId,
        work,
        exactUrl,
        allowLoadingParcel: true,
        allowRootRedirect: true,
        beforeNavigate: check,
        evidenceTab: {
          owns,
          async register(id) {
            ownedTab = id;
            const evidence = { slot, owned: true };
            evidenceTabs.set(id, evidence);
            await chrome.storage.session.set({ [evidenceTabKey(slot)]: id });
            const tab = await chrome.tabs.get(id).catch(() => null);
            if (tab?.active) evidence.owned = false;
          },
        },
      });
      if (!guarded.ok) {
        const reasons = {
          open_failed: null,
          unreadable: null,
          human: "challenge",
          timeout: "timeout",
          tab_closed: "timeout",
          denied: "permission",
          host_mismatch: "redirect",
          root_redirect: "redirect",
        } as const;
        const reason = reasons[guarded.kind];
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
        if (!stillOwnsTab() || live?.active) return null;
        if (
          [live?.pendingUrl, live?.url].some((href) => href && humanUrl(href))
        ) {
          await refuse("challenge");
          return null;
        }
        if (!live?.url || live.pendingUrl || !exactUrl(live.url)) {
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
        return { url: live.url, active: live.active };
      };
      let expanded = false;
      let disclosureIssue: string | undefined;
      // Give a late summary its own opportunity to expand and verify the new view.
      const reads = 6;
      type Refusal =
        | Extract<
            Awaited<ReturnType<typeof readEvidenceDocument>>,
            { kind: "refused" }
          >
        | undefined;
      const canHydrate = (attempt: number, observation: Refusal) => {
        if (observation?.disclosureIssue)
          disclosureIssue = observation.disclosureIssue;
        if (!observation || observation.parcelIssue === "missing")
          return attempt < reads - 1;
        return attempt < 2 && observation.reason === "unavailable";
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
              trackingNumber,
              !expanded && active === false && attempt < reads - 1,
              parcelIdentifierSource,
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
        if (!live) return;
        const read = await readPage(live.url, live.active, attempt);
        const { observation } = read;
        if (!observation || observation.kind === "refused") {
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
        if (!after || after.url !== live.url) return;
        if (!(await unchanged(read.documentId, live.url))) {
          await refuse("unavailable");
          return;
        }
        if (
          !singleParcelExcerpt(observation.excerpt, observation.trackingNumber)
        ) {
          await refuse(
            "unavailable",
            "Couldn’t isolate a single tracking number",
          );
          return;
        }
        await report({ ...observation, finalUrl: new URL(after.url).origin });
        return;
      }
    } finally {
      void read.end();
      if (ownedTab !== undefined) {
        try {
          if (!handedOff) {
            await closeUnvisited(ownedTab, stillOwnsTab);
            await chrome.storage.session.remove(evidenceTabKey(slot));
          }
        } finally {
          evidenceTabs.delete(ownedTab);
        }
      }
    }
  }
}

/** The carriers this browser may check now. */
async function carrierOrigins(grantId: string, state: ExtensionState) {
  const { sites } = await carrierEligibility(grantId, state);
  return sites
    .filter((entry) => entry.status === "eligible")
    .map((entry) => entry.origin);
}

function dispatchEvidence(
  slot: EvidenceSlot,
  connection: Connection,
  grantId: string,
  claim: BrowserEvidenceClaim,
  selectedEvidence: boolean,
) {
  const origin = browserEvidenceDestination(claim.target)?.origin;
  if (!origin) return Promise.resolve(undefined);
  // A leased claim may arrive for a busy scope. Wait only while there is
  // time to observe it. The server can retry an unreported lease on expiry.
  const wait = Date.parse(claim.expiresAt) - Date.now() - LOAD_TIMEOUT;
  if (!(wait > 0)) return Promise.resolve(undefined);
  const signal = AbortSignal.timeout(wait);
  return navigator.locks
    .request(evidenceScopeLock(origin), { signal }, () =>
      executeEvidenceClaim(connection, grantId, claim, slot, selectedEvidence),
    )
    .catch((error: unknown) => {
      if (error !== signal.reason) throw error;
      console.debug("Browser evidence deferred", { reason: "scope_busy" });
      return undefined;
    });
}

function evidencePoll(
  trackingOrigins: string[] | undefined,
  resumeParcel: string | undefined,
  discoveryDue: boolean,
  draining: boolean,
) {
  const authorized = !!trackingOrigins?.length;
  const discover = discoveryDue && authorized;
  // A later poll of one drain is no discovery: Cubby may start a Run on those.
  const pendingOnly = !resumeParcel && !discover && (authorized || draining);
  return {
    discover,
    pendingOnly,
    body: {
      ...(authorized && { trackingOrigins }),
      evidence: {
        version: BROWSER_EVIDENCE_VERSION,
        action: "claim",
        ...(resumeParcel ? { resumeParcel } : pendingOnly && { pendingOnly }),
      },
    },
  };
}

/** Full fallback poll interval while the command doorbell WebSocket is healthy. */
const DOORBELL_FALLBACK_POLL_MS = 15 * 60_000;
const EVIDENCE_DISCOVERY_INTERVAL_MS = 15 * 60_000;

export const lastCommandPollKey = (grantId: string) =>
  `lastCommandPoll:${grantId}`;
const lastTrackingKey = (grantId: string) => `lastTracking:${grantId}`;

/** Skip idle one-minute polls while the command doorbell is healthy. */
export function shouldPollCommandsOnTasksAlarm(input: {
  doorbellHealthy: boolean;
  lastCommandPollAt: number | null;
  nowMs?: number;
  fallbackIntervalMs?: number;
}): boolean {
  if (!input.doorbellHealthy || input.lastCommandPollAt === null) return true;
  const nowMs = input.nowMs ?? Date.now();
  const intervalMs = input.fallbackIntervalMs ?? DOORBELL_FALLBACK_POLL_MS;
  return nowMs - input.lastCommandPollAt >= intervalMs;
}

function claimAgentCommand(
  connection: Connection,
  grantId: string,
  evidence: ReturnType<typeof evidencePoll>["body"] | undefined,
  researchCursor: unknown,
) {
  return cubby<BrowserAgentCommandClaimResponse>(connection, "commands/next", {
    method: "POST",
    // Without skipImages Cubby hands out only what a member asked for.
    body: {
      ...evidence,
      ...(evidence && { evidenceShipment: true }),
      skipImages: true,
      ...(supportsBrowserEvidence && { productResearch: true }),
      ...(BROWSER_TARGET === "chrome" && { researchHandoff: true }),
      ...(typeof researchCursor === "string" && {
        productResearchCursor: researchCursor,
      }),
    },
    expectedGrantId: grantId,
  }).catch(() => null);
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
  const { grantId: requestedGrant, resumeParcel } = requested ?? {};
  const selectedEvidence = Boolean(resumeParcel);
  const expectedGrant = requestedGrant ?? notifiedGrant;
  await recoverEvidenceTabs();
  const limit =
    BROWSER_TARGET === "safari" ? Math.min(maxCommands, 1) : maxCommands;
  const state = await readState();
  const connection = state.connection;
  if (!connection) return 0;
  const grantId = activeGrantId(connection, state);
  if (!grantId || (expectedGrant && expectedGrant !== grantId)) return 0;

  const lastKey = lastTrackingKey(grantId);
  const researchCursorKey = "productResearchCursor:" + grantId;
  let reported = 0;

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
        if (activeGrantId(connection, current) !== grantId) return;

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
        const origins =
          slot !== undefined &&
          (selectedEvidence ||
            !isQuietHoursNow(current.config?.config.quietHours))
            ? await carrierOrigins(grantId, current)
            : undefined;
        if (resumeParcel && !origins?.length) return;
        const lastTrackingAt =
          poll === "normal" && requestedGrant !== grantId
            ? Number((await chrome.storage.local.get(lastKey))[lastKey] ?? 0)
            : 0;
        const discoveryDue =
          poll === "normal" &&
          (requestedGrant === grantId ||
            Date.now() - lastTrackingAt >= EVIDENCE_DISCOVERY_INTERVAL_MS);
        const { discover, pendingOnly, body } = evidencePoll(
          origins,
          resumeParcel,
          discoveryDue,
          i > 0,
        );
        const researchCursor =
          slot !== undefined && !resumeParcel && !pendingOnly
            ? (await chrome.storage.local.get(researchCursorKey))[
                researchCursorKey
              ]
            : undefined;
        if (slot !== undefined) busyEvidenceSlots.add(slot);
        let done: ReturnType<typeof dispatchEvidence> | undefined;
        try {
          const res = await claimAgentCommand(
            connection,
            grantId,
            slot === undefined ? undefined : body,
            researchCursor,
          );
          if (!res?.ok) return;
          await openResearchHandoff(
            connection,
            grantId,
            res.body.researchHandoff,
          );
          if (res.body.productResearchCursor !== undefined)
            await chrome.storage.local.set({
              [researchCursorKey]: res.body.productResearchCursor,
            });
          const polledAt = Date.now();
          // Early polls, pending-only drains and command responses leave discovery due.
          if (
            discoveryDue &&
            !selectedEvidence &&
            !pendingOnly &&
            !res.body.researchHandoff &&
            !res.body.command
          ) {
            await chrome.storage.local.set({
              [lastCommandPollKey(grantId)]: polledAt,
            });
          }
          if (res.body.command) {
            if (selectedEvidence) return;
            const { runShortcode, target } = res.body.command;
            if (target)
              await upsertActiveRun(
                {
                  runShortcode,
                  runUrl: `/runs/${runShortcode}`,
                  targetLabel: target.label,
                  targetKind: target.kind,
                  targetShortcode: target.shortcode,
                  startedAt: Date.now(),
                  claimed: true,
                },
                grantId,
              );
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
            await chrome.storage.local.set({ [lastKey]: polledAt });
          if (!claim) return;
          // Carry the reservation through observation and tab cleanup after
          // releasing the interactive lock.
          done = dispatchEvidence(
            slot,
            connection,
            grantId,
            claim,
            selectedEvidence,
          ).finally(() => busyEvidenceSlots.delete(slot));
          return { kind: "evidence" as const, done };
        } finally {
          if (slot !== undefined && !done) busyEvidenceSlots.delete(slot);
        }
      },
    );
    if (!next) break;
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
    if (outcome?.acknowledged) reported += 1;
    // The server recorded this attempt and owns its retry timing. Other
    // eligible parcels can still use this poll when its status was unclear.
    if (!outcome?.acknowledged || resumeParcel) break;
  }
  return reported;
}

// Pi may queue its next page just after a claim reported nothing more. Try once without shifting regular polls or extending interactive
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
    void checkWaits().catch(() => {});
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
