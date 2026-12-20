import {
  browserCarrierOrigins,
  browserHistoryProfile,
  previousProfileSites,
  BROWSER_EVIDENCE_APPROVAL_MS,
  type BrowserHistoryProfile,
} from "@cubby/schemas/browser-evidence";
import { sha256Hex } from "@cubby/schemas/values/sha256";
/**
 * What the extension keeps on this Chrome profile, and nothing more.
 *
 * `chrome.storage.local` (restricted to extension pages and the worker with
 * `setAccessLevel("TRUSTED_CONTEXTS")`, so no page script can read it):
 * - `installationId`: a non-secret random UUID identifying this Chrome profile;
 * - `connection`: Cubby origin, installationId, device label, member name,
 *   signed-out flag, and explicit disablement refusal;
 * - `config`: Cubby's last `GET /api/capture/config` answer and its `ETag`;
 * - `paused`: this browser's local pause switch;
 * - `activity`: the last few captures and clips, each with Cubby's stage and
 *   entity shortcode;
 *
 * `chrome.storage.session` (cleared when Chrome quits) holds only in-flight
 * work: the background runner's open tab, active Pi investigation runs, and
 * the receipt fingerprints passive capture sent recently (hashes, never order
 * numbers).
 *
 * Authentication uses Better Auth's ambient session cookie for the Cubby
 * origin — zero stored tokens, zero connection codes.
 */
import type { CaptureConfig, Stage } from "./api.ts";
import { ALLOW_LOCAL_ORIGINS, CAPTURE_ORIGINS } from "./capture-origins.ts";

export type Connection = {
  origin: string;
  /** Non-secret per-Chrome-profile UUID (identifies this installation; confers no auth). */
  installationId: string;
  /** Cubby's label for this browser, from the config's grant. */
  deviceLabel?: string | null;
  /** Signed-in member name from the last successful sync. */
  memberName?: string | null;
  /** True when Better Auth reports 401 (recovers automatically on sign-in). */
  signedOut?: boolean;
  /** Set once this browser installation is explicitly disabled in Cubby. */
  refusedAt: string | null;
  refusal: string | null;
};

