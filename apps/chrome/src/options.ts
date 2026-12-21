import {
  browserCarrierOrigins,
  parcelCarrierName,
  previousProfileSites,
  browserHistoryProfile,
  type BrowserHistoryProfile,
} from "@cubby/schemas/browser-evidence";
import type { DataCheckOf } from "@cubby/schemas/data-quality";
import { sentenceCase } from "@cubby/schemas/values/text-case";
/** The toolbar popup, persistent side panel, and options page. */
import {
  readEvidenceDocument,
  supportsBrowserEvidence,
} from "./background-evidence.ts";
import type {
  ClipDestination,
  ClipIntent,
  ContextRequest,
  InvestigateResponse,
  PageContext,
  QuickActionResponse,
  RunDecisionResponse,
  RunInterventionResponse,
  RunScreenshotResponse,
  RunStatusResponse,
  RunUndoResponse,
  SearchResponse,
  Stage,
  StatementDiffResponse,
} from "./api.ts";
import { bareUrl, clipSummary, cubby, isHttpsUrl } from "./api.ts";
import type { ClipResult, ClipTargets } from "./clip.ts";
import {
  ALLOW_LOCAL_ORIGINS,
  BROWSER_NAME,
  BROWSER_TARGET,
  CAPTURE_ORIGINS,
  UPDATER_ENABLED,
} from "./capture-origins.ts";
import {
  BROAD_ORIGINS,
  carrierEligibility,
  orderCheckAccess,
  hasBroadAccess,
  hasHostPermission,
  isConfigFresh,
  isDenied,
  isKnownUrlOffline,
  syncConfig,
} from "./config-sync.ts";
import { displayDomain, isSharedCommercePage } from "./deny-list.ts";
import type { PageKind } from "./inspect.ts";
import { sendToWorker, type DebugSnapshot, type Detected } from "./messages.ts";
import {
  ensureDefaultConnection,
  isAllowedCaptureOrigin,
  readSession,
  readState,
  setPaused,
  writeConnection,
  type ActivityRecord,
  type ExtensionState,
  type SessionState,
  verificationTabs,
  resumeCarrierChecks,
  consumeVerificationTab,
  orderEnrollments,
  evidencePaused,
  type OrderEnrollment,
  updateOrderHistoryProfile,
  carrierSites,
  setParcelChecksPaused,
} from "./state.ts";
import type { UpdaterStatus } from "./updater.ts";

const byId = <T extends HTMLElement>(id: string) =>
  document.getElementById(id) as T;

const connectionStatus = byId("connection-status");
const connectionDot = byId("connection-dot");
const connectPanel = byId("connect-panel");
const signinLink = byId<HTMLAnchorElement>("signin-link");
const retrySyncBtn = byId<HTMLButtonElement>("retry-sync");
const reenableBrowserBtn = byId<HTMLButtonElement>("reenable-browser");
const devOriginRow = byId("dev-origin-row");
const devOriginForm = byId<HTMLFormElement>("dev-origin-form");
const devOriginInput = byId<HTMLInputElement>("dev-origin-input");
const connectError = byId<HTMLParagraphElement>("connect-error");
const account = byId("account");
const manage = byId<HTMLAnchorElement>("manage");
const pauseRow = byId<HTMLLabelElement>("pause-row");
const pause = byId<HTMLInputElement>("pause");
const result = byId<HTMLParagraphElement>("result");
const captureList = byId<HTMLOListElement>("captures");
const capturesEmpty = byId<HTMLParagraphElement>("captures-empty");
const searchSection = byId("search-section");
const searchInput = byId<HTMLInputElement>("cubby-search");
const searchResults = byId<HTMLUListElement>("search-results");

const STAGE_LABELS: Record<Stage, string> = {
  settled: "Settled",
  itemized: "Itemized",
  needs_review: "Needs review",
  captured: "Captured",
};
// Keep the popup independent of the full cross-entity check catalog.
const purchaseCheckLabels: Record<DataCheckOf<"purchase">, string> = {
  purchase_vendor_account: "Missing vendor account",
  purchase_date: "Missing date",
  order_id: "Missing order ID",
  stated_total: "Missing order total",
  empty_expenses: "No expense lines",
  purchase_spending_category_origin: "Review category source",
  purchase_itemization_expectation: "Check whether items are expected",
  purchase_itemization: "Missing item details",
  unpriced_expense: "Missing line price",
  paperwork_mismatch: "Receipt totals disagree",
  settlement_reference: "No settlement evidence",
  cancellation_integrity: "Incomplete cancellation",
  settlement_mismatch: "Payment total differs",
  settlement_party_conflict: "Check payment owner",
  settlement_tender_conflict: "Check payment account",
  purchase_display_image: "Missing order image",
};
const MAX_SHOWN_PURCHASE_GAPS = 3;
const KIND_LABELS: Record<PageKind, string> = {
  order: "Order",
  order_list: "Orders",
  product: "Product",
  recipe: "Recipe",
  pdf: "PDF",
  page: "Page",
};

const systemTheme = window.matchMedia("(prefers-color-scheme: dark)");
function applyTheme() {
  document.documentElement.dataset["theme"] = systemTheme.matches
    ? "dark"
    : "light";
}
applyTheme();
systemTheme.addEventListener("change", applyTheme);

const hasSidePanelApi = Boolean(
  (
    chrome as unknown as {
      sidePanel?: { open?: (opts: { windowId?: number }) => Promise<void> };
    }
  ).sidePanel?.open,
);
const isSidePanel =
  new URLSearchParams(window.location.search).get("surface") === "sidepanel";
document.body.dataset["surface"] = isSidePanel ? "sidepanel" : "popup";
byId("access-heading").textContent = `${BROWSER_NAME} access`;
let sidePanelOpen = isSidePanel;
const panelNav = byId("panel-nav");
const panelPageLink = byId<HTMLAnchorElement>("panel-page-link");
const panelWork = byId<HTMLAnchorElement>("panel-work");
const openPanelButton = byId<HTMLButtonElement>("open-panel");
const panelOpenMessage = byId("panel-open-message");
openPanelButton.addEventListener("click", () =>
  openSidePanel(page?.tab.windowId ?? localPage?.windowId),
);
if (isSidePanel) byId<HTMLDetailsElement>("history-drawer").open = true;

async function refreshSidePanelOpen(windowId?: number) {
  if (isSidePanel) {
    sidePanelOpen = true;
    return;
  }
  if (typeof chrome.runtime.getContexts !== "function") return;
  const contexts = await chrome.runtime
    .getContexts({
      contextTypes: ["SIDE_PANEL"],
      ...(windowId !== undefined ? { windowIds: [windowId] } : {}),
    })
    .catch(() => []);
  sidePanelOpen = contexts.length > 0;
}

/** Opens Chrome's persistent Side Panel directly inside a user gesture. */
function openSidePanel(windowId?: number) {
  if (isSidePanel) return;
  const api = (
    chrome as unknown as {
      sidePanel?: { open?: (opts: { windowId?: number }) => Promise<void> };
    }
  ).sidePanel;
  const open = api?.open?.bind(api);
  if (!open) return;
  panelOpenMessage.textContent = "";
  const show = (id: number) => {
    void open({ windowId: id })
      .then(() => {
        sidePanelOpen = true;
        void render();
      })
      .catch(() => {
        panelOpenMessage.textContent =
          "Use Chrome’s side panel menu to open Cubby.";
      });
  };
  if (windowId !== undefined) {
    show(windowId);
    return;
  }
  const winApi = (
    chrome as unknown as {
      windows?: { getCurrent?: () => Promise<{ id?: number }> };
    }
  ).windows;
  void winApi
    ?.getCurrent?.()
    .then((win) => {
      if (win?.id !== undefined) show(win.id);
    })
    .catch(() => {});
}

/** Sets the one `type` listener of `target`, replacing the previous one. */
const handlers = new WeakMap<EventTarget, Map<string, EventListener>>();
function handle(target: EventTarget, type: string, listener: EventListener) {
  const byType = handlers.get(target) ?? new Map<string, EventListener>();
  const previous = byType.get(type);
  if (previous) target.removeEventListener(type, previous);
  byType.set(type, listener);
  handlers.set(target, byType);
  target.addEventListener(type, listener);
}

function showError(message: string | null) {
  connectError.hidden = message === null;
  connectError.textContent = message ?? "";
}

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  options: { className?: string; text?: string } = {},
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (options.className) node.className = options.className;
  if (options.text !== undefined) node.textContent = options.text;
  return node;
}

function link(href: string, text: string, className = "entity-link") {
  const anchor = element("a", { className, text });
  anchor.href = href;
  anchor.target = "_blank";
  anchor.rel = "noreferrer";
  return anchor;
}

/** Web and app links for a Cubby entity shortcode. */
function entityLinks(
  origin: string,
  shortcode: string,
  label = "Open in Cubby",
) {
  const wrap = element("span", { className: "entity-links" });
  wrap.append(
    link(new URL("/" + shortcode, origin).href, `${label} ↗`),
    link("cubby://entity/" + shortcode, "App", "entity-link app-link"),
  );
  return wrap;
}

function searchLink(origin: string, query: string, text: string) {
  const url = new URL("/search", origin);
  url.searchParams.set("q", query);
  return link(url.href, text, "order-link");
}

/** A searchable radio list of Cubby entities. */
function picker(
  container: HTMLElement,
  name: string,
  options: { value: string; label: string; group: string }[],
  onChange: (value: string | null) => void,
  initialValue?: string | null,
) {
  container.replaceChildren();
  const search = element("input");
  search.type = "search";
  search.placeholder = "Search…";
  search.setAttribute("aria-label", "Search destinations");
  const list = element("ul", { className: "picker-list" });
  const draw = () => {
    const query = search.value.trim().toLowerCase();
    let matchedInitial: string | null = null;
    list.replaceChildren(
      ...options
        .filter(
          (option) =>
            !query ||
            option.label.toLowerCase().includes(query) ||
            option.value.toLowerCase().includes(query),
        )
        .map((option) => {
          const item = element("li");
          const label = element("label", { className: "check" });
          const input = element("input");
          input.type = "radio";
          input.name = name;
          input.value = option.value;
          if (initialValue && option.value === initialValue) {
            input.checked = true;
            matchedInitial = option.value;
          }
          input.addEventListener("change", () => onChange(option.value));
          label.append(
            input,
            element("span", { text: option.label }),
            element("span", { className: "muted", text: option.group }),
          );
          item.append(label);
          return item;
        }),
    );
    if (!list.children.length)
      list.append(element("li", { className: "muted", text: "No matches." }));
    onChange(matchedInitial);
  };
  search.addEventListener("input", draw);
  container.append(search, list);
  draw();
}

type ContextState =
  | "idle"
  | "deferred"
  | "loading"
  | "matched"
  | "unmatched"
  | "failed"
  | "account_changed";

type PageInfo = {
  tab: chrome.tabs.Tab;
  url: string;
  connKey: string | null;
  grantId: string | null;
  denied: boolean;
  detected: Detected | null;
  context: PageContext | null;
  contextState: ContextState;
};

let page: PageInfo | null = null;
let pageRevision = 0;
let localPage: {
  url: string;
  windowId?: number;
  known: boolean;
  denied: boolean;
  connKey: string;
} | null = null;

async function readLocalPage(
  state: ExtensionState,
  tab: chrome.tabs.Tab | null,
) {
  const url = tab?.url;
  const connKey = connectionKeyOf(
    state.connection,
    state.config?.config.grant.id,
  );
  if (
    !connKey ||
    !url ||
    !isHttpsUrl(url) ||
    new URL(url).origin === state.connection?.origin
  )
    return null;
  const denied = isDenied(url, state);
  return {
    url,
    windowId: tab.windowId,
    known:
      !denied &&
      !state.paused &&
      (await isKnownUrlOffline(state.config?.config, url)),
    denied,
    connKey,
  };
}
let liveRunStatus: RunStatusResponse | null = null;
const liveRunStatusByCode = new Map<string, RunStatusResponse>();
const lastRunProposalStatusByCode = new Map<string, string | null>();
const lastRunAppliedCountByCode = new Map<string, number>();
let runPollConsecutiveFailures = 0;
let runPollTimer: ReturnType<typeof setTimeout> | null = null;

/** The tab the popup describes: the active tab, unless it is this page or private. */
async function currentTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (
    !tab?.url ||
    tab.incognito ||
    tab.url.startsWith(chrome.runtime.getURL(""))
  )
    return null;
  return tab;
}

/** `browserContextInput` for the detected page. */
function contextRequest(detected: Detected): ContextRequest {
  const title = detected.title.replace(/\s+/gu, " ").trim().slice(0, 500);
  const candidates = detected.candidateOrderIds
    .map((id) => id.trim())
    .filter((id) => id && id.length <= 64)
    .slice(0, 5);
  const snippet = detected.snippet?.trim().slice(0, 600);
  const visibleOrderIds = (detected.visibleOrderIds ?? [])
    .map((id) => id.trim())
    .filter((id) => id && id.length <= 64)
    .slice(0, 60);
  // Account resolution needs only the host. History paths and canonical
  // links may carry access credentials, even when there is no query string.
  if (detected.kind === "order_list")
    return {
      url: new URL("/", detected.pageUrl).href,
      ...(visibleOrderIds.length ? { visibleOrderIds } : {}),
    };
  return {
    url: detected.pageUrl,
    ...(detected.canonicalUrl && isHttpsUrl(detected.canonicalUrl)
      ? { canonicalUrl: detected.canonicalUrl }
      : {}),
    ...(detected.orderId && detected.orderId.length <= 64
      ? { orderId: detected.orderId }
      : candidates.length
        ? { candidateOrderIds: candidates }
        : {}),
    ...(detected.orderLocatorUrl && isHttpsUrl(detected.orderLocatorUrl)
      ? { orderLocatorUrl: detected.orderLocatorUrl }
      : {}),
    ...(visibleOrderIds.length ? { visibleOrderIds } : {}),
    ...(detected.identifiers.length
      ? { identifiers: detected.identifiers.slice(0, 10) }
      : {}),
    ...(title ? { title } : {}),
    ...(snippet ? { snippet } : {}),
    ...(detected.pagePrice !== undefined
      ? { pagePrice: detected.pagePrice }
      : {}),
    ...(detected.pageCurrency ? { pageCurrency: detected.pageCurrency } : {}),
  };
}

function hasContextMatch(context: PageContext | null): boolean {
  return Boolean(
    context?.purchase ||
    context?.product ||
    context?.recipe ||
    context?.fuzzyProduct ||
    context?.fuzzyRecipe ||
    context?.orderStatus === "held" ||
    context?.orderListDiff,
  );
}

async function resolveLoadPageTab(pinnedTab?: {
  id: number;
  url: string;
  rev: number;
}): Promise<chrome.tabs.Tab | null> {
  if (!pinnedTab) return currentTab();
  if (pinnedTab.rev !== pageRevision) return null;
  const tab = await chrome.tabs.get(pinnedTab.id).catch(() => null);
  if (
    pinnedTab.rev !== pageRevision ||
    !tab?.active ||
    tab.id !== pinnedTab.id ||
    tab.url !== pinnedTab.url
  ) {
    return null;
  }
  return tab;
}

function previousPageContext(
  tabId: number,
  url: string,
  connKey: string | null,
) {
  return page?.tab.id === tabId && page.url === url && page.connKey === connKey
    ? page.context
    : null;
}

/** Reads the current page, with explicit revision-guarded context states. */
async function loadPage(
  state: ExtensionState,
  options: {
    mode?: "active" | "known_only";
    pinnedTab?: { id: number; url: string; rev: number };
  } = {},
) {
  const mode = options.mode ?? "active";
  const pinnedTab = options.pinnedTab;
  const tab = await resolveLoadPageTab(pinnedTab);
  if (pinnedTab && !tab) return;
  const connection = state.connection;
  if (
    !tab?.url ||
    tab.id === undefined ||
    !connection ||
    connection.refusedAt ||
    connection.signedOut ||
    !isConfigFresh(state.config)
  ) {
    if (isSidePanel && !pinnedTab) {
      page = null;
      await render();
    }
    return;
  }
  void refreshSidePanelOpen(tab.windowId);
  const url = tab.url;
  const parsedTabUrl = URL.canParse(url) ? new URL(url) : null;
  if (
    !parsedTabUrl ||
    (parsedTabUrl.protocol !== "https:" && parsedTabUrl.protocol !== "http:") ||
    parsedTabUrl.origin === connection.origin
  ) {
    if (isSidePanel && !pinnedTab) {
      page = null;
      await render();
    }
    return;
  }
  const denied = isDenied(url, state);
  const rev = ++pageRevision;
  const grantId = state.config?.config.grant.id ?? null;
  const connKey = connectionKeyOf(connection, grantId);
  const hint = await readLocalPage(state, tab);
  if (rev !== pageRevision) return;
  localPage = hint;
  const allowAutoContext = mode === "active" || Boolean(hint?.known);
  const lastContext = previousPageContext(tab.id, url, connKey);
  const info: PageInfo = {
    tab,
    url,
    connKey,
    grantId,
    denied,
    detected: null,
    context: lastContext,
    contextState:
      !allowAutoContext && !denied && !state.paused ? "deferred" : "idle",
  };
  page = info;
  await render();
  if (rev !== pageRevision || denied || state.paused || !allowAutoContext)
    return;
  const detected = await sendToWorker<Detected | null>({
    type: "detect",
    tabId: tab.id,
  }).catch(() => null);
  if (rev !== pageRevision) return;
  if (
    mode === "known_only" &&
    detected &&
    detected.pageUrl !== url &&
    !(await isKnownUrlOffline(state.config?.config, detected.pageUrl))
  ) {
    if (rev !== pageRevision) return;
    info.contextState = "deferred";
    await render();
    return;
  }
  info.detected = detected;
  if (!detected) {
    info.context = null;
    info.contextState = "unmatched";
    await render();
    return;
  }
  const skipAutoContext = skipPageContext(detected);
  if (skipAutoContext) info.context = null;
  info.contextState = skipAutoContext ? "unmatched" : "loading";
  await render();
  if (!skipAutoContext) {
    await loadContext(info, rev);
    if (rev === pageRevision) await render();
  }
}

function skipPageContext(detected: Detected) {
  return Boolean(
    detected.challenge ||
    (detected.multiRecord &&
      !(detected.kind === "order_list" && detected.visibleOrderIds?.length)),
  );
}

/** Asks Cubby what it knows about the detected page (exact + Jev fuzzy + pantry + order-list diff). */
async function loadContext(info: PageInfo, rev = pageRevision) {
  const state = await readState();
  const { connection } = state;
  const liveConnKey = connectionKeyOf(
    connection,
    state.config?.config.grant.id,
  );
  if (
    rev !== pageRevision ||
    state.paused ||
    !connection ||
    connection.refusedAt ||
    connection.signedOut ||
    (info.connKey !== null && liveConnKey !== info.connKey) ||
    !info.detected ||
    skipPageContext(info.detected) ||
    !isHttpsUrl(info.detected.pageUrl) ||
    isDenied(info.detected.pageUrl, state)
  ) {
    info.contextState = state.paused ? "idle" : "unmatched";
    return;
  }
  if (info.tab.id !== undefined) {
    const liveTab = await chrome.tabs.get(info.tab.id).catch(() => null);
    if (rev !== pageRevision || !liveTab?.url || liveTab.url !== info.url) {
      return;
    }
  }
  const response = await cubby<PageContext>(connection, "context", {
    body: contextRequest(info.detected),
    expectedGrantId: state.config?.config.grant.id ?? null,
  }).catch(() => null);
  if (rev !== pageRevision) return;
  const postState = await readState();
  const postConnKey = connectionKeyOf(
    postState.connection,
    postState.config?.config.grant.id,
  );
  if (
    rev !== pageRevision ||
    postState.paused ||
    (info.connKey !== null && postConnKey !== info.connKey)
  ) {
    return;
  }
  if (info.tab.id !== undefined) {
    const postTab = await chrome.tabs.get(info.tab.id).catch(() => null);
    if (rev !== pageRevision || !postTab?.url || postTab.url !== info.url) {
      return;
    }
  }
  if (response?.ok) {
    info.context = response.body;
    info.contextState = hasContextMatch(response.body)
      ? "matched"
      : "unmatched";
    if (info.tab.id !== undefined) {
      const hit =
        response.body.purchase ?? response.body.product ?? response.body.recipe;
      if (hit) {
        void sendToWorker({
          type: "set-tab-badge",
          tabId: info.tab.id,
          badge: "known",
          title: `In Cubby · ${hit.shortcode}`,
        }).catch(() => {});
      }
    }
  } else if (response?.status === 409) {
    info.context = null;
    info.contextState = "account_changed";
  } else {
    info.contextState = "failed";
  }
}

function isRefreshedProposalStatus(status: string | null | undefined): boolean {
  return (
    status === "applied" ||
    status === "partially_applied" ||
    status === "reverted"
  );
}

async function refreshCurrentPageAfterMutation() {
  // Never auto-transmit an unconfirmed/deferred tab or a tab the member
  // switched to after the last explicit context check.
  if (
    !page ||
    page.denied ||
    page.tab.id === undefined ||
    (page.contextState !== "matched" && page.contextState !== "unmatched")
  ) {
    return;
  }
  const expectedTabId = page.tab.id;
  const expectedUrl = page.url;
  const expectedRev = pageRevision;
  const st = await readState();
  if (
    expectedRev !== pageRevision ||
    st.paused ||
    !st.connection ||
    st.connection.refusedAt ||
    st.connection.signedOut
  ) {
    return;
  }
  await loadPage(st, {
    mode: "active",
    pinnedTab: { id: expectedTabId, url: expectedUrl, rev: expectedRev },
  });
}

async function pollActiveRunOnce() {
  if (runPollTimer !== null) {
    clearTimeout(runPollTimer);
    runPollTimer = null;
  }
  const session = await readSession();
  const activeRun = session.activeRun;
  if (!activeRun) {
    liveRunStatus = null;
    liveRunStatusByCode.clear();
    return;
  }
  const activeCodes = new Set(session.activeRuns.map((r) => r.runShortcode));
  for (const code of liveRunStatusByCode.keys()) {
    if (!activeCodes.has(code)) {
      liveRunStatusByCode.delete(code);
      lastRunProposalStatusByCode.delete(code);
      lastRunAppliedCountByCode.delete(code);
    }
  }
  const toPoll = session.activeRuns.filter(
    (r) => r.runShortcode === activeRun.runShortcode || !r.terminal,
  );
  const results = await Promise.all(
    toPoll.map((r) =>
      sendToWorker<RunStatusResponse | null>({
        type: "run-status",
        runShortcode: r.runShortcode,
      }).catch(() => null),
    ),
  );
  let anyRunning = false;
  let anyTransientFailure = false;
  let shouldRefreshPage = false;
  for (let idx = 0; idx < toPoll.length; idx++) {
    const runItem = toPoll[idx]!;
    const status = results[idx];
    if (!status) {
      if (!runItem.terminal) anyTransientFailure = true;
      continue;
    }
    liveRunStatusByCode.set(status.runShortcode, status);
    if (status.runShortcode === activeRun.runShortcode) {
      liveRunStatus = status;
    }
    if (status.status === "running") {
      anyRunning = true;
    }
    const nextProposalStatus = status.pendingProposal?.status ?? null;
    const prevProposalStatus = lastRunProposalStatusByCode.get(
      status.runShortcode,
    );
    const appliedCount = (status.pendingProposal?.actions ?? []).filter(
      (a) => a.outcomeStatus === "applied",
    ).length;
    const prevAppliedCount =
      lastRunAppliedCountByCode.get(status.runShortcode) ?? 0;
    if (
      appliedCount > prevAppliedCount ||
      (prevProposalStatus !== undefined &&
        prevProposalStatus !== nextProposalStatus &&
        isRefreshedProposalStatus(nextProposalStatus))
    ) {
      shouldRefreshPage = true;
    }
    lastRunProposalStatusByCode.set(status.runShortcode, nextProposalStatus);
    lastRunAppliedCountByCode.set(status.runShortcode, appliedCount);
  }
  if (anyRunning) {
    runPollConsecutiveFailures = 0;
  } else if (anyTransientFailure) {
    runPollConsecutiveFailures += 1;
  } else {
    runPollConsecutiveFailures = 0;
  }
  await render();
  if (shouldRefreshPage) {
    void refreshCurrentPageAfterMutation();
  }
  if (anyRunning) {
    runPollTimer = setTimeout(() => void pollActiveRunOnce(), 2_500);
  } else if (anyTransientFailure && runPollConsecutiveFailures <= 5) {
    const delay = Math.min(
      15_000,
      2_500 * 2 ** (runPollConsecutiveFailures - 1),
    );
    runPollTimer = setTimeout(() => void pollActiveRunOnce(), delay);
  }
}

