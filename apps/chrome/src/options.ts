/**
 * The toolbar popup, also served as the options page.
 *
 * It shows the connection and local pause switch, sign-in handoffs, a staged
 * cover photo or downloaded PDF waiting for a destination, the live Cubby
 * memory for the current page (`POST /api/capture/context`) with the one
 * action that moves it forward (Save, Itemize, Enrich, Review or View), the
 * order-list strip (Sync missing orders, Enrich existing orders) on any
 * store's order list, Chrome access gaps, and recent activity. Nothing is
 * injected into any web page.
 */
import type {
  ClipDestination,
  ClipIntent,
  ContextRequest,
  Handoff,
  PageContext,
  Stage,
  TaskFailureReason,
} from "./api.ts";
import { bareUrl, clipSummary, cubby, isHttpsUrl } from "./api.ts";
import type { MissingOrdersResult } from "./background-tasks.ts";
import type { ClipResult, ClipTargets, CoverPick } from "./clip.ts";
import {
  BROAD_ORIGINS,
  domainApproved,
  hasBroadAccess,
  isDenied,
  originPatternsFor,
  syncConfig,
  vendorAccountForUrl,
} from "./config-sync.ts";
import { displayDomain, exactApprovalDomain, hostOf } from "./deny-list.ts";
import type { PageKind } from "./inspect.ts";
import { sendToWorker, type Detected } from "./messages.ts";
import {
  orderListKey,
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
  missing: MissingOrdersResult | null;
};

let page: PageInfo | null = null;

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
  return {
    // A PDF's link may be signed: only its origin and path are looked up.
    url:
      detected.kind === "pdf"
        ? (bareUrl(detected.pageUrl) ?? detected.pageUrl)
        : detected.pageUrl,
    ...(detected.canonicalUrl && isHttpsUrl(detected.canonicalUrl)
      ? { canonicalUrl: detected.canonicalUrl }
      : {}),
    // Weaker candidates go only when no single order number stands out.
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
    missing: null,
  };
  page = info;
  if (denied || state.paused) return;
  const config = state.config?.config;
  info.detected = await sendToWorker<Detected | null>({
    type: "detect",
    tabId: tab.id,
  }).catch(() => null);
  await render();
  const latestConfig = (await readState()).config?.config ?? config;
  const tabId = tab.id;
  await Promise.all([
    maybeLoadContext(info),
    latestConfig && (info.detected?.visibleOrderCount ?? 0) > 0
      ? sendToWorker<MissingOrdersResult>({ type: "missing-orders", tabId })
          .catch(() => null)
          .then((missing) => {
            info.missing = missing;
            return render();
          })
      : null,
  ]);
  await render();
}

/** Pages whose context was already asked for, so it is asked once. */
const contextRequested = new WeakSet<PageInfo>();

/**
 * Asks Cubby about the detected page once live popup memory is on. Called
 * when the page is detected and again when the popup's config sync lands,
 * so a policy that just turned it on is honored without a reopen.
 */
async function maybeLoadContext(info: PageInfo | null) {
  if (!info?.detected || contextRequested.has(info)) return;
  if (!(await readState()).config?.config.settings.livePopupMemory) return;
  contextRequested.add(info);
  await loadContext(info);
  await render();
}