export type ActivityRecord = {
  retryCarrier?: (typeof carrierSites)[number] | null;
  pausedCarrier?: (typeof carrierSites)[number]; // Pre-upgrade activity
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

export type ExtensionState = {
  connection: Connection | null;
  config: CachedConfig | null;
  paused: boolean;
  activity: ActivityRecord[];
};

const LOCAL_KEYS = [
  "installationId",
  "connection",
  "config",
  "paused",
  "activity",
] as const;
/** Keys from earlier builds, removed on upgrade. */
const LEGACY_KEYS = [
  "approvals",
  "captures",
  "captureAttempts",
  "pendingDownload",
  "runnerClaims",
];
const MAX_ACTIVITY = 40;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

/** Returns this Chrome profile's persistent installation UUID, creating one if absent. */
async function ensureInstallationId(): Promise<string> {
  const { installationId } = await chrome.storage.local.get("installationId");
  if (isUuid(installationId)) return installationId;
  return writeInOrder(async () => {
    const existing = (await chrome.storage.local.get("installationId"))[
      "installationId"
    ];
    if (isUuid(existing)) return existing;
    const created = crypto.randomUUID();
    await chrome.storage.local.set({ installationId: created });
    return created;
  });
}

/**
 * Ensures the extension points at the default configured Cubby origin with a
 * persistent installation UUID — migrating any legacy token-bearing connection
 * cleanly on upgrade.
 */
export async function ensureDefaultConnection(): Promise<Connection | null> {
  const installationId = await ensureInstallationId();
  return writeInOrder(async () => {
    const stored = await chrome.storage.local.get(["connection"]);
    const raw = stored["connection"] as
      | (Partial<Connection> & { token?: unknown })
      | undefined;
    if (raw?.origin && isAllowedCaptureOrigin(raw.origin)) {
      const needsMigration = !isUuid(raw.installationId) || "token" in raw;
      if (!needsMigration) {
        return raw as Connection;
      }
      const migrated: Connection = {
        origin: raw.origin,
        installationId: isUuid(raw.installationId)
          ? raw.installationId
          : installationId,
        deviceLabel: raw.deviceLabel ?? null,
        memberName: raw.memberName ?? null,
        signedOut: false,
        refusedAt: null,
        refusal: null,
      };
      await chrome.storage.local.set({ connection: migrated });
      return migrated;
    }
    const defaultOrigin = CAPTURE_ORIGINS[0] ?? null;
    if (!defaultOrigin || !isAllowedCaptureOrigin(defaultOrigin)) return null;
    const created: Connection = {
      origin: defaultOrigin,
      installationId,
      deviceLabel: null,
      memberName: null,
      signedOut: false,
      refusedAt: null,
      refusal: null,
    };
    await chrome.storage.local.set({ connection: created });
    return created;
  });
}

export async function readState(): Promise<ExtensionState> {
  const stored = await chrome.storage.local.get([...LOCAL_KEYS]);
  const storedInstallationId = isUuid(stored["installationId"])
    ? stored["installationId"]
    : null;
  const rawConn = stored["connection"] as
    | (Partial<Connection> & { token?: unknown })
    | undefined;
  let connection: Connection | null = null;
  if (rawConn?.origin && isAllowedCaptureOrigin(rawConn.origin)) {
    const instId = isUuid(rawConn.installationId)
      ? rawConn.installationId
      : storedInstallationId;
    if (instId) {
      connection = {
        origin: rawConn.origin,
        installationId: instId,
        deviceLabel: rawConn.deviceLabel ?? null,
        memberName: rawConn.memberName ?? null,
        signedOut: rawConn.signedOut === true,
        refusedAt: rawConn.refusedAt ?? null,
        refusal: rawConn.refusal ?? null,
      };
    }
  }
  return {
    connection,
    config: connection ? currentCachedConfig(stored["config"]) : null,
    paused: stored["paused"] === true,
    activity: connection
      ? ((stored["activity"] as ActivityRecord[] | undefined) ?? [])
      : [],
  };
}

/** Whether `value` is a config shape this build understands. */
export function isCurrentConfig(value: unknown): value is CaptureConfig {
  const config = value as Partial<CaptureConfig> | null | undefined;
  return Boolean(
    config &&
    config.version === 2 &&
    config.grant &&
    config.settings &&
    Array.isArray(config.settings.deniedDomains) &&
    Array.isArray(config.effectiveDeniedDomains) &&
    config.knownIndex &&
    Array.isArray(config.knownIndex.hashes),
  );
}

function currentCachedConfig(value: unknown): CachedConfig | null {
  const cached = value as CachedConfig | undefined;
  return cached && isCurrentConfig(cached.config) ? cached : null;
}

/** Restricts storage to trusted contexts, drops legacy keys, and ensures default connection. */
export async function prepareStorage() {
  await chrome.storage.local
    .setAccessLevel?.({ accessLevel: "TRUSTED_CONTEXTS" })
    .catch(() => {});
  await chrome.storage.session
    .setAccessLevel?.({ accessLevel: "TRUSTED_CONTEXTS" })
    .catch(() => {});
  await chrome.storage.local.remove(LEGACY_KEYS);
  const { config } = await chrome.storage.local.get("config");
  if (config !== undefined && !currentCachedConfig(config))
    await chrome.storage.local.remove("config");
  await chrome.storage.session.remove(["pendingCover"]);
  await ensureDefaultConnection();
}

const SESSION_RUN_KEYS = [
  "activeRun",
  "activeRuns",
  "selectedRunShortcode",
] as const;

const SESSION_MEMBER_KEYS = [
  "evidenceHandoff",
  "runner",
  "pendingCover",
  "backfill",
  "passiveSent",
  ...SESSION_RUN_KEYS,
] as const;

async function clearMemberSessionStateInLock(): Promise<void> {
  await chrome.storage.session.remove([...SESSION_MEMBER_KEYS]);
}

function isActiveGrant(
  state: ExtensionState,
  source: Pick<Connection, "origin" | "installationId"> | null,
  expectedGrantId?: string | null,
): boolean {
  const { connection, config } = state;
  if (!connection || connection.refusedAt || connection.signedOut) return false;
  if (source && !sameConnection(connection, source)) return false;
  if (expectedGrantId !== undefined) {
    return Boolean(
      expectedGrantId && config?.config.grant.id === expectedGrantId,
    );
  }
  return true;
}

export const sameConnection = (
  left: Pick<Connection, "origin" | "installationId"> | null | undefined,
  right: Pick<Connection, "origin" | "installationId"> | null | undefined,
) =>
  left?.installationId === right?.installationId &&
  left?.origin === right?.origin;

export async function writeConnection(
  connection: Connection | null,
  options: { onlyForOrigin?: string; onlyForGrantId?: string } = {},
): Promise<boolean> {
  if (connection && !isAllowedCaptureOrigin(connection.origin))
    throw new Error("Cubby origin is not allowed by this build.");
  return writeInOrder(async () => {
    const current = await readState();
    if (
      options.onlyForOrigin &&
      current.connection &&
      !current.connection.refusedAt &&
      current.connection.origin !== options.onlyForOrigin
    )
      return false;
    if (
      options.onlyForGrantId &&
      (current.config?.config.grant.id ?? null) !== options.onlyForGrantId
    )
      return false;
    if (
      connection?.refusedAt &&
      !sameConnection(current.connection, connection)
    )
      return false;
    const becomingRefused = Boolean(
      connection?.refusedAt && !current.connection?.refusedAt,
    );
    const becomingSignedOut = Boolean(
      connection?.signedOut && !current.connection?.signedOut,
    );
    if (
      !sameConnection(current.connection, connection) ||
      becomingRefused ||
      becomingSignedOut
    ) {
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
        ...LEGACY_KEYS,
      ]);
      await chrome.storage.local.set({
        configSyncSeq: nextSeq,
        configWrittenSeq: nextSeq,
        ...(connection ? { installationId: connection.installationId } : {}),
      });
      await clearMemberSessionStateInLock();
    }
    if (connection) await chrome.storage.local.set({ connection });
    return true;
  });
}

