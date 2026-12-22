/**
 * Keeps the extension's copy of Cubby's companion policy current, and answers
 * policy questions from it.
 *
 * `syncConfig` sends `If-None-Match` with the last `ETag`, so an unchanged
 * policy costs Cubby a 304. It runs on worker start, when the popup opens, on
 * the config alarm, and before a capture. `sendHeartbeat` reports the
 * extension version and the Chrome host permissions this profile actually
 * holds, so Cubby can show policy-versus-Chrome mismatches per browser.
 */
import type { BrowserHistoryProfile } from "@cubby/schemas/browser-evidence";
import {
  extractUrlAsin,
  knownIndexHash,
  normalizeKnownUrl,
} from "@cubby/schemas/values/browser-domains";
import {
  cubby,
  CubbyUnavailable,
  type CaptureConfig,
  type HeartbeatRequest,
} from "./api.ts";
import { displayDomain, isDeniedUrl } from "./deny-list.ts";
import { isQuietHoursNow } from "./quiet-hours.ts";
import {
  trackingOriginsSnapshot,
  evidencePaused,
  isAllowedCaptureOrigin,
  isCurrentConfig,
  nextConfigSyncSeq,
  readState,
  recordConfigSyncRevoked,
  runningExtensionVersion,
  writeConfig,
  type CachedConfig,
  type Connection,
  type ExtensionState,
} from "./state.ts";

/** Config younger than this is reused by any sync that is not forced. */
const FRESH_MS = 60_000;
/** The config alarm's period, so a settled page rarely syncs on its own. */
const SETTLED_PAGE_FRESH_MS = 15 * 60_000;

/** Whether `cached` is within the fresh window (`FRESH_MS`). */
export function isConfigFresh(
  cached: CachedConfig | null | undefined,
): boolean {
  return Boolean(cached && Date.now() - Date.parse(cached.syncedAt) < FRESH_MS);
}

/**
 * Whether a settled page may be checked locally under `cached`. Quiet hours
 * accept any age: a tab that reloads itself must not wake Neon overnight.
 * Not enough to send anything; senders sync again first.
 */
export function isConfigUsableForSettledPage(
  cached: CachedConfig | null | undefined,
): boolean {
  if (!cached) return false;
  return (
    Date.now() - Date.parse(cached.syncedAt) < SETTLED_PAGE_FRESH_MS ||
    isQuietHoursNow(cached.config.quietHours)
  );
}

export type SyncResult =
  | { status: "ok"; config: CachedConfig }
  | { status: "signed_out" }
  | { status: "revoked" }
  | { status: "unavailable"; config: CachedConfig | null };

const inflight = new Map<string, Promise<SyncResult>>();

/** Fetches Cubby's config, reusing a fresh copy unless `force`. */
export function syncConfig(
  connection: Connection,
  options: { force?: boolean } = {},
): Promise<SyncResult> {
  const key = `${connection.origin}\0${connection.installationId}\0${options.force ? "force" : "cached"}`;
  const existing = inflight.get(key);
  if (existing) return existing;
  const task = (async (): Promise<SyncResult> => {
    const { config: cached } = await readState();
    if (
      !options.force &&
      !connection.signedOut &&
      cached &&
      Date.now() - Date.parse(cached.syncedAt) < FRESH_MS
    )
      return { status: "ok", config: cached };
    const seq = await nextConfigSyncSeq();
    try {
      const result = await cubby<CaptureConfig>(connection, "config", {
        ifNoneMatch: cached?.etag ?? null,
      });
      if (result.revoked) {
        await recordConfigSyncRevoked(connection, seq);
        return { status: "revoked" };
      }
      if (result.signedOut) {
        return { status: "signed_out" };
      }
      if (result.status === 304 && cached) {
        const next = { ...cached, syncedAt: new Date().toISOString() };
        const wrote = await writeConfig(connection, next, seq);
        if (!wrote) {
          const latest = await readState();
          if (!latest.connection || latest.connection.refusedAt)
            return { status: "revoked" };
          return latest.config
            ? { status: "ok", config: latest.config }
            : { status: "unavailable", config: null };
        }
        return { status: "ok", config: next };
      }
      // A 200 means the grant is active; an answer of another shape (an
      // older or newer Cubby) is never cached.
      if (!result.ok || !isCurrentConfig(result.body))
        return { status: "unavailable", config: cached };
      const next: CachedConfig = {
        config: result.body,
        etag: result.etag,
        syncedAt: new Date().toISOString(),
      };
      const wrote = await writeConfig(connection, next, seq);
      if (!wrote) {
        const latest = await readState();
        if (!latest.connection || latest.connection.refusedAt)
          return { status: "revoked" };
        return latest.config
          ? { status: "ok", config: latest.config }
          : { status: "unavailable", config: null };
      }
      return { status: "ok", config: next };
    } catch (error) {
      if (error instanceof CubbyUnavailable)
        return { status: "unavailable", config: cached };
      throw error;
    }
  })().finally(() => inflight.delete(key));
  inflight.set(key, task);
  return task;
}

/** Chrome host permissions this profile holds right now. */
async function grantedOrigins(): Promise<string[]> {
  const { origins = [] } = await chrome.permissions.getAll();
  // The heartbeat contract caps the list at 200 host patterns.
  return origins
    .filter((origin) => /^https:\/\/[^\s/]+\/.*$/u.test(origin))
    .slice(0, 200);
}

