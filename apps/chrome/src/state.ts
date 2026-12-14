/**
 * What the extension keeps on this Chrome profile, and nothing more.
 *
 * `chrome.storage.local` (restricted to extension pages and the worker with
 * `setAccessLevel("TRUSTED_CONTEXTS")`, so no page script can read the key):
 * - `connection`: Cubby origin, capture key, device label, and refusal;
 * - `config`: Cubby's last `GET /api/capture/config` answer and its `ETag`;
 * - `paused`: this browser's local pause switch;
 * - `activity`: the last few captures and clips, each with Cubby's stage and
 *   entity shortcode;
 * - `pendingDownload`: a finished PDF download waiting for the member, as
 *   Chrome's download id, its file name and its site's origin; never the
 *   download's URL, which may be signed (it is looked up when sent);
 * - `runnerClaims`: when each background task tab of the last 24 hours
 *   opened, for the local rolling daily cap.
 *
 * `chrome.storage.session` (cleared when Chrome quits) holds only in-flight
 * work: the background runner's open tab, a staged cover photo awaiting a
 * Product, the progress counters of an order-list sync, and the receipt
 * fingerprints passive capture sent recently (hashes, never order numbers).
 *
 * Every policy (which stores capture, background work, deny list) lives in
 * Cubby and arrives through `config`; there is no local copy to drift.
 */
import type { CaptureConfig, Stage } from "./api.ts";
import { ALLOW_LOCAL_ORIGINS, CAPTURE_ORIGINS } from "./capture-origins.ts";

export type Connection = {
  origin: string;
  token: string;
  /** Cubby's label for this browser, from the config's grant. */
  deviceLabel?: string | null;
  /** Set once Cubby refuses the key; everything stays off until reconnected. */
  refusedAt: string | null;
  refusal: string | null;
};

export type ActivityRecord = {
  /** `order:<host>:<order key>` for orders, otherwise a unique id. */
  key: string;
  kind: "order" | "clip" | "background";
  at: string;
  title: string;
  outcome:
    | "ingested"
    | "replayed"
    | "saved"
    | "refused"
    | "failed"
    | "needs_human";
  detail: string;
  stage?: Stage | null;
  entityShortcode?: string | null;
  completenessScore?: number | null;
  openGapCount?: number | null;
  orderId?: string;
  /** SHA-256 of the receipt facts read from the page. */
  fingerprint?: string;
  /** What an enrich clip attached: `2 products enriched · 1 photo added`. */
  enrichment?: string;
  total?: number | null;
  productCount?: number;
  /** Order lines with their HTTPS thumbnails, origin and path only. */
  previews?: { title: string; imageUrl?: string }[];
};

export type CachedConfig = {
  config: CaptureConfig;
  etag: string | null;
  syncedAt: string;
};

/**
 * A finished PDF download: Chrome's download id, the file's base name and the
 * origin it came from. The URL itself, often signed, is never stored; sending
 * looks it up with `chrome.downloads.search({ id })`.
 */
export type PendingDownload = {
  id: number;
  filename: string;
  /** The download's origin, for the popup's host permission prompt. */
  origin: string | null;
  at: string;
};

/** Only a pending download's safe fields, whatever an older build stored. */
function pendingDownloadOf(value: unknown): PendingDownload | null {
  const stored = value as Partial<PendingDownload> | undefined;
  if (!stored || typeof stored.id !== "number") return null;
  return {
    id: stored.id,
    filename:
      typeof stored.filename === "string" && stored.filename
        ? stored.filename
        : "document.pdf",
    origin: typeof stored.origin === "string" ? stored.origin : null,
    at: typeof stored.at === "string" ? stored.at : new Date(0).toISOString(),
  };
}

export type ExtensionState = {
  connection: Connection | null;
  config: CachedConfig | null;
  paused: boolean;
  activity: ActivityRecord[];
  pendingDownload: PendingDownload | null;
};