/** Rotates `installationId` so an explicitly disabled browser can re-enroll cleanly. */
export async function rotateBrowserInstallation(
  origin?: string,
): Promise<Connection | null> {
  const state = await readState();
  const targetOrigin =
    origin ?? state.connection?.origin ?? CAPTURE_ORIGINS[0] ?? null;
  if (!targetOrigin || !isAllowedCaptureOrigin(targetOrigin)) return null;
  const next: Connection = {
    origin: targetOrigin,
    installationId: crypto.randomUUID(),
    deviceLabel: null,
    memberName: null,
    signedOut: false,
    refusedAt: null,
    refusal: null,
  };
  await writeConnection(next);
  return next;
}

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

export function writeConfig(
  source: Connection,
  cached: CachedConfig,
  seq?: number,
): Promise<boolean> {
  return writeInOrder(async () => {
    const { connection, config: previousConfig } = await readState();
    if (
      !connection ||
      !sameConnection(connection, source) ||
      connection.refusedAt
    )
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
    const grantChanged = Boolean(
      previousConfig?.config.grant.id &&
      previousConfig.config.grant.id !== cached.config.grant.id,
    );
    if (grantChanged) {
      await chrome.storage.local.remove(["activity"]);
      await clearMemberSessionStateInLock();
    }
    const deviceLabel = cached.config.grant.deviceLabel || null;
    const memberName = cached.config.member.name ?? null;
    const nextConn: Connection = {
      ...connection,
      deviceLabel,
      memberName,
      signedOut: false,
    };
    await chrome.storage.local.set({
      config: cached,
      ...(seq !== undefined ? { configWrittenSeq: seq } : {}),
      connection: nextConn,
    });
    return true;
  });
}

