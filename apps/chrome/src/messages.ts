/**
 * Requests the popup sends the worker. Only the extension's own pages may
 * send them; the worker checks the sender before acting.
 */
import type { ClipDestination, ClipIntent, ProductIdentifier } from "./api.ts";
import type { ClipTargets } from "./clip.ts";
import type { PageKind } from "./inspect.ts";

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
  /** Order rows with their own detail link, on an order list. */
  visibleOrderCount: number;
};

/** Debug payload returned for the popup's collapsed "Inspect page" drawer. */
export type DebugSnapshot = {
  title: string;
  pageUrl: string;
  canonicalUrl: string | null;
  kind: PageKind;
  orderId: string | null;
  candidateOrderIds: string[];
  orderLocatorUrl: string | null;
  receiptSignals: boolean;
  checkoutForm: boolean;
  challenge: boolean;
  conflictingOrderIds: boolean;
  identifiers: ProductIdentifier[];
  visibleOrderCount: number;
  lineEvidenceCount: number;
  compactTextChars: number;
  evidenceBlockCount: number;
  evidenceLinkCount: number;
  evidenceImageCount: number;
  images: { url: string; width: number; height: number; source: string }[];
  evidencePreview: string;
  compactTextPreview: string;
};

export type WorkerRequest =
  | {
      type: "clip";
      tabId: number;
      destination: ClipDestination;
      intent?: ClipIntent;
      targets?: ClipTargets;
    }
  | { type: "detect"; tabId: number }
  | { type: "inspect-debug"; tabId: number }
  | {
      type: "set-tab-badge";
      tabId: number;
      badge: "known" | "order" | "clear";
      title?: string;
    }
  | { type: "missing-orders"; tabId: number }
  /**
   * `sync` saves the list's missing orders and itemizes its unitemized ones;
   * `enrich` enriches its itemized orders. The worker re-reads the list and
   * asks Cubby again; `orderIds` only narrows what it found.
   */
  | {
      type: "sync-orders";
      tabId: number;
      mode: "sync" | "enrich";
      orderIds: string[];
    }
  | { type: "sync-config" };

export function sendToWorker<T>(request: WorkerRequest): Promise<T> {
  return chrome.runtime.sendMessage(request) as Promise<T>;
}
