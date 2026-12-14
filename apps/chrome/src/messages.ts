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

export type WorkerRequest =
  | {
      type: "clip";
      tabId: number;
      destination: ClipDestination;
      intent?: ClipIntent;
      targets?: ClipTargets;
    }
  | { type: "detect"; tabId: number }
  | { type: "cover-candidates"; tabId: number }
  | { type: "pick-cover"; tabId: number; srcUrl: string }
  | { type: "commit-cover"; targetProductId: string }
  | { type: "discard-cover" }
  | { type: "send-download"; targets?: ClipTargets }
  | { type: "dismiss-download" }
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
  | { type: "resume-handoff"; id: string }
  | { type: "sync-config" };

export function sendToWorker<T>(request: WorkerRequest): Promise<T> {
  return chrome.runtime.sendMessage(request) as Promise<T>;
}
