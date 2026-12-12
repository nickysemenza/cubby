import { wholeFoodsReceipt } from "./grocery.ts";
import { extractAmazonOrder, type ExtractionResult } from "./extract-amazon.ts";
import {
  forgetHistoryDetail,
  ignoreHistoryDetail,
  withHistoryDetail,
} from "./history-tabs.ts";
import { isOrderHistory, orderHistory } from "./order-history.ts";
import {
  orderNumber,
  retailerByKey,
  retailerForOrderPage,
  type Retailer,
  type RetailerKey,
} from "./retailers.ts";
import {
  appendCapture,
  readState,
  updateCaptureAttempts,
  writeApprovals,
  writeConnection,
  type CaptureRecord,
  type Connection,
  type ExtensionState,
} from "./state.ts";

const EXTRACTOR_VERSION = `amazon-${chrome.runtime.getManifest().version}`;
const REQUEST_TIMEOUT = 8_000;
const MAX_HISTORY_DETAILS = 10;
const amazon = retailerByKey("amazon");

const TERMINAL_REFUSALS = new Set([
  "unauthorized",
  "grant_revoked",
  "binding_invalid",
]);

function permission(retailer: Retailer) {
  return chrome.permissions.contains({ origins: [...retailer.originPatterns] });
}

async function retailerEnabled(retailer: Retailer, url: string) {
  const { approvals } = await readState();
  return Boolean(
    approvals[retailer.key] &&
    (!new URL(url).pathname.startsWith("/fopo/") ||
      approvals.amazon?.wholeFoods) &&
    (await permission(retailer)),
  );
}

async function connected(connection: Connection) {
  const { connection: latest } = await readState();
  return (
    latest?.token === connection.token &&
    latest.origin === connection.origin &&
    !latest.refusedAt
  );
}

async function stillOn(tabId: number, url: string) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  return tab?.url === url && tab.status === "complete" && !tab.pendingUrl;
}

