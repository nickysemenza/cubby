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
  readState,
  writeApprovals,
  writeConnection,
} from "./state.ts";

const EXTRACTOR_VERSION = `amazon-${chrome.runtime.getManifest().version}`;

/** Refusals that mean the key no longer works: stop until reconnected. */
const TERMINAL_REFUSALS = new Set([
  "unauthorized",
  "grant_revoked",
  "binding_invalid",
]);

async function retailerEnabled(
  retailer: Retailer,
  url: string,
): Promise<boolean> {
  const { approvals } = await readState();
  if (
    new URL(url).pathname.startsWith("/fopo/") &&
    !approvals.amazon?.wholeFoods
  )
    return false;
  if (!approvals[retailer.key]) return false;
  // The member can also withdraw site access from Chrome's own menus.
  return chrome.permissions.contains({ origins: [...retailer.originPatterns] });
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

async function badge(tabId: number, text: string, color: string) {
  await chrome.action.setBadgeText({ tabId, text });
  await chrome.action.setBadgeBackgroundColor({ tabId, color });
}

/** One visited order page: read its facts, send them once, record the outcome. */
async function captureTab(tabId: number, url: string) {
  const retailer = retailerForOrderPage(url);
  if (!retailer) return;
  if (!(await retailerEnabled(retailer, url))) return;
  const { connection, captures } = await readState();
  if (!connection || connection.refusedAt) return;

  // Check revocation before injecting any page reader. This request has no order or tab data.
  const grant = await fetch(connection.origin + "/api/capture/grant", {
    headers: { authorization: "CubbyCapture " + connection.token },
    credentials: "omit",
    cache: "no-store",
    redirect: "error",
  });
  const status = (await grant.json()) as { status?: string; error?: string };
  const stillApproved = async () => {
    const latest = await readState();
    return (
      latest.connection?.token === connection.token &&
      !latest.connection.refusedAt &&
      (await retailerEnabled(retailer, url))
    );
  };
  if (!(await stillApproved())) return;
  if (!grant.ok || status.status !== "active") {
    if (
      status.status === "revoked" ||
      (status.error && TERMINAL_REFUSALS.has(status.error))
    ) {
      const at = new Date().toISOString();
      await writeConnection({
        ...connection,
        refusedAt: at,
        refusal: "This capture key was revoked.",
      });
      await appendCapture({
        retailer: retailer.key,
        orderId: orderNumber(url),
        at,
        fingerprint: "",
        outcome: "refused",
        detail: "Reconnect in Cubby.",
      });
    }
    await badge(tabId, "×", "#b91c1c");
    return;
  }
  const [injected] = await chrome.scripting.executeScript({
    target: { tabId },
    func: new URL(url).pathname.startsWith("/fopo/")
      ? wholeFoodsReceipt
      : extractAmazonOrder,
    args: [EXTRACTOR_VERSION],
  });
  if (!(await stillApproved())) return;
  const extraction = injected?.result as ExtractionResult | undefined;
  const at = new Date().toISOString();
  if (!extraction?.ok) {
    await appendCapture({
      retailer: retailer.key,
      orderId: orderNumber(url),
      at,
      fingerprint: "",
      outcome: "failed",
      detail: extraction?.reason ?? "no_result",
    });
    await badge(tabId, "!", "#b45309");
    return;
  }

  const { order } = extraction;
  if (orderNumber(url) && orderNumber(url) !== order.orderId) return;
  // Keep the original fingerprint format across upgrades. The transport
  // includes the real extractor version, but it isn't an order fact.
  const fingerprint = await sha256(
    JSON.stringify({ ...order, extractorVersion: "amazon-0.1.0" }),
  );
  const already = captures.find(
    (record) =>
      record.orderId === order.orderId &&
      record.fingerprint === fingerprint &&
      (record.outcome === "ingested" ||
        record.outcome === "replayed" ||
        record.outcome === "skipped_unchanged"),
  );
  if (!(await stillApproved())) return;
  if (already) {
    await appendCapture({
      retailer: retailer.key,
      orderId: order.orderId,
      at,
      fingerprint,
      outcome: "skipped_unchanged",
      detail: "Already sent; unchanged since.",
    });
    await badge(tabId, "✓", "#15803d");
    return;
  }

  let response: Response;
  try {
    response = await fetch(`${connection.origin}/api/capture/retailer`, {
      method: "POST",
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
      headers: {
        authorization: `CubbyCapture ${connection.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        version: 1,
        client: "chrome_extension",
        order,
      }),
    });
  } catch (error) {
    if (!(await stillApproved())) return;
    await appendCapture({
      retailer: retailer.key,
      orderId: order.orderId,
      at,
      fingerprint,
      outcome: "failed",
      detail: `Cubby unreachable: ${String(error)}`,
    });
    await badge(tabId, "!", "#b45309");
    return;
  }

  const body = (await response.json().catch(() => ({}))) as {
    status?: "ingested" | "replayed";
    match?: string;
    error?: string;
    message?: string;
  };
  if (!(await stillApproved())) return;
  if (response.ok && body.status) {
    await appendCapture({
      retailer: retailer.key,
      orderId: order.orderId,
      at,
      fingerprint,
      outcome: body.status,
      detail: body.match ?? "",
    });
    await badge(tabId, "✓", "#15803d");
    return;
  }
  if (
    body.error &&
    TERMINAL_REFUSALS.has(body.error) &&
    (await stillApproved())
  )
    await writeConnection({
      ...connection,
      refusedAt: at,
      refusal: body.message ?? body.error,
    });
  await appendCapture({
    retailer: retailer.key,
    orderId: order.orderId,
    at,
    fingerprint,
    outcome: "refused",
    detail: body.message ?? `HTTP ${response.status}`,
  });
  await badge(tabId, "×", "#b91c1c");
}

const pending = new Map<string, Promise<void>>();
function captureOnce(tabId: number, url: string) {
  const key = tabId + "/" + orderNumber(url);
  const existing = pending.get(key);
  if (existing) return existing;
  const task = captureTab(tabId, url)
    .catch(async () => {
      const { connection } = await readState();
      if (
        !connection ||
        connection.refusedAt ||
        !(await retailerEnabled(retailerByKey("amazon"), url))
      )
        return;
      await appendCapture({
        retailer: "amazon",
        orderId: orderNumber(url),
        at: new Date().toISOString(),
        fingerprint: "",
        outcome: "failed",
        detail: "capture_failed",
      });
    })
    .finally(() => pending.delete(key));
  pending.set(key, task);
  return task;
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (
    changeInfo.status === "complete" &&
    tab.url &&
    retailerForOrderPage(tab.url)
  )
    void captureOnce(tabId, tab.url);
});

chrome.runtime.onMessage.addListener((message, _sender, reply) => {
  if (!message || typeof message !== "object" || !("captureOrder" in message))
    return;
  void (async () => {
    const [tab] = await chrome.tabs.query({
      active: true,
      currentWindow: true,
    });
    if (
      !tab?.id ||
      !tab.url ||
      !orderNumber(tab.url) ||
      orderNumber(tab.url) !== message.captureOrder
    )
      return false;
    await captureOnce(tab.id, tab.url);
    return true;
  })().then(reply, () => reply(false));
  return true;
});

// Withdrawn in Chrome's own settings: forget the approval too.
chrome.permissions.onRemoved.addListener((removed) => {
  void (async () => {
    const { approvals } = await readState();
    const next = { ...approvals };
    for (const key of Object.keys(next) as RetailerKey[])
      if (
        retailerByKey(key).originPatterns.some((pattern) =>
          removed.origins?.includes(pattern),
        )
      )
        delete next[key];
    await writeApprovals(next);
  })();
});
