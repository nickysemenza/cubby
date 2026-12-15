/**
 * The toolbar popup, also served as the options page.
 *
 * Streamlined 0.15.0 layout:
 * 1. Header + Connection + Pause switch + Settings ↗.
 * 2. Live Pi Run strip (polls `GET /api/capture/runs/:shortcode` while open).
 * 3. Current page card:
 *    - Exact match (Purchase / Product / Recipe) + Investigate in Cubby
 *    - Fuzzy Jev match ("Looks like [Name]") with explicit Link vs Save as new
 *    - New page 1-click Save + Investigate store (when VendorAccount matches)
 *    - Compact "Similar in Cubby" links
 * 4. Chrome access gap (broad all-sites grant if missing) & Recent activity.
 */
import type {
  ClipDestination,
  ClipIntent,
  ContextRequest,
  InvestigateResponse,
  PageContext,
  QuickActionResponse,
  RunStatusResponse,
  SearchResponse,
  Stage,
} from "./api.ts";
import { bareUrl, clipSummary, cubby, isHttpsUrl } from "./api.ts";
import type { ClipResult, ClipTargets } from "./clip.ts";
import {
  BUILD_ID,
  CAPTURE_ORIGINS,
  UPDATER_ENABLED,
} from "./capture-origins.ts";
import {
  BROAD_ORIGINS,
  hasBroadAccess,
  isDenied,
  syncConfig,
} from "./config-sync.ts";
import { displayDomain } from "./deny-list.ts";
import type { PageKind } from "./inspect.ts";
import { sendToWorker, type DebugSnapshot, type Detected } from "./messages.ts";
import {
  parseConnectionCode,
  readSession,
  readState,
  setPaused,
  writeConnection,
  type ActivityRecord,
  type ExtensionState,
  type SessionState,
} from "./state.ts";
import type { UpdaterStatus } from "./updater.ts";

const byId = <T extends HTMLElement>(id: string) =>
  document.getElementById(id) as T;

const connectionStatus = byId("connection-status");
const connectionDot = byId("connection-dot");
const connectPanel = byId("connect-panel");
const connectOneClick = byId<HTMLAnchorElement>("connect-one-click");
const manualConnect = byId<HTMLDetailsElement>("manual-connect");
const connectForm = byId<HTMLFormElement>("connect-form");
const codeInput = byId<HTMLInputElement>("connection-code");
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
const KIND_LABELS: Record<PageKind, string> = {
  order: "Order",
  order_list: "Orders",
  product: "Product",
  recipe: "Recipe",
  pdf: "PDF",
  page: "Page",
};

// Always render in Cubby warm parchment Light Mode.
document.documentElement.dataset["theme"] = "light";

/** Opens Chrome's persistent Side Panel directly inside a user gesture. */
function openSidePanel(windowId?: number) {
  const api = (
    chrome as unknown as {
      sidePanel?: { open?: (opts: { windowId?: number }) => Promise<void> };
    }
  ).sidePanel;
  if (!api?.open) return;
  if (windowId !== undefined) {
    void api.open({ windowId }).catch(() => {});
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
      if (win?.id !== undefined)
        void api.open?.({ windowId: win.id }).catch(() => {});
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
) {
  container.replaceChildren();
  const search = element("input");
  search.type = "search";
  search.placeholder = "Search…";
  search.setAttribute("aria-label", "Search destinations");
  const list = element("ul", { className: "picker-list" });
  const draw = () => {
    const query = search.value.trim().toLowerCase();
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
    onChange(null);
  };
  search.addEventListener("input", draw);
  container.append(search, list);
  draw();
}

type ContextState = "idle" | "loading" | "matched" | "unmatched" | "failed";

type PageInfo = {
  tab: chrome.tabs.Tab;
  url: string;
  denied: boolean;
  detected: Detected | null;
  context: PageContext | null;
  contextState: ContextState;
};

let page: PageInfo | null = null;
let pageRevision = 0;
let liveRunStatus: RunStatusResponse | null = null;
let runPollTimer: ReturnType<typeof setTimeout> | null = null;

/** The tab the popup describes: the active tab, unless it is this page. */
async function currentTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.url || tab.url.startsWith(chrome.runtime.getURL(""))) return null;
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