function resetMemberCachesOnConnectionChange(currentConnKey: string | null) {
  lastSearchConnectionKey = currentConnKey;
  interventionDraft = { id: "", url: "", note: "" };
  lastRenderedRunSig = "";
  runActionMessage = null;
  clearSearch();
  ++projectSaveSearchSeq;
  ++projectSaveSubmitSeq;
  ++actionOutcomeSeq;
  if (projectSaveSearchTimer !== null) {
    clearTimeout(projectSaveSearchTimer);
    projectSaveSearchTimer = null;
  }
  projectSaveKey = "";
  selectedProjectSaveTarget = null;
  projectSaveContext = null;
  const projectSaveSearchEl = document.getElementById(
    "project-save-search",
  ) as HTMLInputElement | null;
  if (projectSaveSearchEl) projectSaveSearchEl.value = "";
  const projectSaveResultsEl = document.getElementById("project-save-results");
  if (projectSaveResultsEl) {
    projectSaveResultsEl.hidden = true;
    projectSaveResultsEl.replaceChildren();
  }
  const projectSaveStatusEl = document.getElementById("project-save-status");
  if (projectSaveStatusEl) {
    projectSaveStatusEl.hidden = true;
    projectSaveStatusEl.textContent = "";
    projectSaveStatusEl.classList.remove("problem");
  }
  ++statementAccountsSeq;
  ++statementCompareSeq;
  statementAccountsLoadedForConn = null;
  statementAccountsCache = [];
  statementDrawerKey = "";
  statementContext = null;
  populateStatementAccounts([]);
  const stmtResults = document.getElementById("statement-results");
  if (stmtResults) {
    stmtResults.hidden = true;
    stmtResults.replaceChildren();
  }
  const stmtStatus = document.getElementById("statement-status");
  if (stmtStatus) {
    stmtStatus.hidden = true;
    stmtStatus.textContent = "";
    stmtStatus.classList.remove("problem");
  }
  liveRunStatus = null;
  liveRunStatusByCode.clear();
  lastRunProposalStatusByCode.clear();
  lastRunAppliedCountByCode.clear();
  runPollConsecutiveFailures = 0;
  busyActionKey = null;
  statementManualOverrideKey = null;
  recipeMealDrafts.clear();
  clipKey = "";
  ++clipSaveSeq;
  headerKey = "";
  const clipNoteEl = document.getElementById(
    "clip-note",
  ) as HTMLInputElement | null;
  if (clipNoteEl) clipNoteEl.value = "";
  const clipTagsEl = document.getElementById(
    "clip-tags",
  ) as HTMLInputElement | null;
  if (clipTagsEl) clipTagsEl.value = "";
  const clipResultEl = document.getElementById("clip-result");
  if (clipResultEl) {
    clipResultEl.hidden = true;
    clipResultEl.textContent = "";
    clipResultEl.classList.remove("problem");
  }
  if (localPage && localPage.connKey !== currentConnKey) localPage = null;
  if (!currentConnKey || (page && page.connKey !== currentConnKey)) {
    ++pageRevision;
    page = null;
    debugSnapshot = null;
    debugUrl = null;
    memoryOutcome = null;
  }
}

let configSyncFailed = false;

function connectionStatusText(options: {
  connection: ExtensionState["connection"];
  config: NonNullable<ExtensionState["config"]>["config"] | null;
  paused: boolean;
  offline: boolean;
  isDisabled: boolean;
  needsSignIn: boolean;
}): string {
  const { connection, config, paused, isDisabled, needsSignIn } = options;
  if (!connection) {
    return ALLOW_LOCAL_ORIGINS ? "Select a Cubby server" : "Not configured";
  }
  if (isDisabled) {
    return "Disabled: " + (connection.refusal ?? "Disabled in Cubby");
  }
  const prompt =
    BROWSER_TARGET === "safari"
      ? "Sign in to the Cubby app"
      : "Sign in to Cubby";
  if (connection.signedOut) return prompt;
  if (!config) {
    return needsSignIn ? prompt : "Connection unavailable";
  }
  if (paused) return "Connected · Paused";
  return options.offline ? "Cubby unavailable" : "Connected";
}

async function renderHandoff(grantId: string | null, signal: AbortSignal) {
  const row = byId("access-handoff");
  const controls = byId("open-handoff");
  row.hidden = true;
  controls.replaceChildren();
  if (!grantId) return;
  const targets = await verificationTabs(grantId);
  if (signal.aborted) return;
  row.hidden = !targets.length;
  for (const target of targets) {
    const button = element("button", {
      className: "secondary",
      text: "Open " + displayDomain(target.origin),
    });
    button.type = "button";
    button.addEventListener(
      "click",
      () => {
        if (button.disabled) return;
        button.disabled = true;
        void (async () => {
          try {
            const live = (await verificationTabs(grantId)).find(
              (t) =>
                t.tabId === target.tabId &&
                t.page === target.page &&
                t.expires === target.expires,
            );
            if (signal.aborted || !live) return;
            const tab = await chrome.tabs
              .update(live.tabId, { active: true })
              .catch(() => null);
            await consumeVerificationTab(live).catch(() => {});
            if (tab?.windowId !== undefined)
              await chrome.windows
                .update(tab.windowId, { focused: true })
                .catch(() => null);
          } finally {
            if (!signal.aborted) {
              button.remove();
              row.hidden = !controls.childElementCount;
            }
          }
        })();
      },
      { signal },
    );
    controls.append(button);
  }
}

let evidenceControls = new AbortController();
let discoveryCheck: { grantId: string; pending: boolean } | null = null;

function carrierLabel(site: keyof typeof browserCarrierOrigins) {
  return parcelCarrierName(site) ?? displayDomain(browserCarrierOrigins[site]);
}

const orderHistoryPage = browserHistoryProfile.omit({
  accountIdentityDigest: true,
});

function detectedOrderHistory(detected: Detected | null, url: string) {
  return (
    detected?.kind === "order_list" &&
    detected.pageUrl === url &&
    !detected.challenge &&
    !detected.multiRecord
  );
}

async function proveOrderHistory(
  info: PageInfo,
  grantId: string,
  target:
    | Pick<BrowserHistoryProfile, "vendorAccount" | "historyUrl">
    | { historyUrl: string; origin: string },
  existing?: OrderEnrollment,
) {
  const rev = pageRevision;
  const tabId = info.tab.id;
  const message = byId("order-history-message");
  const unchanged = async (state: ExtensionState) => {
    if (
      state.paused ||
      configSyncFailed ||
      state.config?.config.grant.id !== grantId ||
      connectionKeyOf(state.connection, grantId) !== info.connKey ||
      isDenied(target.historyUrl, state) ||
      !(await hasHostPermission(target.historyUrl))
    )
      return false;
    const tab = await currentTab();
    return (
      page === info &&
      pageRevision === rev &&
      ("origin" in target
        ? URL.parse(info.url)?.origin === target.origin
        : info.context?.vendorAccount?.shortcode === target.vendorAccount) &&
      tab?.id === tabId &&
      tab?.url === target.historyUrl &&
      !tab.pendingUrl
    );
  };
  const state = await readState();
  const changed =
    "Open the signed-in order history and check its access in Chrome.";
  if (tabId === undefined || !state.connection || !(await unchanged(state))) {
    message.textContent = changed;
    return;
  }
  const replace =
    existing && "site" in existing && "vendorAccount" in target
      ? existing
      : undefined;
  const proofRequest = {
    kind: "enroll_order" as const,
    ...(existing && !replace
      ? { accountIdentityDigest: existing.accountIdentityDigest }
      : {}),
  };
  const proofArgs: Parameters<typeof readEvidenceDocument> = [
    target.historyUrl,
    proofRequest,
    false,
    false,
    "",
    false,
    isSharedCommercePage(target.historyUrl) ? target.historyUrl : null,
  ];
  const [proof] = await chrome.scripting
    .executeScript({
      target: { tabId },
      func: readEvidenceDocument,
      args: proofArgs,
    })
    .catch(() => []);
  if (proof?.result?.kind !== "profile") {
    message.textContent =
      existing &&
      proof?.result?.kind === "refused" &&
      proof.result.reason === "identity"
        ? "Sign in to the original store account to resume."
        : proof?.result?.kind === "refused" &&
            proof.result.reason === "identity"
          ? "Automatic checks need a recognizable store account. You can still use Ask Pi to review this page."
          : "Couldn’t verify the signed-in account.";
    return;
  }
  const { identity: accountIdentityDigest, previousIdentity } = proof.result;
  if (
    existing &&
    existing.accountIdentityDigest !== accountIdentityDigest &&
    !(replace && previousIdentity === existing.accountIdentityDigest)
  ) {
    message.textContent = "Sign in to the original store account to resume.";
    return;
  }
  const profile =
    existing && !replace
      ? existing
      : browserHistoryProfile.safeParse({
          ...target,
          accountIdentityDigest:
            replace?.accountIdentityDigest ?? accountIdentityDigest,
        }).data;
  if (!profile) {
    message.textContent = changed;
    return;
  }
  if (!(await unchanged(await readState()))) {
    message.textContent = changed;
    return;
  }
  if ("vendorAccount" in target) {
    const detected = await sendToWorker<Detected | null>({
      type: "detect",
      tabId,
    });
    if (!detected || !detectedOrderHistory(detected, target.historyUrl)) {
      message.textContent = changed;
      return;
    }
    const context = await cubby<PageContext>(state.connection, "context", {
      body: contextRequest(detected),
      expectedGrantId: grantId,
    });
    if (
      !context.ok ||
      context.body.vendorAccount?.shortcode !== target.vendorAccount
    ) {
      message.textContent =
        "The Cubby account for this store could not be verified.";
      return;
    }
  }
  const outcome = await updateOrderHistoryProfile(
    grantId,
    profile,
    existing && !replace ? "resume" : "enroll",
    async (current) => {
      if (!proof?.documentId || !(await unchanged(current))) return false;
      // Hydration can switch accounts without changing the active tab or URL.
      const [latest] = await chrome.scripting
        .executeScript({
          target: { tabId, documentIds: [proof.documentId] },
          func: readEvidenceDocument,
          args: proofArgs,
        })
        .catch(() => []);
      return (
        latest?.result?.kind === "profile" &&
        latest.result.identity === accountIdentityDigest &&
        latest.result.previousIdentity === previousIdentity &&
        (await unchanged(await readState()))
      );
    },
    replace ? accountIdentityDigest : previousIdentity,
    replace,
  );
  message.textContent = {
    busy: "A check is in progress. Try again when it finishes.",
    updated: replace
      ? "Order history saved. Your pause setting is unchanged."
      : existing
        ? "Account verified for eligible checks."
        : "Order checks enabled.",
    enrolled: "This account is already enrolled.",
    limit: "You can enable checks for up to 20 accounts.",
    changed,
  }[outcome];
  await render();
}

async function renderOrderHistoryControls(
  state: ExtensionState,
  grantId: string | null,
  ready: boolean,
  signal: AbortSignal,
) {
  const section = byId("order-history-profiles");
  section.hidden = !grantId;
  if (!grantId) {
    byId("order-history-message").textContent = "";
    return;
  }
  const profiles = await orderEnrollments(grantId);
  const access = await Promise.all(
    profiles.map(async (profile) => {
      const status = await orderCheckAccess(grantId, state, profile);
      // Revoking host access must not hide a saved pause or prevent a new one.
      const paused =
        status === "verification_paused" ||
        (status !== "eligible" &&
          (await evidencePaused(grantId, profile.accountIdentityDigest)));
      return { status, paused };
    }),
  );
  if (signal.aborted) return;
  const list = byId("order-history-controls");
  list.replaceChildren();
  const info = page;
  const trustedInfo =
    ready &&
    info &&
    info.grantId === grantId &&
    info.connKey === connectionKeyOf(state.connection, grantId) &&
    !isDenied(info.url, state) &&
    (info.contextState === "matched" || info.contextState === "unmatched")
      ? info
      : null;
  const trustedAccount = trustedInfo?.context?.vendorAccount ?? null;
  const candidate =
    trustedInfo &&
    trustedAccount &&
    detectedOrderHistory(trustedInfo.detected, trustedInfo.url)
      ? orderHistoryPage.safeParse({
          vendorAccount: trustedAccount.shortcode,
          historyUrl: trustedInfo.url,
        })
      : null;
  const target = candidate?.success ? candidate.data : null;
  const button = (label: string, action: () => Promise<void>) => {
    const control = element("button", { className: "secondary", text: label });
    control.type = "button";
    // Refresh detaches listeners before the asynchronous profile read
    // replaces these buttons. Don't leave a clickable control without a handler.
    signal.addEventListener(
      "abort",
      () => {
        control.disabled = true;
      },
      { once: true },
    );
    control.addEventListener(
      "click",
      () => {
        control.disabled = true;
        void action()
          .catch(() => {
            byId("order-history-message").textContent =
              "Couldn’t update order checks. Try again.";
          })
          .finally(() => {
            control.disabled = signal.aborted;
          });
      },
      { signal },
    );
    return control;
  };
  for (const [index, profile] of profiles.entries()) {
    const row = element("div", { className: "actions" });
    const change = async (action: "pause" | "revoke") => {
      const result = await updateOrderHistoryProfile(grantId, profile, action);
      byId("order-history-message").textContent =
        result !== "updated"
          ? "This enrollment changed. Check its current status."
          : action === "pause"
            ? "Order checks paused for this account."
            : "Order checks stopped for this account.";
      await render();
    };
    const previous = "origin" in profile;
    if (previous) {
      row.append(
        element("span", {
          text: displayDomain(profile.origin) + " · Saved sign-in",
        }),
      );
    } else {
      const vendorName =
        trustedAccount?.shortcode === profile.vendorAccount
          ? trustedAccount.vendorName.trim()
          : "";
      row.append(
        link(
          profile.historyUrl,
          (vendorName || displayDomain(profile.historyUrl)) + " order history",
        ),
      );
    }
    if (
      previous &&
      target &&
      trustedInfo &&
      new URL(target.historyUrl).origin === profile.origin &&
      !profiles.some(
        (entry) =>
          "vendorAccount" in entry &&
          entry.vendorAccount === target.vendorAccount,
      )
    ) {
      row.append(
        button("Use this order history", () =>
          proveOrderHistory(trustedInfo, grantId, target, profile),
        ),
      );
    }
    const status = access[index]?.status;
    if (status === "denied" || status === "permission_missing") {
      row.append(
        element("span", {
          text:
            status === "denied"
              ? "This site is blocked in Capture settings."
              : "Allow site access in Chrome to check this account.",
        }),
      );
    }
    if (access[index]?.paused) {
      row.append(element("span", { text: "Order checks paused" }));
      if (previous && status === "verification_paused") {
        row.append(
          button("Verify this account", async () => {
            if (!info || URL.parse(info.url)?.origin !== profile.origin) {
              byId("order-history-message").textContent =
                "Open the original signed-in store account to resume.";
              return;
            }
            await proveOrderHistory(
              info,
              grantId,
              { historyUrl: info.url, origin: profile.origin },
              profile,
            );
          }),
        );
      } else if (
        info &&
        !previous &&
        status === "verification_paused" &&
        target?.historyUrl === profile.historyUrl &&
        target.vendorAccount === profile.vendorAccount
      ) {
        row.append(
          button("Verify this account", () =>
            proveOrderHistory(info, grantId, target, profile),
          ),
        );
      }
    } else {
      if (!previous && ready && status === "eligible") {
        row.append(
          button("Check this account", async () => {
            const status = byId("order-history-message");
            const progress = document.createTextNode("Checking this account…");
            status.replaceChildren(progress);
            const result = await sendToWorker<number | null>({
              type: "check-now",
              grantId,
              history: profile,
            });
            if (
              (await readState()).config?.config.grant.id !== grantId ||
              status.firstChild !== progress
            )
              return;
            status.textContent =
              result === null
                ? "Couldn’t confirm this check. Try again."
                : result
                  ? "See Recent activity for the result."
                  : "No new check started for this account.";
          }),
        );
      }
      row.append(
        button("Pause checks for this account", () => change("pause")),
      );
    }
    row.append(button("Stop checking", () => change("revoke")));
    list.append(row);
  }
  if (
    info &&
    target &&
    !profiles.some(
      (entry) =>
        "vendorAccount" in entry &&
        entry.vendorAccount === target.vendorAccount,
    )
  ) {
    const sameStore = profiles.some(
      (entry) =>
        ("origin" in entry
          ? entry.origin
          : new URL(entry.historyUrl).origin) ===
        new URL(target.historyUrl).origin,
    );
    list.append(
      button(
        sameStore ? "Add another account" : "Enable checks for this account",
        () => proveOrderHistory(info, grantId, target),
      ),
    );
  }
}

async function renderEvidenceControls(
  state: ExtensionState,
  currentGrantId: string | null,
  liveReady: boolean,
  version: number,
  signal: AbortSignal,
) {
  if (!supportsBrowserEvidence) return;
  void renderHandoff(currentGrantId, signal);
  await renderOrderHistoryControls(state, currentGrantId, liveReady, signal);
  if (signal.aborted) return;
  const status = byId("check-now-status");
  if (discoveryCheck?.grantId !== currentGrantId) {
    discoveryCheck = null;
    status.textContent = "";
  }
  byId("check-now-row").hidden = !currentGrantId;
  if (currentGrantId) {
    const check = byId<HTMLButtonElement>("check-now");
    check.disabled = !liveReady || !!discoveryCheck?.pending;
    check.addEventListener(
      "click",
      () => {
        if (discoveryCheck?.pending) return;
        const attempt = { grantId: currentGrantId, pending: true };
        discoveryCheck = attempt;
        check.disabled = true;
        status.textContent = "Checking for work…";
        void sendToWorker<number | null>({
          type: "check-now",
          grantId: currentGrantId,
        })
          .catch(() => null)
          .then((count) => {
            if (discoveryCheck !== attempt) return;
            attempt.pending = false;
            status.textContent =
              count === null
                ? "Couldn’t reach Capture."
                : count
                  ? "See Recent activity for the result."
                  : "No new check started.";
            return render();
          });
      },
      { signal },
    );
  }
  const pauses = byId("tracking-pauses");
  pauses.replaceChildren();
  pauses.hidden = true;
  const tracking = byId("tracking-sites");
  const trackingControls = byId("tracking-controls");
  const trackingSiteList = byId("tracking-site-list");
  tracking.hidden = !currentGrantId;
  if (trackingSiteList.dataset.grant !== currentGrantId) {
    trackingControls.replaceChildren();
    trackingControls.hidden = true;
    trackingSiteList.replaceChildren();
    trackingSiteList.dataset.grant = currentGrantId ?? "";
  }
  if (currentGrantId) {
    const { enabled, packagesPaused, sites } = await carrierEligibility(
      currentGrantId,
      state,
    );
    if (signal.aborted || version !== revision) return;
    trackingControls.hidden = !enabled.length && !packagesPaused;
    if (trackingControls.hidden) {
      trackingControls.replaceChildren();
    } else {
      const selected =
        enabled.map(carrierLabel).join(", ") || "No sites selected";
      const label =
        trackingControls.querySelector("span") ??
        element("span", { className: "muted" });
      label.textContent = packagesPaused
        ? "Package checks paused (" + selected + ")"
        : "Selected sites · " + selected;
      // Check now and storage events can refresh the page mid-press.
      // Replace the button only when the grant or the action changes.
      const action = packagesPaused
        ? "Resume package checks"
        : "Pause package checks";
      if (trackingControls.querySelector("button")?.textContent !== action) {
        const toggle = element("button", {
          className: "secondary",
          text: action,
        });
        toggle.type = "button";
        toggle.addEventListener("click", () => {
          if (
            !toggle.isConnected ||
            trackingSiteList.dataset.grant !== currentGrantId
          )
            return;
          toggle.disabled = true;
          void setParcelChecksPaused(currentGrantId, !packagesPaused)
            .then(() => render())
            .catch(() => {
              toggle.disabled = false;
            });
        });
        trackingControls.replaceChildren(label, toggle);
      }
    }
    // Keep keyboard focus across storage updates. Listeners stay with the
    // controls for this grant and disappear when its list is replaced.
    for (const site of carrierSites) {
      let box = trackingSiteList.querySelector<HTMLInputElement>(
        `input[value="${site}"]`,
      );
      if (!box) {
        const label = element("label");
        box = element("input");
        box.type = "checkbox";
        box.value = site;
        box.addEventListener("change", () => {
          const selected = Array.from(
            trackingSiteList.querySelectorAll<HTMLInputElement>(
              "input:checked",
            ),
            (input) => input.value,
          );
          if (trackingSiteList.dataset.grant === currentGrantId)
            void chrome.storage.local.set({
              ["parcelReview:" + currentGrantId]: selected,
            });
        });
        label.append(box, " " + carrierLabel(site));
        trackingSiteList.append(label);
      }
      box.checked = enabled.includes(site);
    }

    for (const { site, origin, status } of sites) {
      if (
        status === "disabled" ||
        status === "package_paused" ||
        status === "eligible"
      )
        continue;
      const denied = status === "denied";
      const permitted = status !== "permission_missing";
      const host = displayDomain(origin);
      const resume = element("button", {
        className: "secondary",
        text: denied
          ? host + " blocked"
          : permitted
            ? "Resume " + host
            : "Allow " + host,
      });
      resume.type = "button";

      resume.disabled = denied;
      resume.addEventListener(
        "click",
        () => {
          void (async () => {
            if (
              !permitted &&
              !(await chrome.permissions.request({ origins: [origin + "/*"] }))
            )
              return;
            if (
              isDenied(origin, await readState()) ||
              !(await hasHostPermission(origin))
            )
              return;
            await resumeCarrierChecks(currentGrantId, origin);
            await render();
          })();
        },
        { signal },
      );
      const carrier = carrierLabel(site);
      const notice = document.createElement("div");
      notice.append(
        element("strong", { text: carrier + " tracking paused" }),
        element("span", {
          text: denied
            ? "This site is blocked in Capture settings."
            : !permitted
              ? "Allow site access to check incoming packages."
              : "Finish any verification on the " +
                carrier +
                " tracking page. If the tracking page loads normally, choose Resume to restart checks, then Retry parcel in Recent activity for the selected failed check.",
        }),
        resume,
      );
      pauses.append(notice);
      pauses.hidden = false;
    }
  }
}
function renderSignInLink(primaryOrigin: string | null, isDisabled: boolean) {
  signinLink.hidden =
    (BROWSER_TARGET !== "safari" && !primaryOrigin) || isDisabled;
  if (BROWSER_TARGET === "safari") {
    signinLink.href = "cubby://";
    signinLink.textContent = "Open Cubby app to sign in →";
  } else if (primaryOrigin) {
    signinLink.href = new URL("/auth/sign-in", primaryOrigin).href;
    signinLink.textContent = "Sign in to Cubby →";
  }
}

let revision = 0;
async function render() {
  const version = ++revision;
  const state = await readState();
  const session = await readSession();
  const { connection } = state;
  if (version !== revision) return;
  const usable = Boolean(
    connection && !connection.refusedAt && !connection.signedOut,
  );
  const config = state.config?.config ?? null;
  const primaryOrigin = connection?.origin ?? CAPTURE_ORIGINS[0] ?? null;
  const needsSignIn = Boolean(
    !connection || connection.signedOut || (!connection.refusedAt && !config),
  );
  const isDisabled = Boolean(connection?.refusedAt);
  connectPanel.hidden = usable && !!config && !configSyncFailed;
  renderSignInLink(primaryOrigin, isDisabled);
  retrySyncBtn.hidden =
    !connection || isDisabled || (usable && !!config && !configSyncFailed);
  reenableBrowserBtn.hidden = !isDisabled;
  devOriginRow.hidden = !ALLOW_LOCAL_ORIGINS;
  if (
    ALLOW_LOCAL_ORIGINS &&
    document.activeElement !== devOriginInput &&
    connection?.origin
  ) {
    devOriginInput.value = connection.origin;
  }
  byId("settings").hidden = !connection && !ALLOW_LOCAL_ORIGINS;
  manage.hidden = !primaryOrigin;
  if (primaryOrigin)
    manage.href = new URL(
      "/settings/connections#browser-companion",
      primaryOrigin,
    ).href;
  pauseRow.hidden = !usable || !config;
  if (!pause.disabled) pause.checked = state.paused;
  const liveReady = usable && !state.paused && !!config && !configSyncFailed;
  connectionStatus.classList.toggle("on", liveReady);
  connectionDot.classList.toggle("on", liveReady);
  connectionDot.classList.toggle("warn", usable && state.paused);
  const usableConn = usable && config ? connection : null;
  const currentGrantId = usableConn ? (config?.grant.id ?? null) : null;
  evidenceControls.abort();
  evidenceControls = new AbortController();
  await renderEvidenceControls(
    state,
    currentGrantId,
    liveReady,
    version,
    evidenceControls.signal,
  );
  if (version !== revision) return;
  const currentConnKey = connectionKeyOf(usableConn, currentGrantId);
  activeSearchConnection = usableConn;
  activeSearchGrantId = currentGrantId;
  if (currentConnKey !== lastSearchConnectionKey) {
    resetMemberCachesOnConnectionChange(currentConnKey);
  }
  searchSection.hidden = !usable || !config;
  connectionStatus.textContent = connectionStatusText({
    connection,
    config,
    paused: state.paused,
    offline: configSyncFailed,
    isDisabled,
    needsSignIn,
  });
  account.hidden = !usable || !config;
  account.textContent = config
    ? [connection?.deviceLabel ?? config.grant.deviceLabel, config.member.name]
        .filter(Boolean)
        .join(" · ")
    : "";

  latestSessionActiveRuns = session.activeRuns;
  renderCurrent(state);
  renderActiveRun(state, session);
  renderRecent(state, session);
  await renderAccess(state);
  if (version !== revision) return;
  byId("statement-toggle-row").hidden =
    !usable ||
    !config ||
    state.paused ||
    !page ||
    page.denied ||
    page.contextState === "deferred";
  renderDebugDrawer(state);
  renderUpdater();
}

