/**
 * Captures the order page the member is looking at. Nothing here opens a tab,
 * follows a link or reads a page the member did not visit: an approved order
 * details page (Amazon, Amazon Fresh, or Whole Foods when separately
 * approved) is read once it loads and sent to Cubby's receipt intake.
 *
 * Every visit is sent. Cubby's intake is idempotent, so an unchanged receipt
 * comes back `replayed` and a changed one is recorded; the extension keeps no
 * cache that could decide otherwise.
 */
import { validateReceipt } from "./receipt-engine.ts";
import { freshReceipt } from "./fresh.ts";
import { wholeFoodsReceipt } from "./grocery.ts";
import { extractAmazonOrder, type ExtractionResult } from "./extract-amazon.ts";
import {
  orderNumber,
  retailerByKey,
  retailerForOrderPage,
  type Retailer,
  type RetailerKey,
} from "./retailers.ts";
import {
  appendCapture,
  isAllowedCaptureOrigin,
  readState,
  updateCaptureAttempts,
  updateApprovals,
  writeConnection,
  type CaptureRecord,
  type Connection,
  type ExtensionState,
} from "./state.ts";

const EXTRACTOR_VERSION = `amazon-${chrome.runtime.getManifest().version}`;
const REQUEST_TIMEOUT = 25_000;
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
  path: "grant" | "retailer",
  payload?: unknown,
) {
  if (!isAllowedCaptureOrigin(connection.origin))
    throw new Error("Cubby origin is not allowed by this build.");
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
    signal: AbortSignal.timeout(REQUEST_TIMEOUT),
  });
  const body = (await response.json()) as {
    status?: string;
    error?: string;
    message?: string;
    match?: string;
    extractionStatus?: "ok" | "needs_review";
    extractionReason?: string | null;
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

async function activeGrant(connection: Connection) {
  const { response, body } = await request(connection, "grant");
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

async function recordOutcome(
  connection: Connection,
  tabId: number,
  orderId: string,
  outcome: CaptureRecord["outcome"],
  detail: string,
  fingerprint = "",
  preview?: Pick<CaptureRecord, "kind" | "total" | "previews">,
) {
  await appendCapture(connection, {
    retailer: "amazon",
    orderId,
    at: new Date().toISOString(),
    fingerprint,
    ...preview,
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

/** Reads the visited order page in `tabId` and sends it to the intake. */
async function captureTab(
  tabId: number,
  url: string,
  mode: "automatic" | "retry",
) {
  const retailer = retailerForOrderPage(url);
  const id = orderNumber(url);
  const { connection } = await readState();
  if (!retailer || !id || !connection || connection.refusedAt) return;
  const approved = async () =>
    (await connected(connection)) &&
    (await retailerEnabled(retailer, url)) &&
    (await stillOn(tabId, url));
  if (!(await approved())) return;

  try {
    if (
      mode === "automatic" &&
      !(await updateCaptureAttempts(connection, id, true))
    )
      return;
    // The grant request contains neither order nor tab data.
    const grant = await activeGrant(connection);
    if (grant.revoked) {
      const state = await readState();
      if (
        state.connection?.token === connection.token &&
        (await stillOn(tabId, url))
      )
        await recordOutcome(
          connection,
          tabId,
          id,
          "refused",
          "Reconnect in Cubby.",
        );
    }
    if (!grant.active || !(await approved())) return;
    const path = new URL(url).pathname;
    const [injected] = await chrome.scripting.executeScript({
      target: { tabId },
      func: path.startsWith("/fopo/")
        ? wholeFoodsReceipt
        : path.startsWith("/uff/")
          ? freshReceipt
          : extractAmazonOrder,
      args: [EXTRACTOR_VERSION, url],
    });
    if (!(await approved())) return;
    const extraction = injected?.result
      ? validateReceipt(injected.result as ExtractionResult)
      : undefined;
    if (!extraction?.ok) {
      await recordOutcome(
        connection,
        tabId,
        id,
        "failed",
        extraction?.reason ?? "no_result",
      );
      return;
    }

    const { order } = extraction;
    if (id !== order.orderId) return;
    const preview = {
      kind: path.startsWith("/uff/")
        ? "Fresh"
        : path.startsWith("/fopo/")
          ? "Whole Foods"
          : "Amazon",
      productCount: order.lines.length,
      total: order.grandTotal,
      previews: order.lines.slice(0, 4).map(({ title, imageUrl }) => ({
        title,
        ...(imageUrl ? { imageUrl } : {}),
      })),
    };
    // Preserve the original fingerprint format across extension upgrades.
    const fingerprint = await sha256(
      JSON.stringify({ ...order, extractorVersion: "amazon-0.1.0" }),
    );
    const { response, body } = await request(connection, "retailer", {
      version: 1,
      client: "chrome_extension",
      order,
    });
    if (!(await connected(connection))) return;
    if (
      response.ok &&
      (body.status === "ingested" || body.status === "replayed")
    ) {
      await recordOutcome(
        connection,
        tabId,
        id,
        body.status,
        body.extractionStatus === "needs_review"
          ? `Needs review: ${body.extractionReason ?? "totals do not reconcile"}`
          : (body.match ?? ""),
        fingerprint,
        preview,
      );
      await updateCaptureAttempts(connection, id, false);
      return;
    }
    if (TERMINAL_REFUSALS.has(body.error ?? ""))
      await stopRevoked(connection, body.message ?? body.error!);
    await recordOutcome(
      connection,
      tabId,
      id,
      "refused",
      body.message ?? `HTTP ${response.status}`,
      fingerprint,
    );
  } catch {
    if (await approved())
      await recordOutcome(connection, tabId, id, "failed", "capture_failed");
  }
}

const pending = new Map<string, Promise<void>>();
function captureOnce(
  tabId: number,
  url: string,
  mode: "automatic" | "retry" = "automatic",
): Promise<void> {
  const id = orderNumber(url);
  if (!id) return Promise.resolve();
  const existing = pending.get(id);
  if (existing) return existing;
  const task = captureTab(tabId, url, mode).finally(() => pending.delete(id));
  pending.set(id, task);
  return task;
}

function inspectTab(tabId: number, tab: chrome.tabs.Tab) {
  if (tab.url && tab.status === "complete" && retailerForOrderPage(tab.url))
    void captureOnce(tabId, tab.url).catch(() => {});
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === "complete") inspectTab(tabId, tab);
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !("approvals" in changes || "connection" in changes))
    return;
  const previous = (
    changes.approvals?.oldValue as ExtensionState["approvals"] | undefined
  )?.amazon;
  const current = (
    changes.approvals?.newValue as ExtensionState["approvals"] | undefined
  )?.amazon;
  // A newly approved retailer, Whole Foods or connection reads the order page
  // already open, so the member need not reload it.
  if (
    (current && (!previous || (current.wholeFoods && !previous.wholeFoods))) ||
    changes.connection?.newValue
  )
    void chrome.tabs
      .query({ active: true, currentWindow: true })
      .then(([tab]) => {
        if (tab?.id !== undefined) inspectTab(tab.id, tab);
      })
      .catch(() => {});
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
  void updateApprovals(async (next) => {
    for (const key of Object.keys(next) as RetailerKey[])
      if (!(await permission(retailerByKey(key)))) delete next[key];
  });
});
