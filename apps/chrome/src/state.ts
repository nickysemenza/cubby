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
 * - `pendingDownload`: a finished PDF download waiting for the member;
 * - `captureAttempts`: throttle for automatic retries of a failing receipt;
 * - `runnerClaims`: when each background task tab of the last 24 hours
 *   opened, for the local rolling daily cap.
 *
 * `chrome.storage.session` (cleared when Chrome quits) holds only in-flight
 * work: the background runner's open tab, a staged cover photo awaiting a
 * Product, and the progress counter of a missing-orders sync.
 *
 * Every policy (which retailers capture, background work, deny list) lives in
 * Cubby and arrives through `config`; there is no local copy to drift.
 */
import type { CaptureConfig, Stage } from "./api.ts";
import { CAPTURE_ORIGINS } from "./capture-origins.ts";
import type { RetailerKey } from "./retailers.ts";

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
  /** `order:<orderId>` for receipts, otherwise a unique id. */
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
  retailer?: RetailerKey;
  orderId?: string;
  /** SHA-256 of the receipt facts read from the page. */
  fingerprint?: string;
  total?: number | null;
  productCount?: number;
  previews?: { title: string; imageUrl?: string }[];
};

export type CachedConfig = {
  config: CaptureConfig;
  etag: string | null;
  syncedAt: string;
};

export type PendingDownload = {
  id: number;
  filename: string;
  url: string;
  at: string;
};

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
/** Keys from 0.7.0 and earlier, removed on upgrade. */
const LEGACY_KEYS = ["approvals", "captures"];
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
    pendingDownload:
      (stored["pendingDownload"] as PendingDownload | undefined) ?? null,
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

/** Restricts storage to trusted contexts and drops 0.7.0 keys. */
export async function prepareStorage() {
  await chrome.storage.local
    .setAccessLevel?.({ accessLevel: "TRUSTED_CONTEXTS" })
    .catch(() => {});
  await chrome.storage.session
    .setAccessLevel?.({ accessLevel: "TRUSTED_CONTEXTS" })
    .catch(() => {});
  await chrome.storage.local.remove(LEGACY_KEYS);
}

const sameConnection = (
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
      await chrome.storage.local.remove([
        "activity",
        "config",
        "connection",
        "captureAttempts",
        "pendingDownload",
        ...LEGACY_KEYS,
      ]);
      await chrome.storage.session.remove(["pendingCover", "backfill"]);
    }
    if (connection) await chrome.storage.local.set({ connection });
  });
}

/** Saves a config answer, only if it belongs to the current connection. */
export function writeConfig(source: Connection, cached: CachedConfig) {
  return writeInOrder(async () => {
    const { connection } = await readState();
    if (!sameConnection(connection, source) || connection?.refusedAt) return;
    const deviceLabel = cached.config.grant.deviceLabel || null;
    await chrome.storage.local.set({
      config: cached,
      ...(connection && connection.deviceLabel !== deviceLabel
        ? { connection: { ...connection, deviceLabel } }
        : {}),
    });
  });
}

export function setPaused(paused: boolean) {
  return chrome.storage.local.set({ paused });
}

export function setPendingDownload(pending: PendingDownload | null) {
  return pending
    ? chrome.storage.local.set({ pendingDownload: pending })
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

type Attempt = {
  version: string;
  firstAt: number;
  lastAt: number;
  count: number;
};
const ATTEMPT_WINDOW = 24 * 60 * 60_000;
const ATTEMPT_COOLDOWN = 60_000;
const MAX_ATTEMPTS = 3;
const MAX_RECENT_FAILED_ORDERS = 500;

/** Reserve before automatically reading a receipt. A successful capture
 * clears the reservation, including a server replay. */
export function updateCaptureAttempts(
  connection: Connection,
  orderId: string,
  reserve: boolean,
) {
  return writeInOrder(async () => {
    const stored = await chrome.storage.local.get([
      "connection",
      "captureAttempts",
    ]);
    const latest = stored["connection"] as Connection | undefined;
    if (
      !sameConnection(latest, connection) ||
      !latest ||
      !isAllowedCaptureOrigin(latest.origin) ||
      latest.refusedAt
    )
      return false;

    const now = Date.now();
    const attempts =
      (stored["captureAttempts"] as Record<string, Attempt> | undefined) ?? {};
    const prior = attempts[orderId];
    if (!reserve) {
      if (prior) {
        delete attempts[orderId];
        await chrome.storage.local.set({ captureAttempts: attempts });
      }
      return true;
    }
    const version = chrome.runtime.getManifest().version;
    const current =
      prior && prior.version === version && now - prior.firstAt < ATTEMPT_WINDOW
        ? prior
        : null;
    if (
      current &&
      (current.count >= MAX_ATTEMPTS || now - current.lastAt < ATTEMPT_COOLDOWN)
    )
      return false;

    const recent = Object.entries(attempts)
      .filter(
        ([id, attempt]) =>
          id !== orderId && now - attempt.firstAt < ATTEMPT_WINDOW,
      )
      .sort(([, left], [, right]) => right.lastAt - left.lastAt)
      .slice(0, MAX_RECENT_FAILED_ORDERS - 1);
    await chrome.storage.local.set({
      captureAttempts: Object.fromEntries([
        ...recent,
        [
          orderId,
          {
            version,
            firstAt: current?.firstAt ?? now,
            lastAt: now,
            count: (current?.count ?? 0) + 1,
          },
        ],
      ]),
    });
    return true;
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

/** Progress of a missing-orders sync; counts only, never order numbers. */
type BackfillProgress = {
  /** The Your Orders tab the sync started from. */
  tabId: number;
  /** That tab's Your Orders page, as `orderListKey` gives it. */
  listUrl: string;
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
 * A Your Orders page as a sync remembers it: origin, path and query, so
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
};

export async function readSession(): Promise<SessionState> {
  const stored = await chrome.storage.session.get([
    "pendingCover",
    "runner",
    "backfill",
  ]);
  return {
    pendingCover: (stored["pendingCover"] as PendingCover | undefined) ?? null,
    runner: (stored["runner"] as RunnerTab | undefined) ?? null,
    backfill: (stored["backfill"] as BackfillProgress | undefined) ?? null,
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
    const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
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