let updaterStatus: UpdaterStatus | null = null;
let updaterMessage: string | null = null;

function renderUpdater() {
  const banner = byId("update-banner");
  const bannerText = byId("update-banner-text");
  const bannerMsg = byId("update-banner-msg");
  const checkRow = byId("updater-check-row");
  const inlineReload = byId<HTMLButtonElement>("updater-inline-reload");
  const inlineMsg = byId("updater-inline-msg");
  const statusText = byId("updater-status-text");
  const devRow = byId("updater-dev-row");
  const devLabel = byId("updater-dev-label");

  if (!UPDATER_ENABLED || !updaterStatus?.ok) {
    banner.hidden = true;
    checkRow.hidden = true;
    devRow.hidden = true;
    inlineReload.hidden = true;
    inlineMsg.hidden = true;
    return;
  }

  checkRow.hidden = false;
  const hasStaged = Boolean(
    updaterStatus.stagedVersion &&
    updaterStatus.stagedVersion !== updaterStatus.runningVersion,
  );
  banner.hidden = !hasStaged;
  inlineReload.hidden = !hasStaged;
  if (hasStaged) {
    bannerText.textContent = `Update ${updaterStatus.stagedVersion} ready`;
  }
  bannerMsg.hidden = !updaterMessage;
  bannerMsg.textContent = updaterMessage ?? "";
  inlineMsg.hidden = !updaterMessage;
  inlineMsg.textContent = updaterMessage ?? "";

  if (updaterStatus.status === "up_to_date") {
    statusText.textContent = `Up to date (v${updaterStatus.runningVersion})`;
  } else if (updaterStatus.status === "held_local") {
    statusText.textContent = updaterStatus.latestKnownRelease
      ? `Release ${updaterStatus.latestKnownRelease} held by local build`
      : "Holding local build";
  } else if (hasStaged) {
    statusText.textContent = `Update ${updaterStatus.stagedVersion} staged`;
  } else {
    statusText.textContent = updaterStatus.latestKnownRelease
      ? `Latest: ${updaterStatus.latestKnownRelease}`
      : "";
  }

  const isDev = updaterStatus.source === "dev";
  devRow.hidden = !isDev;
  if (isDev) {
    devLabel.textContent = updaterStatus.releaseFloor
      ? `Local build · floor ${updaterStatus.releaseFloor}`
      : "Local build";
  }
}

async function refreshUpdaterStatus() {
  if (!UPDATER_ENABLED) return;
  const res = await sendToWorker<UpdaterStatus | null>({
    type: "updater-status",
  }).catch(() => null);
  updaterStatus = res;
  renderUpdater();
}

let selectedRunActionIds = new Set<string>();
let lastRunProposalKey: string | null = null;
let runActionMessage: {
  runShortcode: string;
  text: string;
  problem: boolean;
} | null = null;
let runActionBusy = false;
let lastRenderedRunSig = "";
const openRunDetails = new Set<string>();
let interventionDraft: { id: string; url: string; note: string } = {
  id: "",
  url: "",
  note: "",
};

function runStatusBadge(status: RunStatusResponse | null): {
  label: string;
  cls: string;
} {
  if (!status) return { label: "Investigating", cls: "pill info" };
  if (status.pendingIntervention)
    return { label: "Needs you", cls: "pill warn" };
  const proposal = status.pendingProposal;
  if (proposal) {
    if (proposal.status === "proposed")
      return { label: "Needs review", cls: "pill warn" };
    if (proposal.status === "reverted")
      return { label: "Reverted", cls: "pill" };
    if (proposal.status === "partially_applied")
      return { label: "Partial", cls: "pill warn" };
    if (proposal.status === "approved")
      return { label: "Applying…", cls: "pill info" };
    if (proposal.status === "applied") {
      return {
        label: proposal.decisionSource === "auto" ? "Auto-applied" : "Applied",
        cls: "pill ok",
      };
    }
    if (proposal.status === "findings_only")
      return { label: "Checked", cls: "pill ok" };
    if (proposal.status === "rejected")
      return { label: "Rejected", cls: "pill" };
    if (proposal.status === "failed")
      return { label: "Failed", cls: "pill problem" };
  }
  if (status.status === "completed") return { label: "Done", cls: "pill ok" };
  if (status.status === "failed")
    return { label: "Failed", cls: "pill problem" };
  if (status.status === "cancelled") return { label: "Cancelled", cls: "pill" };
  if (status.stage === "waiting_for_chrome")
    return { label: "Reading page", cls: "pill info" };
  return { label: "Investigating", cls: "pill info" };
}

type RunProposal = NonNullable<RunStatusResponse["pendingProposal"]>;
type RunIntervention = NonNullable<RunStatusResponse["pendingIntervention"]>;

function syncRunProposalSelection(
  runShortcode: string,
  proposal: RunProposal | null,
) {
  const proposalKey = proposal?.proposalId
    ? `${runShortcode}:${proposal.proposalId}:${proposal.status}`
    : null;
  if (proposalKey && proposalKey !== lastRunProposalKey) {
    lastRunProposalKey = proposalKey;
    const pendingIds = new Set(proposal?.pendingReviewActionIds ?? []);
    selectedRunActionIds = new Set(
      (proposal?.actions ?? [])
        .filter((a) => {
          const isPending =
            proposal?.status === "proposed" &&
            !a.outcomeStatus &&
            (pendingIds.size === 0 || pendingIds.has(a.id));
          return isPending && a.nonFinancial;
        })
        .map((a) => a.id),
    );
  } else if (!proposalKey) {
    lastRunProposalKey = null;
    selectedRunActionIds.clear();
  }
}

function triggerRunUndo(
  runShortcode: string,
  proposalId: string,
  actionIds?: string[],
) {
  if (runActionBusy) return;
  runActionBusy = true;
  runActionMessage = {
    runShortcode,
    text: actionIds?.length ? "Undoing change…" : "Undoing all changes…",
    problem: false,
  };
  void render();
  void sendToWorker<
    { ok: true; result: RunUndoResponse } | { ok: false; message: string }
  >({
    type: "run-undo",
    runShortcode,
    ...(activeSearchGrantId ? { expectedGrantId: activeSearchGrantId } : {}),
    undo: {
      proposalId,
      ...(actionIds?.length ? { actionIds } : {}),
    },
  })
    .catch(() => null)
    .then((res) => {
      runActionBusy = false;
      if (!res?.ok) {
        runActionMessage = {
          runShortcode,
          text: res?.message ?? "Could not undo changes.",
          problem: true,
        };
      } else if (res.result.failedCount > 0 && res.result.undoneCount === 0) {
        runActionMessage = {
          runShortcode,
          text:
            res.result.messages[0] ??
            `Could not revert ${res.result.failedCount} change${res.result.failedCount === 1 ? "" : "s"}.`,
          problem: true,
        };
      } else if (res.result.failedCount > 0) {
        runActionMessage = {
          runShortcode,
          text: `Reverted ${res.result.undoneCount} · ${res.result.failedCount} skipped.`,
          problem: true,
        };
      } else {
        runActionMessage = {
          runShortcode,
          text: `Reverted ${res.result.undoneCount} ${res.result.undoneCount === 1 ? "change" : "changes"}.`,
          problem: false,
        };
      }
      if (res?.ok && res.result.undoneCount > 0) {
        void refreshCurrentPageAfterMutation();
      }
      void pollActiveRunOnce();
      void render();
    });
}

function triggerRunDecision(
  runShortcode: string,
  proposalId: string,
  decision: "approved" | "rejected",
  approvedActionIds?: string[],
) {
  if (runActionBusy) return;
  runActionBusy = true;
  runActionMessage = {
    runShortcode,
    text:
      decision === "approved"
        ? "Applying approved updates…"
        : "Rejecting proposal…",
    problem: false,
  };
  void render();
  void sendToWorker<
    { ok: true; result: RunDecisionResponse } | { ok: false; message: string }
  >({
    type: "run-decision",
    runShortcode,
    ...(activeSearchGrantId ? { expectedGrantId: activeSearchGrantId } : {}),
    decision: {
      proposalId,
      decision,
      ...(approvedActionIds ? { approvedActionIds } : {}),
    },
  })
    .catch(() => null)
    .then((res) => {
      runActionBusy = false;
      runActionMessage = res?.ok
        ? {
            runShortcode,
            text:
              decision === "approved"
                ? `Approved ${res.result.approvedActionIds.length} update(s) — applying…`
                : "Proposal rejected.",
            problem: false,
          }
        : {
            runShortcode,
            text:
              res?.message ??
              (decision === "approved"
                ? "Could not approve updates."
                : "Could not reject proposal."),
            problem: true,
          };
      if (res?.ok && decision === "approved") {
        void refreshCurrentPageAfterMutation();
      }
      void pollActiveRunOnce();
      void render();
    });
}

function buildRunInterventionBox(
  runShortcode: string,
  iv: RunIntervention,
): HTMLElement {
  const grantId = activeSearchGrantId;
  const draft = interventionDraft;
  const ivBox = element("div", { className: "run-intervention-box" });
  const ivInputs = element("div", { className: "run-intervention-inputs" });
  if (iv.kind === "missing_url") {
    const urlInput = element("input");
    urlInput.type = "text";
    urlInput.placeholder = "Paste order URL (optional)";
    urlInput.value = draft.url;
    urlInput.addEventListener("input", () => {
      draft.url = urlInput.value;
    });
    ivInputs.append(urlInput);
  }
  const noteInput = element("input");
  noteInput.type = "text";
  noteInput.placeholder = "Note for Pi (optional)";
  noteInput.value = draft.note;
  noteInput.addEventListener("input", () => {
    draft.note = noteInput.value;
  });
  ivInputs.append(noteInput);
  ivBox.append(ivInputs);

  const ivBtns = element("div", { className: "actions" });
  if (iv.openUrl && isHttpsUrl(iv.openUrl)) {
    const openSiteBtn = element("button", {
      className: "secondary",
      text: "Open site ↗",
    });
    openSiteBtn.type = "button";
    openSiteBtn.addEventListener("click", () => {
      if (iv.openUrl)
        void sendToWorker({ type: "open-url-tab", url: iv.openUrl });
    });
    ivBtns.append(openSiteBtn);
  }
  const sendIv = (action: "continue" | "cancel") => {
    if (
      !iv.interventionId ||
      !iv.taskId ||
      runActionBusy ||
      !grantId ||
      grantId !== activeSearchGrantId ||
      draft !== interventionDraft
    )
      return;
    const submittedUrl =
      action === "continue" && iv.kind === "missing_url"
        ? draft.url.trim()
        : "";
    const submittedNote = draft.note.trim();
    if (submittedUrl && !isHttpsUrl(submittedUrl)) {
      runActionMessage = {
        runShortcode,
        text: "Enter a valid HTTPS page URL or clear the field.",
        problem: true,
      };
      void render();
      return;
    }
    runActionBusy = true;
    runActionMessage = {
      runShortcode,
      text: action === "continue" ? "Resuming…" : "Skipping wait…",
      problem: false,
    };
    void render();
    void sendToWorker<
      | { ok: true; result: RunInterventionResponse }
      | { ok: false; message: string }
    >({
      type: "run-intervention",
      runShortcode,
      expectedGrantId: grantId,
      intervention: {
        interventionId: iv.interventionId,
        taskId: iv.taskId,
        action,
        ...(submittedUrl ? { url: submittedUrl } : {}),
        ...(submittedNote ? { note: submittedNote } : {}),
      },
    })
      .catch(() => null)
      .then((res) => {
        runActionBusy = false;
        if (draft !== interventionDraft || grantId !== activeSearchGrantId) {
          void render();
          return;
        }
        const accepted =
          res?.ok && res.result.accepted && res.result.action === action;
        runActionMessage = accepted
          ? {
              runShortcode,
              text:
                action === "continue"
                  ? "Resumed investigation."
                  : "Skipped wait.",
              problem: false,
            }
          : {
              runShortcode,
              text:
                res && !res.ok
                  ? res.message
                  : "Could not confirm the response.",
              problem: true,
            };
        void pollActiveRunOnce();
        void render();
      });
  };
  const contBtn = element("button", { text: "Continue" });
  contBtn.type = "button";
  contBtn.disabled = runActionBusy;
  contBtn.addEventListener("click", () => sendIv("continue"));
  const cancelBtn = element("button", {
    className: "secondary",
    text: "Skip wait",
  });
  cancelBtn.type = "button";
  cancelBtn.disabled = runActionBusy;
  cancelBtn.addEventListener("click", () => sendIv("cancel"));
  ivBtns.append(contBtn, cancelBtn);
  ivBox.append(ivBtns);
  return ivBox;
}

function appendSidePanelProposal(
  card: HTMLElement,
  runShortcode: string,
  origin: string,
  status: RunStatusResponse | null,
  proposal: RunProposal,
) {
  const pendingSet = new Set(proposal.pendingReviewActionIds ?? []);
  const isPendingAction = (a: RunProposal["actions"][number]) =>
    proposal.status === "proposed" &&
    !a.outcomeStatus &&
    (pendingSet.size === 0 || pendingSet.has(a.id));
  const canDecide =
    proposal.status === "proposed" &&
    status?.status === "running" &&
    Boolean(proposal.proposalId);
  const pendingActions = proposal.actions.filter(isPendingAction);
  const canApproveInline =
    canDecide &&
    !proposal.hasFinancialActions &&
    pendingActions.some((a) => a.nonFinancial);

  const list = element("ul", { className: "run-action-list" });
  for (const action of proposal.actions) {
    const li = element("li", { className: "run-action-row" });
    const pending = isPendingAction(action);
    if (pending && canDecide) {
      const cb = element("input", { className: "run-action-check" });
      cb.type = "checkbox";
      cb.disabled = !canApproveInline || !action.nonFinancial || runActionBusy;
      cb.checked =
        canApproveInline &&
        action.nonFinancial &&
        selectedRunActionIds.has(action.id);
      cb.addEventListener("change", () => {
        if (cb.checked) selectedRunActionIds.add(action.id);
        else selectedRunActionIds.delete(action.id);
        lastRenderedRunSig = "";
        void render();
      });
      li.append(cb);
    } else {
      const iconCls =
        action.outcomeStatus === "applied"
          ? "run-action-icon ok"
          : action.outcomeStatus === "failed"
            ? "run-action-icon problem"
            : "run-action-icon muted";
      const iconGlyph =
        action.outcomeStatus === "applied"
          ? "✓"
          : action.outcomeStatus === "undone"
            ? "↩"
            : action.outcomeStatus === "failed"
              ? "!"
              : "·";
      li.append(element("span", { className: iconCls, text: iconGlyph }));
    }

    const body = element("div", { className: "run-action-body" });
    const head = element("div", { className: "run-action-head" });
    head.append(
      element("span", { className: "run-action-title", text: action.label }),
    );
    if (
      action.outcomeStatus === "applied" &&
      action.reversible &&
      proposal.proposalId
    ) {
      const pid = proposal.proposalId;
      const undoBtn = element("button", {
        className: "secondary run-mini-btn",
        text: "Undo",
      });
      undoBtn.type = "button";
      undoBtn.disabled = runActionBusy;
      undoBtn.addEventListener("click", () =>
        triggerRunUndo(runShortcode, pid, [action.id]),
      );
      head.append(undoBtn);
    }
    body.append(head);

    const subParts: string[] = [];
    if (action.outcomeDetail) subParts.push(action.outcomeDetail);
    else if (action.rationale) subParts.push(action.rationale);
    if (action.landedCostAttribution) subParts.push("Includes shipping/tax");
    if (pending && !action.nonFinancial) subParts.push("Review in Cubby web");
    if (subParts.length) {
      body.append(
        element("span", {
          className: "run-action-sub",
          text: subParts.join(" · "),
        }),
      );
    }
    if (action.entityShortcode) {
      body.append(
        link(
          new URL("/" + action.entityShortcode, origin).href,
          `${action.entityShortcode} ↗`,
          "order-link",
        ),
      );
    }
    li.append(body);
    list.append(li);
  }
  card.append(list);

  if (canDecide && proposal.hasFinancialActions) {
    card.append(
      element("p", {
        className: "run-notice",
        text: "Includes financial changes — review & approve in Cubby web.",
      }),
    );
  }
  if (canDecide && proposal.proposalId) {
    const pid = proposal.proposalId;
    const decideRow = element("div", { className: "actions" });
    if (canApproveInline) {
      const approveBtn = element("button", {
        text: `Approve (${selectedRunActionIds.size})`,
      });
      approveBtn.type = "button";
      approveBtn.disabled = runActionBusy || selectedRunActionIds.size === 0;
      approveBtn.addEventListener("click", () => {
        if (selectedRunActionIds.size > 0) {
          triggerRunDecision(runShortcode, pid, "approved", [
            ...selectedRunActionIds,
          ]);
        }
      });
      decideRow.append(approveBtn);
    }
    const rejectBtn = element("button", {
      className: "secondary",
      text: "Reject",
    });
    rejectBtn.type = "button";
    rejectBtn.disabled = runActionBusy;
    rejectBtn.addEventListener("click", () =>
      triggerRunDecision(runShortcode, pid, "rejected"),
    );
    decideRow.append(rejectBtn);
    card.append(decideRow);
  }
}

function buildRunDetailsDrawer(
  key: string,
  label: string,
  count: number,
  items: HTMLElement[],
): HTMLElement {
  const d = element("details", { className: "run-sub-details" });
  d.open = openRunDetails.has(key);
  d.addEventListener("toggle", () => {
    if (d.open) openRunDetails.add(key);
    else openRunDetails.delete(key);
  });
  const sum = element("summary");
  sum.append(
    `${label} `,
    element("span", { className: "count-chip", text: String(count) }),
  );
  const list = element("ul", { className: "run-flat-list" });
  list.append(...items);
  d.append(sum, list);
  return d;
}

function appendSidePanelDetails(
  card: HTMLElement,
  status: RunStatusResponse,
  proposal: RunProposal | null,
) {
  const steps = status.steps ?? [];
  if (steps.length > 0) {
    card.append(
      buildRunDetailsDrawer(
        "steps",
        "Pages observed",
        steps.length,
        steps.map((step) => {
          const li = element("li");
          const main = element("div", { className: "run-step-main" });
          main.append(
            element("span", {
              className: "run-step-title",
              text: step.title || displayDomain(step.url) || step.url,
            }),
            element("span", { className: "run-step-url", text: step.url }),
          );
          const pillCls =
            step.status === "completed"
              ? "pill ok"
              : step.status === "failed" || step.status === "expired"
                ? "pill problem"
                : "pill info";
          li.append(
            main,
            element("span", { className: pillCls, text: step.status }),
          );
          return li;
        }),
      ),
    );
  }
  const findings = proposal?.findings ?? [];
  if (findings.length > 0) {
    card.append(
      buildRunDetailsDrawer(
        "findings",
        "Findings",
        findings.length,
        findings.map((finding) => {
          const li = element("li");
          const main = element("div", { className: "run-step-main" });
          main.append(
            element("span", {
              className: "run-step-title",
              text: finding.title,
            }),
            element("p", {
              className: "run-finding-detail",
              text: finding.detail,
            }),
          );
          const pillCls =
            finding.severity === "gap"
              ? "pill warn"
              : finding.severity === "warning"
                ? "pill problem"
                : "pill";
          li.append(
            main,
            element("span", {
              className: pillCls,
              text: finding.missingOrderId
                ? `#${finding.missingOrderId}`
                : finding.severity,
            }),
          );
          return li;
        }),
      ),
    );
  }
  const screenshots = status.screenshots ?? [];
  if (screenshots.length > 0) {
    card.append(
      buildRunDetailsDrawer(
        "screenshots",
        "Screenshots",
        screenshots.length,
        screenshots.map((shot) => {
          const li = element("li");
          const main = element("div", { className: "run-step-main" });
          main.append(
            element("span", {
              className: "run-step-title",
              text: shot.title || displayDomain(shot.pageUrl) || "Screenshot",
            }),
            element("span", {
              className: "run-step-url",
              text: shot.note || shot.pageUrl,
            }),
          );
          li.append(
            main,
            element("span", { className: "pill ok", text: "attached" }),
          );
          return li;
        }),
      ),
    );
  }
}

function buildRunActionBar(options: {
  run: NonNullable<SessionState["activeRun"]>;
  origin: string;
  status: RunStatusResponse | null;
  proposal: RunProposal | null;
  iv: RunIntervention | null;
  canAttachScreenshot: boolean;
}): HTMLElement {
  const { run, origin, status, proposal, iv, canAttachScreenshot } = options;
  const reversibleIds = (proposal?.actions ?? [])
    .filter((a) => a.outcomeStatus === "applied" && a.reversible)
    .map((a) => a.id);
  const actions = element("div", { className: "actions" });
  const runHref = new URL(status?.runUrl ?? run.runUrl, origin).href;
  if (hasSidePanelApi && !sidePanelOpen) {
    const openPanelBtn = element("button", { text: "Open Side Panel" });
    openPanelBtn.type = "button";
    openPanelBtn.addEventListener("click", () =>
      openSidePanel(page?.tab.windowId),
    );
    actions.append(openPanelBtn);
  }
  const showGlobalUndo =
    reversibleIds.length > 0 &&
    Boolean(proposal?.proposalId) &&
    (!isSidePanel || reversibleIds.length > 1);
  if (showGlobalUndo && proposal?.proposalId) {
    const pid = proposal.proposalId;
    const undoAllBtn = element("button", {
      className: "secondary",
      text:
        reversibleIds.length === 1
          ? "Undo"
          : `Undo all (${reversibleIds.length})`,
    });
    undoAllBtn.type = "button";
    undoAllBtn.disabled = runActionBusy;
    undoAllBtn.addEventListener("click", () =>
      triggerRunUndo(run.runShortcode, pid),
    );
    actions.append(undoAllBtn);
  }
  if (canAttachScreenshot && page?.tab.id !== undefined) {
    const tabId = page.tab.id;
    const shotBtn = element("button", {
      className: "secondary",
      text: "Attach screenshot",
    });
    shotBtn.type = "button";
    shotBtn.disabled = runActionBusy;
    shotBtn.addEventListener("click", () => {
      if (runActionBusy) return;
      runActionBusy = true;
      runActionMessage = {
        runShortcode: run.runShortcode,
        text: "Attaching screenshot…",
        problem: false,
      };
      void render();
      void sendToWorker<
        | { ok: true; result: RunScreenshotResponse }
        | { ok: false; message: string }
      >({
        type: "run-screenshot",
        runShortcode: run.runShortcode,
        tabId,
        ...(activeSearchGrantId
          ? { expectedGrantId: activeSearchGrantId }
          : {}),
      })
        .catch(() => null)
        .then((res) => {
          runActionBusy = false;
          runActionMessage = res?.ok
            ? {
                runShortcode: run.runShortcode,
                text: "Screenshot attached to run.",
                problem: false,
              }
            : {
                runShortcode: run.runShortcode,
                text: res?.message ?? "Could not attach screenshot.",
                problem: true,
              };
          void pollActiveRunOnce();
          void render();
        });
    });
    actions.append(shotBtn);
  }
  if (!isSidePanel && iv?.openUrl && isHttpsUrl(iv.openUrl)) {
    actions.append(link(iv.openUrl, "Open site ↗", "button-link secondary"));
  }
  actions.append(
    link(
      runHref,
      proposal?.status === "proposed" ? "Review in Cubby ↗" : "Cubby ↗",
      "entity-link",
    ),
  );
  return actions;
}

function buildRunSwitcher(
  session: SessionState,
  activeShortcode: string,
): HTMLElement {
  const switcher = element("div", { className: "run-switcher" });
  for (const item of session.activeRuns) {
    const itemStatus = liveRunStatusByCode.get(item.runShortcode);
    const isSelected = item.runShortcode === activeShortcode;
    const tabBtn = element("button", {
      className: isSelected ? "run-tab active" : "run-tab",
    });
    tabBtn.type = "button";
    const dotCls =
      itemStatus?.pendingProposal?.status === "proposed" ||
      itemStatus?.pendingIntervention
        ? "run-tab-dot warn"
        : itemStatus?.status === "completed" || item.terminal
          ? "run-tab-dot done"
          : "run-tab-dot live";
    tabBtn.append(element("span", { className: dotCls }));
    if (item.imageUrl && isHttpsUrl(item.imageUrl)) {
      const tabThumb = element("img", { className: "run-tab-thumb" });
      tabThumb.alt = "";
      tabThumb.referrerPolicy = "no-referrer";
      tabThumb.src = item.imageUrl;
      tabThumb.addEventListener("error", () => tabThumb.remove());
      tabBtn.append(tabThumb);
    }
    tabBtn.append(
      element("span", {
        className: "run-tab-label",
        text: item.targetLabel || item.runShortcode,
      }),
    );
    tabBtn.addEventListener("click", () => {
      if (isSelected) return;
      liveRunStatus = liveRunStatusByCode.get(item.runShortcode) ?? null;
      lastRenderedRunSig = "";
      void sendToWorker({
        type: "select-active-run",
        runShortcode: item.runShortcode,
      }).then(() => {
        void render();
        void pollActiveRunOnce();
      });
    });
    switcher.append(tabBtn);
  }
  return switcher;
}

