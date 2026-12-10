// The global Worker binding types reach this contract. Keep its imports
// type-only and independent of the gateway and Durable Object implementation.
import type {
  WebFetchAttempt,
  WebFetchAttemptFilter,
  WebFetchAttemptInput,
  WebFetchAttemptSummary,
  WebFetchBudgetDecision,
  WebFetchHostCooldown,
  WebFetchSummary,
} from "@cubby/schemas/web-fetch";

/** The one egress identity every web fetch reports through. */
export const WEB_FETCH_EGRESS_NAME = "global";
/** Soft daily Browser Run cap for automated callers: calls or browser time. */
export const WEB_FETCH_BROWSER_CALLS_PER_DAY = 150;
export const WEB_FETCH_BROWSER_MS_PER_DAY = 600_000;

/** The Browser Run budget's day: Cloudflare bills browser time by UTC day. */
export const webFetchBudgetDay = (now: number) =>
  // oxlint-disable-next-line cubby/no-ad-hoc-calendar-day -- the browser budget follows Cloudflare's UTC billing day, not a household day.
  new Date(now).toISOString().slice(0, 10);

export interface WebFetchEgressRpc {
  /** Stores one redacted attempt, prunes the rolling window, adds browser-ms to the day. */
  recordAttempt(input: WebFetchAttemptInput): { id: string; createdAt: string };
  /** Reserves one Browser Run call against today's cap; `bypassBudget` always admits. */
  checkAndReserveBrowserBudget(input: {
    bypassBudget: boolean;
  }): WebFetchBudgetDecision;
  getHostCooldown(host: string): WebFetchHostCooldown | null;
  setHostCooldown(input: WebFetchHostCooldown): void;
  listAttempts(filter: WebFetchAttemptFilter): WebFetchAttemptSummary[];
  getAttempt(id: string): WebFetchAttempt | null;
  getSummary(): Omit<WebFetchSummary, "available">;
}
