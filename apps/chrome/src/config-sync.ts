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
} from "./api.ts";
import { hostMatches, hostOf, isDeniedUrl } from "./deny-list.ts";
import {
  isAllowedCaptureOrigin,
  isCurrentConfig,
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

/** Chrome host patterns covering an approved domain (or `*`) and its subdomains. */
export function originPatternsForDomain(domain: string): string[] {
  if (domain.trim() === "*") return BROAD_ORIGINS;
  const clean = domain.toLowerCase().replace(/^\*?\./u, "");
  if (!clean) return [];
  return [`https://${clean}/*`, `https://*.${clean}/*`];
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
 * `approvedDomains` alone decide, as they do on the server.
 */
export function domainApproved(config: CaptureConfig, url: string) {
  const host = hostOf(url);
  return Boolean(
    host &&
    config.approvedDomains.some(
      (domain) => domain === "*" || hostMatches(host, domain),
    ),
  );
}
