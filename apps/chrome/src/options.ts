import { orderNumber, RETAILERS, type Retailer } from "./retailers.ts";
import {
  parseConnectionCode,
  readState,
  updateApprovals,
  writeConnection,
  type CaptureRecord,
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

/** Cubby's search for the order number shows its receipt and Purchase. */
function orderLink(origin: string, id: string, label: string) {
  const url = new URL("/search", origin);
  url.searchParams.set("q", id);
  const link = document.createElement("a");
  link.href = url.href;
  link.className = "order-link";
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
    ? "Open an Amazon order details page to capture it automatically."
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
  capturedAt?: string;
  status?: string;
  problem?: boolean;
};

const usd = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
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
  heading.className = "order-heading";
  const title = document.createElement("h3");
  title.className = "order-title";
  title.textContent = `${order.kind ?? "Amazon"} order`;
  heading.append(title);
  if (order.total != null && Number.isFinite(order.total)) {
    const amount = document.createElement("span");
    amount.className = "order-amount";
    amount.textContent = usd.format(order.total);
    heading.append(amount);
  }

  const meta = document.createElement("div");
  meta.className = "order-meta";
  if (order.capturedAt) {
    const date = document.createElement("time");
    date.dateTime = order.capturedAt;
    const value = new Date(date.dateTime);
    if (!Number.isNaN(value.getTime())) {
      date.textContent = "Captured " + captureDateFormat.format(value);
      meta.append(date);
    }
  }
  const status = document.createElement("span");
  status.className = "order-status";
  status.classList.toggle("problem", Boolean(order.problem));
  status.textContent = order.status ?? "";
  status.hidden = !order.status;
  if (order.orderId) {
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
      item.className = "order-item";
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
          image.className = "order-thumb";
          image.alt = "";
          image.loading = "lazy";
          image.referrerPolicy = "no-referrer";
          image.src = url.href;
          image.addEventListener("error", () => image.remove(), { once: true });
          item.append(image);
        }
      }
      const name = document.createElement("span");
      name.className = "order-item-body";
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

let revision = 0;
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
  renderPage(state, tabs[0]?.url, active);
}
function showGroceryControl(
  active: boolean,
  groceryPage: boolean,
  allowed: boolean,
) {
  const grocery = byId<HTMLButtonElement>("grocery");

  grocery.hidden = !active || (!groceryPage && !allowed);
  grocery.textContent = allowed
    ? "Turn off Whole Foods"
    : "Allow Whole Foods receipts";
  grocery.classList.toggle("secondary", allowed || !groceryPage);
}
function renderPage(
  state: Awaited<ReturnType<typeof readState>>,
  url: string | undefined,
  active: boolean,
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
  const allowed = Boolean(state.approvals.amazon?.wholeFoods);
  showGroceryControl(active, groceryPage, allowed);
  const recent = latestCaptures(captures);
  const latest = recent.get(id);
  capture.hidden =
    !active || latest?.outcome !== "failed" || (groceryPage && !allowed);
  capture.dataset["order"] = id;
  byId("history").hidden = !connection;
  if (!connection) {
    orderList.replaceChildren();
    captureList.replaceChildren();
    return;
  }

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
  if (
    area === "local" &&
    ["connection", "approvals", "captures"].some((key) =>
      Object.hasOwn(changes, key),
    )
  )
    void render();
});

void render();
