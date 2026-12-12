import {
  evidencePage,
  evidenceLabels,
  knownOrders,
  type EvidenceKind,
} from "./page-evidence.ts";
import {
  isOrderHistory,
  orderHistory,
  type HistoryOrder,
} from "./order-history.ts";
import { orderNumber, RETAILERS, type Retailer } from "./retailers.ts";
import {
  parseConnectionCode,
  readState,
  updateApprovals,
  writeConnection,
  type CaptureRecord,
  type ExtensionState,
} from "./state.ts";

const byId = <T extends HTMLElement>(id: string) =>
  document.getElementById(id) as T;

const connectionStatus = byId("connection-status");
const connectForm = byId<HTMLFormElement>("connect-form");
const codeInput = byId<HTMLInputElement>("connection-code");
const connectError = byId<HTMLParagraphElement>("connect-error");
const disconnect = byId<HTMLButtonElement>("disconnect");
const capture = byId<HTMLButtonElement>("capture");
const account = byId("account");
const openLink = byId<HTMLAnchorElement>("open");
const retailerList = byId<HTMLUListElement>("retailers");
const orderList = byId<HTMLOListElement>("orders");
const result = byId<HTMLParagraphElement>("result");
const captureList = byId<HTMLOListElement>("captures");
const capturesEmpty = byId<HTMLParagraphElement>("captures-empty");

const OUTCOME_LABELS: Record<CaptureRecord["outcome"], string> = {
  ingested: "Sent",
  replayed: "Already in Cubby",
  skipped_unchanged: "Already sent",
  refused: "Refused",
  failed: "Not sent",
};

function showError(message: string | null) {
  connectError.hidden = message === null;
  connectError.textContent = message ?? "";
}

/** Cubby's own view of this key: active, revoked, or no longer valid. */
async function serverStatus(
  origin: string,
  token: string,
): Promise<{ active: boolean; label: string }> {
  try {
    const response = await fetch(`${origin}/api/capture/grant`, {
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
      headers: { authorization: `CubbyCapture ${token}` },
    });
    const body = (await response.json().catch(() => ({}))) as {
      status?: string;
      accountLabel?: string;
      captureCount?: number;
      message?: string;
    };
    if (!response.ok || body.status !== "active")
      return {
        active: false,
        label: body.message ?? "Check your key in Cubby.",
      };
    return { active: true, label: body.accountLabel ?? "Your account" };
  } catch {
    return {
      active: false,
      label: "Cubby unreachable. Try again when online.",
    };
  }
}

function orderLink(origin: string, id: string, label: string) {
  const link = document.createElement("a");
  link.href = new URL("/orders/amazon/" + encodeURIComponent(id), origin).href;
  link.className = "captured-order__link";
  link.target = "_blank";
  link.rel = "noreferrer";
  link.textContent = label;
  return link;
}

function outcome(record: CaptureRecord) {
  if (record.detail === "unsupported_payment") return "Payment needs review";
  if (record.detail === "unsupported_currency") return "Unsupported currency";
  return OUTCOME_LABELS[record.outcome];
}

function captureMessage(id: string, latest: CaptureRecord | null | undefined) {
  if (latest?.detail === "incomplete_receipt")
    return "Couldn’t verify every item against the receipt total. Nothing sent.";
  return !id
    ? "Open Amazon Your Orders or an order details page to capture automatically."
    : !latest
      ? "Captures automatically when the order page loads."
      : latest.detail === "unsupported_payment"
        ? "Payment needs review. Nothing sent."
        : latest.outcome === "failed"
          ? outcome(latest) + ". Check the order details and try again."
          : latest.outcome === "refused"
            ? "Cubby refused this capture. Check the account in Cubby."
            : outcome(latest);
}

type OrderPresentation = {
  productCount?: number;
  kind?: string;
  total?: number | null;
  previews?: { title: string; imageUrl?: string }[];
};
type OrderRow = OrderPresentation & {
  orderId: string;
  date?: string | null;
  capturedAt?: string;
  status?: string;
  problem?: boolean;
};
type HistoryProgress = {
  message: string;
  states: Record<string, string>;
  updatedAt: number;
};

