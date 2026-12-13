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
  type HeartbeatRequest,
  type VendorAccountPolicy,
} from "./api.ts";
import { hostMatches, hostOf, isDeniedUrl } from "./deny-list.ts";
import { RETAILERS, type Retailer } from "./retailers.ts";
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
      // A 200 means the grant is active; an answer of another shape (an
      // older or newer Cubby) is never cached.
      if (!result.ok || !isCurrentConfig(result.body))
        return { status: "unavailable", config: cached };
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

/** Whether `value` is a config this build understands. */
export function isCurrentConfig(value: unknown): value is CaptureConfig {
  const config = value as Partial<CaptureConfig> | null | undefined;
  return Boolean(
    config &&
    config.version === 1 &&
    config.grant &&
    config.settings &&
    Array.isArray(config.vendorAccounts) &&
    Array.isArray(config.effectiveDeniedDomains) &&
    Array.isArray(config.activeHandoffs) &&
    config.vendorAccounts.every(
      (account) =>
        Array.isArray(account.vendorDomains) &&
        Array.isArray(account.siblingDomains) &&
        typeof account.passiveCapture?.value === "boolean",
    ),
  );
}

/** Chrome host permissions this profile holds right now. */
export async function grantedOrigins(): Promise<string[]> {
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
      extensionVersion: chrome.runtime.getManifest().version,
      grantedOrigins: await grantedOrigins(),
    };
    await cubby<Record<never, never>>(connection, "heartbeat", { body });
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

const WHOLE_FOODS_DOMAIN = "wholefoodsmarket.com";

const listsDomain = (domains: readonly string[], domain: string) =>
  domains.some((value) => hostMatches(value, domain));

/**
 * The Cubby VendorAccount whose domains cover `url`, if any. It mirrors how
 * Cubby binds a receipt: a Whole Foods `/fopo/` receipt on amazon.com files
 * under the one account whose own `vendorDomains` name wholefoodsmarket.com;
 * any other Amazon page belongs to an Amazon account that does not. A
 * `siblingDomains` entry never makes an account own a host.
 */
export function vendorAccountForUrl(
  config: CaptureConfig,
  url: string,
): VendorAccountPolicy | null {
  const host = hostOf(url);
  if (!host) return null;
  const retailer = RETAILERS.find((candidate) =>
    candidate.hosts.includes(host),
  );
  if (retailer && new URL(url).pathname.startsWith("/fopo/")) {
    const wholeFoods = config.vendorAccounts.filter((account) =>
      listsDomain(account.vendorDomains, WHOLE_FOODS_DOMAIN),
    );
    return wholeFoods.length === 1 ? wholeFoods[0]! : null;
  }
  const covering = config.vendorAccounts.filter((account) =>
    account.vendorDomains.some((domain) => hostMatches(host, domain)),
  );
  if (!retailer) return covering[0] ?? null;
  return (
    covering.find(
      (account) => !listsDomain(account.vendorDomains, WHOLE_FOODS_DOMAIN),
    ) ?? null
  );
}

/** The registered retailer whose vendor domains include `domain`. */
const retailerForDomain = (domain: string): Retailer | undefined =>
  RETAILERS.find((candidate) =>
    candidate.vendorDomains.some((value) => hostMatches(domain, value)),
  );

/**
 * Chrome host patterns covering a VendorAccount's pages: its own domains,
 * plus a sibling retailer's order pages when its receipts live there (Whole
 * Foods Market receipts are read on amazon.com).
 */
export function originPatternsFor(account: VendorAccountPolicy): string[] {
  const patterns = new Set<string>();
  for (const domain of account.vendorDomains) {
    const retailer = retailerForDomain(domain);
    if (retailer) retailer.originPatterns.forEach((p) => patterns.add(p));
    else {
      const clean = domain.toLowerCase().replace(/^\*?\./u, "");
      patterns.add(`https://${clean}/*`);
      patterns.add(`https://*.${clean}/*`);
    }
  }
  if (listsDomain(account.vendorDomains, WHOLE_FOODS_DOMAIN))
    for (const domain of account.siblingDomains)
      retailerForDomain(domain)?.originPatterns.forEach((p) => patterns.add(p));
  return [...patterns];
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
        account.vendorDomains.some((domain) => hostMatches(host, domain)),
      )),
  );
}