function appendRunProgress(
  card: HTMLElement,
  status: RunStatusResponse | null,
) {
  const scope = status?.reconciliation;
  const saved = status?.savedOrders;
  if (!scope && !saved) return;
  const progress = element("div", { className: "run-summary run-progress" });
  if (scope) {
    const { from, to } = scope;
    const mode = scope.mode === "refresh_all" ? "Refresh all" : "Fill gaps";
    let dates = "";
    if (from && to) dates = `${from} to ${to}`;
    else if (from) dates = `From ${from}`;
    else if (to) dates = `Through ${to}`;
    progress.append(
      element("div", { text: dates ? `${mode} · ${dates}` : mode }),
    );
  }
  if (saved) {
    const orders = saved.total === 1 ? "order" : "orders";
    const text =
      saved.total === 0
        ? "No saved orders in this selection"
        : `${saved.loaded} of ${saved.total} saved ${orders} loaded`;
    progress.append(element("div", { text }));
    const details = saved.storeDetails;
    if (details && details.total > 0) {
      const unit = details.total === 1 ? "order detail" : "order details";
      progress.append(
        element("div", {
          text: `${details.opened} of ${details.total} store ${unit} opened`,
        }),
      );
    }
  }
  card.append(progress);
}

function buildRunSummaryElement(
  run: SessionState["activeRuns"][number],
  subtitle: string,
): HTMLElement {
  if (run.imageUrl && isHttpsUrl(run.imageUrl)) {
    const summaryRow = element("div", { className: "run-summary-row" });
    const runThumb = element("img", { className: "run-thumb" });
    runThumb.alt = "";
    runThumb.referrerPolicy = "no-referrer";
    runThumb.src = run.imageUrl;
    runThumb.addEventListener("error", () => runThumb.remove());
    summaryRow.append(
      runThumb,
      element("p", { className: "run-summary", text: subtitle }),
    );
    return summaryRow;
  }
  return element("p", { className: "run-summary", text: subtitle });
}

function buildRunHeader(
  run: NonNullable<SessionState["activeRun"]>,
  origin: string,
  status: RunStatusResponse | null,
) {
  const badge = runStatusBadge(status);
  const header = element("div", { className: "run-header" });
  const titleWrap = element("div", { className: "run-title" });
  titleWrap.append(
    element("span", { className: badge.cls, text: badge.label }),
    link(
      new URL(status?.runUrl ?? run.runUrl, origin).href,
      run.targetLabel,
      "run-target",
    ),
  );
  const dismiss = element("button", {
    className: "secondary run-dismiss",
    text: "Dismiss",
  });
  dismiss.type = "button";
  dismiss.addEventListener("click", () => {
    liveRunStatusByCode.delete(run.runShortcode);
    lastRunProposalStatusByCode.delete(run.runShortcode);
    if (liveRunStatus?.runShortcode === run.runShortcode) {
      liveRunStatus = null;
    }
    if (runActionMessage?.runShortcode === run.runShortcode) {
      runActionMessage = null;
    }
    lastRenderedRunSig = "";
    lastRunProposalKey = null;
    selectedRunActionIds.clear();
    void sendToWorker({
      type: "dismiss-active-run",
      runShortcode: run.runShortcode,
    }).then(() => {
      void render();
      void pollActiveRunOnce();
    });
  });
  header.append(titleWrap, dismiss);
  return header;
}

function canAttachScreenshotToRun(state: ExtensionState): boolean {
  return Boolean(
    (isSidePanel || !hasSidePanelApi) &&
    !state.paused &&
    page &&
    !page.denied &&
    page.tab.id !== undefined &&
    !page.detected?.challenge &&
    !page.detected?.multiRecord,
  );
}

function renderActiveRun(state: ExtensionState, session: SessionState) {
  const section = byId("active-run-section");
  const card = byId("active-run");
  const run = session.activeRun;
  const origin = state.connection?.origin;
  if (
    !run ||
    !origin ||
    state.connection?.refusedAt ||
    state.connection?.signedOut ||
    !state.config
  ) {
    section.hidden = true;
    card.replaceChildren();
    lastRenderedRunSig = "";
    lastRunProposalKey = null;
    selectedRunActionIds.clear();
    return;
  }
  section.hidden = false;

  const status =
    liveRunStatusByCode.get(run.runShortcode) ??
    (liveRunStatus?.runShortcode === run.runShortcode ? liveRunStatus : null);
  const proposal = status?.pendingProposal ?? null;
  syncRunProposalSelection(run.runShortcode, proposal);

  const canAttachScreenshot = canAttachScreenshotToRun(state);
  const msgForRun =
    runActionMessage?.runShortcode === run.runShortcode
      ? runActionMessage
      : null;

  const runsSummary = session.activeRuns.map((r) => ({
    code: r.runShortcode,
    label: r.targetLabel,
    terminal: Boolean(r.terminal),
    status: liveRunStatusByCode.get(r.runShortcode)?.status ?? null,
    proposal:
      liveRunStatusByCode.get(r.runShortcode)?.pendingProposal?.status ?? null,
  }));

  const sig = JSON.stringify({
    grantId: activeSearchGrantId,
    code: run.runShortcode,
    runsSummary,
    status,
    msgForRun,
    runActionBusy,
    sidePanelOpen,
    canAttachScreenshot,
    stale: runPollConsecutiveFailures > 0 || configSyncFailed,
    paused: state.paused,
    pageUrl: canAttachScreenshot ? page?.url : null,
    isSidePanel,
    selected: [...selectedRunActionIds].sort(),
  });
  if (sig === lastRenderedRunSig && card.childElementCount > 0) return;
  lastRenderedRunSig = sig;
  card.replaceChildren();

  if (session.activeRuns.length > 1) {
    card.append(buildRunSwitcher(session, run.runShortcode));
  }

  card.append(buildRunHeader(run, origin, status));

  const subtitle = status?.pendingIntervention
    ? status.pendingIntervention.prompt
    : proposal
      ? proposal.summary
      : status?.summary || status?.stage || `Checking ${run.targetLabel}…`;
  card.append(buildRunSummaryElement(run, subtitle));
  appendRunProgress(card, status);
  if (state.paused || runPollConsecutiveFailures > 0 || configSyncFailed) {
    card.append(
      element("p", {
        className: "case-freshness",
        text: state.paused
          ? "Browser reads paused."
          : "Last reported status · Cubby is unavailable.",
      }),
    );
  }

  const iv = status?.pendingIntervention ?? null;
  if (iv && status?.status === "running") {
    const id = JSON.stringify([
      activeSearchGrantId,
      run.runShortcode,
      iv.taskId,
      iv.interventionId,
    ]);
    if (interventionDraft.id !== id) {
      interventionDraft = { id, url: "", note: "" };
    }
    if (isSidePanel) card.append(buildRunInterventionBox(run.runShortcode, iv));
  }

  if (isSidePanel && proposal && proposal.actions.length > 0) {
    appendSidePanelProposal(card, run.runShortcode, origin, status, proposal);
  }

  if (msgForRun) {
    const statusMsg = element("p", {
      className: msgForRun.problem
        ? "run-status-msg problem"
        : "run-status-msg",
      text: msgForRun.text,
    });
    statusMsg.setAttribute("role", "status");
    card.append(statusMsg);
  }

  card.append(
    buildRunActionBar({
      run,
      origin,
      status,
      proposal,
      iv,
      canAttachScreenshot,
    }),
  );

  if (isSidePanel && status) appendSidePanelDetails(card, status, proposal);
}

let debugSnapshot: DebugSnapshot | null = null;
let debugUrl: string | null = null;
let debugLoading = false;
let latestRenderState: ExtensionState | null = null;

function dedupeDebugImages(
  images: DebugSnapshot["images"],
): { url: string; sources: string[]; width: number; height: number }[] {
  const byKey = new Map<
    string,
    { url: string; sources: Set<string>; width: number; height: number }
  >();
  for (const img of images) {
    const clean = bareUrl(img.url);
    const key = clean ?? img.url;
    const existing = byKey.get(key);
    if (existing) {
      existing.sources.add(img.source);
      if (img.width * img.height > existing.width * existing.height) {
        existing.width = img.width;
        existing.height = img.height;
      }
    } else {
      byKey.set(key, {
        url: clean ?? img.url,
        sources: new Set([img.source]),
        width: img.width,
        height: img.height,
      });
    }
  }
  return [...byKey.values()].map((item) => ({
    url: item.url,
    sources: [...item.sources],
    width: item.width,
    height: item.height,
  }));
}

function shortImageName(url: string): string {
  try {
    const parsed = new URL(url);
    const seg = parsed.pathname.split("/").filter(Boolean).pop();
    return seg || parsed.hostname;
  } catch {
    return url;
  }
}

async function loadDebugSnapshot(force = false) {
  const info = page;
  if (!info || info.denied || info.tab.id === undefined) return;
  if (!force && debugUrl === info.url && debugSnapshot) return;
  if (debugLoading) return;
  debugLoading = true;
  renderDebugBody();
  try {
    debugSnapshot = await sendToWorker<DebugSnapshot | null>({
      type: "inspect-debug",
      tabId: info.tab.id,
    }).catch(() => null);
    debugUrl = info.url;
  } finally {
    debugLoading = false;
    renderDebugBody();
  }
}

function renderDebugBody() {
  const meta = byId("debug-meta");
  const imagesWrap = byId("debug-images-wrap");
  const imagesHeading = byId("debug-images-heading");
  const imagesList = byId("debug-images");
  const evidenceWrap = byId("debug-evidence-wrap");
  const evidenceHeading = byId("debug-evidence-heading");
  const evidencePre = byId("debug-evidence");
  const copyBtn = byId<HTMLButtonElement>("debug-copy");
  meta.replaceChildren();
  imagesList.replaceChildren();

  if (debugLoading) {
    meta.append(
      element("dt", { text: "Status" }),
      element("dd", { text: "Reading page…" }),
    );
    imagesWrap.hidden = true;
    evidenceWrap.hidden = true;
    copyBtn.disabled = true;
    return;
  }
  const snap = debugSnapshot;
  if (!snap) {
    meta.append(
      element("dt", { text: "Status" }),
      element("dd", { text: "Page could not be inspected." }),
    );
    imagesWrap.hidden = true;
    evidenceWrap.hidden = true;
    copyBtn.disabled = true;
    return;
  }
  copyBtn.disabled = false;
  const dedupedImages = dedupeDebugImages(snap.images);
  const counts = snap.navigationDiagnostics;
  const refs = counts?.orderReferences;
  const excluded: [number, string][] = counts
    ? [
        [counts.hidden, "hidden or private"],
        [counts.action, "inactive or action"],
        [counts.otherOrigin, "other origin"],
        [counts.unsafeUrl, "unsupported URL"],
        [counts.changedQuery, "query would change"],
        [counts.currentPage, "current page"],
        [counts.unranked, "duplicate, unlabeled or outside selection"],
        [
          counts.selected - snap.navigationLinkCount,
          "filtered after selection",
        ],
      ]
    : [];
  const rows: [string, string][] = [
    ["Kind", snap.kind],
    ["Pi review", snap.reviewKind],
    [
      "Navigation",
      `${snap.navigationLinkCount} links · ${snap.anchoredLinkCount} located in text`,
    ],
    ...(counts
      ? [
          [
            "Links scanned",
            [
              String(counts.anchors),
              ...excluded
                .filter(([count]) => count > 0)
                .map(([count, label]) => `${count} ${label}`),
            ].join(" · "),
          ] as [string, string],
        ]
      : []),
    ...(snap.kind === "order_list"
      ? [
          [
            "Order rows with Pi links",
            snap.visibleOrderCount
              ? `${snap.linkedOrderCount} of ${snap.visibleOrderCount}`
              : "No unique row links",
          ] as [string, string],
        ]
      : []),
    ...(refs
      ? [
          ["Order numbers in text", String(refs.printed)] as [string, string],
          [
            "Links containing those numbers",
            `${refs.selected} selected · ${refs.otherOrigin} other origin · ${refs.changedQuery} query would change · ${refs.excluded} otherwise excluded`,
          ] as [string, string],
        ]
      : []),
    ...(snap.evidenceAccess
      ? [["Evidence access", snap.evidenceAccess] as [string, string]]
      : []),
    ...(snap.accountProof
      ? [
          [
            "Account proof",
            {
              missing: "No account marker",
              invalid_or_conflicting: "Invalid or conflicting markers",
              changed: "Account changed during read",
              origin: "Origin-bound profile",
              legacy: "Legacy profile only",
              both: "Origin-bound and legacy profiles",
            }[snap.accountProof],
          ] as [string, string],
        ]
      : []),
    ...(snap.orderAccount
      ? [["Account marker", snap.orderAccount] as [string, string]]
      : []),
    [
      "Order ID",
      snap.orderId ??
        (snap.candidateOrderIds.length
          ? `candidates: ${snap.candidateOrderIds.join(", ")}`
          : "—"),
    ],
    ["Canonical", snap.canonicalUrl ?? "—"],
    [
      "Identifiers",
      snap.identifiers.length
        ? snap.identifiers.map((id) => `${id.kind}:${id.value}`).join(", ")
        : "—",
    ],
    [
      "Signals",
      [
        snap.receiptSignals ? "receipt" : null,
        snap.checkoutForm ? "checkout" : null,
        snap.challenge ? "challenge" : null,
        snap.conflictingOrderIds ? "conflicting-ids" : null,
        snap.evidenceGroupCount > 0
          ? `groups:${snap.evidenceGroupCount}`
          : null,
      ]
        .filter(Boolean)
        .join(", ") || "none",
    ],
    [
      "Payload",
      `${snap.compactTextChars.toLocaleString()} chars · ${snap.evidenceBlockCount} blocks · ${snap.evidenceLinkCount} citations · ${snap.evidenceImageCount} line imgs · ${dedupedImages.length} hero`,
    ],
  ];
  const ctx = page?.context;
  const matchLabel = ctx?.purchase
    ? `${ctx.purchase.shortcode} (${ctx.purchase.stage})`
    : ctx?.product
      ? `${ctx.product.shortcode} (${ctx.product.name})`
      : ctx?.recipe
        ? `${ctx.recipe.shortcode} (${ctx.recipe.title})`
        : ctx?.fuzzyProduct
          ? `fuzzy:${ctx.fuzzyProduct.shortcode} (${ctx.fuzzyProduct.name})`
          : ctx?.fuzzyRecipe
            ? `fuzzy:${ctx.fuzzyRecipe.shortcode} (${ctx.fuzzyRecipe.title})`
            : "none";
  rows.push(["Cubby match", matchLabel]);
  for (const [label, value] of rows) {
    meta.append(element("dt", { text: label }), element("dd", { text: value }));
  }

  if (dedupedImages.length) {
    imagesWrap.hidden = false;
    imagesHeading.textContent = `Hero image candidates (${dedupedImages.length})`;
    for (const img of dedupedImages) {
      const dims = img.width && img.height ? `${img.width}×${img.height}` : "—";
      const item = element("li", { className: "debug-image-row" });
      const safeCleanUrl = bareUrl(img.url);
      if (safeCleanUrl && latestRenderState) {
        const thumb = thumbnail(safeCleanUrl, latestRenderState);
        if (thumb) {
          thumb.className = "debug-image-thumb";
          item.append(thumb);
        }
      }
      const infoCol = element("div", { className: "debug-image-info" });
      if (safeCleanUrl) {
        const a = link(
          safeCleanUrl,
          shortImageName(safeCleanUrl),
          "debug-image-name",
        );
        a.title = safeCleanUrl;
        infoCol.append(a);
      } else {
        infoCol.append(
          element("span", {
            className: "debug-image-name",
            text: shortImageName(img.url),
          }),
        );
      }
      infoCol.append(
        element("span", {
          className: "debug-image-meta",
          text: `${img.sources.join(" · ")}${dims !== "—" ? ` · ${dims}` : ""}`,
        }),
      );
      item.append(infoCol);
      imagesList.append(item);
    }
  } else {
    imagesWrap.hidden = true;
  }

  const body = snap.evidencePreview || snap.compactTextPreview;
  if (body) {
    evidenceWrap.hidden = false;
    evidenceHeading.textContent = snap.evidencePreview
      ? `Evidence blocks (${snap.evidenceBlockCount})`
      : `Compact text (${snap.compactTextChars.toLocaleString()} chars)`;
    evidencePre.textContent = body;
  } else {
    evidenceWrap.hidden = true;
  }
}

function renderDebugDrawer(state: ExtensionState) {
  latestRenderState = state;
  const drawer = byId<HTMLDetailsElement>("debug-drawer");
  const usable = Boolean(
    state.connection && !state.connection.refusedAt && !state.paused,
  );
  const show = usable && Boolean(page && !page.denied);
  drawer.hidden = !show;
  if (!show) return;
  handle(drawer, "toggle", () => {
    if (drawer.open) void loadDebugSnapshot();
  });
  handle(byId("debug-refresh"), "click", () => {
    void loadDebugSnapshot(true);
  });
  handle(byId("debug-copy"), "click", () => {
    if (!debugSnapshot) return;
    const copyBtn = byId<HTMLButtonElement>("debug-copy");
    void navigator.clipboard
      .writeText(
        JSON.stringify(
          { ...debugSnapshot, context: page?.context ?? null },
          null,
          2,
        ),
      )
      .then(() => {
        copyBtn.textContent = "Copied";
        setTimeout(() => {
          copyBtn.textContent = "Copy JSON";
        }, 1_500);
      })
      .catch(() => {});
  });
  if (drawer.open) renderDebugBody();
}

function targetsFor(value: string | null): ClipTargets {
  if (!value) return {};
  const [kind, shortcode = ""] = value.split(":");
  return kind === "product"
    ? { targetProductId: shortcode }
    : kind === "project"
      ? { targetProjectId: shortcode }
      : kind === "purchase"
        ? { targetPurchaseId: shortcode }
        : kind === "wishlist"
          ? { wishlistPartyId: shortcode }
          : {};
}

async function renderAccess(state: ExtensionState) {
  const config = state.config?.config;
  const section = byId("access");
  const list = byId("access-list");
  if (!config || !state.connection || state.connection.refusedAt) {
    section.hidden = true;
    return;
  }
  if (await hasBroadAccess()) {
    section.hidden = true;
    list.replaceChildren();
    return;
  }
  const item = element("li", { className: "card access-row" });
  item.append(
    element("span", {
      text: `${BROWSER_NAME} needs site access so Cubby can read pages and run investigations.`,
    }),
  );
  const grant = element("button", { text: "Allow on all sites" });
  grant.type = "button";
  grant.addEventListener("click", () => {
    void chrome.permissions
      .request({ origins: BROAD_ORIGINS })
      .catch(() => false)
      .then((allowed) => {
        if (!allowed)
          showError(`${BROWSER_NAME} access to all sites is still off.`);
        void sendToWorker({ type: "sync-config" }).finally(() => {
          void render();
        });
      });
  });
  item.append(grant);
  section.hidden = false;
  list.replaceChildren(item);
}

const usd = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
});
const dateFormat = new Intl.DateTimeFormat("en-US", {
  year: "numeric",
  month: "short",
  day: "numeric",
});

function money(amount: number | null | undefined) {
  return amount == null || !Number.isFinite(amount) ? null : usd.format(amount);
}

function shortDate(value: string | null) {
  if (!value) return null;
  const date = new Date(
    /^\d{4}-\d{2}-\d{2}$/u.test(value) ? value + "T12:00" : value,
  );
  return Number.isNaN(date.getTime()) ? null : dateFormat.format(date);
}

function outcomeLabel(record: ActivityRecord) {
  if (record.kind === "background" && record.previews?.length)
    return "Preview only";
  if (record.outcome === "failed") return "Not sent";
  if (record.outcome === "refused") return "Refused";
  if (record.outcome === "needs_human") return "Needs you";
  if (record.stage) return STAGE_LABELS[record.stage];
  if (record.outcome === "replayed") return "Already in Cubby";
  return record.outcome === "saved" ? "Saved" : "Sent";
}

const isProblem = (record: ActivityRecord) =>
  ["failed", "refused", "needs_human"].includes(record.outcome) ||
  record.stage === "needs_review";

function thumbnail(imageUrl: string | undefined, state: ExtensionState) {
  if (!imageUrl || !isHttpsUrl(imageUrl)) return null;
  const url = new URL(imageUrl);
  const cubbyHosted =
    state.connection !== null && url.origin === state.connection.origin;
  if (url.search || url.hash || (!cubbyHosted && isDenied(url.href, state)))
    return null;
  const image = element("img", { className: "order-thumb" });
  image.alt = "";
  image.loading = "lazy";
  image.referrerPolicy = "no-referrer";
  image.src = url.href;
  image.addEventListener("error", () => image.remove(), { once: true });
  return image;
}

function activityRow(
  origin: string,
  record: ActivityRecord,
  state: ExtensionState,
) {
  const row = element("li");
  const heading = element("div", { className: "order-heading" });
  const title = element("h3", { className: "order-title", text: record.title });
  if (record.entityShortcode) {
    title.replaceChildren(
      link(new URL("/" + record.entityShortcode, origin).href, record.title),
    );
  }
  heading.append(title);
  if (record.total != null && Number.isFinite(record.total))
    heading.append(
      element("span", {
        className: "order-amount",
        text: usd.format(record.total),
      }),
    );
  const meta = element("div", { className: "order-meta" });
  const when = new Date(record.at);
  if (!Number.isNaN(when.getTime())) {
    const time = element("time", {
      text:
        (record.kind === "clip" ? "Saved " : "Captured ") +
        dateFormat.format(when),
    });
    time.dateTime = record.at;
    meta.append(time);
  }
  if (record.entityShortcode) {
    meta.append(
      link(
        new URL("/" + record.entityShortcode, origin).href,
        record.entityShortcode + " ↗",
        "order-link",
      ),
      link(
        "cubby://entity/" + record.entityShortcode,
        "App",
        "entity-link app-link",
      ),
    );
  } else if (record.orderId)
    meta.append(searchLink(origin, record.orderId, record.orderId + " ↗"));
  const status = element("span", {
    className: "order-status",
    text: outcomeLabel(record),
  });
  status.classList.toggle("problem", isProblem(record));
  const activityScore = displayCompletenessPercent(
    record.completenessScore ?? null,
    (record.openGapCount ?? 0) > 0,
  );
  if (activityScore != null) {
    status.textContent += ` · ${activityScore}% complete`;
  }
  meta.append(status);
  const grantId = state.config?.config.grant.id;
  const resumeParcel = record.entityShortcode;
  // Older builds stored only a display domain and explanation for failed reads.
  const retryCarrier =
    record.retryCarrier !== undefined
      ? record.retryCarrier
      : (record.pausedCarrier ??
        (record.detail.startsWith("Check stopped: ")
          ? carrierSites.find((site) =>
              record.title.startsWith(
                displayDomain(browserCarrierOrigins[site]) + " · ",
              ),
            )
          : undefined));
  if (
    grantId &&
    !state.paused &&
    resumeParcel &&
    record.key === "evidence:" + resumeParcel &&
    (retryCarrier ||
      (record.retryCarrier === undefined &&
        record.detail.startsWith("Tracking paused.")))
  ) {
    const retry = element("button", {
      className: "secondary",
      text: "Retry parcel",
    });
    retry.type = "button";
    const feedback = element("span", { className: "muted" });
    feedback.setAttribute("role", "status");
    const retryParcel = async () => {
      retry.disabled = true;
      const current = await readState();
      if (
        current.config?.config.grant.id !== grantId ||
        current.paused ||
        current.connection?.signedOut ||
        current.connection?.refusedAt
      ) {
        feedback.textContent =
          "Check the current browser connection before retrying.";
        retry.disabled = false;
        return;
      }
      const { sites, enabled, packagesPaused } = await carrierEligibility(
        grantId,
        current,
      );
      // Older activity may lack a site. Only the server can resolve that Run.
      const siteStatus = retryCarrier
        ? sites.find((entry) => entry.site === retryCarrier)?.status
        : undefined;
      const problem =
        !enabled.length || siteStatus === "disabled"
          ? "disabled"
          : packagesPaused
            ? "package_paused"
            : siteStatus;
      if (problem && problem !== "eligible") {
        feedback.textContent = {
          disabled: "Enable the carrier in settings after verification.",
          package_paused:
            "Resume package checks in Capture settings before retrying.",
          denied: "This site is blocked in Capture settings.",
          permission_missing:
            "Allow site access at the top of Capture before retrying.",
          verification_paused:
            "Resume tracking at the top of Capture before retrying.",
        }[problem];
        retry.disabled = false;
        return;
      }
      feedback.textContent = "Checking this parcel…";
      const count = await sendToWorker<number | null>({
        type: "check-now",
        grantId,
        resumeParcel,
      }).catch(() => null);
      feedback.textContent =
        count === null
          ? "Couldn’t reach Capture."
          : count
            ? "See the new check in Recent activity."
            : "No retry started. Check that tracking is enabled and this parcel still needs verification.";
      retry.disabled = !!count;
    };
    retry.addEventListener("click", () => {
      void retryParcel().catch(() => {
        retry.disabled = false;
        feedback.textContent = "Couldn’t read tracking settings.";
      });
    });
    meta.append(retry, feedback);
  }
  row.append(heading, meta);
  if (record.enrichment)
    row.append(
      element("p", { className: "order-enrichment", text: record.enrichment }),
    );
  const previews = record.previews ?? [];
  if (previews.length) {
    const products = element("ul", { className: "order-products" });
    const shown =
      record.kind === "background" ? previews : previews.slice(0, 2);
    for (const product of shown) {
      const item = element("li", { className: "order-item" });
      const image = thumbnail(product.imageUrl, state);
      if (image) item.append(image);
      item.append(
        element("span", { className: "order-item-body", text: product.title }),
      );
      products.append(item);
    }
    row.append(products);
    const count = record.productCount ?? previews.length;
    if (count > shown.length)
      row.append(
        element("p", {
          className: "order-more",
          text: `+${count - shown.length} more`,
        }),
      );
  }
  return row;
}

