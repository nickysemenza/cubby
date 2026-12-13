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
import {
  cubby,
  CubbyUnavailable,
  type CaptureConfig,
  type VendorAccountPolicy,
} from "./api.ts";
import { hostMatches, hostOf, isDeniedUrl } from "./deny-list.ts";
import { RETAILERS, retailerForOrderPage, type Retailer } from "./retailers.ts";
import {
  readState,
  writeConfig,
  type CachedConfig,
  type Connection,
  type ExtensionState,
} from "./state.ts";

/** Config younger than this is used as-is by a passive capture. */
const FRESH_MS = 60_000;

export type SyncResult =
  | { status: "ok"; config: CachedConfig }
  | { status: "revoked" }
  | { status: "unavailable"; config: CachedConfig | null };

const inflight = new Map<string, Promise<SyncResult>>();

/** Fetches Cubby's config, reusing a fresh copy unless `force`. */
export function syncConfig(
  connection: Connection,
  options: { force?: boolean } = {},
): Promise<SyncResult> {
  const key = connection.origin + connection.token;
  const existing = inflight.get(key);
  if (existing) return existing;
  const task = (async (): Promise<SyncResult> => {
    const { config: cached } = await readState();
    if (
      !options.force &&
      cached &&
      Date.now() - Date.parse(cached.syncedAt) < FRESH_MS
    )
      return { status: "ok", config: cached };
    try {
      const result = await cubby<CaptureConfig>(connection, "config", {
        ifNoneMatch: cached?.etag ?? null,
      });
      if (result.revoked) return { status: "revoked" };
      if (result.status === 304 && cached) {
        const next = { ...cached, syncedAt: new Date().toISOString() };
        await writeConfig(connection, next);
        return { status: "ok", config: next };
      }
      if (!result.ok || !result.body.grant || !result.body.settings)
        return { status: "unavailable", config: cached };
      if (result.body.grant.status && result.body.grant.status !== "active")
        return { status: "revoked" };
      const next: CachedConfig = {
        config: result.body,
        etag: result.etag,
        syncedAt: new Date().toISOString(),
      };
      await writeConfig(connection, next);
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
export async function grantedOrigins(): Promise<string[]> {
  const { origins = [] } = await chrome.permissions.getAll();
  return origins.filter((origin) => origin.startsWith("https://"));
}

export async function sendHeartbeat(connection: Connection) {
  try {
    await cubby<{ ok: boolean }>(connection, "heartbeat", {
      body: {
        extensionVersion: chrome.runtime.getManifest().version,
        grantedOrigins: await grantedOrigins(),
      },
    });
  } catch {
    // Offline; the next alarm reports again.
  }
}

/** Built-in deny list plus Cubby's effective list. */
function deniedDomains(config: CaptureConfig | null | undefined) {
  return [
    ...(config?.effectiveDeniedDomains ?? []),
    ...(config?.settings.deniedDomains ?? []),
  ];
}

export function isDenied(url: string | undefined, state: ExtensionState) {
  return isDeniedUrl(url, deniedDomains(state.config?.config));
}

/** The Cubby VendorAccount whose domains cover `url`, if any. */
export function vendorAccountForUrl(
  config: CaptureConfig,
  url: string,
): VendorAccountPolicy | null {
  const host = hostOf(url);
  if (!host) return null;
  // Whole Foods receipts live under amazon.com/fopo/ but belong to the Whole
  // Foods Market account.
  if (retailerForOrderPage(url) && new URL(url).pathname.startsWith("/fopo/"))
    return (
      config.vendorAccounts.find((account) =>
        account.domains.some((domain) =>
          hostMatches("wholefoodsmarket.com", domain),
        ),
      ) ?? null
    );
  const retailer = RETAILERS.find((candidate) =>
    candidate.hosts.includes(host),
  );
  return (
    config.vendorAccounts.find(
      (account) =>
        (retailer && account.retailerKey === retailer.key) ||
        account.domains.some((domain) => hostMatches(host, domain)),
    ) ?? null
  );
}

/** Chrome host patterns covering a VendorAccount's domains. */
export function originPatternsFor(account: VendorAccountPolicy): string[] {
  const retailer: Retailer | undefined = RETAILERS.find(
    (candidate) => candidate.key === account.retailerKey,
  );
  if (retailer) return [...retailer.originPatterns];
  return account.domains.flatMap((domain) => {
    const clean = domain.toLowerCase().replace(/^\*?\./u, "");
    return [`https://${clean}/*`, `https://*.${clean}/*`];
  });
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

/** True when the member approved `url`'s domain for capture in Cubby. */
export function domainApproved(config: CaptureConfig, url: string) {
  const host = hostOf(url);
  return Boolean(
    host &&
    (config.settings.approvedDomains.some((domain) =>
      hostMatches(host, domain),
    ) ||
      config.vendorAccounts.some((account) =>
        account.domains.some((domain) => hostMatches(host, domain)),
      )),
  );
}