export function setPaused(paused: boolean) {
  return chrome.storage.local.set({ paused });
}

function writeInOrder<T>(write: () => Promise<T>) {
  return navigator.locks.request("capture-state", write);
}

export function appendActivity(
  source: Connection,
  record: ActivityRecord,
  expectedGrantId?: string | null,
) {
  return writeInOrder(async () => {
    const state = await readState();
    if (!isActiveGrant(state, source, expectedGrantId)) return;
    await chrome.storage.local.set({
      activity: [
        record,
        ...state.activity.filter((existing) => existing.key !== record.key),
      ].slice(0, MAX_ACTIVITY),
    });
  });
}

/** Revalidate after MV3 suspension without storing page content or URLs. */
export type IdleObservation = {
  run: string;
  documentId: string;
  locationHash: string;
  reportedHash: string;
  linkHashes: string[];
};

/** The one background tab the runner may have open. */
export type RunnerTab = {
  observation?: IdleObservation;
  tabId: number;
  taskId: string;
  claimToken?: string;
  grantId?: string | null;
  startedAt: number;
};

/** An active Pi investigation Run launched from the popup or Side Panel. */
export type ActiveRun = {
  runShortcode: string;
  runUrl: string;
  targetLabel: string;
  targetKind?: "purchase" | "vendor_account" | "product";
  targetShortcode?: string;
  seedScope?: string;
  /** Optional HTTPS thumbnail from the page the Run started on. */
  imageUrl?: string | null;
  startedAt: number;
  /** True once Cubby reports completed, failed, or cancelled (no longer blocks updates). */
  terminal?: boolean;
};

const MAX_ACTIVE_RUNS = 5;

export type SessionState = {
  runner: RunnerTab | null;
  activeRun: ActiveRun | null;
  activeRuns: ActiveRun[];
  selectedRunShortcode: string | null;
  /** Receipt fingerprint → when passive capture sent it. */
  passiveSent: Record<string, number> | null;
};

export async function readSession(): Promise<SessionState> {
  const stored = await chrome.storage.session.get([
    "runner",
    "activeRun",
    "activeRuns",
    "selectedRunShortcode",
    "passiveSent",
  ]);
  const legacySingle = (stored["activeRun"] as ActiveRun | undefined) ?? null;
  const rawList = Array.isArray(stored["activeRuns"])
    ? (stored["activeRuns"] as ActiveRun[])
    : legacySingle
      ? [legacySingle]
      : [];
  const selectedCode =
    typeof stored["selectedRunShortcode"] === "string"
      ? stored["selectedRunShortcode"]
      : null;
  const activeRun =
    (selectedCode
      ? rawList.find((r) => r.runShortcode === selectedCode)
      : null) ??
    rawList[0] ??
    legacySingle ??
    null;
  return {
    runner: (stored["runner"] as RunnerTab | undefined) ?? null,
    activeRun,
    activeRuns: rawList,
    selectedRunShortcode: activeRun?.runShortcode ?? null,
    passiveSent:
      (stored["passiveSent"] as Record<string, number> | undefined) ?? null,
  };
}

export function writeRunnerSession(
  runner: RunnerTab | null,
  expectedGrantId?: string | null,
): Promise<boolean> {
  return writeInOrder(async () => {
    if (runner === null) {
      await chrome.storage.session.remove("runner");
      return true;
    }
    const state = await readState();
    if (!isActiveGrant(state, null, expectedGrantId)) return false;
    await chrome.storage.session.set({ runner });
    return true;
  });
}