/** `POST /api/capture/heartbeat`; Cubby answers 204 with no body. */
export async function sendHeartbeat(connection: Connection) {
  try {
    const body: HeartbeatRequest = {
      extensionVersion: runningExtensionVersion(),
      grantedOrigins: await grantedOrigins(),
    };
    await cubby<Record<never, never>>(connection, "heartbeat", { body });
  } catch {
    // Offline; the next alarm reports again.
  }
}

/** Built-in deny list plus Cubby's effective list. */
export function deniedDomains(config: CaptureConfig | null | undefined) {
  return [
    ...(config?.effectiveDeniedDomains ?? []),
    ...(config?.settings.deniedDomains ?? []),
  ];
}

/**
 * Whether `url` belongs to any configured Cubby origin (or the currently
 * connected Cubby deployment), even while disconnected.
 */
export function isCubbyOrigin(
  url: string | undefined,
  connection: Connection | null | undefined,
): boolean {
  if (!url) return false;
  let origin: string;
  try {
    origin = new URL(url).origin;
  } catch {
    return false;
  }
  if (isAllowedCaptureOrigin(origin)) return true;
  if (!connection?.origin) return false;
  try {
    return origin === new URL(connection.origin).origin;
  } catch {
    return false;
  }
}

export function isDenied(url: string | undefined, state: ExtensionState) {
  return (
    isCubbyOrigin(url, state.connection) ||
    isDeniedUrl(url, deniedDomains(state.config?.config))
  );
}

/** Whether Chrome lets this profile read pages at `url`. */
export function hasHostPermission(url: string) {
  try {
    const { origin } = new URL(url);
    return chrome.permissions.contains({ origins: [origin + "/*"] });
  } catch {
    return Promise.resolve(false);
  }
}

export const BROAD_ORIGINS = ["https://*/*"];

export function hasBroadAccess() {
  return chrome.permissions.contains({ origins: BROAD_ORIGINS });
}

const knownSetCache = new WeakMap<CaptureConfig, Set<string>>();

/** Cached O(1) lookup set of the member's 16-hex-char SHA-256 `knownIndex`. */
function knownHashSet(config: CaptureConfig | null | undefined) {
  if (!config) return null;
  let set = knownSetCache.get(config);
  if (!set) {
    set = new Set(config.knownIndex.hashes);
    knownSetCache.set(config, set);
  }
  return set;
}

/**
 * Offline 0ms check of whether `url` (or an embedded ASIN path) matches any
 * SHA-256 prefix in the ETag-synced `knownIndex`. Sends zero network traffic.
 */
export async function isKnownUrlOffline(
  config: CaptureConfig | null | undefined,
  url: string | undefined,
): Promise<boolean> {
  const hashes = knownHashSet(config);
  if (!hashes || hashes.size === 0 || !url) return false;
  const normalized = normalizeKnownUrl(url);
  if (normalized && hashes.has(await knownIndexHash(`url:${normalized}`)))
    return true;
  const asin = extractUrlAsin(url);
  if (asin && hashes.has(await knownIndexHash(`asin:${asin}`))) return true;
  return false;
}

async function checkAccess(
  grantId: string,
  state: ExtensionState,
  url: string,
  scope: string,
) {
  if (isDenied(url, state)) return "denied";
  if (!(await hasHostPermission(url))) return "permission_missing";
  return (await evidencePaused(grantId, scope))
    ? "verification_paused"
    : "eligible";
}

export function orderCheckAccess(
  grantId: string,
  state: ExtensionState,
  entry: BrowserHistoryProfile,
) {
  return checkAccess(
    grantId,
    state,
    entry.historyUrl,
    entry.accountIdentityDigest,
  );
}

type ParcelSiteStatus =
  | "disabled"
  | "package_paused"
  | "denied"
  | "verification_paused"
  | "permission_missing"
  | "eligible";

type CarrierEligibility = {
  origin: string;
  label: string;
  status: ParcelSiteStatus;
  userChosen: boolean;
};

export async function carrierEligibility(
  grantId: string,
  state: ExtensionState,
) {
  const automaticOrigins = state.config?.config.automaticSetup?.trackingOrigins;
  const snapshot = await trackingOriginsSnapshot(grantId, automaticOrigins);
  const { enabled, paused: packagesPaused, choices, legacyList } = snapshot;
  const enabledSet = new Set(enabled);
  const legacySet = new Set(legacyList);
  const siteMap = new Map<string, string>();
  for (const site of state.config?.config.trackingSites ?? []) {
    siteMap.set(site.origin, site.label);
  }
  for (const origin of enabled) {
    if (!siteMap.has(origin)) siteMap.set(origin, displayDomain(origin));
  }
  const entries: CarrierEligibility[] = [];
  for (const [origin, label] of siteMap) {
    const choice = choices[origin];
    const userChosen =
      choice === "on" || (choice === undefined && legacySet.has(origin));
    let status: ParcelSiteStatus;
    if (!enabledSet.has(origin)) status = "disabled";
    else if (packagesPaused) status = "package_paused";
    else status = await checkAccess(grantId, state, origin, origin);
    entries.push({ origin, label, status, userChosen });
  }
  return { enabled, packagesPaused, sites: entries };
}
