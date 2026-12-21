/**
 * Shared helpers for automatic order-history enrollment, overlap verification,
 * and default-on tracking-origin resolution.
 */
import {
  knownIndexHash,
  knownOrderAccountSentinelKey,
  knownOrderIndexKey,
} from "@cubby/schemas/values/browser-domains";
import { verifiedPageUrl } from "@cubby/schemas/values/safe-page-url";

/** Only safe navigation/attribution params may be stripped on auto-enroll. */
const SAFE_AUTO_HISTORY_QUERY_PARAM =
  /^(?:utm_[a-z0-9_]+|ref|ref_|gclid|fbclid|msclkid|mc_cid|mc_eid)$/iu;
const PAGINATED_PATH_SEGMENT = /(?:^|\/)page\/\d+(?:\/|$)/iu;

/**
 * Canonicalizes a visited order-history URL for zero-click enrollment.
 * Rejects non-HTTPS URLs, URLs with credentials, paginated `/page/N` paths,
 * and any query parameter outside the strict safe navigation/tracking allowlist.
 */
export function canonicalAutoHistoryUrl(rawUrl: string): string | null {
  if (!rawUrl || !URL.canParse(rawUrl)) return null;
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
    return null;
  }
  parsed.hash = "";
  if (PAGINATED_PATH_SEGMENT.test(parsed.pathname)) return null;
  for (const key of parsed.searchParams.keys()) {
    if (!SAFE_AUTO_HISTORY_QUERY_PARAM.test(key)) return null;
  }
  const canonical = parsed.origin + parsed.pathname;
  return verifiedPageUrl(canonical) === canonical ? canonical : null;
}

function uniqueOrderIndexKeys(
  vendorAccount: string,
  visibleOrderIds: readonly string[],
): string[] {
  const keys = new Set<string>();
  for (const id of visibleOrderIds) {
    const key = knownOrderIndexKey(vendorAccount, id);
    if (key) keys.add(key);
  }
  return [...keys];
}

export type KnownOrderOverlap = {
  visibleCount: number;
  matchedCount: number;
  ok: boolean;
};

/**
 * Verifies that visible order IDs on a history page overlap the member's
 * local `knownIndex` hashes for `vendorAccount`.
 * Requires at least one visible order, at least 50% overlap, and for
 * config-only account proof at least two matching orders.
 */
export async function matchesKnownAccountOrders(
  knownHashes: ReadonlySet<string>,
  vendorAccount: string,
  visibleOrderIds: readonly string[],
  configOnly: boolean,
): Promise<KnownOrderOverlap> {
  const keys = uniqueOrderIndexKeys(vendorAccount, visibleOrderIds);
  const visibleCount = keys.length;
  if (visibleCount === 0) {
    return { visibleCount: 0, matchedCount: 0, ok: false };
  }
  let matchedCount = 0;
  for (const key of keys) {
    if (knownHashes.has(await knownIndexHash(key))) matchedCount += 1;
  }
  const ok =
    matchedCount * 2 >= visibleCount && (!configOnly || matchedCount >= 2);
  return { visibleCount, matchedCount, ok };
}

/**
 * True when at least one visible order ID matches the member's `knownIndex`
 * hashes for `vendorAccount`. Used by the config-only page-1 miss guard.
 */
export async function hasAnyKnownAccountOrder(
  knownHashes: ReadonlySet<string>,
  vendorAccount: string,
  visibleOrderIds: readonly string[],
): Promise<boolean> {
  const keys = uniqueOrderIndexKeys(vendorAccount, visibleOrderIds);
  for (const key of keys) {
    if (knownHashes.has(await knownIndexHash(key))) return true;
  }
  return false;
}

/**
 * True when `knownHashes` contains the per-account sentinel indicating the
 * member has at least one indexed order for `vendorAccount`.
 */
export async function hasIndexedOrdersForAccount(
  knownHashes: ReadonlySet<string>,
  vendorAccount: string,
): Promise<boolean> {
  const key = knownOrderAccountSentinelKey(vendorAccount);
  if (!key) return false;
  return knownHashes.has(await knownIndexHash(key));
}

export type TrackingOriginChoice = "on" | "off" | undefined;

/**
 * Truth table for tracking-origin enablement across rollback and re-enroll:
 * - `"off"` -> always disabled (browser-wide opt-out wins).
 * - `"on"` -> when a grant-scoped legacy list exists, honor rollback removal
 *   from `trackingOrigins:<grant>`; otherwise keep the explicit opt-in on
 *   across grant rotation.
 * - `undefined` -> enabled if present in the legacy list or automatic defaults.
 */
export function resolveTrackingOriginEnabled(input: {
  origin: string;
  choice: TrackingOriginChoice;
  hasLegacyList: boolean;
  inLegacyList: boolean;
  inAutomatic: boolean;
}): boolean {
  if (input.choice === "off") return false;
  if (input.choice === "on") {
    return input.hasLegacyList ? input.inLegacyList : true;
  }
  return input.inLegacyList || input.inAutomatic;
}