export function recordPassiveFingerprint(
  fingerprint: string,
  expectedGrantId: string,
  dedupeMs: number,
  maxEntries: number,
): Promise<boolean> {
  return writeInOrder(async () => {
    const state = await readState();
    if (!isActiveGrant(state, null, expectedGrantId)) return false;
    const now = Date.now();
    const sent = (await readSession()).passiveSent ?? {};
    const kept = Object.entries(sent)
      .filter(([, at]) => now - at < dedupeMs)
      .sort(([, left], [, right]) => right - left)
      .slice(0, maxEntries - 1);
    await chrome.storage.session.set({
      passiveSent: {
        ...Object.fromEntries(kept),
        [fingerprint]: now,
      },
    });
    return true;
  });
}

export function upsertActiveRun(
  run: ActiveRun,
  expectedGrantId?: string | null,
): Promise<void> {
  return writeInOrder(async () => {
    const state = await readState();
    if (!isActiveGrant(state, null, expectedGrantId)) return;
    const session = await readSession();
    const next = [
      run,
      ...session.activeRuns.filter((r) => r.runShortcode !== run.runShortcode),
    ].slice(0, MAX_ACTIVE_RUNS);
    await chrome.storage.session.set({
      activeRuns: next,
      selectedRunShortcode: run.runShortcode,
      activeRun: run,
    });
  });
}

export function markActiveRunTerminal(
  runShortcode: string,
  expectedGrantId?: string | null,
): Promise<void> {
  return writeInOrder(async () => {
    const state = await readState();
    if (!isActiveGrant(state, null, expectedGrantId)) return;
    const session = await readSession();
    let changed = false;
    const next = session.activeRuns.map((r) => {
      if (r.runShortcode !== runShortcode || r.terminal) return r;
      changed = true;
      return { ...r, terminal: true };
    });
    if (!changed) return;
    const selected =
      next.find((r) => r.runShortcode === session.selectedRunShortcode) ??
      next[0] ??
      null;
    await chrome.storage.session.set({
      activeRuns: next,
      ...(selected ? { activeRun: selected } : {}),
    });
  });
}

export function selectActiveRun(runShortcode: string): Promise<void> {
  return writeInOrder(async () => {
    const session = await readSession();
    const found = session.activeRuns.find(
      (r) => r.runShortcode === runShortcode,
    );
    if (!found) return;
    await chrome.storage.session.set({
      selectedRunShortcode: found.runShortcode,
      activeRun: found,
    });
  });
}

export function dismissActiveRun(runShortcode?: string): Promise<void> {
  return writeInOrder(async () => {
    const session = await readSession();
    const targetCode = runShortcode ?? session.activeRun?.runShortcode ?? null;
    if (!targetCode) {
      await chrome.storage.session.remove([...SESSION_RUN_KEYS]);
      return;
    }
    const next = session.activeRuns.filter(
      (r) => r.runShortcode !== targetCode,
    );
    const selected =
      next.find((r) => r.runShortcode === session.selectedRunShortcode) ??
      next[0] ??
      null;
    if (!selected) {
      await chrome.storage.session.remove([...SESSION_RUN_KEYS]);
    } else {
      await chrome.storage.session.set({
        activeRuns: next,
        selectedRunShortcode: selected.runShortcode,
        activeRun: selected,
      });
    }
  });
}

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

export const carrierSites = Object.keys(
  browserCarrierOrigins,
) as readonly (keyof typeof browserCarrierOrigins)[];
export async function enabledCarriers(grantId: string) {
  const key = "parcelReview:" + grantId;
  const value: unknown = (await chrome.storage.local.get(key))[key];
  return carrierSites.filter(
    (site) => Array.isArray(value) && value.includes(site),
  );
}
const parcelChecksPausedKey = (grantId: string) =>
  "parcelChecksPaused:" + grantId;
export async function parcelChecksPaused(grantId: string): Promise<boolean> {
  const key = parcelChecksPausedKey(grantId);
  return (await chrome.storage.local.get(key))[key] === true;
}
export function setParcelChecksPaused(grantId: string, paused: boolean) {
  const key = parcelChecksPausedKey(grantId);
  // Submit the stop immediately, even if the popup closes on the next tick.
  // Resuming requires the same grant to still be active.
  if (paused) return chrome.storage.local.set({ [key]: true });
  return writeInOrder(async () => {
    if (isActiveGrant(await readState(), null, grantId))
      await chrome.storage.local.remove(key);
  });
}
export async function effectiveCarriers(
  grantId: string,
): Promise<(typeof carrierSites)[number][]> {
  return (await parcelChecksPaused(grantId)) ? [] : enabledCarriers(grantId);
}