const LOCAL_KEYS = [
  "connection",
  "config",
  "paused",
  "activity",
  "pendingDownload",
] as const;
/** Keys from 0.8.0 and earlier, removed on upgrade. */
const LEGACY_KEYS = ["approvals", "captures", "captureAttempts"];
const MAX_ACTIVITY = 40;

export async function readState(): Promise<ExtensionState> {
  const stored = await chrome.storage.local.get([...LOCAL_KEYS]);
  const storedConnection =
    (stored["connection"] as Connection | undefined) ?? null;
  const connection =
    storedConnection && isAllowedCaptureOrigin(storedConnection.origin)
      ? storedConnection
      : null;
  return {
    connection,
    config: connection ? currentCachedConfig(stored["config"]) : null,
    paused: stored["paused"] === true,
    activity: connection
      ? ((stored["activity"] as ActivityRecord[] | undefined) ?? [])
      : [],
    pendingDownload: pendingDownloadOf(stored["pendingDownload"]),
  };
}

/**
 * The cached config, unless it predates this build's wire contract (an
 * earlier build's shape); the next sync fetches a fresh one.
 */
function currentCachedConfig(value: unknown): CachedConfig | null {
  const cached = value as CachedConfig | undefined;
  const config = cached?.config as Partial<CaptureConfig> | undefined;
  return cached &&
    config?.version === 1 &&
    Array.isArray(config.vendorAccounts) &&
    config.vendorAccounts.every((account) =>
      Array.isArray(account.vendorDomains),
    )
    ? cached
    : null;
}

/** Restricts storage to trusted contexts and drops keys of earlier builds. */
export async function prepareStorage() {
  await chrome.storage.local
    .setAccessLevel?.({ accessLevel: "TRUSTED_CONTEXTS" })
    .catch(() => {});
  await chrome.storage.session
    .setAccessLevel?.({ accessLevel: "TRUSTED_CONTEXTS" })
    .catch(() => {});
  await chrome.storage.local.remove(LEGACY_KEYS);
  // An earlier build kept the download's full URL; keep only safe fields.
  const { pendingDownload } = await chrome.storage.local.get("pendingDownload");
  if (pendingDownload && typeof pendingDownload === "object")
    await setPendingDownload(pendingDownloadOf(pendingDownload));
}

export const sameConnection = (
  left: Pick<Connection, "origin" | "token"> | null | undefined,
  right: Pick<Connection, "origin" | "token"> | null | undefined,
) => left?.token === right?.token && left?.origin === right?.origin;

export async function writeConnection(connection: Connection | null) {
  if (connection && !isAllowedCaptureOrigin(connection.origin))
    throw new Error("Cubby origin is not allowed by this build.");
  return writeInOrder(async () => {
    const current = await readState();
    if (connection?.refusedAt && current.connection?.token !== connection.token)
      return;
    if (!sameConnection(current.connection, connection)) {
      // Advance the monotonic sequence watermark across connection changes so
      // an A -> B -> A switch never lets a delayed response from an earlier
      // session overwrite a fresher config (even if B never synced).
      const storedSeq = await chrome.storage.local.get([
        "configSyncSeq",
        "configWrittenSeq",
      ]);
      const nextSeq =
        Math.max(
          typeof storedSeq["configSyncSeq"] === "number" &&
            Number.isFinite(storedSeq["configSyncSeq"])
            ? storedSeq["configSyncSeq"]
            : 0,
          typeof storedSeq["configWrittenSeq"] === "number" &&
            Number.isFinite(storedSeq["configWrittenSeq"])
            ? storedSeq["configWrittenSeq"]
            : 0,
        ) + 1;
      await chrome.storage.local.remove([
        "activity",
        "config",
        "connection",
        "pendingDownload",
        ...LEGACY_KEYS,
      ]);
      await chrome.storage.local.set({
        configSyncSeq: nextSeq,
        configWrittenSeq: nextSeq,
      });
      await chrome.storage.session.remove([
        "pendingCover",
        "backfill",
        "passiveSent",
      ]);
    }
    if (connection) await chrome.storage.local.set({ connection });
  });
}