const usd = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
});
const dateFormat = new Intl.DateTimeFormat("en-US", {
  year: "numeric",
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});
const captureDateFormat = new Intl.DateTimeFormat("en-US", {
  year: "numeric",
  month: "short",
  day: "numeric",
});
const systemTheme = matchMedia("(prefers-color-scheme: dark)");
function setTheme() {
  document.documentElement.dataset["theme"] = systemTheme.matches
    ? "dark"
    : "light";
}
systemTheme.addEventListener("change", setTheme);
setTheme();

function orderRow(origin: string, order: OrderRow, current = false) {
  const row = document.createElement("li");
  const heading = document.createElement("div");
  heading.className = "captured-order__heading";
  const title = document.createElement("h3");
  title.className = "captured-order__title";
  title.textContent = `${order.kind ?? "Amazon"} order`;
  heading.append(title);
  if (order.total != null && Number.isFinite(order.total)) {
    const amount = document.createElement("span");
    amount.className = "captured-order__amount";
    amount.textContent = usd.format(order.total);
    heading.append(amount);
  }

  const meta = document.createElement("div");
  meta.className = "captured-order__meta";
  if (order.date || order.capturedAt) {
    const date = document.createElement("time");
    date.dateTime = order.date || order.capturedAt || "";
    const value = new Date(date.dateTime);
    date.textContent = order.date
      ? Number.isNaN(value.getTime())
        ? order.date
        : dateFormat.format(value)
      : Number.isNaN(value.getTime())
        ? ""
        : "Captured " + captureDateFormat.format(value);
    if (date.textContent) meta.append(date);
  }
  const status = document.createElement("span");
  status.className = "order-progress";
  status.classList.toggle("problem", Boolean(order.problem));
  status.textContent = order.status ?? "";
  status.dataset["fallback"] = status.textContent;
  status.dataset["problem"] = String(Boolean(order.problem));
  status.hidden = !order.status;
  if (order.orderId) {
    row.dataset["orderId"] = order.orderId;
    meta.append(
      orderLink(
        origin,
        order.orderId,
        current ? "View order ↗" : order.orderId + " ↗",
      ),
    );
  }
  meta.append(status);
  row.append(heading, meta);

  const previews = order.previews ?? [];
  if (previews.length > 0) {
    const products = document.createElement("ul");
    products.className = "order-products";
    for (const product of previews.slice(0, 2)) {
      const item = document.createElement("li");
      item.className = "captured-order__item";
      if (product.imageUrl && URL.canParse(product.imageUrl)) {
        const url = new URL(product.imageUrl);
        if (
          [
            "https://m.media-amazon.com",
            "https://images-na.ssl-images-amazon.com",
          ].includes(url.origin) &&
          url.pathname.startsWith("/images/I/") &&
          !url.username &&
          !url.password &&
          !url.search &&
          !url.hash
        ) {
          const image = document.createElement("img");
          image.className = "captured-order__thumb";
          image.alt = "";
          image.loading = "lazy";
          image.referrerPolicy = "no-referrer";
          image.src = url.href;
          image.addEventListener("error", () => image.remove(), { once: true });
          item.append(image);
        }
      }
      const name = document.createElement("span");
      name.className = "captured-order__item-body";
      name.textContent = product.title;
      item.append(name);
      products.append(item);
    }
    row.append(products);
    if ((order.productCount ?? previews.length) > 2) {
      const more = document.createElement("p");
      more.className = "order-more";
      more.textContent = `+${(order.productCount ?? previews.length) - 2} more`;
      row.append(more);
    }
  }
  return row;
}

function captureRow(record: CaptureRecord & OrderPresentation): OrderRow {
  return {
    ...record,
    capturedAt: record.at,
    status: outcome(record),
    problem: record.outcome === "failed" || record.outcome === "refused",
  };
}

function latestCaptures(captures: CaptureRecord[]) {
  const byOrder = new Map<string, CaptureRecord>();
  for (const record of captures) {
    if (!byOrder.has(record.orderId)) byOrder.set(record.orderId, record);
  }
  return byOrder;
}

function renderRecent(
  origin: string,
  captures: Map<string, CaptureRecord>,
  onPage: Set<string>,
) {
  const rows = [...captures.values()]
    .filter((record) => !onPage.has(record.orderId))
    .slice(0, 20);
  byId("history").hidden = rows.length === 0 && onPage.size > 0;
  captureList.replaceChildren(
    ...rows.map((record) => orderRow(origin, captureRow(record))),
  );
  capturesEmpty.hidden = rows.length > 0;
}