export async function orderProfile(
  grantId: string,
  site: (typeof previousProfileSites)[number],
) {
  const key = site + ":" + grantId;
  const value: unknown = (await chrome.storage.local.get(key))[key];
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value)
    ? value
    : undefined;
}

// Older grants contain only a digest. Never infer a history address or
// Vendor Account for them, and never write a new entry in this format.
type PreviousProfile = {
  site: Parameters<typeof orderProfile>[1];
  origin: string;
  accountIdentityDigest: string;
};
export type OrderEnrollment = BrowserHistoryProfile | PreviousProfile;
async function previousProfiles(grantId: string) {
  const profiles: PreviousProfile[] = [];
  for (const site of previousProfileSites) {
    const digest = await orderProfile(grantId, site);
    if (digest)
      profiles.push({
        site,
        origin: "https://www." + site + ".com",
        accountIdentityDigest: digest,
      });
  }
  return profiles;
}
export async function orderEnrollments(
  grantId: string,
): Promise<OrderEnrollment[]> {
  return [
    ...(await orderHistoryProfiles(grantId)),
    ...(await previousProfiles(grantId)),
  ];
}
const MAX_ORDER_HISTORY_PROFILES = 20;
// Only opaque, scoped fingerprints of visible page links survive a restart.
// Never persist the link, its query, or the sought order in this cache.
export async function observedHistoryPages(): Promise<Record<string, number>> {
  const { observedPages } = await chrome.storage.local.get("observedPages");
  const now = Date.now();
  return Object.fromEntries(
    Object.entries(observedPages ?? {}).filter(
      (entry): entry is [string, number] =>
        typeof entry[1] === "number" &&
        entry[1] > now &&
        entry[1] <= now + BROWSER_EVIDENCE_APPROVAL_MS,
    ),
  );
}

export function rememberHistoryPage(
  fingerprint: string,
  alternatives: readonly string[],
  grantId: string,
) {
  return writeInOrder(async () => {
    if (!isActiveGrant(await readState(), null, grantId)) return false;
    const pages = await observedHistoryPages();
    // A retry after a dropped report may observe a different page selector.
    for (const previous of alternatives) delete pages[previous];
    pages[fingerprint] = Date.now() + BROWSER_EVIDENCE_APPROVAL_MS;
    await chrome.storage.local.set({
      observedPages: Object.fromEntries(
        Object.entries(pages)
          .sort((a, b) => b[1] - a[1])
          .slice(0, 512),
      ),
    });
    return true;
  });
}

const orderHistoryKey = (grantId: string) => "orderHistoryProfiles:" + grantId;

export async function orderHistoryProfiles(
  grantId: string,
): Promise<BrowserHistoryProfile[]> {
  const key = orderHistoryKey(grantId);
  const stored: unknown = (await chrome.storage.local.get(key))[key];
  const profiles: BrowserHistoryProfile[] = [];
  if (!Array.isArray(stored)) return profiles;
  for (const entry of stored) {
    const parsed = browserHistoryProfile.safeParse(entry);
    if (
      parsed.success &&
      !profiles.some(
        (profile) =>
          profile.vendorAccount === parsed.data.vendorAccount ||
          profile.accountIdentityDigest === parsed.data.accountIdentityDigest,
      )
    ) {
      profiles.push(parsed.data);
      if (profiles.length === MAX_ORDER_HISTORY_PROFILES) break;
    }
  }
  return profiles;
}

export const RUNNER_LOCK = "cubby-runner";
export const evidenceScopeLock = (origin: string, digest: string) =>
  `cubby-evidence:${origin}:${digest}`;

