import type { NavigationDiagnostics } from "./compact-bundle";
import type {
  AccountReconciliationRequest,
  BrowserHistoryProfile,
} from "@cubby/schemas/browser-repair";
/**
 * Requests the popup sends the worker. Only the extension's own pages may
 * send them; the worker checks the sender before acting.
 */
import type {
  ClipDestination,
  ClipIntent,
  ProductIdentifier,
  QuickActionRequest,
  RunDecisionRequest,
  RunInterventionRequest,
  RunUndoRequest,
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
  /** Comparable offer price detected on a product page. */
  pagePrice?: number;
  pageCurrency?: string;
  /** Deterministic passive eligibility decision from Rust. */
  passiveDecision?: PassiveDecision;
  /** Short trimmed excerpt of the page body for fuzzy catalog matching (only on product/recipe/order pages). */
  snippet?: string;
  /** True when the page looks like a sign-in wall or CAPTCHA challenge. */
  challenge?: boolean;
  /** True when the page looks like a multi-record inbox/workspace view (never auto-transmitted). */
  multiRecord?: boolean;
};

/** Debug payload returned for the popup's collapsed "Inspect page" drawer. */
export type DebugSnapshot = {
  navigationDiagnostics?: NavigationDiagnostics;
  evidenceAccess?: string;
  accountSignals?: {
    selfLink: boolean;
    accountId: boolean;
    person: boolean;
    identifier: boolean;
  };
  accountProof?:
    | "missing"
    | "invalid_or_conflicting"
    | "changed"
    | "origin"
    | "legacy"
    | "both";
  orderAccount?:
    | "recognized"
    | "challenge"
    | "unavailable"
    | "identity"
    | "redirect"
    | "permission"
    | "timeout";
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
  linkedOrderCount: number;
  evidenceGroupCount: number;
  compactTextChars: number;
  evidenceBlockCount: number;
  evidenceLinkCount: number;
  reviewKind: PageKind;
  navigationLinkCount: number;
  anchoredLinkCount: number;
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
      /** Detected sanitized page URL this action is bound to; rejects tab drift. */
      expectedPageUrl?: string;
      /** Raw live tab URL this action is bound to; checked before and after staging. */
      expectedTabUrl?: string;
      /** Browser grant ID active when the user triggered the action. */
      expectedGrantId?: string;
    }
  | { type: "detect"; tabId: number }
  | { type: "inspect-debug"; tabId: number }
  | {
      type: "set-tab-badge";
      tabId: number;
      badge: "known" | "order" | "clear";
      title?: string;
    }
  | {
      type: "investigate";
      includedOnly?: true;
      reconciliation?: AccountReconciliationRequest;
      targetKind: "purchase" | "vendor_account" | "product";
      shortcode: string;
      url?: string;
      tabId?: number;
      focusOrderIds?: string[];
      focusPurchaseShortcodes?: string[];
      targetLabel: string;
      imageUrl?: string;
      expectedGrantId?: string;
    }
  | { type: "run-status"; runShortcode: string }
  | {
      type: "run-decision";
      runShortcode: string;
      decision: RunDecisionRequest;
      expectedGrantId?: string;
    }
  | {
      type: "run-intervention";
      runShortcode: string;
      intervention: RunInterventionRequest;
      expectedGrantId?: string;
    }
  | {
      type: "run-undo";
      runShortcode: string;
      undo: RunUndoRequest;
      expectedGrantId?: string;
    }
  | {
      type: "run-screenshot";
      runShortcode: string;
      tabId: number;
      note?: string;
      expectedGrantId?: string;
    }
  | {
      type: "search";
      query: string;
      limit?: number;
      kinds?: Array<
        "product" | "recipe" | "project" | "task" | "location" | "purchase"
      >;
      expectedOrigin: string;
      expectedInstallationId: string;
      expectedGrantId?: string;
    }
  | {
      type: "quick-action";
      action: QuickActionRequest;
      expectedGrantId?: string;
    }
  | {
      type: "statement-diff";
      tabId?: number;
      expectedUrl?: string;
      expectedGrantId?: string;
      accountShortcode?: string;
      signMode?: "auto" | "card" | "depository";
    }
  | { type: "open-url-tab"; url: string }
  | { type: "dismiss-active-run"; runShortcode?: string }
  | { type: "select-active-run"; runShortcode: string }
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

export function sendToWorker<T>(request: WorkerRequest): Promise<T> {
  return chrome.runtime.sendMessage(request) as Promise<T>;
}