function percent(score: number | null) {
  if (score == null) return null;
  return Math.max(
    0,
    Math.min(100, Math.round(score <= 1 ? score * 100 : score)),
  );
}

function displayCompletenessPercent(score: number | null, hasGaps: boolean) {
  const value = percent(score);
  // Line and photo work can remain outside the scored purchase checks.
  return hasGaps && value === 100 ? null : value;
}

const plural = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;

function purchaseCheckLabel(check: string): string {
  const key = check.trim();
  if (!key) return "";
  if (Object.hasOwn(purchaseCheckLabels, key)) {
    return purchaseCheckLabels[key as DataCheckOf<"purchase">];
  }
  return sentenceCase(key);
}

function purchaseQualityGapSummary(
  purchase: NonNullable<PageContext["purchase"]>,
): { count: number; text: string } {
  const labels: string[] = [];
  const seen = new Set<string>();
  for (const raw of purchase.openGaps) {
    const key = raw.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const label = purchaseCheckLabel(key);
    if (label) labels.push(label);
  }
  const count = Math.max(purchase.openGapCount, labels.length);
  if (count === 0) return { count: 0, text: "" };
  const head = plural(count, "purchase quality gap", "purchase quality gaps");
  if (labels.length === 0) return { count, text: head };
  const shown = labels.slice(0, MAX_SHOWN_PURCHASE_GAPS);
  const remaining = count - shown.length;
  const details =
    remaining > 0
      ? `${shown.join(", ")}, +${remaining} more`
      : shown.join(", ");
  return { count, text: `${head}: ${details}` };
}

