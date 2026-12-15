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
  RunStatusResponse,
  Stage,
} from "./api.ts";
import { bareUrl, clipSummary, cubby, isHttpsUrl } from "./api.ts";
import type { ClipResult, ClipTargets } from "./clip.ts";
import { CAPTURE_ORIGINS } from "./capture-origins.ts";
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

const byId = <T extends HTMLElement>(id: string) =>
  document.getElementById(id) as T;

const connectionStatus = byId("connection-status");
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

const systemTheme = matchMedia("(prefers-color-scheme: dark)");
function setTheme() {
  document.documentElement.dataset["theme"] = systemTheme.matches
    ? "dark"
    : "light";
}
systemTheme.addEventListener("change", setTheme);
setTheme();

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

type PageInfo = {
  tab: chrome.tabs.Tab;
  url: string;
  denied: boolean;
  detected: Detected | null;
  context: PageContext | null;
};

let page: PageInfo | null = null;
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
    ...(detected.identifiers.length
      ? { identifiers: detected.identifiers.slice(0, 10) }
      : {}),
    ...(title ? { title } : {}),
    ...(snippet ? { snippet } : {}),
  };
}

/** Reads the current page once per popup open. */
async function loadPage(state: ExtensionState) {
  const tab = await currentTab();
  const connection = state.connection;
  if (!tab?.url || tab.id === undefined || !connection || connection.refusedAt)
    return;
  const url = tab.url;
  if (URL.canParse(url) && new URL(url).origin === connection.origin) return;
  const denied = isDenied(url, state);
  const info: PageInfo = {
    tab,
    url,
    denied,
    detected: null,
    context: null,
  };
  page = info;
  if (denied || state.paused) return;
  info.detected = await sendToWorker<Detected | null>({
    type: "detect",
    tabId: tab.id,
  }).catch(() => null);
  await render();
  await maybeLoadContext(info);
  await render();
}

const contextRequested = new WeakSet<PageInfo>();

async function maybeLoadContext(info: PageInfo | null) {
  if (!info?.detected || contextRequested.has(info)) return;
  contextRequested.add(info);
  await loadContext(info);
  await render();
}

