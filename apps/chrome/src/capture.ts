/**
 * Deterministic receipt capture for Amazon, Amazon Fresh and Whole Foods.
 *
 * An order details page is read once it loads and sent to Cubby's receipt
 * intake when all of these hold: the extension is connected and not paused,
 * Cubby's config says passive capture is on for the matching VendorAccount
 * (`effectivePassiveCapture`), Chrome grants host access, and the page is not
 * on the deny list. The same reader serves the background runner and the
 * missing-orders sync, which pass `mode: "background"` and their own gate.
 *
 * Every visit is sent. Cubby's intake is idempotent, so an unchanged receipt
 * comes back `replayed`; the extension keeps no cache that could decide
 * otherwise.
 */
import { cubby, type RetailerCaptureResponse } from "./api.ts";
import {
  hasHostPermission,
  isDenied,
  syncConfig,
  vendorAccountForUrl,
} from "./config-sync.ts";
import { extractAmazonOrder, type ExtractionResult } from "./extract-amazon.ts";
import { freshReceipt } from "./fresh.ts";
import { wholeFoodsReceipt } from "./grocery.ts";
import { validateReceipt } from "./receipt-engine.ts";
import { orderNumber, retailerForOrderPage } from "./retailers.ts";
import {
  appendActivity,
  readState,
  updateCaptureAttempts,
  type ActivityRecord,
  type Connection,
} from "./state.ts";

const EXTRACTOR_VERSION = `amazon-${chrome.runtime.getManifest().version}`;

export type CaptureMode = "automatic" | "retry" | "background";

async function connectedTo(connection: Connection) {
  const { connection: latest, paused } = await readState();
  return (
    !paused &&
    latest?.token === connection.token &&
    latest.origin === connection.origin &&
    !latest.refusedAt
  );
}

async function stillOn(tabId: number, url: string) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  return tab?.url === url && tab.status === "complete" && !tab.pendingUrl;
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

function kindOf(url: string) {
  const path = new URL(url).pathname;
  return path.startsWith("/uff/")
    ? "Fresh"
    : path.startsWith("/fopo/")
      ? "Whole Foods"
      : "Amazon";
}

/** Runs the matching receipt reader in `tabId` and validates its result. */
async function readReceipt(
  tabId: number,
  url: string,
): Promise<ExtractionResult> {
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
  return injected?.result
    ? validateReceipt(injected.result as ExtractionResult)
    : { ok: false, reason: "no_result" };
}

async function setBadge(tabId: number, outcome: ActivityRecord["outcome"]) {
  const [text, color] =
    outcome === "failed"
      ? ["!", "#b45309"]
      : outcome === "refused" || outcome === "needs_human"
        ? ["×", "#b91c1c"]
        : ["✓", "#15803d"];
  await chrome.action.setBadgeText({ tabId, text }).catch(() => {});
  await chrome.action.setBadgeBackgroundColor({ tabId, color }).catch(() => {});
}

/**
 * Whether the member's policy lets this tab's receipt be read now. Passive
 * and retry captures need `effectivePassiveCapture`; background reads need
 * the caller's own gate and only the shared checks here.
 */
async function receiptAllowed(
  connection: Connection,
  url: string,
  mode: CaptureMode,
) {
  if (!(await connectedTo(connection))) return false;
  const state = await readState();
  const config = state.config?.config;
  if (!config || isDenied(url, state)) return false;
  if (mode !== "background") {
    const account = vendorAccountForUrl(config, url);
    if (!account?.effectivePassiveCapture) return false;
  }
  return hasHostPermission(url);
}

/** Reads the order page in `tabId` and sends it to Cubby's receipt intake. */
async function captureTab(
  tabId: number,
  url: string,
  mode: CaptureMode,
): Promise<ActivityRecord | null> {
  const retailer = retailerForOrderPage(url);
  const id = orderNumber(url);
  const { connection, paused } = await readState();
  if (!retailer || !id || !connection || connection.refusedAt || paused)
    return null;
  const record = async (
    outcome: ActivityRecord["outcome"],
    detail: string,
    extra: Partial<ActivityRecord> = {},
  ) => {
    const activity: ActivityRecord = {
      key: "order:" + id,
      kind: mode === "background" ? "background" : "order",
      at: new Date().toISOString(),
      title: `${kindOf(url)} order`,
      retailer: retailer.key,
      orderId: id,
      outcome,
      detail,
      ...extra,
    };
    await appendActivity(connection, activity);
    if (mode !== "background") await setBadge(tabId, outcome);
    return activity;
  };

  const sync = await syncConfig(connection);
  if (sync.status === "revoked")
    return record("refused", "Reconnect in Cubby.");
  if (sync.status !== "ok") return null;
  const approved = async () =>
    (await receiptAllowed(connection, url, mode)) &&
    (await stillOn(tabId, url));
  if (!(await approved())) return null;

  try {
    if (
      mode === "automatic" &&
      !(await updateCaptureAttempts(connection, id, true))
    )
      return null;
    const extraction = await readReceipt(tabId, url);
    if (!(await approved())) return null;
    if (!extraction.ok) return await record("failed", extraction.reason);

    const { order } = extraction;
    if (id !== order.orderId) return null;
    const preview = {
      total: order.grandTotal,
      productCount: order.lines.length,
      previews: order.lines.slice(0, 4).map(({ title, imageUrl }) => ({
        title,
        ...(imageUrl ? { imageUrl } : {}),
      })),
    };
    // Preserve the original fingerprint format across extension upgrades.
    const fingerprint = await sha256(
      JSON.stringify({ ...order, extractorVersion: "amazon-0.1.0" }),
    );
    const { ok, status, body, revoked } = await cubby<RetailerCaptureResponse>(
      connection,
      "retailer",
      { body: { version: 1, client: "chrome_extension", order } },
    );
    if (revoked)
      return await record("refused", body.message ?? "Reconnect in Cubby.");
    if (!(await connectedTo(connection))) return null;
    if (ok && (body.status === "ingested" || body.status === "replayed")) {
      await updateCaptureAttempts(connection, id, false);
      return await record(
        body.status,
        body.extractionStatus === "needs_review"
          ? `Needs review: ${body.extractionReason ?? "totals do not reconcile"}`
          : (body.match ?? ""),
        {
          ...preview,
          fingerprint,
          stage:
            body.stage ??
            (body.extractionStatus === "needs_review" ? "needs_review" : null),
          entityShortcode: body.purchaseShortcode ?? null,
          completenessScore: body.completenessScore ?? null,
          openGapCount: body.openGapCount ?? null,
        },
      );
    }
    return await record("refused", body.message ?? `HTTP ${status}`, {
      fingerprint,
    });
  } catch {
    if (await approved()) return await record("failed", "capture_failed");
    return null;
  }
}

const pending = new Map<string, Promise<ActivityRecord | null>>();
/** One capture per order at a time; concurrent callers share it. */
export function captureOnce(
  tabId: number,
  url: string,
  mode: CaptureMode = "automatic",
): Promise<ActivityRecord | null> {
  const id = orderNumber(url);
  if (!id) return Promise.resolve(null);
  const existing = pending.get(id);
  if (existing) return existing;
  const task = captureTab(tabId, url, mode).finally(() => pending.delete(id));
  pending.set(id, task);
  return task;
}
