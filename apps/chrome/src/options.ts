import { isOrderHistory, orderHistory } from "./order-history.ts";
import { orderNumber, RETAILERS, type Retailer } from "./retailers.ts";
import {
  parseConnectionCode,
  readState,
  writeApprovals,
  writeConnection,
  type CaptureRecord,
} from "./state.ts";

const byId = <T extends HTMLElement>(id: string) =>
  document.getElementById(id) as T;

const connectionStatus = byId<HTMLParagraphElement>("connection-status");
const connectForm = byId<HTMLFormElement>("connect-form");
const codeInput = byId<HTMLInputElement>("connection-code");
const connectError = byId<HTMLParagraphElement>("connect-error");
const disconnect = byId<HTMLButtonElement>("disconnect");
const capture = byId<HTMLButtonElement>("capture");
const account = byId("account");
const openLink = byId<HTMLAnchorElement>("open");
const retailerList = byId<HTMLUListElement>("retailers");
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

function orderLink(origin: string, id: string, label = id + " ↗") {
  const link = document.createElement("a");
  link.href = new URL("/orders/amazon/" + id, origin).href;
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

let revision = 0;
async function render() {
  const version = ++revision;
  const state = await readState();
  const { connection, captures } = state;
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
  retailerList.replaceChildren(
    ...(status?.active ? rows.map((row) => row.item) : []),
  );
  byId("current").hidden = !active;
  const url = tabs[0]?.url;
  const page = url && URL.canParse(url) ? new URL(url) : null;
  const groceryPage = page?.pathname.startsWith("/fopo/");
  const historyPage = isOrderHistory(url);
  const id = orderNumber(url ?? "");
  const grocery = byId<HTMLButtonElement>("grocery");
  const allowed = Boolean(state.approvals.amazon?.wholeFoods);
  grocery.hidden = !active || (!groceryPage && !historyPage && !allowed);
  grocery.textContent = allowed
    ? "Turn off Whole Foods"
    : "Allow Whole Foods receipts";
  grocery.classList.toggle("secondary", allowed);
  byId("orders").replaceChildren();
  const latest = id ? captures.find((record) => record.orderId === id) : null;
  const sent =
    latest &&
    ["ingested", "replayed", "skipped_unchanged"].includes(latest.outcome);
  byId("order").replaceChildren(
    ...(connection && id
      ? [orderLink(connection.origin, id, sent ? "View order ↗" : id + " ↗")]
      : []),
  );
  const result = byId("result");
  result.textContent = captureMessage(id, latest);
  result.classList.toggle(
    "problem",
    latest?.outcome === "failed" || latest?.outcome === "refused",
  );
  if (groceryPage && !allowed)
    result.textContent =
      "Whole Foods capture is off. Allow it to send complete receipts to your matching Cubby account.";
  capture.hidden =
    !active || latest?.outcome !== "failed" || Boolean(groceryPage && !allowed);
  if (active && historyPage && connection && url && tabs[0]?.id !== undefined) {
    result.textContent = "Reading order summaries…";
    void showOrders(tabs[0].id, url, version, allowed, connection.origin);
  }
  capture.dataset["order"] = id;
  byId("history").hidden = !connection;
  captureList.replaceChildren(
    ...captures.slice(0, 20).map((record) => {
      const item = document.createElement("li");
      const group = document.createElement("div");
      group.append(
        record.orderId && connection
          ? orderLink(connection.origin, record.orderId)
          : "Amazon",
      );
      const when = document.createElement("time");
      when.dateTime = record.at;
      when.textContent = new Date(record.at).toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      });
      group.append(when);
      const label = document.createElement("span");
      label.textContent = outcome(record);
      label.classList.toggle(
        "problem",
        record.outcome === "failed" || record.outcome === "refused",
      );
      item.append(group, label);
      return item;
    }),
  );
  capturesEmpty.hidden = captures.length > 0;
}

async function showOrders(
  tabId: number,
  url: string,
  version: number,
  allowed: boolean,
  origin: string,
) {
  const [scan] = await chrome.scripting
    .executeScript({
      target: { tabId },
      func: orderHistory,
      args: [url, allowed],
    })
    .catch(() => []);
  if (version !== revision) return;
  const orders = scan?.result ?? [];
  byId("result").textContent = orders.length
    ? "Approved orders are checked automatically."
    : "No approved order summaries found.";
  const list = document.createElement("ol");
  for (const order of orders) {
    const row = document.createElement("li");
    const info = document.createElement("div");
    info.append(
      orderLink(
        origin,
        order.orderId,
        order.kind + " · " + order.orderId + " ↗",
      ),
    );
    const date = document.createElement("time");
    date.textContent = order.orderedAt ?? "";
    info.append(date);
    row.append(
      info,
      order.total === null
        ? ""
        : new Intl.NumberFormat("en-US", {
            style: "currency",
            currency: "USD",
          }).format(order.total),
    );
    list.append(row);
  }
  byId("orders").replaceChildren(list);
}

byId("grocery").addEventListener("click", () => void toggleGrocery());
async function toggleGrocery() {
  const { approvals } = await readState();
  if (!approvals.amazon) return;
  await writeApprovals({
    ...approvals,
    amazon: { ...approvals.amazon, wholeFoods: !approvals.amazon.wholeFoods },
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
      const { approvals } = await readState();
      if (enabled) {
        const next = { ...approvals };
        delete next[retailer.key];
        await writeApprovals(next);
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
          await writeApprovals({
            ...approvals,
            [retailer.key]: { approvedAt: new Date().toISOString() },
          });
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

chrome.storage.onChanged.addListener((_changes, area) => {
  if (area === "local") void render();
});

void render();