type HistoryView = {
  key: string;
  url: string;
  wholeFoods: boolean;
  orders: Promise<(HistoryOrder & OrderPresentation)[] | null>;
  progress?: HistoryProgress | null;
  fallback: string;
};

let history: HistoryView | undefined;

function historyView(tabId: number, url: string, wholeFoods: boolean) {
  const key = `history:${tabId}`;
  if (
    history?.key === key &&
    history.url === url &&
    history.wholeFoods === wholeFoods
  )
    return history;
  const view: HistoryView = {
    key,
    url,
    wholeFoods,
    orders: chrome.scripting
      .executeScript({
        target: { tabId },
        func: orderHistory,
        args: [url, wholeFoods],
      })
      .then(
        ([scan]) => scan?.result ?? null,
        () => null,
      ),
    fallback: "Reading order summaries…",
  };
  history = view;
  void chrome.storage.session
    .get([key])
    .then((stored) => {
      if (view.progress === undefined) {
        view.progress = (stored[key] as HistoryProgress | undefined) ?? null;
        if (view === history) renderProgress(view);
      }
    })
    .catch(() => {});
  return view;
}

function renderProgress(view: HistoryView) {
  const message = view.progress?.message || view.fallback;
  if (result.textContent !== message) result.textContent = message;
  for (const row of orderList.children) {
    if (!(row instanceof HTMLElement)) continue;
    const status = row.querySelector<HTMLElement>(".order-progress");
    const orderId = row.dataset["orderId"];
    if (!status || !orderId) continue;
    const live = view.progress?.states[orderId];
    const label = live ?? status.dataset["fallback"] ?? "";
    if (status.textContent !== label) status.textContent = label;
    status.hidden = !status.textContent;
    status.classList.toggle(
      "problem",
      live
        ? ["Failed", "Review", "Payment needs review", "Partial"].includes(live)
        : status.dataset["problem"] === "true",
    );
  }
}