function gapSummary(purchase: NonNullable<PageContext["purchase"]>) {
  return [
    purchase.unlinkedItemCount > 0
      ? plural(
          purchase.unlinkedItemCount,
          "item needs a Product link",
          "items need Product links",
        )
      : "",
    purchase.missingCoverCount > 0
      ? plural(purchase.missingCoverCount, "missing photo", "missing photos")
      : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

let actionOutcomeSeq = 0;
let memoryOutcome: {
  url: string;
  connKey: string | null;
  text: string;
  problem: boolean;
  shortcode: string | null;
} | null = null;
let quickActionPendingUrl: string | null = null;
let busyActionKey: string | null = null;
let statementManualOverrideKey: string | null = null;
let latestSessionActiveRuns: SessionState["activeRuns"] = [];
const recipeMealDrafts = new Map<
  string,
  { date: string; mealType: string; servings: string }
>();

function isTargetRunActive(
  targetKind: "purchase" | "vendor_account" | "product",
  shortcode: string,
): boolean {
  return latestSessionActiveRuns.some((run) => {
    if (
      run.terminal ||
      run.targetKind !== targetKind ||
      run.targetShortcode !== shortcode
    ) {
      return false;
    }
    const status = liveRunStatusByCode.get(run.runShortcode);
    return !status || status.status === "running";
  });
}

let attachmentChoice: { page: PageInfo; attach: boolean } | null = null;

// The popup can redraw while the member is choosing how to fund this Run.
const includedPages = new WeakSet<PageInfo>();

function piActions(
  button: HTMLButtonElement,
  info: PageInfo,
  target: "purchase" | "vendor_account" | "product",
): HTMLElement {
  const group = element("fieldset", { className: "pi-actions" });
  group.append(element("legend", { text: "Ask Pi" }));
  if (
    info.detected &&
    !info.detected.challenge &&
    !info.detected.multiRecord &&
    isHttpsUrl(info.detected.pageUrl) &&
    info.tab.id !== undefined
  ) {
    const label = element("label", { className: "pi-attachment" });
    const input = element("input");
    input.className = "pi-attach-page";
    input.type = "checkbox";
    input.checked =
      attachmentChoice?.page === info ? attachmentChoice.attach : true;
    input.addEventListener("change", () => {
      attachmentChoice = { page: info, attach: input.checked };
    });
    label.append(
      input,
      element("span", {
        text: `Attach this page · ${displayDomain(info.detected.pageUrl)}`,
      }),
    );
    group.append(label);
  }
  if (target !== "product") {
    const label = element("label", {
      className: "pi-scope",
      text: "Reconcile now",
    });
    const mode = element("select");
    mode.className = "pi-mode";
    mode.add(new Option("Fill gaps", "fill_gaps"));
    mode.add(new Option("Refresh all", "refresh_all"));
    label.append(mode);
    group.append(label);
    const funding = element("label", { className: "pi-attachment" });
    const included = element("input");
    included.type = "checkbox";
    included.className = "pi-included-only";
    included.checked = includedPages.has(info);
    included.addEventListener("change", () => {
      if (page !== info || !included.isConnected) return;
      for (const choice of document.querySelectorAll<HTMLInputElement>(
        ".pi-included-only",
      )) {
        choice.checked = included.checked;
      }
      if (included.checked) includedPages.add(info);
      else includedPages.delete(info);
    });
    funding.append(
      included,
      element("span", { text: "Use included credits and plan only" }),
    );
    group.append(funding);
    if (target === "vendor_account") {
      const dates = element("details", { className: "pi-dates" });
      dates.append(element("summary", { text: "Limit order dates" }));
      const field = (name: string) => {
        const label = element("label", { text: name, className: "pi-scope" });
        const date = element("input");
        date.type = "date";
        date.name = name.toLowerCase();
        label.append(date);
        dates.append(label);
        return date;
      };
      const from = field("From"),
        to = field("To");
      dates.append(
        element("p", {
          text: "Includes both dates. A date limit excludes undated orders and detaches this page.",
        }),
      );
      dates.addEventListener("input", () => {
        to.min = from.value;
        from.max = to.value;
        const box = group.querySelector<HTMLInputElement>(".pi-attach-page");
        if (box) {
          box.disabled = !!(from.value || to.value);
          if (box.disabled) box.checked = false;
        }
      });
      group.append(dates);
    }
  }
  group.append(button);
  return group;
}

async function launchInvestigate(options: {
  targetKind: "purchase" | "vendor_account" | "product";
  shortcode: string;
  url?: string;
  imageUrl?: string;
  focusOrderIds?: string[];
  focusPurchaseShortcodes?: string[];
  targetLabel: string;
  button: HTMLButtonElement;
  info: PageInfo;
}) {
  const actionKey = `investigate:${options.targetKind}:${options.shortcode}`;
  if (busyActionKey === actionKey || page !== options.info) return;
  const group = options.button.closest("fieldset");
  const from = group?.querySelector<HTMLInputElement>('[name="from"]');
  const to = group?.querySelector<HTMLInputElement>('[name="to"]');
  if ((from && !from.reportValidity()) || (to && !to.reportValidity())) return;
  const mode = group?.querySelector<HTMLSelectElement>(".pi-mode")?.value;
  const includedOnly =
    group?.querySelector<HTMLInputElement>(".pi-included-only")?.checked ===
    true;
  const attach =
    !from?.value &&
    !to?.value &&
    group?.querySelector<HTMLInputElement>(".pi-attach-page")?.checked === true;
  // Open Chrome's Side Panel synchronously inside the user gesture so the
  // member watches Pi's live steps and approvals without switching tabs.
  openSidePanel(options.info.tab.windowId);
  const reqSeq = ++actionOutcomeSeq;
  const reqConnKey = options.info.connKey;
  busyActionKey = actionKey;
  options.button.disabled = true;
  memoryOutcome = {
    url: options.info.url,
    connKey: reqConnKey,
    text: "Starting Pi investigation…",
    problem: false,
    shortcode: null,
  };
  void render();
  if (attach) {
    const tab = await currentTab();
    if (
      page !== options.info ||
      tab?.id !== options.info.tab.id ||
      tab?.url !== options.info.url ||
      tab.pendingUrl
    ) {
      if (busyActionKey === actionKey) busyActionKey = null;
      if (reqSeq !== actionOutcomeSeq) return;
      memoryOutcome = {
        url: options.info.url,
        connKey: reqConnKey,
        text: "The page changed. Check the current page before attaching it.",
        problem: true,
        shortcode: null,
      };
      await render();
      return;
    }
  }
  void sendToWorker<
    { ok: true; run: InvestigateResponse } | { ok: false; message: string }
  >({
    type: "investigate",
    ...(options.targetKind !== "product" && {
      ...(includedOnly && { includedOnly: true as const }),
      reconciliation: {
        mode: mode === "refresh_all" ? "refresh_all" : "fill_gaps",
        ...(from?.value && { from: from.value }),
        ...(to?.value && { to: to.value }),
      },
    }),
    targetKind: options.targetKind,
    shortcode: options.shortcode,
    ...(attach && options.url ? { url: options.url } : {}),
    ...(attach && options.imageUrl ? { imageUrl: options.imageUrl } : {}),
    ...(attach && options.info.tab.id !== undefined
      ? { tabId: options.info.tab.id }
      : {}),
    ...(attach && options.focusOrderIds?.length
      ? { focusOrderIds: options.focusOrderIds }
      : {}),
    ...(attach && options.focusPurchaseShortcodes?.length
      ? { focusPurchaseShortcodes: options.focusPurchaseShortcodes }
      : {}),
    targetLabel: options.targetLabel,
    ...(options.info.grantId ? { expectedGrantId: options.info.grantId } : {}),
  })
    .catch(() => null)
    .then(async (res) => {
      if (busyActionKey === actionKey) busyActionKey = null;
      options.button.disabled = false;
      if (reqSeq !== actionOutcomeSeq || lastSearchConnectionKey !== reqConnKey)
        return;
      if (!res?.ok) {
        memoryOutcome = {
          url: options.info.url,
          connKey: reqConnKey,
          text: res?.message ?? "Couldn’t start investigation.",
          problem: true,
          shortcode: null,
        };
        await render();
        return;
      }
      memoryOutcome = {
        url: options.info.url,
        connKey: reqConnKey,
        text: `Started ${res.run.runShortcode}.`,
        problem: false,
        shortcode: res.run.runShortcode,
      };
      await render();
      void pollActiveRunOnce();
    });
}

function runDirectClip(options: {
  info: PageInfo;
  destination: ClipDestination;
  intent?: ClipIntent;
  targets?: ClipTargets;
  busyText: string;
  button: HTMLButtonElement;
}) {
  if (options.info.tab.id === undefined) return;
  const actionKey = `clip:${options.destination}:${options.intent ?? ""}:${options.info.url}`;
  if (busyActionKey === actionKey) return;
  const reqSeq = ++actionOutcomeSeq;
  const reqConnKey = options.info.connKey;
  busyActionKey = actionKey;
  options.button.disabled = true;
  memoryOutcome = {
    url: options.info.url,
    connKey: reqConnKey,
    text: options.busyText,
    problem: false,
    shortcode: null,
  };
  void render();
  void sendToWorker<ClipResult>({
    type: "clip",
    tabId: options.info.tab.id,
    destination: options.destination,
    ...(options.intent ? { intent: options.intent } : {}),
    ...(options.targets ? { targets: options.targets } : {}),
    ...(options.info.detected?.pageUrl
      ? { expectedPageUrl: options.info.detected.pageUrl }
      : {}),
    expectedTabUrl: options.info.url,
    ...(options.info.grantId ? { expectedGrantId: options.info.grantId } : {}),
  })
    .catch(() => null)
    .then(async (outcome) => {
      if (busyActionKey === actionKey) busyActionKey = null;
      if (reqSeq !== actionOutcomeSeq || lastSearchConnectionKey !== reqConnKey)
        return;
      memoryOutcome = outcome?.ok
        ? {
            url: options.info.url,
            connKey: reqConnKey,
            text: clipSummary(outcome.response),
            problem:
              outcome.response.stage === "needs_review" ||
              outcome.response.reviewReasons.length > 0,
            shortcode: outcome.response.entity?.shortcode ?? null,
          }
        : {
            url: options.info.url,
            connKey: reqConnKey,
            text: outcome?.message ?? "Couldn’t save this page.",
            problem: true,
            shortcode: null,
          };
      if (outcome?.ok) await loadContext(options.info);
      await render();
    });
}

function addFact(
  grid: HTMLElement,
  label: string,
  value: string | HTMLElement,
  tone?: "pos" | "warn",
) {
  grid.append(element("span", { className: "fact-k", text: label }));
  const cell = element("span", {
    className: tone ? `fact-v ${tone}` : "fact-v",
  });
  if (typeof value === "string") cell.textContent = value;
  else cell.append(value);
  grid.append(cell);
}

function formatStockLocations(
  product: NonNullable<PageContext["product"]>,
): string | null {
  const locs = product.stockLocations ?? [];
  if (locs.length > 0) {
    return locs
      .map((loc) => {
        const unit =
          loc.unit && !/^(?:each|count|unit|units|item|items)$/iu.test(loc.unit)
            ? ` ${loc.unit}`
            : "";
        return loc.count != null
          ? `${loc.locationName} (${loc.count}${unit})`
          : loc.locationName;
      })
      .join(" · ");
  }
  const countUnit =
    product.stockUnit &&
    !/^(?:each|count|unit|units|item|items)$/iu.test(product.stockUnit)
      ? ` ${product.stockUnit}`
      : "";
  const qtyLabel =
    product.stockCount != null ? `${product.stockCount}${countUnit}` : null;
  const moreRooms =
    product.otherLocationCount > 0
      ? ` +${product.otherLocationCount} more`
      : "";
  return product.primaryLocation
    ? qtyLabel
      ? `${product.primaryLocation} (${qtyLabel})${moreRooms}`
      : `${product.primaryLocation}${moreRooms}`
    : null;
}

function formatPriceDelta(
  pagePrice: number | undefined,
  pageCurrency: string | undefined,
  product: NonNullable<PageContext["product"]>,
): { text: string; tone?: "pos" | "warn" } | null {
  const recordedCurrency = (product.lastPriceCurrency ?? "USD").toUpperCase();
  const observedCurrency = (pageCurrency ?? "USD").toUpperCase();
  const unitPrice = product.lastUnitPrice;
  const lineTotal = product.lastPrice;

  // Never compare an unknown-quantity line total against a single-unit listing
  // price — only compare when an explicit per-unit price and matching currency exist.
  if (unitPrice == null || !Number.isFinite(unitPrice)) {
    if (lineTotal == null || !Number.isFinite(lineTotal)) return null;
    const fmt =
      recordedCurrency === "USD"
        ? money(lineTotal)
        : `${recordedCurrency} ${lineTotal.toFixed(2)}`;
    return fmt ? { text: `${fmt} last line total` } : null;
  }

  const lastFmt =
    recordedCurrency === "USD"
      ? money(unitPrice)
      : `${recordedCurrency} ${unitPrice.toFixed(2)}`;
  if (!lastFmt) return null;
  const qtySuffix =
    product.lastUnitQuantity && product.lastUnitQuantity !== 1
      ? `/unit (qty ${product.lastUnitQuantity})`
      : "";

  if (pagePrice === undefined || recordedCurrency !== observedCurrency) {
    return { text: `${lastFmt}${qtySuffix} last paid` };
  }

  const pageFmt =
    observedCurrency === "USD"
      ? money(pagePrice)
      : `${observedCurrency} ${pagePrice.toFixed(2)}`;
  const diff = Math.round((pagePrice - unitPrice) * 100) / 100;
  const diffFmt =
    observedCurrency === "USD"
      ? money(Math.abs(diff))
      : `${observedCurrency} ${Math.abs(diff).toFixed(2)}`;
  if (Math.abs(diff) < 0.01) {
    return { text: `${pageFmt} · Same as last paid${qtySuffix}`, tone: "pos" };
  }
  if (diff < 0) {
    return {
      text: `${pageFmt} · ${diffFmt} lower than ${lastFmt}${qtySuffix}`,
      tone: "pos",
    };
  }
  return {
    text: `${pageFmt} · ${diffFmt} higher than ${lastFmt}${qtySuffix}`,
    tone: "warn",
  };
}

/** Parameterized renderer for Jev fuzzy Product and Recipe matches. */
function renderFuzzyMatch(options: {
  memory: HTMLElement;
  origin: string;
  info: PageInfo;
  shortcode: string;
  name: string;
  details: string | null;
  destination: "product" | "recipe";
  linkIntent?: ClipIntent;
  linkTargets: ClipTargets;
}) {
  const { memory, origin, info } = options;
  const top = element("div", { className: "memory-top" });
  const badges = element("div", { className: "memory-badges" });
  badges.append(
    element("span", { className: "pill warn", text: "Possible match" }),
    element("strong", { className: "memory-code", text: options.shortcode }),
  );
  top.append(badges);
  memory.append(
    top,
    element("p", {
      text: `Looks like ${options.name}${options.details ? ` · ${options.details}` : ""}`,
    }),
  );
  const actions = element("div", { className: "actions memory-actions" });
  const linkBtn = element("button", { text: "Link & enrich existing" });
  linkBtn.type = "button";
  linkBtn.id = "fuzzy-link";
  linkBtn.addEventListener("click", () =>
    runDirectClip({
      info,
      destination: options.destination,
      ...(options.linkIntent ? { intent: options.linkIntent } : {}),
      targets: options.linkTargets,
      busyText: "Linking & enriching…",
      button: linkBtn,
    }),
  );
  const saveNewBtn = element("button", {
    className: "secondary",
    text: "Save as new",
  });
  saveNewBtn.type = "button";
  saveNewBtn.id = "fuzzy-save-new";
  saveNewBtn.addEventListener("click", () =>
    runDirectClip({
      info,
      destination: options.destination,
      targets: { forceCreate: true },
      busyText: "Saving as new…",
      button: saveNewBtn,
    }),
  );
  actions.append(linkBtn, saveNewBtn);
  memory.append(
    actions,
    entityLinks(origin, options.shortcode, "Open existing"),
  );
}

function purchaseEnrichLabel(
  purchase: NonNullable<PageContext["purchase"]>,
): string {
  if (purchase.unlinkedItemCount > 0 && purchase.missingCoverCount > 0) {
    return "Enrich order";
  }
  if (purchase.unlinkedItemCount > 0) return "Link products";
  if (purchase.missingCoverCount > 0) return "Add missing photos";
  return "Enrich order";
}

function buildPurchaseActions(
  origin: string,
  info: PageInfo,
  purchase: NonNullable<PageContext["purchase"]>,
): { actions: HTMLElement; linksPurchaseDirectly: boolean } {
  const actions = element("div", { className: "actions memory-actions" });
  const entityHref = new URL("/" + purchase.shortcode, origin).href;
  let linksPurchaseDirectly = false;
  let piLabel = "Repair with Pi";

  if (purchase.recommendedAction === "review") {
    const reviewHref = purchase.hasHeldEvidence
      ? new URL("/work?tab=engineering", origin).href
      : entityHref;
    linksPurchaseDirectly = !purchase.hasHeldEvidence;
    actions.append(
      link(
        reviewHref,
        purchase.hasHeldEvidence
          ? "Review receipt in Cubby ↗"
          : "Review in Cubby ↗",
        "button-link",
      ),
    );
    piLabel = "Investigate with Pi";
  } else if (purchase.recommendedAction === "itemize") {
    const itemize = element("button", { text: "Itemize order" });
    itemize.type = "button";
    itemize.id = "memory-action";
    itemize.disabled = busyActionKey === `clip:order:itemize:${info.url}`;
    itemize.addEventListener("click", () =>
      runDirectClip({
        info,
        destination: "order",
        intent: "itemize",
        targets: { targetPurchaseId: purchase.shortcode },
        busyText: "Itemizing…",
        button: itemize,
      }),
    );
    actions.append(itemize);
  } else if (purchase.recommendedAction === "enrich") {
    const enrich = element("button", { text: purchaseEnrichLabel(purchase) });
    enrich.type = "button";
    enrich.id = "memory-action";
    enrich.disabled =
      info.tab.id === undefined ||
      busyActionKey === `clip:order:enrich:${info.url}`;
    enrich.addEventListener("click", () =>
      runDirectClip({
        info,
        destination: "order",
        intent: "enrich",
        targets: { targetPurchaseId: purchase.shortcode },
        busyText: "Enriching order…",
        button: enrich,
      }),
    );
    actions.append(enrich);
  } else {
    linksPurchaseDirectly = true;
    actions.append(link(entityHref, "Open in Cubby ↗", "button-link"));
    piLabel = "Check with Pi";
  }

  const investigateKey = `investigate:purchase:${purchase.shortcode}`;
  const investigate = element("button", {
    text: piLabel,
    ...(actions.childElementCount > 0 ? { className: "secondary" } : {}),
  });
  investigate.type = "button";
  investigate.id = "memory-investigate";
  investigate.disabled =
    busyActionKey === investigateKey ||
    isTargetRunActive("purchase", purchase.shortcode);
  investigate.addEventListener("click", () => {
    const safePageUrl =
      info.detected?.pageUrl ?? bareUrl(info.url) ?? undefined;
    void launchInvestigate({
      targetKind: "purchase",
      shortcode: purchase.shortcode,
      ...(safePageUrl ? { url: safePageUrl } : {}),
      ...(info.detected?.image ? { imageUrl: info.detected.image } : {}),
      targetLabel: purchase.title || purchase.shortcode,
      button: investigate,
      info,
    });
  });
  actions.append(piActions(investigate, info, "purchase"));
  return { actions, linksPurchaseDirectly };
}

function renderPurchaseMemory(
  memory: HTMLElement,
  origin: string,
  info: PageInfo,
  purchase: NonNullable<PageContext["purchase"]>,
) {
  const qualityGaps = purchaseQualityGapSummary(purchase);
  const linePhotoGaps = purchase.itemized ? gapSummary(purchase) : "";
  const hasGaps =
    qualityGaps.count > 0 ||
    purchase.unlinkedItemCount > 0 ||
    purchase.missingCoverCount > 0;
  const score = displayCompletenessPercent(purchase.completenessScore, hasGaps);
  const top = element("div", { className: "memory-top" });
  const badges = element("div", { className: "memory-badges" });
  badges.append(
    element("span", { className: "pill ok", text: "In Cubby" }),
    element("span", {
      className: purchase.stage === "needs_review" ? "pill warn" : "pill purch",
      text: STAGE_LABELS[purchase.stage],
    }),
  );
  if (purchase.hasHeldEvidence) {
    badges.append(
      element("span", {
        className: "pill warn",
        text: "Receipt held for review",
      }),
    );
  }
  top.append(
    badges,
    element("strong", { className: "memory-code", text: purchase.shortcode }),
  );
  memory.append(top);

  const facts = element("div", { className: "fact-grid" });
  if (purchase.title) addFact(facts, "Order", purchase.title);
  if (money(purchase.amount)) addFact(facts, "Total", money(purchase.amount)!);
  if (shortDate(purchase.date))
    addFact(facts, "Placed", shortDate(purchase.date)!);
  if (score != null) {
    addFact(
      facts,
      "Quality checks",
      `${score}% complete`,
      !hasGaps && score === 100 ? "pos" : undefined,
    );
  }
  if (facts.childElementCount > 0) memory.append(facts);

  if (score != null) {
    const meter = element("div", { className: "meter" });
    const fill = element("div", {
      className: !hasGaps && score >= 95 ? "meter-fill-pos" : "meter-fill-warn",
    });
    fill.style.width = `${Math.max(4, Math.min(100, score))}%`;
    meter.append(fill);
    memory.append(meter);
  }

  if (qualityGaps.text) {
    memory.append(
      element("p", {
        className: "memory-gaps memory-quality-gaps",
        text: qualityGaps.text,
      }),
    );
  }
  if (linePhotoGaps) {
    memory.append(
      element("p", {
        className: "memory-gaps memory-line-gaps",
        text: linePhotoGaps,
      }),
    );
  }

  const { actions, linksPurchaseDirectly } = buildPurchaseActions(
    origin,
    info,
    purchase,
  );
  const footerLinks = linksPurchaseDirectly
    ? (() => {
        const wrap = element("span", { className: "entity-links" });
        wrap.append(
          link(
            "cubby://entity/" + purchase.shortcode,
            "App",
            "entity-link app-link",
          ),
        );
        return wrap;
      })()
    : entityLinks(origin, purchase.shortcode);
  memory.append(actions, footerLinks);
}

function renderOrderListMemory(
  memory: HTMLElement,
  origin: string,
  info: PageInfo,
  diff: NonNullable<PageContext["orderListDiff"]>,
  vendorAcct: PageContext["vendorAccount"],
) {
  const top = element("div", { className: "memory-top" });
  const badges = element("div", { className: "memory-badges" });
  const allGood =
    diff.missingCount === 0 && diff.gapCount === 0 && diff.heldCount === 0;
  badges.append(
    element("span", {
      className: allGood ? "pill ok" : "pill info",
      text: allGood ? "Synced" : "Order history",
    }),
    element("span", {
      className: "pill",
      text: `${diff.visibleCount} visible`,
    }),
  );
  top.append(badges);
  if (vendorAcct && !info.context?.vendor) {
    top.append(
      element("strong", {
        className: "memory-code",
        text: vendorAcct.shortcode,
      }),
    );
  }
  memory.append(top);

  const facts = element("div", { className: "fact-grid" });
  addFact(
    facts,
    "Recorded",
    `${diff.recordedCount} of ${diff.visibleCount} in Cubby`,
    diff.recordedCount === diff.visibleCount ? "pos" : undefined,
  );
  if (diff.missingCount > 0) {
    addFact(facts, "Missing", `${diff.missingCount} not in Cubby`, "warn");
  }
  if (diff.gapCount > 0) {
    addFact(
      facts,
      "Needs work",
      `${diff.gapCount} ${diff.gapCount === 1 ? "order" : "orders"} with gaps`,
      "warn",
    );
  }
  if (diff.heldCount > 0) {
    addFact(facts, "Held", `${diff.heldCount} awaiting review`, "warn");
  }
  memory.append(facts);

  if (diff.missingOrderIds.length > 0 || diff.gapShortcodes.length > 0) {
    const detailWrap = element("div", { className: "order-diff-lists" });
    if (diff.missingOrderIds.length > 0) {
      const group = element("div", { className: "order-diff-group" });
      group.append(
        element("span", {
          className: "order-diff-label",
          text: "Missing orders",
        }),
      );
      const chips = element("div", { className: "order-diff-chips" });
      const shown = diff.missingOrderIds.slice(0, 6);
      for (const orderId of shown) {
        chips.append(
          element("span", {
            className: "order-diff-chip warn",
            text: `#${orderId}`,
          }),
        );
      }
      const omitted = Math.max(0, diff.missingCount - shown.length);
      if (omitted > 0) {
        chips.append(
          element("span", {
            className: "order-diff-chip muted",
            text: `+${omitted} more`,
          }),
        );
      }
      group.append(chips);
      detailWrap.append(group);
    }
    if (diff.gapShortcodes.length > 0) {
      const group = element("div", { className: "order-diff-group" });
      group.append(
        element("span", {
          className: "order-diff-label",
          text: "Needs repair",
        }),
      );
      const chips = element("div", { className: "order-diff-chips" });
      const shown = diff.gapShortcodes.slice(0, 5);
      for (const code of shown) {
        chips.append(
          link(
            new URL(`/${encodeURIComponent(code)}`, origin).href,
            code,
            "order-diff-chip link",
          ),
        );
      }
      const omitted = Math.max(0, diff.gapCount - shown.length);
      if (omitted > 0) {
        chips.append(
          element("span", {
            className: "order-diff-chip muted",
            text: `+${omitted} more`,
          }),
        );
      }
      group.append(chips);
      detailWrap.append(group);
    }
    memory.append(detailWrap);
  }

  if (vendorAcct) {
    const actions = element("div", { className: "actions memory-actions" });
    const hasWork = diff.missingCount > 0 || diff.gapCount > 0;
    const investigateKey = `investigate:vendor_account:${vendorAcct.shortcode}`;
    const investigate = element("button", {
      text: hasWork ? "Fix visible orders" : "Review order history",
    });
    investigate.type = "button";
    investigate.id = "memory-investigate";
    investigate.disabled =
      busyActionKey === investigateKey ||
      isTargetRunActive("vendor_account", vendorAcct.shortcode);
    investigate.addEventListener("click", () => {
      const safePageUrl =
        info.detected?.pageUrl ?? bareUrl(info.url) ?? undefined;
      void launchInvestigate({
        targetKind: "vendor_account",
        shortcode: vendorAcct.shortcode,
        ...(safePageUrl ? { url: safePageUrl } : {}),
        ...(diff.missingOrderIds.length > 0
          ? { focusOrderIds: diff.missingOrderIds }
          : {}),
        ...(diff.gapShortcodes.length > 0
          ? { focusPurchaseShortcodes: diff.gapShortcodes }
          : {}),
        targetLabel: vendorAcct.vendorName,
        button: investigate,
        info,
      });
    });
    actions.append(piActions(investigate, info, "vendor_account"));
    if (diff.heldCount > 0) {
      actions.append(
        link(
          new URL("/work?tab=engineering", origin).href,
          "Review held orders ↗",
          "button-link secondary",
        ),
      );
    }
    memory.append(
      actions,
      entityLinks(origin, vendorAcct.shortcode, "Open account"),
    );
  } else if (diff.heldCount > 0) {
    const actions = element("div", { className: "actions memory-actions" });
    actions.append(
      link(
        new URL("/work?tab=engineering", origin).href,
        "Review held orders ↗",
        "button-link",
      ),
    );
    memory.append(actions);
  }
}

function renderProductMemory(
  memory: HTMLElement,
  origin: string,
  info: PageInfo,
  product: NonNullable<PageContext["product"]>,
) {
  const stock = formatStockLocations(product);
  const priceDelta = formatPriceDelta(
    info.detected?.pagePrice,
    info.detected?.pageCurrency,
    product,
  );
  const top = element("div", { className: "memory-top" });
  const badges = element("div", { className: "memory-badges" });
  badges.append(element("span", { className: "pill ok", text: "In Cubby" }));
  if (product.primaryLocation) {
    badges.append(
      element("span", {
        className: "pill pantry",
        text: product.primaryLocation,
      }),
    );
  }
  if (product.productKind === "durable") {
    badges.append(element("span", { className: "pill", text: "Durable" }));
  }
  top.append(
    badges,
    element("strong", { className: "memory-code", text: product.shortcode }),
  );
  memory.append(top);

  const facts = element("div", { className: "fact-grid" });
  addFact(facts, "Product", product.name);
  if (stock) {
    const dated = shortDate(product.stockUpdatedAt);
    const stockText = product.stockStale
      ? dated
        ? `${stock} · as of ${dated} (re-verify)`
        : `${stock} · undated (re-verify)`
      : dated
        ? `${stock} · verified ${dated}`
        : stock;
    addFact(
      facts,
      "On hand",
      stockText,
      product.stockStale ? "warn" : undefined,
    );
  }
  if (product.purchaseCount > 0) {
    const histWrap = element("span");
    const summary = [
      `Bought ${product.purchaseCount}×`,
      shortDate(product.lastPurchasedAt)
        ? `last ${shortDate(product.lastPurchasedAt)}`
        : null,
    ]
      .filter(Boolean)
      .join(" · ");
    histWrap.append(summary);
    if (product.lastPurchaseShortcode) {
      histWrap.append(
        " ",
        link(
          new URL("/" + product.lastPurchaseShortcode, origin).href,
          `${product.lastPurchaseShortcode} ↗`,
          "order-link",
        ),
      );
    }
    addFact(facts, "History", histWrap);
  }
  if (priceDelta) addFact(facts, "Price", priceDelta.text, priceDelta.tone);
  if (product.maintenanceHistory.length > 0) {
    const list = element("div", { className: "product-sublist" });
    for (const item of product.maintenanceHistory.slice(0, 3)) {
      const row = element("div", { className: "product-subitem" });
      row.append(item.name);
      const metaParts = [
        shortDate(item.lastCompletedOn)
          ? `last ${shortDate(item.lastCompletedOn)}`
          : `${item.completionCount}×`,
        item.medianIntervalDays
          ? `every ~${Math.round(item.medianIntervalDays)}d`
          : null,
      ].filter(Boolean);
      if (metaParts.length) {
        row.append(
          " ",
          element("span", {
            className: "product-subitem-meta",
            text: `· ${metaParts.join(" · ")}`,
          }),
        );
      }
      list.append(row);
    }
    addFact(facts, "Upkeep", list);
  }
  if (product.projectTools.length > 0) {
    const list = element("div", { className: "order-diff-chips" });
    for (const tool of product.projectTools.slice(0, 4)) {
      list.append(
        link(
          new URL("/" + tool.projectShortcode, origin).href,
          tool.projectName,
          "order-diff-chip link",
        ),
      );
    }
    addFact(facts, "Projects", list);
  }
  const wishlistParties = info.context?.wishlistParties ?? [];
  const savedWishlistIds = new Set(product.wishlistPartyIds ?? []);
  if (savedWishlistIds.size > 0 && wishlistParties.length > 0) {
    const names = wishlistParties
      .filter((party) => savedWishlistIds.has(party.shortcode as never))
      .map((party) => party.name);
    if (names.length > 0) {
      addFact(facts, "Wishlist", names.join(", "));
    }
  }
  memory.append(facts);

  if (wishlistParties.length > 0) {
    const wishlistRow = element("div", { className: "meal-plan-row" });
    const partySelect = element("select");
    partySelect.id = "memory-wishlist-party";
    partySelect.ariaLabel = "Wishlist";
    const defaultParty =
      info.context?.currentPartyId ?? wishlistParties[0]?.shortcode ?? "";
    for (const party of wishlistParties) {
      const saved = savedWishlistIds.has(party.shortcode as never);
      const opt = element("option", {
        text: saved ? `${party.name} ✓` : party.name,
      });
      opt.value = party.shortcode;
      if (party.shortcode === defaultParty) opt.selected = true;
      partySelect.append(opt);
    }
    const wishlistBtn = element("button", {
      className: "secondary",
      text: "Save to wishlist",
    });
    wishlistBtn.type = "button";
    wishlistBtn.id = "memory-wishlist-save";
    wishlistBtn.disabled = quickActionPendingUrl === info.url;
    wishlistBtn.addEventListener("click", () => {
      if (quickActionPendingUrl === info.url || !partySelect.value) return;
      const reqSeq = ++actionOutcomeSeq;
      const reqConnKey = info.connKey;
      const selectedParty = partySelect.value;
      quickActionPendingUrl = info.url;
      memoryOutcome = {
        url: info.url,
        connKey: reqConnKey,
        text: "Saving to wishlist…",
        problem: false,
        shortcode: null,
      };
      void render();
      void sendToWorker<
        | { ok: true; result: QuickActionResponse }
        | { ok: false; message: string }
      >({
        type: "quick-action",
        action: {
          action: "save_product_to_wishlist",
          productShortcode: product.shortcode,
          ledgerPartyId: selectedParty,
        },
        ...(info.grantId ? { expectedGrantId: info.grantId } : {}),
      })
        .then(async (res) => {
          if (reqSeq !== actionOutcomeSeq) return;
          if (res?.ok) {
            await loadContext(info);
          }
          memoryOutcome = res?.ok
            ? {
                url: info.url,
                connKey: reqConnKey,
                text: res.result.summary,
                problem: false,
                shortcode: null,
              }
            : {
                url: info.url,
                connKey: reqConnKey,
                text: res?.message ?? "Could not save to wishlist.",
                problem: true,
                shortcode: null,
              };
        })
        .finally(() => {
          if (quickActionPendingUrl === info.url) quickActionPendingUrl = null;
          void render();
        });
    });
    wishlistRow.append(partySelect, wishlistBtn);
    memory.append(wishlistRow);
  }

  const actions = element("div", { className: "actions memory-actions" });
  const investigateKey = `investigate:product:${product.shortcode}`;
  const investigate = element("button", { text: "Enrich Product" });
  investigate.type = "button";
  investigate.id = "memory-investigate";
  investigate.disabled =
    busyActionKey === investigateKey ||
    isTargetRunActive("product", product.shortcode);
  investigate.addEventListener("click", () => {
    const safePageUrl =
      info.detected?.pageUrl ?? bareUrl(info.url) ?? undefined;
    void launchInvestigate({
      targetKind: "product",
      shortcode: product.shortcode,
      ...(safePageUrl ? { url: safePageUrl } : {}),
      ...(info.detected?.image ? { imageUrl: info.detected.image } : {}),
      targetLabel: product.name,
      button: investigate,
      info,
    });
  });
  actions.append(piActions(investigate, info, "product"));
  if (!product.hasCover && info.detected?.image && info.tab.id !== undefined) {
    const addCover = element("button", {
      className: "secondary",
      text: "Add cover photo",
    });
    addCover.type = "button";
    addCover.id = "memory-action";
    addCover.disabled = busyActionKey === `clip:product:enrich:${info.url}`;
    addCover.addEventListener("click", () =>
      runDirectClip({
        info,
        destination: "product",
        intent: "enrich",
        targets: { targetProductId: product.shortcode },
        busyText: "Adding cover photo…",
        button: addCover,
      }),
    );
    actions.append(addCover);
  } else {
    actions.append(
      element("span", {
        className: "action-hint",
        text: "Checks specs, identifiers & cover",
      }),
    );
  }
  memory.append(actions, entityLinks(origin, product.shortcode, "Open"));
}

function renderRecipeMemory(
  memory: HTMLElement,
  origin: string,
  info: PageInfo,
  recipe: NonNullable<PageContext["recipe"]>,
) {
  const cooked =
    recipe.cookCount > 0
      ? [
          `Cooked ${recipe.cookCount}×`,
          shortDate(recipe.lastCookedAt)
            ? `last ${shortDate(recipe.lastCookedAt)}`
            : null,
        ]
          .filter(Boolean)
          .join(" · ")
      : "Not cooked yet";

  const top = element("div", { className: "memory-top" });
  const badges = element("div", { className: "memory-badges" });
  badges.append(
    element("span", { className: "pill ok", text: "In Cubby" }),
    element("span", { className: "pill cook", text: "Recipe" }),
  );
  top.append(
    badges,
    element("strong", { className: "memory-code", text: recipe.shortcode }),
  );
  memory.append(top);

  const facts = element("div", { className: "fact-grid" });
  addFact(facts, "Recipe", recipe.title);
  addFact(facts, "History", cooked);
  const pantry = recipe.pantry;
  if (pantry && pantry.totalCount > 0) {
    const pantryText =
      pantry.status === "ready"
        ? `${pantry.availableCount}/${pantry.totalCount} ready to cook`
        : [
            `${pantry.availableCount}/${pantry.totalCount} on hand`,
            pantry.insufficientCount > 0
              ? `${pantry.insufficientCount} missing`
              : null,
            pantry.unknownCount > 0
              ? `${pantry.unknownCount} unmeasured`
              : null,
          ]
            .filter(Boolean)
            .join(" · ");
    addFact(
      facts,
      "Pantry",
      pantryText,
      pantry.status === "ready"
        ? "pos"
        : pantry.insufficientCount > 0
          ? "warn"
          : undefined,
    );
    if (pantry.shortfalls.length > 0) {
      const formatted = pantry.shortfalls
        .map((item) =>
          item.needed ? `${item.name} (${item.needed})` : item.name,
        )
        .join(", ");
      addFact(facts, "Need to buy", formatted, "warn");
    } else if (pantry.missingNames.length > 0) {
      addFact(facts, "Missing", pantry.missingNames.join(", "), "warn");
    }
  }
  memory.append(facts);

  if (pantry && pantry.totalCount > 0) {
    const meter = element("div", { className: "meter" });
    const pct = Math.round((pantry.availableCount / pantry.totalCount) * 100);
    const fill = element("div", {
      className:
        pantry.status === "ready" ? "meter-fill-pos" : "meter-fill-warn",
    });
    fill.style.width = `${Math.max(4, Math.min(100, pct))}%`;
    meter.append(fill);
    memory.append(meter);
  }

  const nowLocal = new Date();
  const todayIso = [
    nowLocal.getFullYear(),
    String(nowLocal.getMonth() + 1).padStart(2, "0"),
    String(nowLocal.getDate()).padStart(2, "0"),
  ].join("-");
  const draftKey = `${info.url}|${recipe.shortcode}`;
  const savedDraft = recipeMealDrafts.get(draftKey);
  const planRow = element("div", { className: "meal-plan-row" });
  const dateInput = element("input");
  dateInput.type = "date";
  dateInput.value = savedDraft?.date || todayIso;
  dateInput.ariaLabel = "Meal date";
  const mealSelect = element("select");
  mealSelect.ariaLabel = "Meal type";
  for (const [val, label] of [
    ["dinner", "Dinner"],
    ["lunch", "Lunch"],
    ["breakfast", "Breakfast"],
    ["snack", "Snack"],
  ] as const) {
    const opt = element("option", { text: label });
    opt.value = val;
    mealSelect.append(opt);
  }
  if (savedDraft?.mealType) mealSelect.value = savedDraft.mealType;
  const servingsInput = element("input");
  servingsInput.type = "number";
  servingsInput.min = "0.5";
  servingsInput.max = "40";
  servingsInput.step = "0.5";
  servingsInput.ariaLabel = "Servings";
  servingsInput.placeholder = recipe.servings
    ? `${recipe.servings} srv`
    : "Servings";
  if (savedDraft !== undefined) {
    servingsInput.value = savedDraft.servings;
  } else if (recipe.servings) {
    servingsInput.value = String(recipe.servings);
  }
  planRow.append(dateInput, mealSelect, servingsInput);
  memory.append(planRow);

  const actions = element("div", { className: "actions memory-actions" });
  const mealBtn = element("button", { text: "Add to tonight’s dinner" });
  mealBtn.type = "button";
  const saveDraftAndSync = () => {
    recipeMealDrafts.set(draftKey, {
      date: dateInput.value,
      mealType: mealSelect.value,
      servings: servingsInput.value,
    });
    const isTonightDinner =
      dateInput.value === todayIso && mealSelect.value === "dinner";
    mealBtn.textContent = isTonightDinner
      ? "Add to tonight’s dinner"
      : `Add to ${mealSelect.value}`;
  };
  dateInput.addEventListener("change", saveDraftAndSync);
  mealSelect.addEventListener("change", saveDraftAndSync);
  servingsInput.addEventListener("input", saveDraftAndSync);
  saveDraftAndSync();
  mealBtn.disabled = quickActionPendingUrl === info.url;
  mealBtn.addEventListener("click", () => {
    if (quickActionPendingUrl === info.url) return;
    const parsedServings = Number(servingsInput.value);
    const chosenDate = /^\d{4}-\d{2}-\d{2}$/u.test(dateInput.value)
      ? dateInput.value
      : todayIso;
    const chosenMealType = mealSelect.value as
      | "breakfast"
      | "lunch"
      | "dinner"
      | "snack";
    const reqSeq = ++actionOutcomeSeq;
    const reqConnKey = info.connKey;
    quickActionPendingUrl = info.url;
    memoryOutcome = {
      url: info.url,
      connKey: reqConnKey,
      text: `Adding to ${chosenMealType}…`,
      problem: false,
      shortcode: null,
    };
    void render();
    void sendToWorker<
      { ok: true; result: QuickActionResponse } | { ok: false; message: string }
    >({
      type: "quick-action",
      ...(info.grantId ? { expectedGrantId: info.grantId } : {}),
      action: {
        action: "add_recipe_to_meal",
        recipeShortcode: recipe.shortcode,
        date: chosenDate,
        mealType: chosenMealType,
        ...(Number.isFinite(parsedServings) && parsedServings > 0
          ? { servings: parsedServings }
          : {}),
      },
    })
      .catch(() => null)
      .then((res) => {
        if (
          reqSeq !== actionOutcomeSeq ||
          lastSearchConnectionKey !== reqConnKey
        ) {
          return;
        }
        memoryOutcome = res?.ok
          ? {
              url: info.url,
              connKey: reqConnKey,
              text: res.result.summary,
              problem: false,
              shortcode: null,
            }
          : {
              url: info.url,
              connKey: reqConnKey,
              text: res?.message ?? "Could not add to meal plan.",
              problem: true,
              shortcode: null,
            };
      })
      .finally(() => {
        if (quickActionPendingUrl === info.url) quickActionPendingUrl = null;
        void render();
      });
  });
  actions.append(mealBtn);
  if (!recipe.hasCover && info.detected?.image && info.tab.id !== undefined) {
    const addCover = element("button", {
      className: "secondary",
      text: "Add cover photo",
    });
    addCover.type = "button";
    addCover.id = "memory-action";
    addCover.addEventListener("click", () =>
      runDirectClip({
        info,
        destination: "recipe",
        targets: { targetRecipeId: recipe.shortcode },
        busyText: "Adding cover photo…",
        button: addCover,
      }),
    );
    actions.append(addCover);
  }
  memory.append(actions, entityLinks(origin, recipe.shortcode, "Open"));
}

let renderedMemoryPage: PageInfo | null = null;
let renderedMemorySignature = "";

/** Live facts and actions for the record associated with this tab. */
function renderMemory(origin: string, info: PageInfo) {
  const context = info.context;
  const memory = byId("memory");
  const signature = JSON.stringify([
    context,
    busyActionKey,
    memoryOutcome,
    quickActionPendingUrl,
    latestSessionActiveRuns.map((run) => [
      run.runShortcode,
      run.terminal,
      liveRunStatusByCode.get(run.runShortcode)?.status,
    ]),
  ]);
  if (
    !memory.hidden &&
    renderedMemoryPage === info &&
    renderedMemorySignature === signature
  )
    return;
  renderedMemoryPage = info;
  renderedMemorySignature = signature;
  memory.replaceChildren();
  const appendOutcome = () => {
    if (
      memoryOutcome?.url !== info.url ||
      memoryOutcome.connKey !== info.connKey
    ) {
      return;
    }
    const outcome = element("p", {
      className: "memory-result",
      text: memoryOutcome.text,
    });
    outcome.id = "memory-result";
    outcome.setAttribute("role", "status");
    outcome.classList.toggle("problem", memoryOutcome.problem);
    memory.append(outcome);
  };

  if (info.detected?.kind === "order_list" && context?.vendor) {
    const { vendor, vendorAccount } = context;
    const identity = element("div", { className: "entity-links" });
    identity.append(
      link(
        new URL("/" + vendor.vendorId, origin).href,
        vendor.vendorName + " · " + vendor.vendorId,
        "entity-link",
      ),
    );
    if (vendorAccount)
      identity.append(
        link(
          new URL("/" + vendorAccount.shortcode, origin).href,
          vendorAccount.shortcode,
          "entity-link",
        ),
      );
    memory.append(identity);
  }
  if (context?.purchase) {
    renderPurchaseMemory(memory, origin, info, context.purchase);
    appendOutcome();
  } else if (context?.orderListDiff) {
    renderOrderListMemory(
      memory,
      origin,
      info,
      context.orderListDiff,
      context.vendorAccount,
    );
    appendOutcome();
  } else if (context?.orderStatus === "held") {
    const actions = element("div", { className: "actions memory-actions" });
    actions.append(
      link(
        new URL("/work?tab=engineering", origin).href,
        "Review in Cubby ↗",
        "button-link",
      ),
    );
    memory.append(
      element("span", { className: "pill warn", text: "Held for review" }),
      element("p", {
        text: "Cubby holds this order’s receipt for your review.",
      }),
      actions,
    );
  } else if (context?.product) {
    renderProductMemory(memory, origin, info, context.product);
    appendOutcome();
  } else if (context?.recipe) {
    renderRecipeMemory(memory, origin, info, context.recipe);
    appendOutcome();
  } else if (context?.fuzzyProduct) {
    const match = context.fuzzyProduct;
    const stock = formatStockLocations(match);
    const details = [
      match.purchaseCount > 0 ? `Bought ${match.purchaseCount}×` : null,
      money(match.lastPrice) ? `last ${money(match.lastPrice)}` : null,
      stock,
    ]
      .filter(Boolean)
      .join(" · ");
    renderFuzzyMatch({
      memory,
      origin,
      info,
      shortcode: match.shortcode,
      name: match.name,
      details: details || null,
      destination: "product",
      linkTargets: { targetProductId: match.shortcode },
    });
    appendOutcome();
  } else if (context?.fuzzyRecipe) {
    const match = context.fuzzyRecipe;
    renderFuzzyMatch({
      memory,
      origin,
      info,
      shortcode: match.shortcode,
      name: match.title,
      details: null,
      destination: "recipe",
      linkIntent: "enrich",
      linkTargets: { targetRecipeId: match.shortcode },
    });
    appendOutcome();
  }
  memory.hidden = memory.childElementCount === 0;
}

function renderSimilar(origin: string, info: PageInfo) {
  const box = byId("similar");
  const similar = info.context?.similarProducts ?? [];
  if (!similar.length) {
    box.hidden = true;
    box.replaceChildren();
    return;
  }
  box.hidden = false;
  box.replaceChildren(
    element("p", { className: "similar-heading", text: "Similar in Cubby" }),
  );
  const list = element("ul", { className: "similar-list" });
  for (const item of similar.slice(0, 3)) {
    const li = element("li");
    li.append(
      element("span", { className: "similar-name", text: item.name }),
      link(
        new URL("/" + item.shortcode, origin).href,
        item.shortcode + " ↗",
        "order-link",
      ),
    );
    list.append(li);
  }
  box.append(list);
}

function effectivePageKind(info: PageInfo): PageKind {
  const detected = info.detected;
  if (!detected) return "page";
  if (detected.kind !== "page") return detected.kind;
  if (info.context?.product || info.context?.fuzzyProduct) return "product";
  if (info.context?.recipe || info.context?.fuzzyRecipe) return "recipe";
  if (info.context?.orderListDiff) return "order_list";
  if (info.context?.purchase || info.context?.orderStatus) return "order";
  return detected.kind;
}

const STATEMENT_PAGE_CUES = [
  "statement",
  "transactions",
  "activity",
  "billing",
  "cardmember",
  "creditcard",
  "credit-card",
  "checking",
  "bank",
  "chase",
  "amex",
  "americanexpress",
  "citi",
  "capitalone",
  "wellsfargo",
  "bankofamerica",
  "discover",
  "schwab",
  "fidelity",
  "mercury",
  "brex",
  "monarch",
  "applecard",
] as const;

function isStatementLikePage(info: PageInfo): boolean {
  if (info.detected?.challenge) return false;
  const kind = effectivePageKind(info);
  if (
    kind === "product" ||
    kind === "recipe" ||
    kind === "order" ||
    kind === "order_list" ||
    kind === "pdf"
  ) {
    return false;
  }
  let hostAndPath = "";
  try {
    const parsed = new URL(info.url);
    hostAndPath = `${parsed.hostname}${parsed.pathname}`.toLowerCase();
  } catch {
    hostAndPath = info.url.toLowerCase();
  }
  const title = (info.detected?.title ?? info.tab.title ?? "").toLowerCase();
  return STATEMENT_PAGE_CUES.some(
    (cue) => hostAndPath.includes(cue) || title.includes(cue),
  );
}

let headerKey = "";
/**
 * Persistent page identity header (48x48 photo + title + kind + store).
 * Mounted ONCE per detected page outside `#memory` and `#clipper`, so the
 * image node never unmounts or flashes while `/api/capture/context` resolves.
 */
function renderPageHeader(info: PageInfo) {
  const header = byId("page-header");
  const detected = info.detected;
  if (!detected || detected.kind === "pdf") {
    header.hidden = true;
    return;
  }
  const kind = effectivePageKind(info);
  header.hidden = false;
  byId("clip-kind").textContent = KIND_LABELS[kind];
  byId("clip-title").textContent = detected.title || displayDomain(info.url);
  byId("page-store").textContent =
    info.context?.vendor?.vendorName || displayDomain(info.url);

  const nextImageKey = `${info.url}|${kind}|${detected.image ?? ""}`;
  if (headerKey !== nextImageKey) {
    headerKey = nextImageKey;
    const slot = byId("clip-image-slot");
    slot.replaceChildren();
    if (
      detected.image &&
      (kind === "product" || kind === "recipe" || kind === "order")
    ) {
      const image = element("img", { className: "clip-thumb" });
      image.alt = "";
      image.referrerPolicy = "no-referrer";
      image.src = detected.image;
      image.addEventListener("error", () => image.remove(), { once: true });
      slot.append(image);
    }
  }
}

let clipPage: PageInfo | null = null;
let clipKey = "";
let clipSaveSeq = 0;
/** The primary save action for an unseen page (shown only after context resolves unmatched). */
function renderClipper(state: ExtensionState, info: PageInfo) {
  const clipper = byId("clipper");
  const detected = info.detected;
  const config = state.config?.config;
  const matched = hasContextMatch(info.context);
  const readyForSave = info.contextState === "unmatched";
  if (
    !detected ||
    !config ||
    matched ||
    !readyForSave ||
    detected.kind === "pdf"
  ) {
    clipper.hidden = true;
    return;
  }
  clipper.hidden = false;
  const vendorAcct = info.context?.vendorAccount ?? null;
  const wishlistParties = (info.context?.wishlistParties ?? []).map(
    (party) => ({
      value: "wishlist:" + party.shortcode,
      label: party.name,
      group: party.shortcode,
    }),
  );
  const defaultWishlistValue = info.context?.currentPartyId
    ? "wishlist:" + info.context.currentPartyId
    : (wishlistParties[0]?.value ?? null);
  const key = `${info.connKey ?? ""}|${info.grantId ?? ""}|${info.tab.id ?? ""}|${info.url}|${detected.kind}|${vendorAcct?.shortcode ?? ""}|${info.context?.recentProjects?.length ?? 0}|${wishlistParties.length}`;
  if (clipPage === info && clipKey === key) return;
  clipPage = info;
  clipKey = key;
  ++clipSaveSeq;
  byId<HTMLInputElement>("clip-note").value = "";
  byId<HTMLInputElement>("clip-tags").value = "";

  const modeField = byId<HTMLFieldSetElement>("clip-mode");
  const pickerBox = byId("clip-picker");
  const projects = (info.context?.recentProjects ?? []).map((project) => ({
    value: "project:" + project.shortcode,
    label: project.name,
    group: project.shortcode,
  }));
  byId("clip-mode-wishlist-label").hidden = wishlistParties.length === 0;
  byId("clip-mode-project-label").hidden = projects.length === 0;
  modeField.hidden =
    detected.kind !== "product" ||
    (projects.length === 0 && wishlistParties.length === 0);
  byId("clip-note-row").hidden = detected.kind !== "product";
  const clipTagsRow = byId("clip-tags-row");
  clipTagsRow.hidden = true;

  const save = byId<HTMLButtonElement>("clip-save");
  const defaultSaveLabel =
    detected.kind === "recipe"
      ? "Save recipe"
      : detected.kind === "order"
        ? "Save order"
        : detected.kind === "product"
          ? "Save product"
          : "Save to Cubby";
  const investigateBtn = byId<HTMLButtonElement>("clip-investigate");
  const clipPi = byId("clip-pi");
  clipPi.hidden = !vendorAcct;
  const clipResult = byId("clip-result");
  clipResult.hidden = true;
  let chosen: string | null = null;

  const drawPicker = () => {
    const mode =
      document.querySelector<HTMLInputElement>(
        'input[name="clip-mode"]:checked',
      )?.value ?? "product";
    if (
      detected.kind === "product" &&
      mode === "wishlist" &&
      wishlistParties.length
    ) {
      pickerBox.hidden = false;
      clipTagsRow.hidden = false;
      save.textContent = "Save to wishlist";
      picker(
        pickerBox,
        "clip-target",
        wishlistParties,
        (value) => {
          chosen = value;
          save.disabled = !value;
        },
        defaultWishlistValue,
      );
    } else if (
      detected.kind === "product" &&
      mode === "project" &&
      projects.length
    ) {
      pickerBox.hidden = false;
      clipTagsRow.hidden = true;
      save.textContent = defaultSaveLabel;
      picker(pickerBox, "clip-target", projects, (value) => {
        chosen = value;
        save.disabled = !value;
      });
    } else {
      pickerBox.hidden = true;
      clipTagsRow.hidden = true;
      chosen = null;
      save.disabled = false;
      save.textContent = defaultSaveLabel;
    }
  };
  for (const radio of document.querySelectorAll<HTMLInputElement>(
    'input[name="clip-mode"]',
  ))
    handle(radio, "change", drawPicker);
  drawPicker();

  const destination: ClipDestination =
    detected.kind === "recipe"
      ? "recipe"
      : detected.kind === "order"
        ? "order"
        : detected.kind === "product"
          ? "product"
          : "auto";
  save.hidden = detected.kind === "order_list";

  if (vendorAcct) {
    investigateBtn.hidden = false;
    clipPi.replaceChildren(piActions(investigateBtn, info, "vendor_account"));
    investigateBtn.textContent =
      detected.kind === "order_list" ? "Review order history" : "Check with Pi";
    investigateBtn.disabled = false;
    handle(investigateBtn, "click", () => {
      const safePageUrl =
        info.detected?.pageUrl ?? bareUrl(info.url) ?? undefined;
      void launchInvestigate({
        targetKind: "vendor_account",
        shortcode: vendorAcct.shortcode,
        ...(safePageUrl ? { url: safePageUrl } : {}),
        targetLabel: vendorAcct.vendorName,
        button: investigateBtn,
        info,
      });
    });
  } else {
    investigateBtn.hidden = true;
  }

  handle(save, "click", () => {
    if (!info.tab.id) return;
    const reqSeq = ++clipSaveSeq;
    const reqClipKey = key;
    save.disabled = true;
    const noteValue =
      detected.kind === "product"
        ? byId<HTMLInputElement>("clip-note").value.trim()
        : "";
    const parsedTargets = targetsFor(chosen);
    const wishlistTags = parsedTargets.wishlistPartyId
      ? byId<HTMLInputElement>("clip-tags")
          .value.split(",")
          .map((tag) => tag.trim())
          .filter(Boolean)
      : [];
    const targets: ClipTargets = {
      ...parsedTargets,
      ...(noteValue ? { note: noteValue } : {}),
      ...(parsedTargets.wishlistPartyId && noteValue
        ? { wishlistNote: noteValue }
        : {}),
      ...(wishlistTags.length ? { wishlistTags } : {}),
    };
    clipResult.hidden = false;
    clipResult.classList.remove("problem");
    clipResult.textContent = "Saving…";
    void sendToWorker<ClipResult>({
      type: "clip",
      tabId: info.tab.id,
      destination,
      ...(destination === "order" ? { intent: "save" as const } : {}),
      targets,
      ...(info.grantId ? { expectedGrantId: info.grantId } : {}),
    }).then(async (outcome) => {
      if (reqSeq !== clipSaveSeq || clipKey !== reqClipKey) return;
      save.disabled = false;
      clipResult.replaceChildren();
      if (!outcome?.ok) {
        clipResult.classList.add("problem");
        clipResult.textContent = outcome?.message ?? "Couldn’t save.";
        return;
      }
      const response = outcome.response;
      clipResult.classList.toggle(
        "problem",
        response.stage === "needs_review" || response.reviewReasons.length > 0,
      );
      clipResult.append(element("span", { text: clipSummary(response) }));
      if (response.entity && state.connection)
        clipResult.append(
          " ",
          entityLinks(state.connection.origin, response.entity.shortcode),
        );
      await loadContext(info);
      await render();
    });
  });
}

function renderPageState(text: string, tone?: "warning" | "problem") {
  const status = byId("page-state");
  if (status.textContent !== text) status.textContent = text;
  status.hidden = !text;
  status.dataset["tone"] = tone ?? "";
}

function clearPageActions() {
  projectSaveContext = null;
  statementContext = null;
  for (const id of [
    "page-header",
    "memory",
    "clipper",
    "project-save-drawer",
    "statement-diff-drawer",
    "similar",
  ])
    byId(id).hidden = true;
}

function renderLocalPageState(state: ExtensionState, hint: typeof localPage) {
  if (hint?.denied) {
    renderPageState("Cubby doesn’t read this page.");
  } else if (state.paused) {
    renderPageState(
      "Paused. Nothing on this browser is read or sent.",
      "warning",
    );
  } else if (hint) {
    const domain = displayDomain(hint.url);
    if (configSyncFailed) {
      renderPageState(
        hint.known
          ? `${domain} · Known from the last sync. Cubby is unavailable.`
          : `${domain} · Cubby is unavailable.`,
        "warning",
      );
    } else {
      renderPageState(
        hint.known
          ? isConfigFresh(state.config)
            ? `${domain} · Known to Cubby · Checking record…`
            : `${domain} · Known from the last sync · Checking record…`
          : `${domain} · Checking page…`,
      );
    }
  } else {
    renderPageState("Open a website to see its Cubby context.");
  }
}

function renderCurrent(state: ExtensionState) {
  const section = byId("current");
  const { connection } = state;
  const config = state.config?.config;
  result.textContent = "";
  result.classList.remove("problem");
  const usable =
    connection && !connection.refusedAt && !connection.signedOut
      ? connection
      : null;
  const hint =
    localPage?.connKey === connectionKeyOf(connection, config?.grant.id)
      ? localPage
      : null;
  section.hidden = !usable || (!page && !hint && !isSidePanel);
  panelPageLink.hidden = section.hidden;
  if (!usable || !page) {
    clearPageActions();
    renderLocalPageState(state, hint);
    return;
  }
  const info = page;
  if (info.denied || state.paused) {
    clearPageActions();
    renderPageState("");
    result.textContent = info.denied
      ? "Cubby doesn’t read this page."
      : "Paused. Nothing on this browser is read or sent.";
    return;
  }
  if (info.contextState === "deferred") {
    clearPageActions();
    renderPageState("Page hasn’t been checked in Cubby.");
    result.replaceChildren();
    const row = element("div", { className: "row-actions" });
    row.append(
      element("span", {
        className: "muted",
        text: displayDomain(info.url),
      }),
    );
    const checkBtn = element("button", {
      className: "btn primary",
      text: "Check in Cubby",
    });
    checkBtn.type = "button";
    checkBtn.addEventListener("click", () => {
      void (async () => {
        const latest = await readState();
        if (!latest.connection || latest.connection.refusedAt) return;
        if (info.tab.id === undefined) return;
        const pinnedTab = { id: info.tab.id, url: info.url, rev: pageRevision };
        checkBtn.disabled = true;
        const synced = await ensureFreshConfig(latest.connection);
        if (synced) {
          await loadPage(await readState(), {
            mode: "active",
            pinnedTab,
          }).catch(() => {});
        }
        checkBtn.disabled = false;
        await render();
      })();
    });
    row.append(checkBtn);
    result.append(row);
    return;
  }
  renderPageHeader(info);
  if (
    info.contextState === "failed" ||
    info.contextState === "account_changed"
  ) {
    byId("memory").hidden = true;
    byId("clipper").hidden = true;
    byId("similar").hidden = true;
    byId("project-save-drawer").hidden = true;
    byId("statement-diff-drawer").hidden = true;
    projectSaveContext = null;
    statementContext = null;
    const accountChanged = info.contextState === "account_changed";
    renderPageState(
      accountChanged
        ? "The signed-in Cubby account changed. Sync before using this page."
        : "Cubby is unavailable. The page couldn’t be checked.",
      "warning",
    );
    const row = element("span", { className: "row-actions" });
    const lastMatch =
      info.context?.purchase ?? info.context?.product ?? info.context?.recipe;
    if (!accountChanged && lastMatch) {
      row.append(
        link(
          new URL("/" + lastMatch.shortcode, usable.origin).href,
          "Last known record ↗",
        ),
      );
    }
    const retryBtn = element("button", {
      className: "secondary",
      text: accountChanged ? "Sync account" : "Retry check",
    });
    retryBtn.type = "button";
    retryBtn.addEventListener("click", () => {
      retryBtn.disabled = true;
      void (accountChanged ? start() : loadContext(info).then(() => render()));
    });
    row.append(retryBtn);
    result.append(row);
    return;
  }
  const status = info.detected?.challenge
    ? "Sign-in or verification required on this site."
    : info.detected?.multiRecord && skipPageContext(info.detected)
      ? "This page lists several records."
      : info.contextState === "loading" || info.contextState === "idle"
        ? hint?.known
          ? "Known to Cubby · Checking record…"
          : "Checking this page…"
        : info.contextState === "unmatched" && !info.detected
          ? `${BROWSER_NAME} couldn’t read this page.`
          : info.contextState === "unmatched"
            ? "No matching record in Cubby."
            : "";
  renderPageState(status);
  if (info.contextState === "idle" || info.contextState === "loading") {
    for (const id of [
      "memory",
      "clipper",
      "project-save-drawer",
      "statement-diff-drawer",
      "similar",
    ]) {
      byId(id).hidden = true;
    }
    return;
  }
  const hadAttachmentFocus =
    document.activeElement?.classList.contains("pi-attach-page");
  renderMemory(usable.origin, info);
  renderClipper(state, info);
  if (hadAttachmentFocus) {
    section
      .querySelector<HTMLInputElement>(".pi-attach-page")
      ?.focus({ preventScroll: true });
  }
  renderProjectSaveDrawer(state, info);
  renderStatementDiffDrawer(state, info);
  renderSimilar(usable.origin, info);
}

let projectSaveKey = "";
let selectedProjectSaveTarget: {
  kind: "project" | "task";
  shortcode: string;
  title: string;
} | null = null;
let projectSaveSearchTimer: ReturnType<typeof setTimeout> | null = null;
let projectSaveSearchSeq = 0;
let projectSaveSubmitSeq = 0;

let projectSaveListenersWired = false;
let projectSaveContext: {
  origin: string;
  installationId: string;
  connKey: string | null;
  grantId: string | null;
  tabId: number | undefined;
  url: string;
  safeUrl: string;
  title: string;
  productShortcode?: string;
} | null = null;

function wireProjectSaveListenersOnce() {
  if (projectSaveListenersWired) return;
  projectSaveListenersWired = true;
  const quickBox = byId("project-save-quick");
  const searchInput = byId<HTMLInputElement>("project-save-search");
  const resultsEl = byId("project-save-results");
  const noteInput = byId<HTMLInputElement>("project-save-note");
  const saveBtn = byId<HTMLButtonElement>("project-save-btn");
  const statusEl = byId("project-save-status");

  searchInput.addEventListener("input", () => {
    if (projectSaveSearchTimer !== null) {
      clearTimeout(projectSaveSearchTimer);
      projectSaveSearchTimer = null;
    }
    const ctx = projectSaveContext;
    const q = searchInput.value.trim();
    const seq = ++projectSaveSearchSeq;
    if (!ctx || q.length < 2) {
      resultsEl.hidden = true;
      resultsEl.replaceChildren();
      return;
    }
    projectSaveSearchTimer = setTimeout(() => {
      projectSaveSearchTimer = null;
      void sendToWorker<SearchResponse | null>({
        type: "search",
        query: q,
        limit: 6,
        kinds: ["project", "task"],
        expectedOrigin: ctx.origin,
        expectedInstallationId: ctx.installationId,
        ...(ctx.grantId ? { expectedGrantId: ctx.grantId } : {}),
      })
        .catch(() => null)
        .then((res) => {
          if (seq !== projectSaveSearchSeq) return;
          resultsEl.replaceChildren();
          const items = (res?.results ?? []).filter(
            (item) => item.kind === "project" || item.kind === "task",
          );
          if (items.length === 0) {
            resultsEl.hidden = true;
            return;
          }
          for (const item of items) {
            const li = element("li");
            const btn = element("button", {
              className: "search-hit",
              text: `${item.title} (${item.shortcode})`,
            });
            btn.type = "button";
            btn.addEventListener("click", () => {
              selectedProjectSaveTarget = {
                kind: item.kind as "project" | "task",
                shortcode: item.shortcode,
                title: item.title,
              };
              for (const el of quickBox.querySelectorAll(".quick-chip")) {
                el.classList.remove("selected");
              }
              resultsEl.hidden = true;
              saveBtn.disabled = false;
              saveBtn.textContent = `Save to ${item.title}`;
            });
            li.append(btn);
            resultsEl.append(li);
          }
          resultsEl.hidden = false;
        });
    }, 180);
  });

  saveBtn.addEventListener("click", () => {
    const target = selectedProjectSaveTarget;
    const ctx = projectSaveContext;
    if (!target || !ctx) return;
    const reqSeq = ++projectSaveSubmitSeq;
    const reqConnKey = ctx.connKey;
    saveBtn.disabled = true;
    statusEl.hidden = false;
    statusEl.classList.remove("problem");
    statusEl.textContent = "Saving…";
    const note = noteInput.value.trim();
    void sendToWorker<
      { ok: true; result: QuickActionResponse } | { ok: false; message: string }
    >({
      type: "quick-action",
      ...(ctx.grantId ? { expectedGrantId: ctx.grantId } : {}),
      action: {
        action: "save_page_to_project",
        target:
          target.kind === "project"
            ? { kind: "project", shortcode: target.shortcode }
            : { kind: "task", shortcode: target.shortcode },
        url: ctx.safeUrl,
        title: ctx.title,
        ...(note ? { note } : {}),
        ...(ctx.productShortcode
          ? { productShortcode: ctx.productShortcode }
          : {}),
      },
    })
      .catch(() => null)
      .then((res) => {
        if (
          reqSeq !== projectSaveSubmitSeq ||
          projectSaveContext?.connKey !== reqConnKey ||
          ctx.tabId !== page?.tab.id ||
          ctx.url !== page?.url
        ) {
          return;
        }
        saveBtn.disabled = false;
        statusEl.replaceChildren();
        if (!res?.ok) {
          statusEl.classList.add("problem");
          statusEl.textContent = res?.message ?? "Could not save to Cubby.";
          return;
        }
        statusEl.classList.remove("problem");
        statusEl.append(
          element("span", { text: res.result.summary }),
          " ",
          link(
            new URL(res.result.entityUrl, ctx.origin).href,
            "Open ↗",
            "order-link",
          ),
        );
      });
  });
}

function renderProjectSaveDrawer(state: ExtensionState, info: PageInfo) {
  const drawer = byId<HTMLDetailsElement>("project-save-drawer");
  const connection = state.connection;
  const detected = info.detected;
  const safeUrl = detected?.pageUrl ?? bareUrl(info.url);
  const kind = effectivePageKind(info);
  if (
    !connection ||
    connection.refusedAt ||
    connection.signedOut ||
    !detected ||
    !safeUrl ||
    !isHttpsUrl(safeUrl) ||
    detected.challenge ||
    kind === "order" ||
    kind === "order_list" ||
    kind === "pdf" ||
    isStatementLikePage(info)
  ) {
    projectSaveContext = null;
    drawer.hidden = true;
    return;
  }
  drawer.hidden = false;
  projectSaveContext = {
    origin: connection.origin,
    installationId: connection.installationId,
    connKey: info.connKey,
    grantId: info.grantId,
    tabId: info.tab.id,
    url: info.url,
    safeUrl,
    title: (detected.title || displayDomain(safeUrl)).slice(0, 280),
    ...(info.context?.product?.shortcode
      ? { productShortcode: info.context.product.shortcode }
      : {}),
  };
  wireProjectSaveListenersOnce();

  const recentProjects = info.context?.recentProjects ?? [];
  const nextKey = `${info.connKey ?? ""}|${info.tab.id ?? ""}|${info.url}|${recentProjects.map((p) => p.shortcode).join(",")}`;
  const quickBox = byId("project-save-quick");
  const searchInput = byId<HTMLInputElement>("project-save-search");
  const resultsEl = byId("project-save-results");
  const noteInput = byId<HTMLInputElement>("project-save-note");
  const saveBtn = byId<HTMLButtonElement>("project-save-btn");
  const statusEl = byId("project-save-status");

  const syncSaveBtn = () => {
    if (!selectedProjectSaveTarget) {
      saveBtn.disabled = true;
      saveBtn.textContent = "Pick a Project or Task";
      return;
    }
    saveBtn.disabled = false;
    saveBtn.textContent = `Save to ${selectedProjectSaveTarget.title}`;
  };

  if (projectSaveKey !== nextKey) {
    projectSaveKey = nextKey;
    selectedProjectSaveTarget = null;
    searchInput.value = "";
    noteInput.value = "";
    resultsEl.hidden = true;
    resultsEl.replaceChildren();
    statusEl.hidden = true;
    statusEl.textContent = "";
    statusEl.classList.remove("problem");

    quickBox.replaceChildren();
    for (const proj of recentProjects.slice(0, 5)) {
      const chip = element("button", {
        className: "quick-chip",
        text: proj.name,
      });
      chip.type = "button";
      chip.addEventListener("click", () => {
        selectedProjectSaveTarget = {
          kind: "project",
          shortcode: proj.shortcode,
          title: proj.name,
        };
        for (const el of quickBox.querySelectorAll(".quick-chip")) {
          el.classList.toggle("selected", el === chip);
        }
        resultsEl.hidden = true;
        syncSaveBtn();
      });
      quickBox.append(chip);
    }
    syncSaveBtn();
  }
}

let statementDrawerKey = "";
let statementAccountsLoadedForConn: string | null = null;
let statementAccountsCache: StatementDiffResponse["accounts"] = [];

function renderStatementBucket(
  origin: string,
  title: string,
  items: StatementDiffResponse["missingFromCubby"],
  openByDefault: boolean,
): HTMLElement | null {
  if (items.length === 0) return null;
  const wrap = element("details", { className: "statement-group" });
  wrap.open = openByDefault;
  wrap.append(
    element("summary", {
      className: "statement-group-title",
      text: `${title} (${items.length})`,
    }),
  );
  const ul = element("ul", { className: "statement-row-list" });
  for (const item of items.slice(0, 25)) {
    const li = element("li", { className: "statement-row" });
    const top = element("div", { className: "statement-row-top" });
    top.append(
      element("span", {
        className: "statement-row-desc",
        text: item.description,
      }),
      element("span", {
        className: "statement-row-amt",
        text: `${item.amount < 0 ? "-" : ""}$${Math.abs(item.amount).toFixed(2)}`,
      }),
    );
    const meta = element("div", { className: "statement-row-meta" });
    meta.append(element("span", { text: item.date }));
    if (item.matchedTransactionShortcode) {
      meta.append(
        link(
          new URL("/" + item.matchedTransactionShortcode, origin).href,
          `${item.matchedTransactionShortcode} ↗`,
          "order-link",
        ),
      );
    } else if (item.candidateShortcodes.length > 0) {
      for (const code of item.candidateShortcodes.slice(0, 3)) {
        meta.append(
          link(new URL("/" + code, origin).href, `${code} ↗`, "order-link"),
        );
      }
    }
    if (item.note) {
      meta.append(element("span", { text: item.note }));
    }
    li.append(top, meta);
    ul.append(li);
  }
  if (items.length > 25) {
    ul.append(
      element("li", {
        className: "statement-row-meta",
        text: `+${items.length - 25} more rows`,
      }),
    );
  }
  wrap.append(ul);
  return wrap;
}

let statementListenersWired = false;
let statementAccountsSeq = 0;
let statementCompareSeq = 0;
let statementContext: {
  origin: string;
  connKey: string;
  grantId: string;
  tabId: number;
  url: string;
} | null = null;

function populateStatementAccounts(
  accounts: StatementDiffResponse["accounts"],
) {
  const accountSelect = byId<HTMLSelectElement>("statement-account");
  const compareBtn = byId<HTMLButtonElement>("statement-compare-btn");
  const prev = accountSelect.value;
  accountSelect.replaceChildren(element("option", { text: "Select account…" }));
  (accountSelect.options[0] as HTMLOptionElement).value = "";
  for (const acct of accounts) {
    const opt = element("option", {
      text: `${acct.name} (${acct.shortcode})`,
    });
    opt.value = acct.shortcode;
    accountSelect.append(opt);
  }
  if (prev && accounts.some((a) => a.shortcode === prev)) {
    accountSelect.value = prev;
  }
  compareBtn.disabled = !accountSelect.value;
}

function wireStatementListenersOnce() {
  if (statementListenersWired) return;
  statementListenersWired = true;
  const drawer = byId<HTMLDetailsElement>("statement-diff-drawer");
  const accountSelect = byId<HTMLSelectElement>("statement-account");
  const signSelect = byId<HTMLSelectElement>("statement-sign");
  const compareBtn = byId<HTMLButtonElement>("statement-compare-btn");
  const statusEl = byId("statement-status");
  const resultsEl = byId("statement-results");

  drawer.addEventListener("toggle", () => {
    const ctx = statementContext;
    if (!drawer.open || !ctx) return;
    if (statementAccountsLoadedForConn === ctx.connKey) return;
    const reqSeq = ++statementAccountsSeq;
    const reqConnKey = ctx.connKey;
    statusEl.hidden = false;
    statusEl.classList.remove("problem");
    statusEl.textContent = "Loading your Cubby accounts…";
    void sendToWorker<
      | { ok: true; result: StatementDiffResponse }
      | { ok: false; message: string }
    >({
      type: "statement-diff",
      ...(ctx.grantId ? { expectedGrantId: ctx.grantId } : {}),
    })
      .catch(() => null)
      .then((res) => {
        if (
          reqSeq !== statementAccountsSeq ||
          statementContext?.connKey !== reqConnKey
        ) {
          return;
        }
        if (!res?.ok) {
          statusEl.classList.add("problem");
          statusEl.textContent =
            res?.message ?? "Could not load Cubby accounts.";
          return;
        }
        statementAccountsLoadedForConn = reqConnKey;
        statementAccountsCache = res.result.accounts;
        populateStatementAccounts(res.result.accounts);
        if (res.result.accounts.length === 0) {
          statusEl.textContent = "No authorized financial accounts in Cubby.";
        } else {
          statusEl.hidden = true;
          statusEl.textContent = "";
        }
      });
  });

  accountSelect.addEventListener("change", () => {
    compareBtn.disabled = !accountSelect.value;
  });

  compareBtn.addEventListener("click", () => {
    const ctx = statementContext;
    const accountShortcode = accountSelect.value;
    if (!ctx || !accountShortcode) return;
    const reqSeq = ++statementCompareSeq;
    const reqConnKey = ctx.connKey;
    compareBtn.disabled = true;
    statusEl.hidden = false;
    statusEl.classList.remove("problem");
    statusEl.textContent = "Reading visible transactions…";
    resultsEl.hidden = true;
    resultsEl.replaceChildren();
    const signMode = signSelect.value as "auto" | "card" | "depository";
    void sendToWorker<
      | { ok: true; result: StatementDiffResponse }
      | { ok: false; message: string }
    >({
      type: "statement-diff",
      tabId: ctx.tabId,
      expectedUrl: ctx.url,
      ...(ctx.grantId ? { expectedGrantId: ctx.grantId } : {}),
      accountShortcode,
      signMode,
    })
      .catch(() => null)
      .then((res) => {
        if (
          reqSeq !== statementCompareSeq ||
          statementContext?.connKey !== reqConnKey ||
          ctx.tabId !== page?.tab.id ||
          ctx.url !== page?.url
        ) {
          return;
        }
        compareBtn.disabled = !accountSelect.value;
        if (!res?.ok) {
          statusEl.classList.add("problem");
          statusEl.textContent =
            res?.message ?? "Could not compare transactions.";
          return;
        }
        const diff = res.result;
        if (diff.visibleCount === 0) {
          statusEl.classList.add("problem");
          statusEl.textContent =
            "No visible transaction rows with dates and dollar amounts were found on this page.";
          return;
        }
        statusEl.hidden = true;
        statusEl.textContent = "";
        resultsEl.hidden = false;
        const pills = element("div", { className: "statement-summary-pills" });
        pills.append(
          element("span", {
            className: "pill",
            text: `${diff.visibleCount} visible`,
          }),
          element("span", {
            className: "pill ok",
            text: `${diff.matched.length} matched`,
          }),
        );
        if (diff.missingFromCubby.length > 0) {
          pills.append(
            element("span", {
              className: "pill warn",
              text: `${diff.missingFromCubby.length} missing`,
            }),
          );
        }
        if (diff.refunds.length > 0) {
          pills.append(
            element("span", {
              className: "pill info",
              text: `${diff.refunds.length} refunds`,
            }),
          );
        }
        if (diff.pendingHolds.length > 0) {
          pills.append(
            element("span", {
              className: "pill",
              text: `${diff.pendingHolds.length} pending`,
            }),
          );
        }
        if (diff.ambiguous.length > 0) {
          pills.append(
            element("span", {
              className: "pill warn",
              text: `${diff.ambiguous.length} ambiguous`,
            }),
          );
        }
        resultsEl.append(pills);
        const sections = [
          renderStatementBucket(
            ctx.origin,
            "Missing from Cubby",
            diff.missingFromCubby,
            true,
          ),
          renderStatementBucket(
            ctx.origin,
            "Ambiguous matches",
            diff.ambiguous,
            true,
          ),
          renderStatementBucket(
            ctx.origin,
            "Unmatched refunds & credits",
            diff.refunds,
            true,
          ),
          renderStatementBucket(
            ctx.origin,
            "Pending holds",
            diff.pendingHolds,
            false,
          ),
          renderStatementBucket(
            ctx.origin,
            "Matched in Cubby",
            diff.matched,
            false,
          ),
        ];
        for (const sec of sections) {
          if (sec) resultsEl.append(sec);
        }
      });
  });
}

function renderStatementDiffDrawer(state: ExtensionState, info: PageInfo) {
  const drawer = byId<HTMLDetailsElement>("statement-diff-drawer");
  const connection = state.connection;
  const safeUrl = info.detected?.pageUrl ?? bareUrl(info.url);
  const overrideKey = `${info.tab.id ?? ""}|${info.url}`;
  const showDrawer =
    isStatementLikePage(info) || statementManualOverrideKey === overrideKey;
  if (
    !connection ||
    connection.refusedAt ||
    connection.signedOut ||
    info.tab.id === undefined ||
    !safeUrl ||
    !isHttpsUrl(safeUrl) ||
    !showDrawer
  ) {
    statementContext = null;
    drawer.hidden = true;
    return;
  }
  drawer.hidden = false;

  const accountSelect = byId<HTMLSelectElement>("statement-account");
  const compareBtn = byId<HTMLButtonElement>("statement-compare-btn");
  const statusEl = byId("statement-status");
  const resultsEl = byId("statement-results");

  const grantId = state.config?.config.grant.id ?? "";
  const connKey = `${connection.origin}|${connection.installationId}|${grantId}`;
  statementContext = {
    origin: connection.origin,
    connKey,
    grantId,
    tabId: info.tab.id,
    url: info.url,
  };
  wireStatementListenersOnce();

  if (statementAccountsLoadedForConn === connKey) {
    if (
      accountSelect.options.length <= 1 &&
      statementAccountsCache.length > 0
    ) {
      populateStatementAccounts(statementAccountsCache);
    }
  } else {
    statementAccountsCache = [];
    populateStatementAccounts([]);
  }

  const nextKey = `${connKey}|${info.tab.id}|${info.url}`;
  if (statementDrawerKey !== nextKey) {
    statementDrawerKey = nextKey;
    statusEl.hidden = true;
    statusEl.textContent = "";
    statusEl.classList.remove("problem");
    resultsEl.hidden = true;
    resultsEl.replaceChildren();
    compareBtn.disabled = !accountSelect.value;
  }
}

let lastActivitySignature = "";
function renderRecent(state: ExtensionState, session: SessionState) {
  const { connection } = state;
  const section = byId("history");
  const available = Boolean(
    connection &&
    !connection.refusedAt &&
    !connection.signedOut &&
    state.config,
  );
  section.hidden = !available;
  panelNav.hidden = !available || !isSidePanel;
  byId("popup-activity").hidden = !available || isSidePanel;
  openPanelButton.hidden = !hasSidePanelApi || isSidePanel || sidePanelOpen;
  if (!available || !connection) {
    captureList.replaceChildren();
    byId("latest-activity").replaceChildren();
    lastActivitySignature = "";
    return;
  }
  panelWork.href = new URL("/work", connection.origin).href;
  const origin = connection.origin;
  const runs = session.activeRuns.map((run) => {
    const status = liveRunStatusByCode.get(run.runShortcode);
    return {
      at: run.startedAt,
      title: run.targetLabel,
      outcome: status
        ? runStatusBadge(status).label
        : run.terminal
          ? "Pi case"
          : "Pi case started",
      href: new URL(status?.runUrl ?? run.runUrl, origin).href,
    };
  });
  const rows = [
    ...state.activity.map((activity) => ({
      at: Date.parse(activity.at),
      title: activity.title,
      outcome: outcomeLabel(activity),
      href: activity.entityShortcode
        ? new URL("/" + activity.entityShortcode, origin).href
        : null,
      activity,
    })),
    ...runs.map((run) => ({ ...run, activity: null })),
  ]
    .sort((a, b) => (b.at || 0) - (a.at || 0))
    .slice(0, 20);
  const signature = JSON.stringify([
    origin,
    state.config?.config.grant.id,
    state.paused,
    rows,
  ]);
  if (signature === lastActivitySignature) return;
  lastActivitySignature = signature;
  byId("history-count").textContent = String(rows.length);
  captureList.replaceChildren(
    ...rows.map((row) => {
      if (row.activity) return activityRow(origin, row.activity, state);
      const item = element("li");
      item.append(
        row.href ? link(row.href, row.title, "order-title") : row.title,
        element("span", { className: "order-meta", text: row.outcome }),
      );
      return item;
    }),
  );
  capturesEmpty.hidden = rows.length > 0;
  const latest = byId("latest-activity");
  const first = rows[0];
  if (!first) {
    latest.textContent = "No browser activity yet";
  } else {
    const label = `${first.outcome} · ${first.title}`;
    latest.replaceChildren(first.href ? link(first.href, label) : label);
    latest.title = label;
  }
}

// Instant ⌘⇧Y household search inside the popup.
let searchTimer: ReturnType<typeof setTimeout> | null = null;
let searchSeq = 0;
let lastSearchConnectionKey: string | null = null;
let activeSearchConnection: ExtensionState["connection"] = null;
let activeSearchGrantId: string | null = null;

function connectionKeyOf(
  connection: ExtensionState["connection"],
  grantId?: string | null,
): string | null {
  if (!connection || connection.refusedAt || connection.signedOut) return null;
  return `${connection.origin}|${connection.installationId}|${grantId ?? ""}`;
}

function clearSearch() {
  if (searchTimer !== null) {
    clearTimeout(searchTimer);
    searchTimer = null;
  }
  searchSeq++;
  searchInput.value = "";
  searchResults.hidden = true;
  searchResults.replaceChildren();
}

searchInput.addEventListener("input", () => {
  if (searchTimer !== null) {
    clearTimeout(searchTimer);
    searchTimer = null;
  }
  const query = searchInput.value.trim();
  const initiatingConn = activeSearchConnection;
  const initiatingGrantId = activeSearchGrantId;
  const initiatingKey = connectionKeyOf(initiatingConn, initiatingGrantId);
  if (!query || !initiatingConn || !initiatingKey || !initiatingGrantId) {
    searchSeq++;
    searchResults.hidden = true;
    searchResults.replaceChildren();
    return;
  }
  const seq = ++searchSeq;
  searchTimer = setTimeout(() => {
    searchTimer = null;
    void (async () => {
      if (seq !== searchSeq) return;
      const state = await readState();
      if (
        seq !== searchSeq ||
        connectionKeyOf(
          state.connection,
          state.config?.config.grant.id ?? null,
        ) !== initiatingKey
      ) {
        return;
      }
      const origin = initiatingConn.origin;
      const res = await sendToWorker<SearchResponse | null>({
        type: "search",
        query,
        limit: 8,
        expectedOrigin: initiatingConn.origin,
        expectedInstallationId: initiatingConn.installationId,
        expectedGrantId: initiatingGrantId,
      }).catch(() => null);
      if (seq !== searchSeq) return;
      const freshState = await readState();
      if (
        seq !== searchSeq ||
        connectionKeyOf(
          freshState.connection,
          freshState.config?.config.grant.id ?? null,
        ) !== initiatingKey
      ) {
        return;
      }
      const hits = res?.results ?? [];
      searchResults.hidden = false;
      if (!hits.length) {
        searchResults.replaceChildren(
          element("li", {
            className: "search-empty",
            text: "No matches in Cubby.",
          }),
        );
        return;
      }
      searchResults.replaceChildren(
        ...hits.map((hit) => {
          const li = element("li");
          const a = element("a", { className: "search-hit" });
          a.href = new URL(hit.url, origin).href;
          a.target = "_blank";
          a.rel = "noreferrer";
          const main = element("span", { className: "search-hit-main" });
          main.append(
            element("span", { className: "search-hit-title", text: hit.title }),
          );
          if (hit.subtitle) {
            main.append(
              element("span", {
                className: "search-hit-sub",
                text: hit.subtitle,
              }),
            );
          }
          a.append(
            main,
            element("span", {
              className: "search-hit-code",
              text: hit.shortcode,
            }),
          );
          li.append(a);
          return li;
        }),
      );
    })();
  }, 180);
});

searchInput.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    clearSearch();
  } else if (event.key === "Enter") {
    const first =
      searchResults.querySelector<HTMLAnchorElement>("a.search-hit");
    if (first) {
      event.preventDefault();
      window.open(first.href, "_blank", "noreferrer");
    }
  }
});

