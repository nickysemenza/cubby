/**
 * The toolbar popup, also served as the options page.
 *
 * It shows the connection and local pause switch, sign-in handoffs, a staged
 * cover photo or downloaded PDF waiting for a destination, the live Cubby
 * memory for the current page (`POST /api/capture/context`), the one primary
 * save action, the missing-orders strip on Your Orders, Chrome access gaps,
 * and recent activity. Nothing is injected into any web page.
 */
import type {
  ClipDestination,
  ContextRequest,
  Handoff,
  MissingOrder,
  PageContext,
  ProductIdentifier,
  Stage,
  TaskFailureReason,
} from "./api.ts";
import { bareUrl, clipSummary, cubby, isHttpsUrl } from "./api.ts";
import type { MissingOrdersResult } from "./background-tasks.ts";
import type { ClipResult, ClipTargets, CoverPick } from "./clip.ts";
import type { PageKind } from "./compact-bundle.ts";
import {
  BROAD_ORIGINS,
  domainApproved,
  hasBroadAccess,
  isDenied,
  originPatternsFor,
  syncConfig,
  vendorAccountForUrl,
} from "./config-sync.ts";
import { displayDomain } from "./deny-list.ts";
import { sendToWorker } from "./messages.ts";
import { orderNumber, retailerForOrderPage } from "./retailers.ts";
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
const capture = byId<HTMLButtonElement>("capture");
const orderList = byId<HTMLOListElement>("orders");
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

type Detected = {
  kind: PageKind;
  title: string;
  pageUrl: string;
  identifiers: Record<string, string>;
  image: string | null;
  orderId: string | null;
};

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

/** JSON-LD identifier keys, as the kinds `POST /api/capture/context` takes. */
const IDENTIFIER_KIND: Record<string, ProductIdentifier["kind"]> = {
  asin: "asin",
  gtin: "gtin",
  gtin8: "gtin",
  gtin14: "gtin",
  gtin12: "upc",
  gtin13: "ean",
  isbn: "isbn",
  mpn: "mpn",
  sku: "sku",
};