let revision = 0;
let accessConnection: ExtensionState["connection"] = null;
function renderAccess(enabled: boolean, state: ExtensionState) {
  accessConnection = state.connection;
  byId("page-access").hidden = !enabled;
  const container = byId("page-types");
  const access = state.approvals.amazon?.evidence;
  for (const [key, name] of Object.entries(evidenceLabels)) {
    const kind = key as EvidenceKind;
    const existing = container.querySelector<HTMLInputElement>(
      `input[name="${key}"]`,
    );
    const input = existing ?? document.createElement("input");
    if (!existing) {
      const label = document.createElement("label");
      input.type = "checkbox";
      input.name = key;
      label.append(input, document.createTextNode(name));
      container.append(label);
      input.addEventListener("change", () => {
        const checked = input.checked;
        void updateApprovals(({ amazon }) => {
          if (amazon) amazon.evidence = { ...amazon.evidence, [kind]: checked };
        }, accessConnection);
      });
    }
    input.checked = !!access?.[kind];
  }
}
let evidenceKey: string | undefined;
async function render() {
  const version = ++revision;
  const state = await readState();
  const { connection } = state;
  const usable = connection && !connection.refusedAt;
  const [status, rows, tabs] = await Promise.all([
    usable ? serverStatus(connection.origin, connection.token) : null,
    Promise.all(RETAILERS.map((retailer) => retailerRow(retailer, state))),
    chrome.tabs.query({ active: true, currentWindow: true }),
  ]);
  if (version !== revision) return;
  const enabled = rows.some((row) => row.enabled);
  const active = Boolean(status?.active && enabled);
  renderAccess(active, state);
  evidenceKey = undefined;
  connectForm.hidden = Boolean(usable && status?.active);
  byId("settings").hidden = !connection;
  openLink.hidden = !connection;
  if (connection)
    openLink.href = new URL("/work?tab=laptop", connection.origin).href;
  connectionStatus.classList.toggle("on", active);
  connectionStatus.textContent = !connection
    ? "Not connected."
    : connection.refusedAt
      ? "Stopped: " + connection.refusal
      : !status?.active
        ? "Connection unavailable"
        : active
          ? "Connected · Capture on"
          : "Connected · Capture off";
  account.hidden = !status;
  account.textContent = status?.label ?? "";
  retailerList.hidden = !status?.active;
  retailerList.replaceChildren(
    ...(status?.active ? rows.map((row) => row.item) : []),
  );
  byId("current").hidden = !active;
  return renderPage(state, tabs[0]?.url, tabs[0]?.id, active, version);
}
async function renderSupportingPage(
  page: NonNullable<ReturnType<typeof evidencePage>>,
  tabId: number,
  state: Awaited<ReturnType<typeof readState>>,
  version: number,
) {
  history = undefined;
  orderList.replaceChildren();
  byId("current-heading").textContent = evidenceLabels[page.kind];
  result.classList.remove("problem");

  if (!state.approvals.amazon?.evidence?.[page.kind]) {
    result.textContent = "Off · Enable in Capture settings.";
  } else if (!knownOrders(page, state).length) {
    result.textContent = "No matching order captured in this browser.";
  } else {
    const key = "evidence:" + tabId;
    const stored = await chrome.storage.session.get(key);
    if (version !== revision) return;
    evidenceKey = key;
    result.textContent =
      typeof stored[key] === "string"
        ? stored[key]
        : "Revisit this page to check for details.";
  }
}
function showGroceryControl(
  active: boolean,
  groceryPage: boolean,
  historyPage: boolean,
  allowed: boolean,
) {
  const grocery = byId<HTMLButtonElement>("grocery");

  grocery.hidden = !active || (!groceryPage && !historyPage && !allowed);
  grocery.textContent = allowed
    ? "Turn off Whole Foods"
    : "Allow Whole Foods receipts";
  grocery.classList.toggle("secondary", allowed || !groceryPage);
}
async function renderPage(
  state: Awaited<ReturnType<typeof readState>>,
  url: string | undefined,
  tabId: number | undefined,
  active: boolean,
  version: number,
) {
  const { connection, captures } = state;
  const id = orderNumber(url ?? "");
  const orderPath = id && url ? new URL(url).pathname : "";
  const groceryPage = orderPath.startsWith("/fopo/");
  const kind = groceryPage
    ? "Whole Foods"
    : orderPath.startsWith("/uff/")
      ? "Fresh"
      : "Amazon";
  const historyPage = isOrderHistory(url);
  const allowed = Boolean(state.approvals.amazon?.wholeFoods);
  showGroceryControl(active, groceryPage, historyPage, allowed);
  const recent = latestCaptures(captures);
  const latest = recent.get(id);
  capture.hidden =
    !active || latest?.outcome !== "failed" || (groceryPage && !allowed);
  capture.dataset["order"] = id;
  byId("history").hidden = !connection;
  if (!connection) {
    history = undefined;
    orderList.replaceChildren();
    captureList.replaceChildren();
    return;
  }

  const page = url && evidencePage(url);
  if (active && page && tabId !== undefined) {
    renderRecent(connection.origin, recent, new Set());
    await renderSupportingPage(page, tabId, state, version);
    return;
  }
  if (active && historyPage && url && tabId !== undefined) {
    byId("current-heading").textContent = "Orders on this page";
    result.classList.remove("problem");
    const view = historyView(tabId, url, allowed);
    result.textContent = view.progress?.message || view.fallback;
    const orders = await view.orders;
    if (version !== revision) return;
    view.fallback = !orders
      ? "Couldn’t read this order page."
      : orders.length
        ? "Waiting for Cubby to check this list…"
        : "No approved order summaries found.";
    const onPage = new Set<string>();
    const entries = [];
    for (const order of orders ?? []) {
      if (onPage.has(order.orderId)) continue;
      onPage.add(order.orderId);
      const record = recent.get(order.orderId);
      const presentation = record ? captureRow(record) : undefined;
      entries.push(
        orderRow(connection.origin, {
          ...order,
          productCount: Math.max(
            order.products.length,
            presentation?.productCount ?? 0,
          ),
          date: order.orderedAt,
          total: order.total ?? presentation?.total,
          previews: order.previews?.length
            ? order.previews
            : presentation?.previews,
          status: presentation?.status,
          problem: presentation?.problem,
        }),
      );
    }
    orderList.replaceChildren(...entries);
    renderProgress(view);
    renderRecent(connection.origin, recent, onPage);
    return;
  }

  history = undefined;
  byId("current-heading").textContent = "Current page";
  result.textContent =
    groceryPage && !allowed
      ? "Whole Foods capture is off. Allow it to send complete receipts to Cubby."
      : captureMessage(id, latest);
  result.classList.toggle(
    "problem",
    latest?.outcome === "failed" || latest?.outcome === "refused",
  );
  const onPage = new Set<string>();
  orderList.replaceChildren();
  if (active && id) {
    onPage.add(id);
    const current = latest ? captureRow(latest) : { orderId: id };
    orderList.append(
      orderRow(
        connection.origin,
        {
          ...current,
          kind: current.kind ?? kind,
          status: undefined,
        },
        true,
      ),
    );
  }
  renderRecent(connection.origin, recent, onPage);
}