/** Asks Cubby what it knows about the detected page (exact + Jev fuzzy). */
async function loadContext(info: PageInfo) {
  const state = await readState();
  const { connection } = state;
  if (
    !connection ||
    !info.detected ||
    info.detected.challenge ||
    !isHttpsUrl(info.detected.pageUrl) ||
    isDenied(info.detected.pageUrl, state)
  )
    return;
  const response = await cubby<PageContext>(connection, "context", {
    body: contextRequest(info.detected),
  }).catch(() => null);
  if (response?.ok) {
    info.context = response.body;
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
  connectionStatus.classList.toggle("on", usable && !state.paused && !!config);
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
  if (
    status?.pendingIntervention?.openUrl &&
    isHttpsUrl(status.pendingIntervention.openUrl)
  ) {
    actions.append(
      link(
        status.pendingIntervention.openUrl,
        "Open site to continue ↗",
        "button-link",
      ),
    );
  }
  actions.append(
    link(
      runHref,
      status?.pendingProposal ? "Review Run in Cubby ↗" : "Open Run in Cubby ↗",
      status?.pendingIntervention?.openUrl ? "entity-link" : "button-link",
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

function launchInvestigate(options: {
  targetKind: "purchase" | "vendor_account" | "product";
  shortcode: string;
  url?: string;
  targetLabel: string;
  button: HTMLButtonElement;
  info: PageInfo;
}) {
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

function formatProductDetails(
  product: NonNullable<PageContext["product"]>,
): string {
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
  const stock = product.primaryLocation
    ? qtyLabel
      ? `${product.primaryLocation} (${qtyLabel})${moreRooms}`
      : `${product.primaryLocation}${moreRooms}`
    : null;
  return [
    product.purchaseCount > 0 ? `Bought ${product.purchaseCount}×` : null,
    money(product.lastPrice) ? `last ${money(product.lastPrice)}` : null,
    stock,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** Live Cubby memory card: exact match OR Jev fuzzy match (with explicit Link vs New). */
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
    const purchase = context.purchase;
    const score = percent(purchase.completenessScore);
    memory.append(
      element("span", { className: "pill", text: "In Cubby" }),
      element("strong", { className: "memory-code", text: purchase.shortcode }),
      element("p", {
        text: [
          purchase.title,
          money(purchase.amount),
          shortDate(purchase.date),
          score == null ? null : `${score}% complete`,
          STAGE_LABELS[purchase.stage],
        ]
          .filter(Boolean)
          .join(" · "),
      }),
    );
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
      text: "Investigate in Cubby",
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
      element("span", { className: "pill", text: "Held for review" }),
      element("p", {
        text: "Cubby holds this order’s receipt for your review.",
      }),
      actions,
    );
  } else if (context?.product) {
    const product = context.product;
    const details = formatProductDetails(product);
    const actions = element("div", { className: "actions memory-actions" });
    const investigate = element("button", { text: "Investigate in Cubby" });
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
    memory.append(
      element("span", { className: "pill", text: "In Cubby" }),
      element("strong", { className: "memory-code", text: product.shortcode }),
      element("p", {
        text: details ? `${product.name} · ${details}` : product.name,
      }),
      actions,
      entityLinks(origin, product.shortcode, "Open"),
    );
    appendOutcome();
  } else if (context?.recipe) {
    const recipe = context.recipe;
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
    memory.append(
      element("span", { className: "pill", text: "In Cubby" }),
      element("strong", { className: "memory-code", text: recipe.shortcode }),
      element("p", { text: `${recipe.title} · ${cooked}` }),
    );
    if (!recipe.hasCover && info.detected?.image && info.tab.id !== undefined) {
      const actions = element("div", { className: "actions memory-actions" });
      const addCover = element("button", { text: "Add cover photo" });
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
      memory.append(actions);
    }
    memory.append(entityLinks(origin, recipe.shortcode, "Open"));
    appendOutcome();
  } else if (context?.fuzzyProduct) {
    const match = context.fuzzyProduct;
    const details = formatProductDetails(match);
    memory.append(
      element("span", { className: "pill warn", text: "Possible match" }),
      element("strong", { className: "memory-code", text: match.shortcode }),
      element("p", {
        text: `Looks like ${match.name}${details ? ` · ${details}` : ""}`,
      }),
    );
    const actions = element("div", { className: "actions memory-actions" });
    const linkBtn = element("button", { text: "Link & enrich existing" });
    linkBtn.type = "button";
    linkBtn.id = "fuzzy-link";
    linkBtn.addEventListener("click", () =>
      runDirectClip({
        info,
        destination: "product",
        targets: { targetProductId: match.shortcode },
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
        destination: "product",
        targets: { forceCreate: true },
        busyText: "Saving as new…",
        button: saveNewBtn,
      }),
    );
    actions.append(linkBtn, saveNewBtn);
    memory.append(
      actions,
      entityLinks(origin, match.shortcode, "Open existing"),
    );
    appendOutcome();
  } else if (context?.fuzzyRecipe) {
    const match = context.fuzzyRecipe;
    memory.append(
      element("span", { className: "pill warn", text: "Possible match" }),
      element("strong", { className: "memory-code", text: match.shortcode }),
      element("p", { text: `Looks like ${match.title}` }),
    );
    const actions = element("div", { className: "actions memory-actions" });
    const linkBtn = element("button", { text: "Link & enrich existing" });
    linkBtn.type = "button";
    linkBtn.id = "fuzzy-link";
    linkBtn.addEventListener("click", () =>
      runDirectClip({
        info,
        destination: "recipe",
        intent: "enrich",
        targets: { targetRecipeId: match.shortcode },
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
        destination: "recipe",
        targets: { forceCreate: true },
        busyText: "Saving as new…",
        button: saveNewBtn,
      }),
    );
    actions.append(linkBtn, saveNewBtn);
    memory.append(
      actions,
      entityLinks(origin, match.shortcode, "Open existing"),
    );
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

let clipKey = "";
/** The primary save action for an unseen page (plus Investigate store when known). */
function renderClipper(state: ExtensionState, info: PageInfo) {
  const clipper = byId("clipper");
  const detected = info.detected;
  const config = state.config?.config;
  const matched =
    info.context?.purchase ||
    info.context?.product ||
    info.context?.recipe ||
    info.context?.fuzzyProduct ||
    info.context?.fuzzyRecipe ||
    info.context?.orderStatus === "held";
  if (!detected || !config || matched || detected.kind === "pdf") {
    clipper.hidden = true;
    return;
  }
  clipper.hidden = false;
  const vendorAcct = info.context?.vendorAccount ?? null;
  const key = `${info.url}|${detected.kind}|${vendorAcct?.shortcode ?? ""}|${info.context?.recentProjects?.length ?? 0}`;
  if (clipKey === key) return;
  clipKey = key;

  byId("clip-kind").textContent = KIND_LABELS[detected.kind];
  byId("clip-title").textContent = detected.title || displayDomain(info.url);
  const slot = byId("clip-image-slot");
  slot.replaceChildren();
  if (
    detected.image &&
    (detected.kind === "product" || detected.kind === "recipe")
  ) {
    const image = element("img", { className: "clip-thumb" });
    image.alt = "";
    image.referrerPolicy = "no-referrer";
    image.src = detected.image;
    image.addEventListener("error", () => image.remove(), { once: true });
    slot.append(image);
  }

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
    byId("memory").hidden = true;
    byId("clipper").hidden = true;
    byId("similar").hidden = true;
    result.textContent = info.denied
      ? "Cubby doesn’t read this page."
      : "Paused. Nothing on this browser is read or sent.";
    return;
  }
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
    return;
  }
  const rows = state.activity.slice(0, 20);
  captureList.replaceChildren(
    ...rows.map((record) => activityRow(connection.origin, record, state)),
  );
  capturesEmpty.hidden = rows.length > 0;
}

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
    await writeConnection({ ...parsed, refusedAt: null, refusal: null });
    codeInput.value = "";
    await start();
  })();
});

byId("disconnect").addEventListener("click", () => {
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