/** `browserContextInput` for the detected page. */
function contextRequest(detected: Detected): ContextRequest {
  const identifiers: ProductIdentifier[] = [];
  for (const [key, raw] of Object.entries(detected.identifiers)) {
    const kind = IDENTIFIER_KIND[key];
    const value = raw.trim();
    if (
      kind &&
      value &&
      value.length <= 64 &&
      !identifiers.some((id) => id.kind === kind && id.value === value)
    )
      identifiers.push({ kind, value });
  }
  const orderId = detected.orderId?.trim();
  const title = detected.title.replace(/\s+/gu, " ").trim().slice(0, 500);
  return {
    // A PDF's link may be signed: only its origin and path are looked up.
    url:
      detected.kind === "pdf"
        ? (bareUrl(detected.pageUrl) ?? detected.pageUrl)
        : detected.pageUrl,
    ...(orderId && orderId.length <= 64 ? { orderId } : {}),
    ...(identifiers.length ? { identifiers: identifiers.slice(0, 10) } : {}),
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
  if (
    latestConfig?.settings.livePopupMemory &&
    info.detected &&
    isHttpsUrl(info.detected.pageUrl)
  ) {
    const response = await cubby<PageContext>(connection, "context", {
      body: contextRequest(info.detected),
    }).catch(() => null);
    if (response?.ok) info.context = response.body;
  }
  if (
    latestConfig &&
    vendorAccountForUrl(latestConfig, url)?.passiveCapture.value &&
    /\/(?:order-history|your-orders\/orders)/u.test(new URL(url).pathname)
  )
    info.missing = await sendToWorker<MissingOrdersResult>({
      type: "missing-orders",
      tabId: tab.id,
    }).catch(() => null);
  await render();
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
    const origin = URL.canParse(pending.url)
      ? new URL(pending.url).origin + "/*"
      : null;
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
  if (record.detail === "unsupported_payment") return "Payment needs review";
  if (record.detail === "unsupported_currency") return "Unsupported currency";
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

function thumbnail(imageUrl: string | undefined) {
  if (!imageUrl || !URL.canParse(imageUrl)) return null;
  const url = new URL(imageUrl);
  if (
    ![
      "https://m.media-amazon.com",
      "https://images-na.ssl-images-amazon.com",
    ].includes(url.origin) ||
    !url.pathname.startsWith("/images/I/") ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    return null;
  const image = element("img", { className: "order-thumb" });
  image.alt = "";
  image.loading = "lazy";
  image.referrerPolicy = "no-referrer";
  image.src = url.href;
  image.addEventListener("error", () => image.remove(), { once: true });
  return image;
}

function activityRow(origin: string, record: ActivityRecord, current = false) {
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
  if (!current && !Number.isNaN(when.getTime())) {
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
        current ? "View order ↗" : record.entityShortcode + " ↗",
        "order-link",
      ),
      link(
        "cubby://entity/" + record.entityShortcode,
        "App",
        "entity-link app-link",
      ),
    );
  } else if (record.orderId)
    meta.append(
      searchLink(
        origin,
        record.orderId,
        current ? "View order ↗" : record.orderId + " ↗",
      ),
    );
  const status = element("span", {
    className: "order-status",
    text: outcomeLabel(record),
  });
  status.classList.toggle("problem", isProblem(record));
  if (record.completenessScore != null)
    status.textContent += ` · ${Math.round(record.completenessScore * (record.completenessScore <= 1 ? 100 : 1))}% complete`;
  meta.append(status);
  row.append(heading, meta);
  const previews = record.previews ?? [];
  if (previews.length) {
    const products = element("ul", { className: "order-products" });
    for (const product of previews.slice(0, 2)) {
      const item = element("li", { className: "order-item" });
      const image = thumbnail(product.imageUrl);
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

/** The live Cubby memory card for a known Purchase or Product. */
function renderMemory(origin: string, context: PageContext | null) {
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
      entityLinks(origin, purchase.shortcode),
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
  const known = info.context?.purchase || info.context?.product;
  if (!detected || !config || known || retailerForOrderPage(info.url)) {
    clipper.hidden = true;
    return;
  }
  clipper.hidden = false;
  const key = `${info.url}|${detected.kind}|${info.context ? 1 : 0}`;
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

  const approved =
    info.context?.domainApproved ?? domainApproved(config, info.url);
  const rememberRow = byId("remember-row");
  rememberRow.hidden = approved;
  byId("remember-label").textContent =
    `Remember ${displayDomain(info.url)} for future captures`;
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
      ...(byId<HTMLInputElement>("remember").checked
        ? { approveDomain: true }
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
  const missing = info.missing;
  // A finished sync belongs to the very Your Orders page it ran on: another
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
  if (!missing && !progress) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  if (progress?.running) {
    status.textContent = `Syncing ${progress.done} of ${progress.total} orders…`;
    sync.hidden = true;
    return;
  }
  // A finished sync that left orders behind (a failure, a sign-in, a pause or
  // a worker restart) keeps Retry, for whatever Cubby still lacks.
  const incomplete =
    progress !== null &&
    (progress.failed > 0 ||
      progress.interrupted === true ||
      progress.done < progress.total);
  if (progress && !incomplete) {
    status.textContent = `Synced ${progress.succeeded} of ${progress.total} orders.`;
    sync.hidden = true;
    return;
  }
  if (!missing?.ok) {
    status.textContent = progress
      ? `Synced ${progress.succeeded} of ${progress.total} orders.`
      : (missing?.message ?? "");
    sync.hidden = true;
    return;
  }
  const count = missing.orders.length;
  status.textContent = progress
    ? `Synced ${progress.succeeded} of ${progress.total} orders.` +
      (progress.interrupted
        ? " The sync was interrupted."
        : progress.failed > 0
          ? ` ${progress.failed} couldn’t be read.`
          : "")
    : count === 0
      ? `All ${missing.visible} orders on this page are in Cubby.`
      : `${count} of ${missing.visible} orders on this page aren’t in Cubby yet.`;
  sync.hidden = count === 0 || state.paused;
  sync.textContent = progress
    ? `Retry ${count} missing order${count === 1 ? "" : "s"}`
    : `Sync ${count} missing order${count === 1 ? "" : "s"}`;
  sync.disabled = false;
  handle(sync, "click", () => {
    if (!info.tab.id) return;
    sync.disabled = true;
    const orders: MissingOrder[] = missing.orders;
    void sendToWorker({ type: "sync-missing", tabId: info.tab.id, orders });
  });
}

function captureMessage(id: string, latest: ActivityRecord | undefined) {
  if (latest?.detail === "incomplete_receipt")
    return "Couldn’t verify every item against the receipt total. Nothing sent.";
  if (!latest) return "Captures automatically when the order page loads.";
  if (latest.detail === "unsupported_payment")
    return "Payment needs review. Nothing sent.";
  if (latest.outcome === "failed")
    return outcomeLabel(latest) + ". Check the order details and try again.";
  if (latest.outcome === "refused")
    return "Cubby refused this capture. Check the account in Cubby.";
  return id ? outcomeLabel(latest) : "";
}

function renderCurrent(state: ExtensionState, session: SessionState) {
  const section = byId("current");
  const { connection } = state;
  const config = state.config?.config;
  orderList.replaceChildren();
  capture.hidden = true;
  result.textContent = "";
  result.classList.remove("problem");
  if (!connection || connection.refusedAt || !config || !page) {
    section.hidden = true;
    return;
  }
  section.hidden = false;
  const info = page;
  if (info.denied) {
    byId("memory").hidden = true;
    byId("clipper").hidden = true;
    byId("backfill").hidden = true;
    result.textContent = "Cubby doesn’t read this page.";
    return;
  }
  if (state.paused) {
    byId("memory").hidden = true;
    byId("clipper").hidden = true;
    byId("backfill").hidden = true;
    result.textContent = "Paused. Nothing on this browser is read or sent.";
    return;
  }
  renderMemory(connection.origin, info.context);
  renderClipper(state, info);
  renderBackfill(state, session, info);

  const id = orderNumber(info.url);
  if (!retailerForOrderPage(info.url) || !id) return;
  const vendor = vendorAccountForUrl(config, info.url);
  const latest = state.activity.find((record) => record.key === "order:" + id);
  if (!vendor?.passiveCapture.value) {
    result.textContent = vendor
      ? `${vendor.vendorName} capture is off in Cubby.`
      : "Turn on this retailer in Cubby to capture its orders.";
    return;
  }
  result.textContent = captureMessage(id, latest);
  result.classList.toggle("problem", Boolean(latest && isProblem(latest)));
  orderList.append(
    activityRow(
      connection.origin,
      latest ?? {
        key: "order:" + id,
        kind: "order",
        at: "",
        title: `${new URL(info.url).pathname.startsWith("/uff/") ? "Fresh" : new URL(info.url).pathname.startsWith("/fopo/") ? "Whole Foods" : "Amazon"} order`,
        orderId: id,
        outcome: "saved",
        detail: "",
      },
      true,
    ),
  );
  orderList.querySelector(".order-status")?.toggleAttribute("hidden", !latest);
  capture.hidden = latest?.outcome !== "failed";
}

function renderRecent(state: ExtensionState) {
  const { connection } = state;
  const section = byId("history");
  section.hidden = !connection;
  if (!connection) {
    captureList.replaceChildren();
    return;
  }
  const currentKey = page ? "order:" + orderNumber(page.url) : "";
  const rows = state.activity
    .filter((record) => record.key !== currentKey)
    .slice(0, 20);
  captureList.replaceChildren(
    ...rows.map((record) => activityRow(connection.origin, record)),
  );
  capturesEmpty.hidden = rows.length > 0;
}

capture.addEventListener("click", () => {
  if (!page?.tab.id) return;
  capture.disabled = true;
  capture.textContent = "Checking order…";
  showError(null);
  void sendToWorker<ActivityRecord | null>({
    type: "capture-now",
    tabId: page.tab.id,
  })
    .then((record) => {
      if (!record) showError("Open the order page and try again.");
    })
    .catch(() => showError("Couldn’t check the order. Reopen Cubby Capture."))
    .finally(() => {
      capture.disabled = false;
      capture.textContent = "Retry capture";
      void render();
    });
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