// Claims read the current enrollment under RUNNER_LOCK, then hand off to
// the profile lock. Never switch paths between claim and observation.
function withIdleProfile<T>(profile: PreviousProfile, save: () => Promise<T>) {
  return navigator.locks.request(
    RUNNER_LOCK,
    { ifAvailable: true },
    (runner) => {
      if (!runner) return "busy" as const;
      return navigator.locks.request(
        evidenceScopeLock(profile.origin, profile.accountIdentityDigest),
        { ifAvailable: true },
        (scope) => (scope ? save() : ("busy" as const)),
      );
    },
  );
}

export function updateOrderHistoryProfile(
  grantId: string,
  profile: OrderEnrollment,
  action: "enroll" | "pause" | "resume" | "revoke",
  validate?: (state: ExtensionState) => Promise<boolean>,
  previousIdentity?: string,
  replace?: PreviousProfile,
) {
  const save = async (): Promise<
    "changed" | "updated" | "limit" | "enrolled"
  > => {
    const stored = await orderHistoryProfiles(grantId);
    const digest = profile.accountIdentityDigest;
    const pauseKey = evidencePauseKey(grantId, digest);
    const previous = "site" in profile;
    if (replace && (previous || action !== "enroll")) return "changed";
    const existing = previous
      ? undefined
      : stored.find((entry) => entry.vendorAccount === profile.vendorAccount);
    if (previous) {
      if (
        action === "enroll" ||
        (await orderProfile(grantId, profile.site)) !== digest
      )
        return "changed";
    } else if (action === "enroll") {
      if (!browserHistoryProfile.safeParse(profile).success) return "changed";
      const legacy = await previousProfiles(grantId);
      const original =
        replace &&
        legacy.find(
          (entry) =>
            entry.site === replace.site &&
            entry.origin === new URL(profile.historyUrl).origin &&
            entry.accountIdentityDigest === replace.accountIdentityDigest &&
            digest === entry.accountIdentityDigest,
        );
      if (replace && !original) return "changed";
      if (
        existing ||
        [...stored, ...legacy.filter((entry) => entry !== original)].some(
          (entry) =>
            entry.accountIdentityDigest === digest ||
            entry.accountIdentityDigest === previousIdentity,
        )
      )
        return "enrolled";
      if (stored.length >= MAX_ORDER_HISTORY_PROFILES) return "limit";
    } else if (
      !existing ||
      existing.historyUrl !== profile.historyUrl ||
      existing.accountIdentityDigest !== digest
    )
      return "changed";
    const state = await readState();
    if (!isActiveGrant(state, null, grantId)) return "changed";
    if (
      (action === "enroll" || action === "resume") &&
      (state.paused || !validate || !(await validate(state)))
    )
      return "changed";
    const key = orderHistoryKey(grantId);
    if (replace) {
      // One storage update retires the old claim format. The original
      // digest keeps both the pause and the verification handoff intact.
      await chrome.storage.local.set({
        [key]: [...stored, profile],
        [replace.site + ":" + grantId]: null,
      });
      return "updated";
    }
    if (action !== "pause") await clearVerificationScope(grantId, digest);
    if (action === "enroll") {
      await chrome.storage.local.set({
        [key]: [...stored, profile],
        [pauseKey]: false,
      });
    } else if (action === "revoke") {
      if (previous) {
        await chrome.storage.local.remove(profile.site + ":" + grantId);
      } else {
        await chrome.storage.local.set({
          [key]: stored.filter((entry) => entry !== existing),
        });
      }
      await chrome.storage.local.remove(pauseKey);
    } else {
      await chrome.storage.local.set({ [pauseKey]: action === "pause" });
    }
    return "updated";
  };
  return writeInOrder(async () =>
    replace ? withIdleProfile(replace, save) : save(),
  );
}