pause.addEventListener("change", () => {
  const paused = pause.checked;
  // A render begun before the click can still be reading the old setting.
  pause.disabled = true;
  void setPaused(paused).then(
    () => {
      pause.disabled = false;
      if (!paused) void start();
      else void render();
    },
    () => {
      pause.disabled = false;
      showError("Could not save the browser pause setting.");
      void render();
    },
  );
});

retrySyncBtn.addEventListener("click", () => {
  retrySyncBtn.disabled = true;
  showError(null);
  void ensureDefaultConnection()
    .then(() => sendToWorker<boolean>({ type: "sync-config" }))
    .catch(() => false)
    .then(async (ok) => {
      retrySyncBtn.disabled = false;
      if (!ok) {
        const latest = await readState();
        if (!latest.connection?.signedOut && !latest.connection?.refusedAt) {
          showError("Could not reach Cubby. Check that you are signed in.");
        }
      }
      await start();
    });
});

reenableBrowserBtn.addEventListener("click", () => {
  reenableBrowserBtn.disabled = true;
  showError(null);
  void sendToWorker<boolean>({ type: "re-enable-browser" })
    .catch(() => false)
    .then(async () => {
      reenableBrowserBtn.disabled = false;
      await start();
    });
});

devOriginForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const raw = devOriginInput.value.trim();
  let origin: string;
  try {
    origin = new URL(raw).origin;
  } catch {
    showError("Enter a valid http:// or https:// Cubby origin.");
    return;
  }
  if (!isAllowedCaptureOrigin(origin)) {
    showError("That Cubby origin is not allowed by this build.");
    return;
  }
  showError(null);
  activeSearchConnection = null;
  clearSearch();
  const submitBtn = devOriginForm.querySelector<HTMLButtonElement>(
    'button[type="submit"]',
  );
  if (submitBtn) submitBtn.disabled = true;
  void (async () => {
    const ok = await sendToWorker<boolean>({
      type: "set-dev-origin",
      origin,
    }).catch(() => false);
    if (submitBtn) submitBtn.disabled = false;
    if (ok) {
      const latest = await readState();
      await loadPage(latest, {
        mode: isSidePanel ? "known_only" : "active",
      }).catch(() => {});
    }
    await render();
  })();
});