/**
 * Allocates a monotonically increasing sync sequence number persisted in
 * `chrome.storage.local` so popup and service-worker contexts share one
 * total order and a delayed response never overwrites a newer forced sync.
 */
export function nextConfigSyncSeq(): Promise<number> {
  return writeInOrder(async () => {
    const { configSyncSeq } = await chrome.storage.local.get("configSyncSeq");
    const next =
      (typeof configSyncSeq === "number" && Number.isFinite(configSyncSeq)
        ? configSyncSeq
        : 0) + 1;
    await chrome.storage.local.set({ configSyncSeq: next });
    return next;
  });
}

/**
 * Records a sync revocation at `seq` only if `source` is still the active
 * connection and no newer sync has written since.
 */
export function recordConfigSyncRevoked(
  source: Connection,
  seq: number,
): Promise<void> {
  return writeInOrder(async () => {
    const { connection } = await readState();
    if (!sameConnection(connection, source)) return;
    const { configWrittenSeq } =
      await chrome.storage.local.get("configWrittenSeq");
    const written =
      typeof configWrittenSeq === "number" && Number.isFinite(configWrittenSeq)
        ? configWrittenSeq
        : 0;
    if (seq >= written)
      await chrome.storage.local.set({ configWrittenSeq: seq });
  });
}

/**
 * Saves a config answer, only if it belongs to the current connection and no
 * newer sync (`seq < configWrittenSeq`) has already written to storage.
 * Returns `true` if written, `false` if skipped as stale.
 */
export function writeConfig(
  source: Connection,
  cached: CachedConfig,
  seq?: number,
): Promise<boolean> {
  return writeInOrder(async () => {
    const { connection } = await readState();
    if (!sameConnection(connection, source) || connection?.refusedAt)
      return false;
    if (seq !== undefined) {
      const { configWrittenSeq } =
        await chrome.storage.local.get("configWrittenSeq");
      const written =
        typeof configWrittenSeq === "number" &&
        Number.isFinite(configWrittenSeq)
          ? configWrittenSeq
          : 0;
      if (seq < written) return false;
    }
    const deviceLabel = cached.config.grant.deviceLabel || null;
    await chrome.storage.local.set({
      config: cached,
      ...(seq !== undefined ? { configWrittenSeq: seq } : {}),
      ...(connection && connection.deviceLabel !== deviceLabel
        ? { connection: { ...connection, deviceLabel } }
        : {}),
    });
    return true;
  });
}

export function setPaused(paused: boolean) {
  return chrome.storage.local.set({ paused });
}

export function setPendingDownload(pending: PendingDownload | null) {
  return pending
    ? chrome.storage.local.set({
        pendingDownload: {
          id: pending.id,
          filename: pending.filename,
          origin: pending.origin,
          at: pending.at,
        },
      })
    : chrome.storage.local.remove("pendingDownload");
}

// The popup can change accounts while the worker finishes a receipt.
function writeInOrder<T>(write: () => Promise<T>) {
  return navigator.locks.request("capture-state", write);
}

/**
 * Records a capture or clip for the popup. A receipt replaces its own earlier
 * record, so the list shows each order once with its latest stage.
 */
export function appendActivity(source: Connection, record: ActivityRecord) {
  return writeInOrder(async () => {
    const { activity, connection } = await readState();
    if (!sameConnection(connection, source)) return;
    await chrome.storage.local.set({
      activity: [
        record,
        ...activity.filter((existing) => existing.key !== record.key),
      ].slice(0, MAX_ACTIVITY),
    });
  });
}

/** A staged cover photo waiting for the member to pick its Product. */
export type PendingCover = {
  pageUrl: string;
  pageTitle: string;
  sourceUrl: string;
  /** Cubby sets a cover only from staged bytes, so a pick always has one. */
  stagedMediaKey: string;
  /** Small data URL for the popup's preview; never uploaded. */
  previewDataUrl: string | null;
  via: "fetch" | "crop";
  at: string;
};

