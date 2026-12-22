import type { BrowserHistoryProfile } from "@cubby/schemas/browser-evidence";
/**
 * Requests the popup sends the worker. Only the extension's own pages may
 * send them; the worker checks the sender before acting.
 */
import {
  isHttpsUrl,
  type ClipDestination,
  type ClipIntent,
  type ContextRequest,
  type ProductIdentifier,
  type QuickActionRequest,
  type RunInterventionRequest,
} from "./api.ts";
import type { ClipTargets } from "./clip.ts";
import type { PageKind, PassiveDecision } from "./inspect.ts";

/** What the popup learns about the current page (`detect`). */
export type Detected = {
  kind: PageKind;
  title: string;
  pageUrl: string;
  canonicalUrl: string | null;
  identifiers: ProductIdentifier[];
  image: string | null;
  /** The single unambiguous order number the page shows, or null. */
  orderId: string | null;
  candidateOrderIds: string[];
  orderLocatorUrl: string | null;
  /** Visible order IDs on an order-history page for live reconciliation diff. */
  visibleOrderIds?: string[];
  /** Whether this page may be saved without a click. */
  passiveDecision?: PassiveDecision;
  /** Short trimmed excerpt of the page body for fuzzy catalog matching (only on product/recipe/order pages). */
  snippet?: string;
  /** True when the page looks like a sign-in wall or CAPTCHA challenge. */
  challenge?: boolean;
  /** True when the page looks like a multi-record inbox/workspace view (never auto-transmitted). */
  multiRecord?: boolean;
};

export type WorkerRequest =
  | {
      type: "clip";
      tabId: number;
      destination: ClipDestination;
      intent?: ClipIntent;
      targets?: ClipTargets;
      /** Detected sanitized page URL this action is bound to; rejects tab drift. */
      expectedPageUrl?: string;
      /** Raw live tab URL this action is bound to; checked before and after staging. */
      expectedTabUrl?: string;
      /** Browser grant ID active when the user triggered the action. */
      expectedGrantId?: string;
    }
  | { type: "detect"; tabId: number }
  | { type: "set-tab-badge"; tabId: number; title: string }
  | {
      type: "investigate";
      targetKind: "purchase" | "vendor_account";
      shortcode: string;
      url?: string;
      tabId?: number;
      focusOrderIds?: string[];
      focusPurchaseShortcodes?: string[];
      targetLabel: string;
      expectedGrantId?: string;
    }
  | { type: "run-status"; runShortcode: string; expectedGrantId: string }
  | {
      type: "run-intervention";
      runShortcode: string;
      intervention: RunInterventionRequest;
      expectedGrantId?: string;
    }
  /** Finds the project or task a page belongs to. */
  | { type: "search"; query: string; expectedGrantId: string }
  | {
      type: "quick-action";
      action: QuickActionRequest;
      expectedGrantId?: string;
    }
  | { type: "open-url-tab"; url: string }
  | { type: "sync-config" }
  | {
      type: "check-now";
      grantId: string;
      resumeParcel?: string;
      history?: BrowserHistoryProfile;
    }
  | { type: "re-enable-browser"; origin?: string }
  | { type: "set-dev-origin"; origin: string }
  | { type: "updater-status" }
  | { type: "updater-check" }
  | { type: "updater-activate" }
  | { type: "updater-reset-release" };

/** Whether a detected page qualifies as an enrollable order history list. */
export function detectedOrderHistory(detected: Detected | null, url: string) {
  return (
    detected?.kind === "order_list" &&
    detected.pageUrl === url &&
    !detected.challenge &&
    !detected.multiRecord
  );
}

/** `browserContextInput` for the detected page. */
export function contextRequest(detected: Detected): ContextRequest {
  const title = detected.title.replace(/\s+/gu, " ").trim().slice(0, 500);
  const candidates = detected.candidateOrderIds
    .map((id) => id.trim())
    .filter((id) => id && id.length <= 64)
    .slice(0, 5);
  const snippet = detected.snippet?.trim().slice(0, 600);
  const visibleOrderIds = (detected.visibleOrderIds ?? [])
    .map((id) => id.trim())
    .filter((id) => id && id.length <= 64)
    .slice(0, 60);
  // Account resolution needs only the host. History paths and canonical
  // links may carry access credentials, even when there is no query string.
  if (detected.kind === "order_list")
    return {
      url: new URL("/", detected.pageUrl).href,
      ...(visibleOrderIds.length ? { visibleOrderIds } : {}),
    };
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
    ...(visibleOrderIds.length ? { visibleOrderIds } : {}),
    ...(detected.identifiers.length
      ? { identifiers: detected.identifiers.slice(0, 10) }
      : {}),
    ...(title ? { title } : {}),
    ...(snippet ? { snippet } : {}),
  };
}

export function sendToWorker<T>(request: WorkerRequest): Promise<T> {
  return chrome.runtime.sendMessage(request) as Promise<T>;
}