/** Asks Cubby what it knows about the detected page. */
async function loadContext(info: PageInfo) {
  const { connection } = await readState();
  if (!connection || !info.detected || !isHttpsUrl(info.detected.pageUrl))
    return;
  const response = await cubby<PageContext>(connection, "context", {
    body: contextRequest(info.detected),
  }).catch(() => null);
  if (response?.ok) info.context = response.body;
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
  connectForm.hidden = usable;
  byId("settings").hidden = !connection;
  manage.hidden = !connection;
  if (connection)
    manage.href = new URL(
      "/settings#browser-companion",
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

  renderHandoffs(state);
  renderCover(state, session);
  renderDownload(state);
  await renderAccess(state);
  if (version !== revision) return;
  renderCurrent(state, session);
  renderRecent(state);
}

const HANDOFF_REASONS: Record<TaskFailureReason, string> = {
  login_required: "Sign in to finish reading an order.",
  captcha: "The site asked to confirm you’re a person.",
  not_found: "The page wasn’t found.",
  layout_changed: "The page looked different than expected.",
  network: "The page didn’t load.",
  denied_domain: "Cubby doesn’t read this site.",
  held_for_review: "An order waits for your review in Cubby.",
  identity_mismatch: "The page showed a different order or product.",
  other: "Cubby needs you to open this page.",
};

function handoffName(handoff: Handoff) {
  const name = handoff.vendorName ?? "the store";
  return handoff.accountLabel ? `${name} (${handoff.accountLabel})` : name;
}

function renderHandoffs(state: ExtensionState) {
  const handoffs =
    state.connection && !state.connection.refusedAt
      ? (state.config?.config.activeHandoffs ?? [])
      : [];
  byId("handoffs").hidden = handoffs.length === 0;
  byId("handoff-list").replaceChildren(
    ...handoffs.map((handoff) => {
      const item = element("li", { className: "card" });
      item.append(
        element("strong", {
          text: `Sign in to ${handoffName(handoff)} to resume`,
        }),
        element("p", { text: HANDOFF_REASONS[handoff.reason ?? "other"] }),
      );
      const open = element("button", { text: "Open to sign in" });
      open.type = "button";
      open.addEventListener("click", () => {
        open.disabled = true;
        void sendToWorker<boolean>({
          type: "resume-handoff",
          id: handoff.id,
        }).finally(() => void render());
      });
      item.append(open);
      return item;
    }),
  );
}

function destinationOptions(context: PageContext | null) {
  return [
    ...(context?.purchase
      ? [
          {
            value: "purchase:" + context.purchase.shortcode,
            label: [
              context.purchase.title ?? context.purchase.shortcode,
              money(context.purchase.amount),
            ]
              .filter(Boolean)
              .join(" "),
            group: context.purchase.shortcode,
          },
        ]
      : []),
    ...(context?.recentProducts ?? []).map((product) => ({
      value: "product:" + product.shortcode,
      label: product.name,
      group: product.shortcode,
    })),
    ...(context?.recentProjects ?? []).map((project) => ({
      value: "project:" + project.shortcode,
      label: project.name,
      group: project.shortcode,
    })),
  ];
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

let coverDrawn = "";
function renderCover(state: ExtensionState, session: SessionState) {
  const pending = session.pendingCover;
  const section = byId("cover");
  section.hidden =
    !pending || !state.connection || !!state.connection.refusedAt;
  if (!pending || section.hidden) return;
  if (coverDrawn === pending.at) return;
  coverDrawn = pending.at;
  const slot = byId("cover-image-slot");
  slot.replaceChildren();
  if (pending.previewDataUrl) {
    const image = element("img", { className: "cover-thumb" });
    image.alt = "Picked image";
    image.src = pending.previewDataUrl;
    slot.append(image);
  }
  byId("cover-source").textContent = `From ${displayDomain(pending.pageUrl)}`;
  const save = byId<HTMLButtonElement>("cover-save");
  let chosen: string | null = null;
  const products = [
    ...(page?.context?.product
      ? [
          {
            shortcode: page.context.product.shortcode,
            name: page.context.product.name,
          },
        ]
      : []),
    ...(page?.context?.recentProducts ?? []),
  ].filter(
    (product, index, all) =>
      all.findIndex((other) => other.shortcode === product.shortcode) === index,
  );
  picker(
    byId("cover-picker"),
    "cover-product",
    products.map((product) => ({
      value: product.shortcode,
      label: product.name,
      group: product.shortcode,
    })),
    (value) => {
      chosen = value;
      save.disabled = !value;
    },
  );
  handle(save, "click", () => {
    if (!chosen) return;
    save.disabled = true;
    void sendToWorker<ClipResult>({
      type: "commit-cover",
      targetProductId: chosen,
    }).then((outcome) => {
      showError(outcome?.ok ? null : (outcome?.message ?? "Couldn’t save."));
      coverDrawn = "";
      void render();
    });
  });
  handle(byId("cover-discard"), "click", () => {
    coverDrawn = "";
    void sendToWorker({ type: "discard-cover" }).then(() => render());
  });
}

let downloadDrawn = -1;
function renderDownload(state: ExtensionState) {
  const pending = state.pendingDownload;
  const section = byId("download");
  section.hidden =
    !pending || !state.connection || !!state.connection.refusedAt;
  if (!pending || section.hidden) return;
  byId("download-name").textContent = `Send ${pending.filename} to Cubby?`;
  if (downloadDrawn === pending.id) return;
  downloadDrawn = pending.id;
  let chosen: string | null = null;
  picker(
    byId("download-picker"),
    "download-target",
    destinationOptions(page?.context ?? null),
    (value) => (chosen = value),
  );
  const send = byId<HTMLButtonElement>("download-send");
  handle(send, "click", () => {
    send.disabled = true;
    // Ask for the PDF's site inside the click so Chrome can show its prompt.
    const origin = pending.origin ? pending.origin + "/*" : null;
    const granted = origin?.startsWith("https://")
      ? chrome.permissions.request({ origins: [origin] }).catch(() => false)
      : Promise.resolve(false);
    void granted
      .then(() =>
        sendToWorker<ClipResult>({
          type: "send-download",
          targets: targetsFor(chosen),
        }),
      )
      .then((outcome) => {
        send.disabled = false;
        showError(outcome?.ok ? null : (outcome?.message ?? "Couldn’t send."));
        downloadDrawn = -1;
        void render();
      });
  });
  handle(byId("download-dismiss"), "click", () => {
    downloadDrawn = -1;
    void sendToWorker({ type: "dismiss-download" }).then(() => render());
  });
}

const MAX_ACCESS_ROWS = 5;
let showAllAccess = false;

async function renderAccess(state: ExtensionState) {
  const config = state.config?.config;
  const section = byId("access");
  const list = byId("access-list");
  if (!config || !state.connection || state.connection.refusedAt) {
    section.hidden = true;
    return;
  }
  const activeVendorId =
    page && !page.denied
      ? vendorAccountForUrl(config, page.url)?.vendorAccountId
      : undefined;
  const vendorRows: HTMLLIElement[] = [];
  const ordered = [...config.vendorAccounts].sort(
    (a, b) =>
      Number(b.vendorAccountId === activeVendorId) -
      Number(a.vendorAccountId === activeVendorId),
  );
  for (const vendor of ordered) {
    if (!vendor.passiveCapture.value && !vendor.backgroundFetch.value) continue;
    const origins = originPatternsFor(vendor);
    if (!origins.length || (await chrome.permissions.contains({ origins })))
      continue;
    const item = element("li", { className: "card access-row" });
    item.append(
      element("span", {
        text: `${vendor.vendorName} is on in Cubby but Chrome can’t read it here.`,
      }),
    );
    const grant = element("button", { text: "Grant Chrome access" });
    grant.type = "button";
    grant.dataset["vendor"] = vendor.vendorAccountId;
    grant.addEventListener("click", () => {
      // Requested inside the click so Chrome sees the member's gesture.
      void chrome.permissions
        .request({ origins })
        .catch(() => false)
        .then((allowed) => {
          if (!allowed)
            showError(`Chrome access to ${vendor.vendorName} is still off.`);
          void sendToWorker({ type: "sync-config" }).finally(() => {
            void render();
          });
        });
    });
    item.append(grant);
    vendorRows.push(item);
  }
  const rows: HTMLLIElement[] = showAllAccess
    ? vendorRows
    : vendorRows.slice(0, MAX_ACCESS_ROWS);
  if (!showAllAccess && vendorRows.length > MAX_ACCESS_ROWS) {
    const moreItem = element("li", { className: "card access-row" });
    const remaining = vendorRows.length - MAX_ACCESS_ROWS;
    const showMore = element("button", {
      className: "secondary",
      text: `Show ${remaining} more ${remaining === 1 ? "store" : "stores"}`,
    });
    showMore.type = "button";
    showMore.addEventListener("click", () => {
      showAllAccess = true;
      void render();
    });
    moreItem.append(showMore);
    rows.push(moreItem);
  }
  if (config.settings.checkoutBadgeDetection && !(await hasBroadAccess())) {
    const item = element("li", { className: "card access-row" });
    item.append(
      element("span", {
        text: "Spot orders on new stores (checked on this Mac only).",
      }),
    );
    const grant = element("button", {
      className: "secondary",
      text: "Allow on all sites",
    });
    grant.type = "button";
    grant.addEventListener("click", () => {
      void chrome.permissions
        .request({ origins: BROAD_ORIGINS })
        .catch(() => false)
        .then(() => render());
    });
    item.append(grant);
    rows.push(item);
  }
  section.hidden = rows.length === 0;
  list.replaceChildren(...rows);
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

/** A `YYYY-MM-DD` or ISO date as the popup shows it. */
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

/**
 * An order line's thumbnail: an HTTPS image on a host the extension may read
 * (Cubby's own media or the store's), with no query string, credentials or
 * referrer.
 */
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

/** What an itemized order still lacks, in plain words. */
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

/** The outcome of the memory card's last action, kept across re-renders. */
let memoryOutcome: {
  url: string;
  text: string;
  problem: boolean;
  shortcode: string | null;
} | null = null;

/** Sends the current order page with `intent`, then refreshes the memory. */
function runOrderAction(
  info: PageInfo,
  intent: ClipIntent,
  targetPurchaseId: string,
  button: HTMLButtonElement,
) {
  if (info.tab.id === undefined) return;
  button.disabled = true;
  memoryOutcome = {
    url: info.url,
    text:
      intent === "enrich"
        ? "Enriching…"
        : intent === "itemize"
          ? "Itemizing…"
          : "Refreshing…",
    problem: false,
    shortcode: null,
  };
  void render();
  void sendToWorker<ClipResult>({
    type: "clip",
    tabId: info.tab.id,
    destination: "order",
    intent,
    targets: { targetPurchaseId },
  })
    .catch(() => null)
    .then(async (outcome) => {
      memoryOutcome = outcome?.ok
        ? {
            url: info.url,
            text: clipSummary(outcome.response),
            problem:
              outcome.response.stage === "needs_review" ||
              outcome.response.reviewReasons.length > 0,
            shortcode: outcome.response.entity?.shortcode ?? null,
          }
        : {
            url: info.url,
            text: outcome?.message ?? "Couldn’t send this order.",
            problem: true,
            shortcode: null,
          };
      if (outcome?.ok) await loadContext(info);
      await render();
    });
}

/** The live Cubby memory card for a known Purchase or Product. */
function renderMemory(origin: string, info: PageInfo) {
  const context = info.context;
  const memory = byId("memory");
  memory.replaceChildren();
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
    const actionButton = (
      text: string,
      intent: ClipIntent,
      secondary = false,
    ) => {
      const button = element("button", {
        text,
        ...(secondary ? { className: "secondary" } : {}),
      });
      button.type = "button";
      button.id = secondary ? "memory-refresh" : "memory-action";
      button.addEventListener("click", () =>
        runOrderAction(info, intent, purchase.shortcode, button),
      );
      return button;
    };
    switch (purchase.recommendedAction) {
      case "itemize":
        actions.append(actionButton("Itemize order", "itemize"));
        break;
      case "enrich":
        actions.append(actionButton("Enrich order", "enrich"));
        break;
      case "review":
        actions.append(link(href, "Review in Cubby ↗", "button-link"));
        break;
      case "view":
        actions.append(
          link(href, "View in Cubby ↗", "button-link"),
          actionButton("Refresh", "save", true),
        );
        break;
    }
    memory.append(actions, entityLinks(origin, purchase.shortcode));
    if (memoryOutcome?.url === info.url) {
      const outcome = element("p", {
        className: "memory-result",
        text: memoryOutcome.text,
      });
      outcome.id = "memory-result";
      outcome.setAttribute("role", "status");
      outcome.classList.toggle("problem", memoryOutcome.problem);
      memory.append(outcome);
    }
  } else if (context?.orderStatus === "held") {
    // A clipped receipt waits for review and is on no Purchase yet: saving
    // it again would only hold another copy.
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
    const bought = [
      `Bought ${product.purchaseCount}×`,
      money(product.lastPrice) ? `last ${money(product.lastPrice)}` : null,
    ]
      .filter(Boolean)
      .join(" · ");
    const update = element("button", {
      className: "secondary",
      text: product.hasCover ? "Update cover" : "Add cover",
    });
    update.type = "button";
    update.id = "update-cover";
    update.addEventListener("click", () => void showCoverCandidates());
    memory.append(
      element("span", { className: "pill", text: "In Cubby" }),
      element("strong", { className: "memory-code", text: product.shortcode }),
      element("p", { text: `${product.name} · ${bought}` }),
      entityLinks(origin, product.shortcode, "Open"),
      update,
    );
  }
  memory.hidden = memory.childElementCount === 0;
}

/** Shows the page's images so the member can pick one as the cover. */
async function showCoverCandidates() {
  if (!page?.tab.id) return;
  const tabId = page.tab.id;
  const sources = await sendToWorker<string[]>({
    type: "cover-candidates",
    tabId,
  }).catch(() => []);
  const memory = byId("memory");
  const grid = element("div", { className: "cover-grid" });
  grid.id = "cover-candidates";
  for (const src of sources ?? []) {
    const choose = element("button", { className: "cover-choice secondary" });
    choose.type = "button";
    choose.title = "Use this image";
    choose.setAttribute("aria-label", "Use this image");
    const image = element("img");
    image.alt = "";
    image.referrerPolicy = "no-referrer";
    image.src = src;
    choose.append(image);
    choose.addEventListener("click", () => {
      grid.remove();
      void sendToWorker<CoverPick | null>({
        type: "pick-cover",
        tabId,
        srcUrl: src,
      }).then((picked) => {
        showError(
          picked?.ok ? null : (picked?.message ?? "Couldn’t copy that image."),
        );
        return render();
      });
    });
    grid.append(choose);
  }
  if (!grid.childElementCount)
    grid.append(element("p", { text: "No large images on this page." }));
  memory.querySelector("#cover-candidates")?.remove();
  memory.append(grid);
}

let clipKey = "";
/** The primary save action for an unseen page. */
function renderClipper(state: ExtensionState, info: PageInfo) {
  const clipper = byId("clipper");
  const detected = info.detected;
  const config = state.config?.config;
  const known =
    info.context?.purchase ||
    info.context?.product ||
    info.context?.orderStatus === "held";
  if (!detected || !config || known || detected.kind === "order_list") {
    clipper.hidden = true;
    return;
  }
  clipper.hidden = false;
  const key = `${info.url}|${detected.kind}|${info.context ? JSON.stringify([info.context.domainApproved, info.context.suggestedApprovalDomain]) : 0}`;
  if (clipKey === key) return;
  clipKey = key;
  byId("clip-kind").textContent = KIND_LABELS[detected.kind];
  byId("clip-title").textContent = detected.title || displayDomain(info.url);
  const slot = byId("clip-image-slot");
  slot.replaceChildren();
  if (detected.image && detected.kind === "product") {
    const image = element("img", { className: "clip-thumb" });
    image.alt = "";
    image.referrerPolicy = "no-referrer";
    image.src = detected.image;
    image.addEventListener("error", () => image.remove(), { once: true });
    slot.append(image);
  }
  const ambiguous = detected.kind === "product" || detected.kind === "pdf";
  const modeField = byId<HTMLFieldSetElement>("clip-mode");
  const pickerBox = byId("clip-picker");
  modeField.hidden = detected.kind !== "product";
  byId("clip-note-row").hidden = detected.kind !== "product";
  const save = byId<HTMLButtonElement>("clip-save");
  const clipResult = byId("clip-result");
  clipResult.hidden = true;
  let chosen: string | null = null;
  const projects = (info.context?.recentProjects ?? []).map((project) => ({
    value: "project:" + project.shortcode,
    label: project.name,
    group: project.shortcode,
  }));
  const drawPicker = () => {
    const mode =
      document.querySelector<HTMLInputElement>(
        'input[name="clip-mode"]:checked',
      )?.value ?? "product";
    if (detected.kind === "pdf") {
      pickerBox.hidden = false;
      picker(
        pickerBox,
        "clip-target",
        destinationOptions(info.context),
        (value) => {
          chosen = value;
          save.disabled = !value;
        },
      );
    } else if (detected.kind === "product" && mode === "project") {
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

  // Cubby names the exact store scope "Remember" approves; before it answers
  // (or with live memory off) only the page's own host is offered, stripping
  // one leading `www.` only when no `www.` remains. The scope shown is the
  // exact scope sent, so Cubby never approves more or other than the label.
  const scope = info.context
    ? info.context.suggestedApprovalDomain
    : (() => {
        const host = hostOf(info.url);
        return host ? exactApprovalDomain(host) : null;
      })();
  const approved = info.context
    ? info.context.domainApproved
    : domainApproved(config, info.url);
  const rememberRow = byId("remember-row");
  rememberRow.hidden = approved || !scope;
  byId("remember-label").textContent =
    `Remember ${scope ?? ""} for future captures`;
  byId<HTMLInputElement>("remember").checked = false;

  const destination: ClipDestination =
    detected.kind === "recipe"
      ? "recipe"
      : detected.kind === "order"
        ? "order"
        : detected.kind === "product"
          ? "product"
          : detected.kind === "pdf"
            ? "document"
            : "auto";
  save.textContent =
    detected.kind === "recipe"
      ? "Save recipe"
      : detected.kind === "order"
        ? "Save order"
        : detected.kind === "product"
          ? "Save product"
          : detected.kind === "pdf"
            ? "Attach PDF"
            : "Save to Cubby";
  handle(save, "click", () => {
    if (!info.tab.id) return;
    save.disabled = true;
    const targets: ClipTargets = {
      ...targetsFor(chosen),
      ...(byId<HTMLInputElement>("remember").checked && scope
        ? { approveDomain: true, approveDomainScope: scope }
        : {}),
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
      save.disabled = ambiguous && !chosen && destination !== "product";
      clipResult.replaceChildren();
      if (!outcome?.ok) {
        clipResult.classList.add("problem");
        clipResult.textContent = outcome?.message ?? "Couldn’t save.";
        save.disabled = false;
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

function renderBackfill(
  state: ExtensionState,
  session: SessionState,
  info: PageInfo,
) {
  const box = byId("backfill");
  const status = byId("backfill-status");
  const sync = byId<HTMLButtonElement>("backfill-sync");
  const enrich = byId<HTMLButtonElement>("backfill-enrich");
  const matchedList = byId<HTMLUListElement>("backfill-matched");
  const missing = info.missing;
  // A finished sync belongs to the very order list page it ran on: another
  // page or filter in the same tab offers its own Sync.
  const listUrl = orderListKey(info.url);
  const backfill = session.backfill;
  const progress =
    backfill &&
    backfill.tabId === info.tab.id &&
    listUrl !== null &&
    backfill.listUrl === listUrl
      ? backfill
      : null;
  sync.hidden = true;
  enrich.hidden = true;
  matchedList.hidden = true;
  matchedList.replaceChildren();
  if (!missing && !progress) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  if (progress?.running) {
    status.textContent = `${progress.mode === "enrich" ? "Enriching" : "Syncing"} ${progress.done} of ${progress.total} orders…`;
    return;
  }
  // A finished sync that left orders behind (a failure, a sign-in, a pause or
  // a worker restart) keeps Retry, for whatever Cubby still reports.
  const incomplete =
    progress !== null &&
    (progress.failed > 0 ||
      progress.interrupted === true ||
      progress.done < progress.total);
  const finished = progress
    ? `${progress.mode === "enrich" ? "Enriched" : "Synced"} ${progress.succeeded} of ${progress.total} orders.` +
      (progress.interrupted
        ? " The sync was interrupted."
        : progress.failed > 0
          ? ` ${progress.failed} couldn’t be read.`
          : "")
    : "";
  if (!missing?.ok) {
    status.textContent = finished || (missing?.message ?? "");
    return;
  }
  const syncIds = missing.syncOrderIds;
  const enrichIds = missing.enrichOrderIds;
  const matched = missing.matched ?? [];
  const missingCount = missing.missingCount;
  const unitemizedCount = missing.unitemizedCount;
  const actionParts = [
    missingCount
      ? `${missingCount} of ${missing.visible} orders on this page ${missingCount === 1 ? "isn’t" : "aren’t"} in Cubby yet.`
      : "",
    unitemizedCount
      ? `${unitemizedCount} ${unitemizedCount === 1 ? "order needs" : "orders need"} item details.`
      : "",
    enrichIds.length
      ? `${enrichIds.length} ${enrichIds.length === 1 ? "order needs" : "orders need"} Product links or photos.`
      : "",
    missing.held > 0
      ? `${missing.held} ${missing.held === 1 ? "order waits" : "orders wait"} for review in Cubby.`
      : "",
  ].filter(Boolean);
  status.textContent =
    finished ||
    (!missing.vendorResolved
      ? "Cubby doesn’t have a matching store for this site yet."
      : actionParts.length > 0
        ? actionParts.join(" ")
        : matched.length >= missing.visible
          ? `All ${missing.visible} orders on this page are in Cubby.`
          : `${matched.length} of ${missing.visible} orders on this page matched in Cubby.`);
  const orders = (count: number) => `order${count === 1 ? "" : "s"}`;
  const offer = (
    button: HTMLButtonElement,
    mode: "sync" | "enrich",
    ids: string[],
    label: string,
  ) => {
    // A sync that just finished cleanly is not offered again from the
    // counts read before it ran.
    const done = progress !== null && !incomplete && progress.mode === mode;
    button.hidden = ids.length === 0 || state.paused || done;
    const retry = progress?.mode === mode && incomplete;
    button.textContent = `${retry ? "Retry" : mode === "sync" ? "Sync" : "Enrich"} ${ids.length}${label ? ` ${label}` : ""} ${orders(ids.length)}`;
    button.disabled = false;
    handle(button, "click", () => {
      if (info.tab.id === undefined) return;
      button.disabled = true;
      void sendToWorker({
        type: "sync-orders",
        tabId: info.tab.id,
        mode,
        orderIds: ids,
      });
    });
  };
  const syncLabel =
    missingCount > 0 && unitemizedCount === 0
      ? "missing"
      : missingCount === 0 && unitemizedCount > 0
        ? "unitemized"
        : "";
  offer(sync, "sync", syncIds, syncLabel);
  offer(enrich, "enrich", enrichIds, "existing");
  const origin = state.connection?.origin;
  if (origin && matched.length) {
    const MAX_MATCHED_ROWS = 10;
    const rows = matched.slice(0, MAX_MATCHED_ROWS).map((item) => {
      const li = element("li");
      li.append(
        element("span", {
          className: "backfill-order-id",
          text: `#${item.orderId.replace(/^#/u, "")}`,
        }),
      );
      const links = entityLinks(
        origin,
        item.purchaseShortcode,
        item.purchaseShortcode,
      );
      links.classList.add("backfill-matched-links");
      li.append(links);
      return li;
    });
    if (matched.length > MAX_MATCHED_ROWS)
      rows.push(
        element("li", {
          className: "muted",
          text: `+${matched.length - MAX_MATCHED_ROWS} more in Cubby`,
        }),
      );
    matchedList.replaceChildren(...rows);
    matchedList.hidden = false;
  }
}

function renderCurrent(state: ExtensionState, session: SessionState) {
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
    byId("backfill").hidden = true;
    result.textContent = info.denied
      ? "Cubby doesn’t read this page."
      : "Paused. Nothing on this browser is read or sent.";
    return;
  }
  renderMemory(connection.origin, info);
  renderClipper(state, info);
  renderBackfill(state, session, info);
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
      ["connection", "config", "paused", "activity", "pendingDownload"].some(
        (key) => Object.hasOwn(changes, key),
      )) ||
    (area === "session" &&
      ["pendingCover", "backfill"].some((key) => Object.hasOwn(changes, key)))
  ) {
    if (renderQueued) return;
    renderQueued = true;
    queueMicrotask(() => {
      renderQueued = false;
      void render();
    });
  }
});

/** Syncs config and reads the current page in parallel, rendering as each finishes. */
async function start() {
  await render();
  const state = await readState();
  const { connection } = state;
  if (connection && !connection.refusedAt) {
    const sync = sendToWorker<boolean>({ type: "sync-config" })
      .catch(() => false)
      .then((synced) =>
        synced ? null : syncConfig(connection, { force: true }),
      )
      .then(() => maybeLoadContext(page))
      .then(() => render())
      .catch(() => {});
    if (state.config?.config) {
      await Promise.all([sync, loadPage(state).catch(() => {})]);
    } else {
      await sync;
      await loadPage(await readState()).catch(() => {});
    }
  }
  await render();
}

void start();
