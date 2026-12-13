/**
 * Requests the popup sends the worker. Only the extension's own pages may
 * send them; the worker checks the sender before acting.
 */
import type { ClipDestination, MissingOrder } from "./api.ts";
import type { ClipTargets } from "./clip.ts";

export type WorkerRequest =
  | { type: "capture-now"; tabId: number }
  | {
      type: "clip";
      tabId: number;
      destination: ClipDestination;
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
  | { type: "sync-missing"; tabId: number; orders: MissingOrder[] }
  | { type: "resume-handoff"; id: string; targetUrl: string }
  | { type: "sync-config" };

export function sendToWorker<T>(request: WorkerRequest): Promise<T> {
  return chrome.runtime.sendMessage(request) as Promise<T>;
}