const ORDER_VERIFICATION_TTL_MS = 30 * 60_000;
const CARRIER_VERIFICATION_TTL_MS = 24 * 60 * 60_000;
type VerificationTabKind = "order" | "carrier";
type VerificationTab = {
  /** Original pause, even when the login page uses a sibling host. */
  scope?: string;
  origin: string;
  tabId: number;
  grantId: string;
  page: string;
  expires: number;
};
export async function verificationTabs(grantId: string) {
  if (!isActiveGrant(await readState(), null, grantId)) return [];
  const { evidenceHandoff } =
    await chrome.storage.session.get("evidenceHandoff");
  const entries: VerificationTab[] = Array.isArray(evidenceHandoff)
    ? evidenceHandoff
    : [];
  const now = Date.now();
  const live = [];
  for (const entry of entries) {
    if (
      entry.grantId !== grantId ||
      (entry.scope && !(await evidencePaused(grantId, entry.scope))) ||
      typeof entry.expires !== "number" ||
      !Number.isFinite(entry.expires) ||
      entry.expires <= now ||
      entry.expires > now + CARRIER_VERIFICATION_TTL_MS
    )
      continue;
    const tab = await chrome.tabs.get(entry.tabId).catch(() => null);
    if (
      tab?.url &&
      !tab.pendingUrl &&
      !tab.incognito &&
      URL.parse(tab.url)?.origin === entry.origin &&
      (await sha256Hex(tab.url)) === entry.page
    )
      live.push(entry);
  }
  return live;
}
export function rememberVerificationTab(
  grantId: string,
  tabId: number,
  url: string,
  kind: VerificationTabKind,
  scope?: string,
) {
  return writeInOrder(async () => {
    if (!isActiveGrant(await readState(), null, grantId)) return;
    const origin = new URL(url).origin;
    if (scope && !(await evidencePaused(grantId, scope))) return;
    const entries = await verificationTabs(grantId);
    const ttl =
      kind === "carrier"
        ? CARRIER_VERIFICATION_TTL_MS
        : ORDER_VERIFICATION_TTL_MS;
    await chrome.storage.session.set({
      evidenceHandoff: [
        ...entries.filter((t) =>
          scope ? t.scope !== scope : t.scope || t.origin !== origin,
        ),
        {
          origin,
          grantId,
          tabId,
          scope,
          page: await sha256Hex(url),
          expires: Date.now() + ttl,
        },
      ],
    });
  });
}

/** A login challenge suspends a single enrollment without revoking the member's choice. */
export function evidencePauseKey(grantId: string, scope: string) {
  return "evidencePause:" + grantId + ":" + scope;
}
export async function evidencePaused(grantId: string, scope: string) {
  const key = evidencePauseKey(grantId, scope);
  return (await chrome.storage.local.get(key))[key] === true;
}

// Called under the same lock as handoff creation. Never close a handed-off tab.
async function clearVerificationScope(grantId: string, scope: string) {
  const { evidenceHandoff } =
    await chrome.storage.session.get("evidenceHandoff");
  if (!Array.isArray(evidenceHandoff)) return;
  const remaining = evidenceHandoff.filter(
    (entry: VerificationTab) =>
      entry.grantId !== grantId || entry.scope !== scope,
  );
  if (remaining.length !== evidenceHandoff.length)
    await chrome.storage.session.set({ evidenceHandoff: remaining });
}

export function resumeCarrierChecks(grantId: string, origin: string) {
  return writeInOrder(async () => {
    if (!isActiveGrant(await readState(), null, grantId)) return;
    await clearVerificationScope(grantId, origin);
    await chrome.storage.local.remove(evidencePauseKey(grantId, origin));
  });
}

export function consumeVerificationTab(target: VerificationTab) {
  return writeInOrder(async () => {
    if (!isActiveGrant(await readState(), null, target.grantId)) return;
    const live = await verificationTabs(target.grantId);
    await chrome.storage.session.set({
      evidenceHandoff: live.filter(
        (t) =>
          t.tabId !== target.tabId ||
          t.page !== target.page ||
          t.expires !== target.expires,
      ),
    });
  });
}