/** Reads the current page once per popup open, with explicit revision-guarded context states. */
async function loadPage(state: ExtensionState) {
  const tab = await currentTab();
  const connection = state.connection;
  if (!tab?.url || tab.id === undefined || !connection || connection.refusedAt)
    return;
  const url = tab.url;
  if (URL.canParse(url) && new URL(url).origin === connection.origin) return;
  const denied = isDenied(url, state);
  const rev = ++pageRevision;
  const info: PageInfo = {
    tab,
    url,
    denied,
    detected: null,
    context: null,
    contextState: "idle",
  };
  page = info;
  if (denied || state.paused) return;
  const detected = await sendToWorker<Detected | null>({
    type: "detect",
    tabId: tab.id,
  }).catch(() => null);
  if (rev !== pageRevision) return;
  info.detected = detected;
  if (!detected) {
    info.contextState = "unmatched";
    await render();
    return;
  }
  const skipAutoContext = Boolean(detected.challenge || detected.multiRecord);
  info.contextState = skipAutoContext ? "unmatched" : "loading";
  await render();
  if (!skipAutoContext) {
    await loadContext(info, rev);
    if (rev === pageRevision) await render();
  }
}

/** Asks Cubby what it knows about the detected page (exact + Jev fuzzy + pantry + order-list diff). */
async function loadContext(info: PageInfo, rev = pageRevision) {
  const state = await readState();
  const { connection } = state;
  if (
    !connection ||
    !info.detected ||
    info.detected.challenge ||
    info.detected.multiRecord ||
    !isHttpsUrl(info.detected.pageUrl) ||
    isDenied(info.detected.pageUrl, state)
  ) {
    info.contextState = "unmatched";
    return;
  }
  const response = await cubby<PageContext>(connection, "context", {
    body: contextRequest(info.detected),
  }).catch(() => null);
  if (rev !== pageRevision) return;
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
  } else {
    info.contextState = "failed";
  }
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
    return;
  }
  const status = await sendToWorker<RunStatusResponse | null>({
    type: "run-status",
    runShortcode: activeRun.runShortcode,
  }).catch(() => null);
  if (status) {
    liveRunStatus = status;
    await render();
    if (status.status === "running") {
      runPollTimer = setTimeout(() => void pollActiveRunOnce(), 2_500);
    }
  }
}

let revision = 0;
async function render() {
  const version = ++revision;
  const state = await readState();
  const session = await readSession();
  const { connection } = state;
  if (version !== revision) return;
  const usable = Boolean(connection && !connection.refusedAt);
  const config = state.config?.config ?? null;
  connectPanel.hidden = usable;
  const primaryOrigin = CAPTURE_ORIGINS[0] ?? null;
  if (primaryOrigin) {
    connectOneClick.hidden = false;
    connectOneClick.href = new URL(
      "/settings/connections?connectChrome=1#browser-companion",
      primaryOrigin,
    ).href;
  } else {
    connectOneClick.hidden = true;
    manualConnect.open = true;
  }
  byId("settings").hidden = !connection;
  manage.hidden = !connection;
  if (connection)
    manage.href = new URL(
      "/settings/connections#browser-companion",
      connection.origin,
    ).href;
  pauseRow.hidden = !usable;
  pause.checked = state.paused;
  const liveReady = usable && !state.paused && !!config;
  connectionStatus.classList.toggle("on", liveReady);
  connectionDot.classList.toggle("on", liveReady);
  connectionDot.classList.toggle("warn", usable && state.paused);
  const usableConn = usable && config ? connection : null;
  const currentConnKey = connectionKeyOf(usableConn);
  activeSearchConnection = usableConn;
  if (currentConnKey !== lastSearchConnectionKey) {
    lastSearchConnectionKey = currentConnKey;
    clearSearch();
  }
  searchSection.hidden = !usable || !config;
  connectionStatus.textContent = !connection
    ? "Not connected."
    : connection.refusedAt
      ? "Stopped: " + connection.refusal
      : !config
        ? "Connection unavailable"
        : state.paused
          ? "Connected · Paused"
          : "Connected";
  account.hidden = !usable || !config;
  account.textContent = config
    ? [connection?.deviceLabel ?? config.grant.deviceLabel, config.member.name]
        .filter(Boolean)
        .join(" · ")
    : "";

  await renderAccess(state);
  if (version !== revision) return;
  renderActiveRun(state, session);
  renderCurrent(state);
  renderDebugDrawer(state);
  renderRecent(state);
  renderUpdater();
}