byId("grocery").addEventListener("click", () => void toggleGrocery());
async function toggleGrocery() {
  await updateApprovals(({ amazon }) => {
    if (amazon) amazon.wholeFoods = !amazon.wholeFoods;
  });
}

capture.addEventListener("click", () => void captureCurrent());
async function captureCurrent() {
  capture.disabled = true;
  capture.textContent = "Checking order…";
  showError(null);
  try {
    const ok = await chrome.runtime.sendMessage({
      retryOrder: capture.dataset["order"],
    });
    if (!ok) showError("Open the order page and try again.");
    await render();
  } catch {
    showError("Couldn’t check the order. Reopen Cubby Capture.");
  } finally {
    capture.disabled = false;
    capture.textContent = "Retry capture";
  }
}

async function retailerRow(
  retailer: Retailer,
  state: Awaited<ReturnType<typeof readState>>,
) {
  const origins = [...retailer.originPatterns];
  const granted = await chrome.permissions.contains({ origins });
  const enabled = Boolean(state.approvals[retailer.key]) && granted;
  const item = document.createElement("li");
  const button = document.createElement("button");
  button.classList.toggle("secondary", enabled);
  button.type = "button";
  button.textContent = enabled
    ? `Turn off ${retailer.label}`
    : `Allow ${retailer.label} order pages`;
  button.addEventListener("click", () => {
    // Requested inside the click, before any await, so Chrome sees the
    // member's gesture and shows its prompt for exactly this retailer's host.
    const request = enabled ? null : chrome.permissions.request({ origins });
    void (async () => {
      if (enabled) {
        await updateApprovals((approvals) => {
          delete approvals[retailer.key];
        }, state.connection);
        // Ask Chrome to withdraw the host access too; approval alone already
        // stops capture if Chrome keeps it.
        await chrome.permissions.remove({ origins }).catch(() => false);
      } else {
        const allowed = await request!.catch(() => false);
        showError(
          allowed
            ? null
            : "Amazon access is off. Allow access in Chrome to start capture.",
        );
        if (allowed)
          await updateApprovals((approvals) => {
            approvals[retailer.key] ??= {
              approvedAt: new Date().toISOString(),
            };
          }, state.connection);
      }
      await render();
    })();
  });
  item.append(button);
  return { item, enabled };
}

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
    await render();
  })();
});

disconnect.addEventListener("click", () => {
  void (async () => {
    const { connection } = await readState();
    await writeConnection(null);
    if (connection)
      await fetch(`${connection.origin}/api/capture/grant`, {
        method: "DELETE",
        credentials: "omit",
        redirect: "error",
        headers: { authorization: `CubbyCapture ${connection.token}` },
        signal: AbortSignal.timeout(8_000),
      }).catch(() => null);
    await render();
  })();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "session" && evidenceKey && changes[evidenceKey]) {
    const message = changes[evidenceKey]?.newValue;
    if (typeof message === "string") result.textContent = message;
  }
  if (area === "session" && history && Object.hasOwn(changes, history.key)) {
    history.progress =
      (changes[history.key]?.newValue as HistoryProgress | undefined) ?? null;
    const view = history;
    renderProgress(view);
    const ids = Object.keys(view.progress?.states ?? {});
    if (ids.length)
      void view.orders.then((rows) => {
        if (
          history === view &&
          ids.some((id) => !rows?.some((r) => r.orderId === id))
        ) {
          history = undefined;
          void render();
        }
      });
  }
  if (
    area === "local" &&
    ["connection", "approvals", "captures"].some((key) =>
      Object.hasOwn(changes, key),
    )
  )
    void render();
});

void chrome.tabs
  .query({ active: true, currentWindow: true })
  .then(([tab]) => {
    if (tab?.id !== undefined)
      return chrome.runtime.sendMessage({ checkHistory: tab.id });
  })
  .catch(() => {});
void render();