function triggerStagedUpdateReload() {
  const bannerBtn = byId<HTMLButtonElement>("update-reload");
  const inlineBtn = byId<HTMLButtonElement>("updater-inline-reload");
  bannerBtn.disabled = true;
  inlineBtn.disabled = true;
  updaterMessage = "Applying update…";
  renderUpdater();
  void sendToWorker<{ ok: boolean; deferred?: boolean; message?: string }>({
    type: "updater-activate",
  })
    .catch(() => null)
    .then((res) => {
      bannerBtn.disabled = false;
      inlineBtn.disabled = false;
      if (!res?.ok) {
        updaterMessage = res?.message ?? "Could not reload right now.";
        renderUpdater();
      }
    });
}

byId("update-reload").addEventListener("click", triggerStagedUpdateReload);
byId("updater-inline-reload").addEventListener(
  "click",
  triggerStagedUpdateReload,
);

byId("updater-check").addEventListener("click", () => {
  const btn = byId<HTMLButtonElement>("updater-check");
  btn.disabled = true;
  byId("updater-status-text").textContent = "Checking…";
  void sendToWorker<UpdaterStatus | null>({ type: "updater-check" })
    .catch(() => null)
    .then((res) => {
      btn.disabled = false;
      updaterStatus = res;
      updaterMessage = null;
      renderUpdater();
    });
});

byId("updater-reset").addEventListener("click", () => {
  const btn = byId<HTMLButtonElement>("updater-reset");
  btn.disabled = true;
  updaterMessage = "Fetching latest release…";
  renderUpdater();
  void sendToWorker<{ ok: boolean; message?: string }>({
    type: "updater-reset-release",
  })
    .catch(() => null)
    .then((res) => {
      btn.disabled = false;
      if (!res?.ok) {
        updaterMessage = res?.message ?? "Could not reset to release.";
        renderUpdater();
      }
    });
});

byId("statement-manual-toggle").addEventListener("click", () => {
  if (
    !page ||
    page.denied ||
    page.contextState === "deferred" ||
    page.tab.id === undefined
  ) {
    return;
  }
  const targetTabId = page.tab.id;
  const targetUrl = page.url;
  statementManualOverrideKey = `${targetTabId}|${targetUrl}`;
  const drawer = byId<HTMLDetailsElement>("statement-diff-drawer");
  void render().then(() => {
    if (
      drawer.hidden ||
      !statementContext ||
      statementContext.tabId !== targetTabId ||
      statementContext.url !== targetUrl ||
      page?.tab.id !== targetTabId ||
      page?.url !== targetUrl
    ) {
      return;
    }
    drawer.open = true;
    drawer.scrollIntoView({ behavior: "smooth", block: "nearest" });
  });
});

let disconnectPending = false;
byId("disconnect").addEventListener("click", () => {
  if (disconnectPending) return;
  const disconnectBtn = byId<HTMLButtonElement>("disconnect");
  const initiatingGrantId = activeSearchGrantId;
  if (!initiatingGrantId) {
    showError("Sync Cubby before disabling this browser.");
    return;
  }
  disconnectPending = true;
  disconnectBtn.disabled = true;
  void (async () => {
    try {
      const { connection, config } = await readState();
      const liveGrantId = config?.config.grant.id ?? null;
      if (liveGrantId !== initiatingGrantId) {
        showError("Signed-in Cubby account changed; sync before disabling.");
        await render();
        return;
      }
      if (!connection) {
        await render();
        return;
      }
      const res = await cubby(connection, "grant", {
        method: "DELETE",
        timeout: 8_000,
        expectedGrantId: initiatingGrantId,
      }).catch(() => null);
      if (res && res.status === 409) {
        showError("Signed-in Cubby account changed; sync before disabling.");
        await render();
        return;
      }
      const wrote = await writeConnection(
        {
          ...connection,
          signedOut: false,
          refusedAt: new Date().toISOString(),
          refusal: "Disabled on this browser.",
        },
        { onlyForGrantId: initiatingGrantId },
      );
      if (!wrote) {
        showError("Signed-in Cubby account changed; sync before disabling.");
        await render();
        return;
      }
      activeSearchConnection = null;
      activeSearchGrantId = null;
      clearSearch();
      page = null;
      liveRunStatus = null;
      liveRunStatusByCode.clear();
      lastRunProposalStatusByCode.clear();
      await render();
    } finally {
      disconnectPending = false;
      disconnectBtn.disabled = false;
    }
  })();
});

let renderQueued = false;
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && Object.hasOwn(changes, "connection")) {
    activeSearchConnection = null;
    clearSearch();
  }
  if (
    area === "session" &&
    (Object.hasOwn(changes, "activeRun") ||
      Object.hasOwn(changes, "activeRuns") ||
      Object.hasOwn(changes, "selectedRunShortcode"))
  ) {
    void pollActiveRunOnce();
  }
  if (
    (area === "local" &&
      Object.keys(changes).some(
        (key) =>
          ["connection", "config", "paused", "activity"].includes(key) ||
          key.startsWith("orderHistoryProfiles:") ||
          previousProfileSites.some((site) => key.startsWith(site + ":")) ||
          key.startsWith("parcelReview:") ||
          key.startsWith("parcelChecksPaused:") ||
          key.startsWith("evidencePause:"),
      )) ||
    (area === "session" &&
      (Object.hasOwn(changes, "evidenceHandoff") ||
        Object.hasOwn(changes, "activeRun") ||
        Object.hasOwn(changes, "activeRuns") ||
        Object.hasOwn(changes, "selectedRunShortcode")))
  ) {
    if (renderQueued) return;
    renderQueued = true;
    queueMicrotask(() => {
      renderQueued = false;
      void render();
    });
  }
});

async function ensureFreshConfig(
  connection: NonNullable<ExtensionState["connection"]>,
): Promise<boolean> {
  let synced = await sendToWorker<boolean>({ type: "sync-config" }).catch(
    () => false,
  );
  if (!synced) {
    const res = await syncConfig(connection, { force: true }).catch(() => null);
    synced = res?.status === "ok";
  }
  configSyncFailed = !synced;
  if (synced) {
    showError(null);
  }
  return synced;
}

if (isSidePanel) {
  let tabRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  const scheduleTabRefresh = () => {
    if (tabRefreshTimer !== null) clearTimeout(tabRefreshTimer);
    tabRefreshTimer = setTimeout(() => {
      tabRefreshTimer = null;
      void (async () => {
        const tab = await currentTab();
        if (tab?.id === page?.tab.id && tab?.url === page?.url) return;
        const rev = ++pageRevision;
        page = null;
        localPage = null;
        debugSnapshot = null;
        debugUrl = null;
        memoryOutcome = null;
        const state = await readState();
        const hint = await readLocalPage(state, tab);
        if (rev !== pageRevision) return;
        localPage = hint;
        await render();
        if (
          rev !== pageRevision ||
          !tab?.url ||
          tab.id === undefined ||
          !state.connection ||
          state.connection.refusedAt ||
          state.paused
        )
          return;
        const synced = await ensureFreshConfig(state.connection);
        if (synced && rev === pageRevision) {
          // Passive panel navigation consults the local index. Unknown pages
          // stay local until the member chooses Check in Cubby.
          await loadPage(await readState(), {
            mode: "known_only",
            pinnedTab: { id: tab.id, url: tab.url, rev },
          }).catch(() => {});
        }
        await render();
      })();
    }, 180);
  };
  chrome.tabs.onActivated.addListener(() => scheduleTabRefresh());
  chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
    if (tab.active && (changeInfo.status === "complete" || changeInfo.url)) {
      scheduleTabRefresh();
    }
  });
}

/** Render local identity first, then refresh policy before reading any DOM. */
async function start() {
  await ensureDefaultConnection();
  const state = await readState();
  const tab = await currentTab();
  const beforeRender = pageRevision;
  const hint = await readLocalPage(state, tab);
  if (beforeRender !== pageRevision) return;
  localPage = hint;
  await render();
  const rev = pageRevision;
  void refreshSidePanelOpen(tab?.windowId);
  void refreshUpdaterStatus();
  const { connection } = state;
  if (connection && !connection.refusedAt) {
    void pollActiveRunOnce();
    const synced = await ensureFreshConfig(connection);
    if (synced && rev === pageRevision) {
      await loadPage(await readState(), {
        mode: isSidePanel ? "known_only" : "active",
        ...(tab?.url && tab.id !== undefined
          ? { pinnedTab: { id: tab.id, url: tab.url, rev } }
          : {}),
      }).catch(() => {});
    } else if (!synced) {
      const latest = await readState();
      if (
        latest.connection &&
        !latest.connection.refusedAt &&
        !latest.connection.signedOut
      ) {
        showError("Couldn’t refresh Cubby settings. Click Retry sync.");
      }
    }
  }
  await render();
}

void start();