/** The one background tab the runner may have open. */
type RunnerTab = {
  tabId: number;
  taskId: string;
  startedAt: number;
};

/**
 * Progress of an order-list sync; counts only, never order numbers or
 * detail links.
 */
type BackfillProgress = {
  /** The order-list tab the sync started from. */
  tabId: number;
  /** That tab's order list page, as `orderListKey` gives it. */
  listUrl: string;
  /** `sync` saves missing and itemizes unitemized orders; `enrich` enriches. */
  mode: "sync" | "enrich";
  /** The sync's own background tab while it runs. */
  workerTabId?: number;
  total: number;
  /** Orders attempted so far: `succeeded` plus `failed`. */
  done: number;
  succeeded: number;
  failed: number;
  running: boolean;
  /** Set when a worker restart cut the sync short. */
  interrupted?: boolean;
  /** Why the sync stopped early: sign-in, pause or a load timeout. */
  stopped?: string;
};

/**
 * An order list page as a sync remembers it: origin, path and query, so
 * another page or filter of the list in the same tab is a different page.
 */
export function orderListKey(rawUrl: string | undefined): string | null {
  if (!rawUrl || !URL.canParse(rawUrl)) return null;
  const url = new URL(rawUrl);
  return url.origin + url.pathname + url.search;
}

export type SessionState = {
  pendingCover: PendingCover | null;
  runner: RunnerTab | null;
  backfill: BackfillProgress | null;
  /** Receipt fingerprint → when passive capture sent it. */
  passiveSent: Record<string, number> | null;
};

export async function readSession(): Promise<SessionState> {
  const stored = await chrome.storage.session.get([
    "pendingCover",
    "runner",
    "backfill",
    "passiveSent",
  ]);
  return {
    pendingCover: (stored["pendingCover"] as PendingCover | undefined) ?? null,
    runner: (stored["runner"] as RunnerTab | undefined) ?? null,
    backfill: (stored["backfill"] as BackfillProgress | undefined) ?? null,
    passiveSent:
      (stored["passiveSent"] as Record<string, number> | undefined) ?? null,
  };
}

export function writeSession<K extends keyof SessionState>(
  key: K,
  value: SessionState[K],
) {
  return value === null
    ? chrome.storage.session.remove(key)
    : chrome.storage.session.set({ [key]: value });
}

const CONNECTION_PREFIX = "cubbycap1";
const TOKEN_PATTERN = /^cct_[A-Za-z0-9_-]{43}$/u;

/**
 * Whether `origin` is a Cubby this build was configured for, or a local
 * development server. Checked both when connecting and when restoring saved
 * state, so a build can never send page data to an excluded origin.
 */
export function isAllowedCaptureOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    const local =
      ALLOW_LOCAL_ORIGINS &&
      (url.hostname === "localhost" || url.hostname === "127.0.0.1");
    return (
      url.origin === origin &&
      (CAPTURE_ORIGINS.includes(url.origin) ||
        (local && ["https:", "http:"].includes(url.protocol)))
    );
  } catch {
    return false;
  }
}

/** `cubbycap1.<base64url origin>.<token>`, as Cubby's settings issue it. */
export function parseConnectionCode(
  code: string,
): { origin: string; token: string } | null {
  const [prefix, encodedOrigin, token, ...rest] = code.trim().split(".");
  if (
    prefix !== CONNECTION_PREFIX ||
    !encodedOrigin ||
    !token ||
    rest.length > 0 ||
    !TOKEN_PATTERN.test(token)
  )
    return null;
  try {
    const decoded = atob(
      encodedOrigin.replaceAll("-", "+").replaceAll("_", "/"),
    );
    if (!isAllowedCaptureOrigin(decoded)) return null;
    return { origin: decoded, token };
  } catch {
    return null;
  }
}