async function request(
  connection: Connection,
  path: string,
  signal?: AbortSignal,
  payload?: unknown,
) {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT);
  const response = await fetch(connection.origin + "/api/capture/" + path, {
    method: payload === undefined ? "GET" : "POST",
    headers: {
      authorization: "CubbyCapture " + connection.token,
      ...(payload === undefined ? {} : { "content-type": "application/json" }),
    },
    body: payload === undefined ? undefined : JSON.stringify(payload),
    credentials: "omit",
    cache: "no-store",
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const body = (await response.json()) as {
    status?: string;
    error?: string;
    message?: string;
    match?: string;
    missing?: unknown;
    held?: unknown;
  };
  return { response, body };
}

async function stopRevoked(connection: Connection, message: string) {
  if (await connected(connection))
    await writeConnection({
      ...connection,
      refusedAt: new Date().toISOString(),
      refusal: message,
    });
}

async function activeGrant(connection: Connection, signal?: AbortSignal) {
  const { response, body } = await request(connection, "grant", signal);
  const revoked =
    body.status === "revoked" || TERMINAL_REFUSALS.has(body.error ?? "");
  if (revoked) await stopRevoked(connection, "This capture key was revoked.");
  return { active: response.ok && body.status === "active", revoked };
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

const sent = (record: CaptureRecord) =>
  record.outcome === "ingested" ||
  record.outcome === "replayed" ||
  record.outcome === "skipped_unchanged";

async function recordOutcome(
  tabId: number,
  orderId: string,
  outcome: CaptureRecord["outcome"],
  detail: string,
  fingerprint = "",
) {
  await appendCapture({
    retailer: "amazon",
    orderId,
    at: new Date().toISOString(),
    fingerprint,
    outcome,
    detail,
  });
  const [text, color] =
    outcome === "failed"
      ? ["!", "#b45309"]
      : outcome === "refused"
        ? ["×", "#b91c1c"]
        : ["✓", "#15803d"];
  await chrome.action.setBadgeText({ tabId, text }).catch(() => {});
  await chrome.action.setBadgeBackgroundColor({ tabId, color }).catch(() => {});
}

/** Both visited details and history details use the same extraction and intake. */
async function captureTab(
  tabId: number,
  url: string,
  mode: "automatic" | "retry" | "history",
  signal?: AbortSignal,
) {
  const retailer = retailerForOrderPage(url);
  const id = orderNumber(url);
  const { connection } = await readState();
  if (!retailer || !id || !connection || connection.refusedAt) return false;
  const approved = async () =>
    !signal?.aborted &&
    (await connected(connection)) &&
    (await retailerEnabled(retailer, url)) &&
    (await stillOn(tabId, url)) &&
    !signal?.aborted;
  if (!(await approved())) return false;

  try {
    if (
      mode === "automatic" &&
      !(await updateCaptureAttempts(connection, id, true))
    )
      return false;
    // The grant request contains neither order nor tab data.
    const grant = await activeGrant(connection, signal);
    if (grant.revoked) {
      const state = await readState();
      if (
        state.connection?.token === connection.token &&
        (await stillOn(tabId, url))
      )
        await recordOutcome(tabId, id, "refused", "Reconnect in Cubby.");
    }
    if (!grant.active || !(await approved())) return false;
    const [injected] = await chrome.scripting.executeScript({
      target: { tabId },
      func: new URL(url).pathname.startsWith("/fopo/")
        ? wholeFoodsReceipt
        : extractAmazonOrder,
      args: [EXTRACTOR_VERSION, url],
    });
    if (!(await approved())) return false;
    const extraction = injected?.result as ExtractionResult | undefined;
    if (!extraction?.ok) {
      const reason = extraction?.reason ?? "no_result";
      await recordOutcome(tabId, id, "failed", reason);
      return [
        "unsupported_payment",
        "unsupported_currency",
        "incomplete_receipt",
      ].includes(reason);
    }

    const { order } = extraction;
    if (id !== order.orderId) return false;
    // Preserve the original fingerprint format across extension upgrades.
    const fingerprint = await sha256(
      JSON.stringify({ ...order, extractorVersion: "amazon-0.1.0" }),
    );
    const { captures } = await readState();
    if (!(await approved())) return false;
    // History requests need a server acknowledgment even for unchanged facts.
    if (
      mode !== "history" &&
      captures.some(
        (record) =>
          record.orderId === id &&
          record.fingerprint === fingerprint &&
          sent(record),
      )
    ) {
      await recordOutcome(
        tabId,
        id,
        "skipped_unchanged",
        "Already sent; unchanged since.",
        fingerprint,
      );
      await updateCaptureAttempts(connection, id, false);
      return true;
    }

    const { response, body } = await request(connection, "retailer", signal, {
      version: 1,
      client: "chrome_extension",
      order,
    });
    if (!(await approved())) return false;
    if (
      response.ok &&
      (body.status === "ingested" || body.status === "replayed")
    ) {
      await recordOutcome(
        tabId,
        id,
        body.status,
        body.match ?? "",
        fingerprint,
      );
      await updateCaptureAttempts(connection, id, false);
      return true;
    }
    if (TERMINAL_REFUSALS.has(body.error ?? ""))
      await stopRevoked(connection, body.message ?? body.error!);
    await recordOutcome(
      tabId,
      id,
      "refused",
      body.message ?? `HTTP ${response.status}`,
      fingerprint,
    );
    return false;
  } catch {
    if (await approved())
      await recordOutcome(tabId, id, "failed", "capture_failed");
    return false;
  }
}

const pending = new Map<string, Promise<boolean>>();
function captureOnce(
  tabId: number,
  url: string,
  mode: "automatic" | "retry" | "history" = "automatic",
  signal?: AbortSignal,
): Promise<boolean> {
  const id = orderNumber(url);
  if (!id) return Promise.resolve(false);
  const existing = pending.get(id);
  if (existing)
    return mode === "history"
      ? existing.then(() => captureOnce(tabId, url, mode, signal))
      : existing;
  const task = captureTab(tabId, url, mode, signal).finally(() =>
    pending.delete(id),
  );
  pending.set(id, task);
  return task;
}

const histories = new Map<number, AbortController>();
// Serialize the detail batches across all visited history tabs.
let backfill = Promise.resolve();

async function captureHistory(
  tabId: number,
  tab: chrome.tabs.Tab,
  url: string,
  signal: AbortSignal,
) {
  const { connection, approvals } = await readState();
  if (!connection || connection.refusedAt) return;
  const approved = async () =>
    !signal.aborted &&
    (await connected(connection)) &&
    (await retailerEnabled(amazon, url)) &&
    (await stillOn(tabId, url)) &&
    !signal.aborted;
  if (
    !(await approved()) ||
    !(await activeGrant(connection, signal)).active ||
    !(await approved())
  )
    return;
  const [scan] = await chrome.scripting.executeScript({
    target: { tabId },
    func: orderHistory,
    args: [url, Boolean(approvals.amazon?.wholeFoods)],
  });
  const orders = scan?.result ?? [];
  if (!orders.length || !(await approved())) return;
  if (
    orders.some((order) => order.kind === "Whole Foods") &&
    !(await retailerEnabled(
      amazon,
      "https://www.amazon.com/fopo/order-details",
    ))
  )
    return;

  const { response, body } = await request(connection, "history", signal, {
    version: 1,
    orders: orders.map(({ url: _url, ...summary }) => summary),
  });
  if (TERMINAL_REFUSALS.has(body.error ?? "")) {
    await stopRevoked(connection, body.message ?? body.error!);
    return;
  }
  if (
    !response.ok ||
    !Array.isArray(body.missing) ||
    !Array.isArray(body.held) ||
    !body.missing.every((id) => typeof id === "string") ||
    !body.held.every((id) => typeof id === "string")
  )
    return;
  const missing = new Set(body.missing);
  const held = new Set(body.held);
  const candidates = orders.filter(
    (order) =>
      missing.has(order.orderId) &&
      !held.has(order.orderId) &&
      orderNumber(order.url) === order.orderId &&
      new URL(order.url).origin === new URL(url).origin,
  );
  if (!candidates.length) return;
  backfill = backfill
    .then(async () => {
      let opened = 0;
      for (const order of candidates) {
        if (opened === MAX_HISTORY_DETAILS || !(await approved())) break;
        // Let an in-flight direct capture finish before opening the receipt.
        await pending.get(order.orderId);
        if (
          !(await retailerEnabled(amazon, order.url)) ||
          !(await activeGrant(connection, signal)).active ||
          !(await approved()) ||
          !(await retailerEnabled(amazon, order.url))
        )
          break;
        if (!(await updateCaptureAttempts(connection, order.orderId, true)))
          continue;
        opened++;
        const proceed = await withHistoryDetail(
          tab.windowId,
          order.url,
          signal,
          (detailTab, lifetime) =>
            captureOnce(detailTab, order.url, "history", lifetime),
        );
        if (!proceed) break;
      }
    })
    .catch(() => {});
  await backfill;
}

function inspectTab(tabId: number, tab: chrome.tabs.Tab) {
  const url = tab.url;
  if (!url) return;
  if (isOrderHistory(url)) {
    if (histories.has(tabId)) return;
    const run = new AbortController();
    histories.set(tabId, run);
    void captureHistory(tabId, tab, url, run.signal).catch(() => {});
  } else if (retailerForOrderPage(url)) {
    void ignoreHistoryDetail(tabId, tab.active)
      .then((ignore) => {
        if (!ignore) return captureOnce(tabId, url);
      })
      .catch(() => {});
  }
}

function stopHistory(tabId: number) {
  histories.get(tabId)?.abort();
  histories.delete(tabId);
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.url || changeInfo.status === "loading") stopHistory(tabId);
  if (changeInfo.status === "complete") inspectTab(tabId, tab);
});
chrome.tabs.onRemoved.addListener((tabId) => {
  stopHistory(tabId);
  void forgetHistoryDetail(tabId).catch(() => {});
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !("approvals" in changes || "connection" in changes))
    return;
  for (const id of histories.keys()) stopHistory(id);

  const previous = (
    changes.approvals?.oldValue as ExtensionState["approvals"] | undefined
  )?.amazon;
  const current = (
    changes.approvals?.newValue as ExtensionState["approvals"] | undefined
  )?.amazon;
  if (current && (!previous || (current.wholeFoods && !previous.wholeFoods))) {
    void chrome.tabs
      .query({ active: true, currentWindow: true })
      .then(([tab]) => {
        if (tab?.id !== undefined && tab.status === "complete")
          inspectTab(tab.id, tab);
      })
      .catch(() => {});
  }
});

chrome.runtime.onMessage.addListener((message, _sender, reply) => {
  if (!message || typeof message !== "object" || !("retryOrder" in message))
    return;
  void (async () => {
    const [tab] = await chrome.tabs.query({
      active: true,
      currentWindow: true,
    });
    if (
      tab?.id === undefined ||
      !tab.url ||
      !orderNumber(tab.url) ||
      orderNumber(tab.url) !== message.retryOrder
    )
      return false;
    const { captures } = await readState();
    if (
      captures.find((record) => record.orderId === message.retryOrder)
        ?.outcome !== "failed"
    )
      return false;
    await captureOnce(tab.id, tab.url, "retry");
    return true;
  })().then(reply, () => reply(false));
  return true;
});

chrome.permissions.onRemoved.addListener((removed) => {
  if (
    !amazon.originPatterns.some((pattern) => removed.origins?.includes(pattern))
  )
    return;
  for (const id of histories.keys()) stopHistory(id);
  void (async () => {
    const { approvals } = await readState();
    const next = { ...approvals };
    for (const key of Object.keys(next) as RetailerKey[])
      if (!(await permission(retailerByKey(key)))) delete next[key];
    await writeApprovals(next);
  })();
});