let updaterStatus: UpdaterStatus | null = null;
let updaterMessage: string | null = null;

function renderUpdater() {
  const banner = byId("update-banner");
  const bannerText = byId("update-banner-text");
  const bannerMsg = byId("update-banner-msg");
  const checkRow = byId("updater-check-row");
  const statusText = byId("updater-status-text");
  const devRow = byId("updater-dev-row");
  const devLabel = byId("updater-dev-label");
  const holdInput = byId<HTMLInputElement>("updater-hold");

  if (!UPDATER_ENABLED || !updaterStatus?.ok) {
    banner.hidden = true;
    checkRow.hidden = true;
    devRow.hidden = true;
    return;
  }

  checkRow.hidden = false;
  const hasStaged = Boolean(
    updaterStatus.stagedVersion &&
    updaterStatus.stagedBuildId &&
    updaterStatus.stagedBuildId !== BUILD_ID,
  );
  banner.hidden = !hasStaged;
  if (hasStaged) {
    bannerText.textContent = `Update ${updaterStatus.stagedVersion} ready`;
  }
  bannerMsg.hidden = !updaterMessage;
  bannerMsg.textContent = updaterMessage ?? "";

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
    holdInput.checked = Boolean(updaterStatus.holdLocal);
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

function renderActiveRun(state: ExtensionState, session: SessionState) {
  const section = byId("active-run-section");
  const card = byId("active-run");
  const run = session.activeRun;
  const origin = state.connection?.origin;
  if (!run || !origin || state.connection?.refusedAt) {
    section.hidden = true;
    card.replaceChildren();
    return;
  }
  section.hidden = false;
  card.replaceChildren();

  const status =
    liveRunStatus?.runShortcode === run.runShortcode ? liveRunStatus : null;
  const statusKind = status?.status ?? "running";
  const pillText = status?.pendingIntervention
    ? "Needs you"
    : status?.pendingProposal
      ? "Ready to review"
      : statusKind === "completed"
        ? "Done"
        : statusKind === "failed"
          ? "Failed"
          : statusKind === "cancelled"
            ? "Cancelled"
            : "Investigating";
  const pillClass = status?.pendingIntervention
    ? "pill warn"
    : statusKind === "failed"
      ? "pill problem"
      : statusKind === "completed" || status?.pendingProposal
        ? "pill ok"
        : "pill";

  const header = element("div", { className: "run-header" });
  const titleWrap = element("div", { className: "run-title" });
  titleWrap.append(
    element("span", { className: pillClass, text: pillText }),
    element("strong", { className: "memory-code", text: run.runShortcode }),
  );
  const dismiss = element("button", {
    className: "secondary run-dismiss",
    text: "Dismiss",
  });
  dismiss.type = "button";
  dismiss.addEventListener("click", () => {
    liveRunStatus = null;
    if (runPollTimer !== null) {
      clearTimeout(runPollTimer);
      runPollTimer = null;
    }
    void sendToWorker({ type: "dismiss-active-run" }).then(() => render());
  });
  header.append(titleWrap, dismiss);
  card.append(header);

  const subtitle = status?.pendingIntervention
    ? status.pendingIntervention.prompt
    : status?.pendingProposal
      ? `${status.pendingProposal.summary} (${status.pendingProposal.actionCount} ${status.pendingProposal.actionCount === 1 ? "change" : "changes"})`
      : status?.summary || status?.stage || `Checking ${run.targetLabel}…`;
  card.append(element("p", { text: subtitle }));

  const actions = element("div", { className: "actions" });
  const runHref = new URL(status?.runUrl ?? run.runUrl, origin).href;
  const openPanelBtn = element("button", { text: "Open Side Panel" });
  openPanelBtn.type = "button";
  openPanelBtn.addEventListener("click", () => {
    openSidePanel(page?.tab.windowId);
  });
  actions.append(openPanelBtn);
  if (
    status?.pendingIntervention?.openUrl &&
    isHttpsUrl(status.pendingIntervention.openUrl)
  ) {
    actions.append(
      link(
        status.pendingIntervention.openUrl,
        "Open site ↗",
        "button-link secondary",
      ),
    );
  }
  actions.append(
    link(
      runHref,
      status?.pendingProposal ? "Review in Cubby ↗" : "Cubby ↗",
      "entity-link",
    ),
  );
  card.append(actions);
}

let debugSnapshot: DebugSnapshot | null = null;
let debugUrl: string | null = null;
let debugLoading = false;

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
  const rows: [string, string][] = [
    ["Kind", snap.kind],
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
        snap.lineEvidenceCount > 0 ? `lines:${snap.lineEvidenceCount}` : null,
      ]
        .filter(Boolean)
        .join(", ") || "none",
    ],
    [
      "Payload",
      `${snap.compactTextChars.toLocaleString()} chars · ${snap.evidenceBlockCount} blocks · ${snap.evidenceLinkCount} links · ${snap.evidenceImageCount} imgs`,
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

  if (snap.images.length) {
    imagesWrap.hidden = false;
    for (const img of snap.images) {
      const dims = img.width && img.height ? `${img.width}×${img.height}` : "—";
      const item = element("li");
      item.append(
        element("span", { text: `[${img.source} ${dims}]` }),
        element("span", { text: img.url }),
      );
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
      text: "Chrome needs site access so Cubby can read pages and run investigations.",
    }),
  );
  const grant = element("button", { text: "Allow on all sites" });
  grant.type = "button";
  grant.addEventListener("click", () => {
    void chrome.permissions
      .request({ origins: BROAD_ORIGINS })
      .catch(() => false)
      .then((allowed) => {
        if (!allowed) showError("Chrome access to all sites is still off.");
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
  heading.append(
    element("h3", { className: "order-title", text: record.title }),
  );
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
  if (record.completenessScore != null)
    status.textContent += ` · ${Math.round(record.completenessScore * (record.completenessScore <= 1 ? 100 : 1))}% complete`;
  meta.append(status);
  row.append(heading, meta);
  if (record.enrichment)
    row.append(
      element("p", { className: "order-enrichment", text: record.enrichment }),
    );
  const previews = record.previews ?? [];
  if (previews.length) {
    const products = element("ul", { className: "order-products" });
    for (const product of previews.slice(0, 2)) {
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
    if (count > 2)
      row.append(
        element("p", { className: "order-more", text: `+${count - 2} more` }),
      );
  }
  return row;
}

function percent(score: number | null) {
  if (score == null) return null;
  return Math.round(score <= 1 ? score * 100 : score);
}

const plural = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;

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

let memoryOutcome: {
  url: string;
  text: string;
  problem: boolean;
  shortcode: string | null;
} | null = null;
let quickActionPendingUrl: string | null = null;

function launchInvestigate(options: {
  targetKind: "purchase" | "vendor_account" | "product";
  shortcode: string;
  url?: string;
  targetLabel: string;
  button: HTMLButtonElement;
  info: PageInfo;
}) {
  // Open Chrome's Side Panel synchronously inside the user gesture so the
  // member watches Pi's live steps and approvals without switching tabs.
  openSidePanel(options.info.tab.windowId);
  options.button.disabled = true;
  memoryOutcome = {
    url: options.info.url,
    text: "Starting Pi investigation…",
    problem: false,
    shortcode: null,
  };
  void render();
  void sendToWorker<
    { ok: true; run: InvestigateResponse } | { ok: false; message: string }
  >({
    type: "investigate",
    targetKind: options.targetKind,
    shortcode: options.shortcode,
    ...(options.url ? { url: options.url } : {}),
    targetLabel: options.targetLabel,
  })
    .catch(() => null)
    .then(async (res) => {
      options.button.disabled = false;
      if (!res?.ok) {
        memoryOutcome = {
          url: options.info.url,
          text: res?.message ?? "Couldn’t start investigation.",
          problem: true,
          shortcode: null,
        };
        await render();
        return;
      }
      memoryOutcome = {
        url: options.info.url,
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
  options.button.disabled = true;
  memoryOutcome = {
    url: options.info.url,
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
  })
    .catch(() => null)
    .then(async (outcome) => {
      memoryOutcome = outcome?.ok
        ? {
            url: options.info.url,
            text: clipSummary(outcome.response),
            problem:
              outcome.response.stage === "needs_review" ||
              outcome.response.reviewReasons.length > 0,
            shortcode: outcome.response.entity?.shortcode ?? null,
          }
        : {
            url: options.info.url,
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
  lastUnitPrice: number | null | undefined,
): { text: string; tone?: "pos" | "warn" } | null {
  if (lastUnitPrice == null || !Number.isFinite(lastUnitPrice)) return null;
  const lastFmt = money(lastUnitPrice);
  if (!lastFmt) return null;
  if (
    pagePrice === undefined ||
    (pageCurrency && pageCurrency.toUpperCase() !== "USD")
  ) {
    return { text: `${lastFmt} last paid` };
  }
  const diff = Math.round((pagePrice - lastUnitPrice) * 100) / 100;
  if (Math.abs(diff) < 0.01) {
    return { text: `${money(pagePrice)} · Same as last paid`, tone: "pos" };
  }
  if (diff < 0) {
    return {
      text: `${money(pagePrice)} · ${money(Math.abs(diff))} lower than ${lastFmt}`,
      tone: "pos",
    };
  }
  return {
    text: `${money(pagePrice)} · ${money(diff)} higher than ${lastFmt}`,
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

function renderPurchaseMemory(
  memory: HTMLElement,
  origin: string,
  info: PageInfo,
  purchase: NonNullable<PageContext["purchase"]>,
) {
  const score = percent(purchase.completenessScore);
  const top = element("div", { className: "memory-top" });
  const badges = element("div", { className: "memory-badges" });
  badges.append(
    element("span", { className: "pill ok", text: "In Cubby" }),
    element("span", {
      className: purchase.stage === "needs_review" ? "pill warn" : "pill purch",
      text: STAGE_LABELS[purchase.stage],
    }),
  );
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
      "Completeness",
      `${score}% complete`,
      score === 100 ? "pos" : undefined,
    );
  }
  if (facts.childElementCount > 0) memory.append(facts);

  if (score != null) {
    const meter = element("div", { className: "meter" });
    const fill = element("div", {
      className: score >= 95 ? "meter-fill-pos" : "meter-fill-warn",
    });
    fill.style.width = `${Math.max(4, Math.min(100, score))}%`;
    meter.append(fill);
    memory.append(meter);
  }

  const gaps = purchase.itemized ? gapSummary(purchase) : "";
  if (gaps)
    memory.append(element("p", { className: "memory-gaps", text: gaps }));

  const actions = element("div", { className: "actions memory-actions" });
  const href = new URL("/" + purchase.shortcode, origin).href;
  if (purchase.recommendedAction === "itemize") {
    const itemize = element("button", { text: "Itemize order" });
    itemize.type = "button";
    itemize.id = "memory-action";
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
  } else if (purchase.recommendedAction === "review") {
    actions.append(link(href, "Review in Cubby ↗", "button-link"));
  }
  const investigate = element("button", {
    text: "Investigate",
    ...(actions.childElementCount > 0 ? { className: "secondary" } : {}),
  });
  investigate.type = "button";
  investigate.id = "memory-investigate";
  investigate.addEventListener("click", () => {
    const safePageUrl =
      info.detected?.pageUrl ?? bareUrl(info.url) ?? undefined;
    launchInvestigate({
      targetKind: "purchase",
      shortcode: purchase.shortcode,
      ...(safePageUrl ? { url: safePageUrl } : {}),
      targetLabel: purchase.title || purchase.shortcode,
      button: investigate,
      info,
    });
  });
  actions.append(investigate);
  memory.append(actions, entityLinks(origin, purchase.shortcode));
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
  if (vendorAcct) {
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

  if (vendorAcct) {
    const actions = element("div", { className: "actions memory-actions" });
    const investigate = element("button", {
      text:
        diff.missingCount > 0 || diff.gapCount > 0
          ? "Investigate gaps"
          : `Investigate ${vendorAcct.vendorName}`,
    });
    investigate.type = "button";
    investigate.id = "memory-investigate";
    investigate.addEventListener("click", () => {
      const safePageUrl =
        info.detected?.pageUrl ?? bareUrl(info.url) ?? undefined;
      launchInvestigate({
        targetKind: "vendor_account",
        shortcode: vendorAcct.shortcode,
        ...(safePageUrl ? { url: safePageUrl } : {}),
        targetLabel: vendorAcct.vendorName,
        button: investigate,
        info,
      });
    });
    actions.append(investigate);
    memory.append(
      actions,
      entityLinks(origin, vendorAcct.shortcode, "Open account"),
    );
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
    product.lastUnitPrice ?? product.lastPrice,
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
  top.append(
    badges,
    element("strong", { className: "memory-code", text: product.shortcode }),
  );
  memory.append(top);

  const facts = element("div", { className: "fact-grid" });
  addFact(facts, "Product", product.name);
  if (stock) addFact(facts, "On hand", stock);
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
  memory.append(facts);

  const actions = element("div", { className: "actions memory-actions" });
  const investigate = element("button", { text: "Investigate" });
  investigate.type = "button";
  investigate.id = "memory-investigate";
  investigate.addEventListener("click", () => {
    const safePageUrl =
      info.detected?.pageUrl ?? bareUrl(info.url) ?? undefined;
    launchInvestigate({
      targetKind: "product",
      shortcode: product.shortcode,
      ...(safePageUrl ? { url: safePageUrl } : {}),
      targetLabel: product.name,
      button: investigate,
      info,
    });
  });
  actions.append(investigate);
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
    if (pantry.missingNames.length > 0) {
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

  const actions = element("div", { className: "actions memory-actions" });
  const mealBtn = element("button", { text: "Add to tonight’s dinner" });
  mealBtn.type = "button";
  mealBtn.disabled = quickActionPendingUrl === info.url;
  mealBtn.addEventListener("click", () => {
    if (quickActionPendingUrl === info.url) return;
    quickActionPendingUrl = info.url;
    memoryOutcome = {
      url: info.url,
      text: "Adding to dinner…",
      problem: false,
      shortcode: null,
    };
    void render();
    void sendToWorker<
      { ok: true; result: QuickActionResponse } | { ok: false; message: string }
    >({
      type: "quick-action",
      action: {
        action: "add_recipe_to_meal",
        recipeShortcode: recipe.shortcode,
        mealType: "dinner",
      },
    })
      .catch(() => null)
      .then((res) => {
        memoryOutcome = res?.ok
          ? {
              url: info.url,
              text: res.result.summary,
              problem: false,
              shortcode: null,
            }
          : {
              url: info.url,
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

/** Live Cubby memory card: structured fact ledger for Purchase, Order List, Product, Recipe, or Fuzzy Match. */
function renderMemory(origin: string, info: PageInfo) {
  const context = info.context;
  const memory = byId("memory");
  memory.replaceChildren();
  const appendOutcome = () => {
    if (memoryOutcome?.url !== info.url) return;
    const outcome = element("p", {
      className: "memory-result",
      text: memoryOutcome.text,
    });
    outcome.id = "memory-result";
    outcome.setAttribute("role", "status");
    outcome.classList.toggle("problem", memoryOutcome.problem);
    memory.append(outcome);
  };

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
  header.hidden = false;
  byId("clip-kind").textContent = KIND_LABELS[detected.kind];
  byId("clip-title").textContent = detected.title || displayDomain(info.url);
  byId("page-store").textContent =
    info.context?.vendor?.vendorName || displayDomain(info.url);

  const nextImageKey = `${info.url}|${detected.image ?? ""}`;
  if (headerKey !== nextImageKey) {
    headerKey = nextImageKey;
    const slot = byId("clip-image-slot");
    slot.replaceChildren();
    if (
      detected.image &&
      (detected.kind === "product" ||
        detected.kind === "recipe" ||
        detected.kind === "order")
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

let clipKey = "";
/** The primary save action for an unseen page (shown only after context resolves unmatched/failed). */
function renderClipper(state: ExtensionState, info: PageInfo) {
  const clipper = byId("clipper");
  const detected = info.detected;
  const config = state.config?.config;
  const matched = hasContextMatch(info.context);
  const readyForSave =
    info.contextState === "unmatched" || info.contextState === "failed";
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
  const key = `${info.url}|${detected.kind}|${vendorAcct?.shortcode ?? ""}|${info.context?.recentProjects?.length ?? 0}`;
  if (clipKey === key) return;
  clipKey = key;

  const modeField = byId<HTMLFieldSetElement>("clip-mode");
  const pickerBox = byId("clip-picker");
  const projects = (info.context?.recentProjects ?? []).map((project) => ({
    value: "project:" + project.shortcode,
    label: project.name,
    group: project.shortcode,
  }));
  modeField.hidden = detected.kind !== "product" || projects.length === 0;
  byId("clip-note-row").hidden = detected.kind !== "product";

  const save = byId<HTMLButtonElement>("clip-save");
  const investigateBtn = byId<HTMLButtonElement>("clip-investigate");
  const clipResult = byId("clip-result");
  clipResult.hidden = true;
  let chosen: string | null = null;

  const drawPicker = () => {
    const mode =
      document.querySelector<HTMLInputElement>(
        'input[name="clip-mode"]:checked',
      )?.value ?? "product";
    if (detected.kind === "product" && mode === "project" && projects.length) {
      pickerBox.hidden = false;
      picker(pickerBox, "clip-target", projects, (value) => {
        chosen = value;
        save.disabled = !value;
      });
    } else {
      pickerBox.hidden = true;
      chosen = null;
      save.disabled = false;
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
  save.textContent =
    detected.kind === "recipe"
      ? "Save recipe"
      : detected.kind === "order"
        ? "Save order"
        : detected.kind === "product"
          ? "Save product"
          : "Save to Cubby";

  if (vendorAcct) {
    investigateBtn.hidden = false;
    investigateBtn.textContent =
      detected.kind === "order_list"
        ? `Investigate ${vendorAcct.vendorName} orders`
        : "Investigate in Cubby";
    investigateBtn.disabled = false;
    handle(investigateBtn, "click", () => {
      const safePageUrl =
        info.detected?.pageUrl ?? bareUrl(info.url) ?? undefined;
      launchInvestigate({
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
    save.disabled = true;
    const targets: ClipTargets = {
      ...targetsFor(chosen),
      ...(detected.kind === "product" &&
      byId<HTMLInputElement>("clip-note").value
        ? { note: byId<HTMLInputElement>("clip-note").value }
        : {}),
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
    }).then((outcome) => {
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
    });
  });
}

function renderCurrent(state: ExtensionState) {
  const section = byId("current");
  const { connection } = state;
  const config = state.config?.config;
  result.textContent = "";
  result.classList.remove("problem");
  if (!connection || connection.refusedAt || !config || !page) {
    section.hidden = true;
    return;
  }
  section.hidden = false;
  const info = page;
  if (info.denied || state.paused) {
    byId("page-header").hidden = true;
    byId("context-loading").hidden = true;
    byId("memory").hidden = true;
    byId("clipper").hidden = true;
    byId("similar").hidden = true;
    result.textContent = info.denied
      ? "Cubby doesn’t read this page."
      : "Paused. Nothing on this browser is read or sent.";
    return;
  }
  renderPageHeader(info);
  byId("context-loading").hidden = info.contextState !== "loading";
  renderMemory(connection.origin, info);
  renderClipper(state, info);
  renderSimilar(connection.origin, info);
}

function renderRecent(state: ExtensionState) {
  const { connection } = state;
  const section = byId("history");
  section.hidden = !connection;
  if (!connection) {
    captureList.replaceChildren();
    byId("history-count").textContent = "0";
    return;
  }
  const rows = state.activity.slice(0, 20);
  byId("history-count").textContent = String(rows.length);
  captureList.replaceChildren(
    ...rows.map((record) => activityRow(connection.origin, record, state)),
  );
  capturesEmpty.hidden = rows.length > 0;
}

// Instant ⌘⇧Y household search inside the popup.
let searchTimer: ReturnType<typeof setTimeout> | null = null;
let searchSeq = 0;
let lastSearchConnectionKey: string | null = null;
let activeSearchConnection: ExtensionState["connection"] = null;

function connectionKeyOf(
  connection: ExtensionState["connection"],
): string | null {
  if (!connection || connection.refusedAt) return null;
  return `${connection.origin}|${connection.token}`;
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
  const initiatingKey = connectionKeyOf(initiatingConn);
  if (!query || !initiatingConn || !initiatingKey) {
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
        connectionKeyOf(state.connection) !== initiatingKey
      ) {
        return;
      }
      const origin = initiatingConn.origin;
      const res = await sendToWorker<SearchResponse | null>({
        type: "search",
        query,
        limit: 8,
        expectedOrigin: initiatingConn.origin,
        expectedToken: initiatingConn.token,
      }).catch(() => null);
      if (seq !== searchSeq) return;
      const freshState = await readState();
      if (
        seq !== searchSeq ||
        connectionKeyOf(freshState.connection) !== initiatingKey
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
  void setPaused(pause.checked);
});

connectForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void (async () => {
    const parsed = parseConnectionCode(codeInput.value);
    if (!parsed) {
      showError("That is not a Cubby connection code.");
      return;
    }
    showError(null);
    activeSearchConnection = null;
    clearSearch();
    await writeConnection({ ...parsed, refusedAt: null, refusal: null });
    codeInput.value = "";
    await start();
  })();
});

byId("update-reload").addEventListener("click", () => {
  const btn = byId<HTMLButtonElement>("update-reload");
  btn.disabled = true;
  updaterMessage = "Applying update…";
  renderUpdater();
  void sendToWorker<{ ok: boolean; deferred?: boolean; message?: string }>({
    type: "updater-activate",
  })
    .catch(() => null)
    .then((res) => {
      btn.disabled = false;
      if (!res?.ok) {
        updaterMessage = res?.message ?? "Could not reload right now.";
        renderUpdater();
      }
    });
});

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

byId<HTMLInputElement>("updater-hold").addEventListener("change", (event) => {
  const checked = (event.target as HTMLInputElement).checked;
  void sendToWorker<UpdaterStatus | null>({
    type: "updater-hold",
    hold: checked,
  })
    .catch(() => null)
    .then((res) => {
      if (res) updaterStatus = res;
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

byId("disconnect").addEventListener("click", () => {
  activeSearchConnection = null;
  clearSearch();
  void (async () => {
    const { connection } = await readState();
    await writeConnection(null);
    page = null;
    liveRunStatus = null;
    if (connection)
      await cubby(connection, "grant", {
        method: "DELETE",
        timeout: 8_000,
      }).catch(() => null);
    await render();
  })();
});

let renderQueued = false;
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && Object.hasOwn(changes, "connection")) {
    activeSearchConnection = null;
    clearSearch();
  }
  if (
    (area === "local" &&
      ["connection", "config", "paused", "activity"].some((key) =>
        Object.hasOwn(changes, key),
      )) ||
    (area === "session" && Object.hasOwn(changes, "activeRun"))
  ) {
    if (renderQueued) return;
    renderQueued = true;
    queueMicrotask(() => {
      renderQueued = false;
      void render();
    });
  }
});

/** Syncs config first so newly denied sites are never read, then loads page & active Pi Run. */
async function start() {
  await render();
  void refreshUpdaterStatus();
  const state = await readState();
  const { connection } = state;
  if (connection && !connection.refusedAt) {
    void pollActiveRunOnce();
    let synced = await sendToWorker<boolean>({ type: "sync-config" }).catch(
      () => false,
    );
    if (!synced) {
      const res = await syncConfig(connection, { force: true }).catch(
        () => null,
      );
      synced = res?.status === "ok";
    }
    if (synced) {
      await loadPage(await readState()).catch(() => {});
    }
  }
  await render();
}

void start();
