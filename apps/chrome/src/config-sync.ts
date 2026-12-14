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
import {
  nextConfigSyncSeq,
  readState,
  recordConfigSyncRevoked,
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
  const key = `${connection.origin}\0${connection.token}\0${options.force ? "force" : "cached"}`;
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
    const seq = await nextConfigSyncSeq();
    try {
      const result = await cubby<CaptureConfig>(connection, "config", {
        ifNoneMatch: cached?.etag ?? null,
      });
      if (result.revoked) {
        await recordConfigSyncRevoked(connection, seq);
        return { status: "revoked" };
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

/** Whether `value` is a config this build understands. */
function isCurrentConfig(value: unknown): value is CaptureConfig {
  const config = value as Partial<CaptureConfig> | null | undefined;
  return Boolean(
    config &&
    config.version === 1 &&
    config.grant &&
    config.settings &&
    Array.isArray(config.vendorAccounts) &&
    Array.isArray(config.approvedDomains) &&
    Array.isArray(config.effectiveDeniedDomains) &&
    Array.isArray(config.activeHandoffs) &&
    config.vendorAccounts.every(
      (account) =>
        Array.isArray(account.vendorDomains) &&
        typeof account.passiveCapture?.value === "boolean" &&
        typeof account.quietBackfill?.value === "boolean" &&
        typeof account.backgroundFetch?.value === "boolean",
    ),
  );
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
      extensionVersion: chrome.runtime.getManifest().version,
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

export function isDenied(url: string | undefined, state: ExtensionState) {
  return isDeniedUrl(url, deniedDomains(state.config?.config));
}

/**
 * The Cubby VendorAccount whose recorded domains cover `url`: the account
 * with the most specific matching domain (`account.shop.example` under
 * `shop.example`). Two accounts tied on the same domain name no single
 * account, so the answer is null and the member defaults apply. A
 * `siblingDomains` entry never makes an account own a host.
 */
export function vendorAccountForUrl(
  config: CaptureConfig,
  url: string,
): VendorAccountPolicy | null {
  const host = hostOf(url);
  if (!host) return null;
  let best: VendorAccountPolicy[] = [];
  let bestLength = 0;
  for (const account of config.vendorAccounts) {
    const length = Math.max(
      0,
      ...account.vendorDomains
        .filter((domain) => hostMatches(host, domain))
        .map((domain) => domain.replace(/^\*?\./u, "").length),
    );
    if (!length) continue;
    if (length > bestLength) {
      best = [account];
      bestLength = length;
    } else if (length === bestLength) best.push(account);
  }
  return best.length === 1 ? best[0]! : null;
}

/** Chrome host patterns covering a VendorAccount's own domains. */
export function originPatternsFor(account: VendorAccountPolicy): string[] {
  const patterns = new Set<string>();
  for (const domain of account.vendorDomains) {
    const clean = domain.toLowerCase().replace(/^\*?\./u, "");
    if (!clean) continue;
    patterns.add(`https://${clean}/*`);
    patterns.add(`https://*.${clean}/*`);
  }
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

/**
 * True when the member approved `url`'s store for capture: Cubby's
 * `approvedDomains` alone decide, as they do on the server. A VendorAccount
 * Cubby merely knows about is not an approval.
 */
export function domainApproved(config: CaptureConfig, url: string) {
  const host = hostOf(url);
  return Boolean(
    host && config.approvedDomains.some((domain) => hostMatches(host, domain)),
  );
}

/**
 * The effective policy for `url`'s store: its VendorAccount's resolved value
 * (which already folds in the member default), else the member default.
 */
export function storePolicy(config: CaptureConfig, url: string) {
  const account = vendorAccountForUrl(config, url);
  return {
    account,
    passiveCapture:
      account?.passiveCapture.value ?? config.settings.passiveOrderCapture,
    quietBackfill:
      account?.quietBackfill.value ?? config.settings.quietOrderListBackfill,
    backgroundFetch:
      account?.backgroundFetch.value ?? config.settings.backgroundOrderFetch,
  };
}
