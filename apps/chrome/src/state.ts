import { httpsOrigin } from "@cubby/schemas/browser-evidence";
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
import {
  ALLOW_LOCAL_ORIGINS,
  CAPTURE_ORIGINS,
  EXTENSION_VERSION,
} from "./capture-origins.ts";

/**
 * Returns the extension version baked into this running bundle, falling back
 * to `chrome.runtime.getManifest().version` when unbuilt.
 */
export function runningExtensionVersion(): string {
  return EXTENSION_VERSION || chrome.runtime.getManifest().version;
}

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
  retryOrigin?: string | null;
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
  openGapCount?: number | null;
  orderId?: string;
  /** SHA-256 of the receipt facts read from the page. */
  fingerprint?: string;
  /** What an enrich clip attached: `2 products enriched · 1 photo added`. */
  enrichment?: string;
  total?: number | null;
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

const LOCAL_KEYS = ["connection", "config", "paused", "activity"] as const;
const MAX_ACTIVITY = 40;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

const finiteOrZero = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? value : 0;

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

/** A connection nobody has signed in to or refused yet. */
export const newConnection = (
  origin: string,
  installationId: string = crypto.randomUUID(),
): Connection => ({
  origin,
  installationId,
  deviceLabel: null,
  memberName: null,
  signedOut: false,
  refusedAt: null,
  refusal: null,
});

/**
 * Ensures the extension points at the default configured Cubby origin with a
 * persistent installation UUID.
 */
export async function ensureDefaultConnection(): Promise<Connection | null> {
  const installationId = await ensureInstallationId();
  return writeInOrder(async () => {
    const { connection } = await readState();
    if (connection) return connection;
    const defaultOrigin = CAPTURE_ORIGINS[0] ?? null;
    if (!defaultOrigin || !isAllowedCaptureOrigin(defaultOrigin)) return null;
    const created = newConnection(defaultOrigin, installationId);
    await chrome.storage.local.set({ connection: created });
    return created;
  });
}

export async function readState(): Promise<ExtensionState> {
  const stored = await chrome.storage.local.get([...LOCAL_KEYS]);
  const raw = stored["connection"] as Partial<Connection> | undefined;
  const connection: Connection | null =
    raw?.origin &&
    isAllowedCaptureOrigin(raw.origin) &&
    isUuid(raw.installationId)
      ? {
          origin: raw.origin,
          installationId: raw.installationId,
          deviceLabel: raw.deviceLabel ?? null,
          memberName: raw.memberName ?? null,
          signedOut: raw.signedOut === true,
          refusedAt: raw.refusedAt ?? null,
          refusal: raw.refusal ?? null,
        }
      : null;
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
    config.knownIndex &&
    Array.isArray(config.knownIndex.hashes),
  );
}

function currentCachedConfig(value: unknown): CachedConfig | null {
  const cached = value as CachedConfig | undefined;
  return cached && isCurrentConfig(cached.config) ? cached : null;
}

/** Restricts storage to trusted contexts and ensures the default connection. */
export async function prepareStorage() {
  await chrome.storage.local
    .setAccessLevel?.({ accessLevel: "TRUSTED_CONTEXTS" })
    .catch(() => {});
  await chrome.storage.session
    .setAccessLevel?.({ accessLevel: "TRUSTED_CONTEXTS" })
    .catch(() => {});
  const { config } = await chrome.storage.local.get("config");
  if (config !== undefined && !currentCachedConfig(config))
    await chrome.storage.local.remove("config");
  // Order-history checks once kept store addresses here. Carriers were
  // chosen and paused for each connection.
  const stored = await chrome.storage.local.get(null);
  const stale = Object.keys(stored).filter((key) =>
    /^(?:trackingOrigins:|trackingChoicesMigrated:|parcelChecksPaused:|orderHistoryProfiles:|observedPages$|evidencePause:[^:]*:[a-f0-9]{64}$|evidencePauseAuto:|evidenceAutoResumeAt:|legacyHistoryPauseMigrated$)/u.test(
      key,
    ),
  );
  if (stale.length) await chrome.storage.local.remove(stale);
  await ensureDefaultConnection();
}

/** Starts the session key of a tab left at a site's sign-in page. */
export const SIGN_IN_TAB = "signInTab:";
/** The Runs that wait for the member, see member-wait.ts. */
export const MEMBER_WAITS = "memberWaits";
export const RESEARCH_HANDOFFS = "researchHandoffs";
/** The Runs and sites the member had a notice about. */
export const NOTICED = "noticedWaits";
const SESSION_RUN_KEYS = ["activeRuns", MEMBER_WAITS, NOTICED] as const;

const SESSION_MEMBER_KEYS = [
  "evidenceHandoff",
  "runner",
  RESEARCH_HANDOFFS,
  "passiveSent",
  ...SESSION_RUN_KEYS,
] as const;

async function clearMemberSessionStateInLock(): Promise<void> {
  const waiting = Object.keys(await chrome.storage.session.get(null)).filter(
    (key) => key.startsWith(SIGN_IN_TAB),
  );
  await chrome.storage.session.remove([...SESSION_MEMBER_KEYS, ...waiting]);
}

export function isActiveGrant(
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

/** The grant `connection` may act under now, or null when it may not act. */
export function activeGrantId(
  connection: Connection,
  state: ExtensionState,
): string | null {
  return !state.paused && isActiveGrant(state, connection)
    ? (state.config?.config.grant.id ?? null)
    : null;
}

export async function writeConnection(
  connection: Connection | null,
  options: { onlyForGrantId?: string } = {},
): Promise<boolean> {
  if (connection && !isAllowedCaptureOrigin(connection.origin))
    throw new Error("Cubby origin is not allowed by this build.");
  return writeInOrder(async () => {
    const current = await readState();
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
          finiteOrZero(storedSeq["configSyncSeq"]),
          finiteOrZero(storedSeq["configWrittenSeq"]),
        ) + 1;
      await chrome.storage.local.remove(["activity", "config", "connection"]);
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
  const next = newConnection(targetOrigin);
  await writeConnection(next);
  return next;
}

export function nextConfigSyncSeq(): Promise<number> {
  return writeInOrder(async () => {
    const { configSyncSeq } = await chrome.storage.local.get("configSyncSeq");
    const next = finiteOrZero(configSyncSeq) + 1;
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
    if (seq >= finiteOrZero(configWrittenSeq))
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
      if (seq < finiteOrZero(configWrittenSeq)) return false;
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

export function writeInOrder<T>(write: () => Promise<T>) {
  return navigator.locks.request("capture-state", write);
}

/** Writes for `grantId` while this browser still has it. False when not. */
const writeFor = (
  grantId: string | null | undefined,
  write: (state: ExtensionState) => Promise<unknown>,
  source: Connection | null = null,
): Promise<boolean> =>
  writeInOrder(async () => {
    const state = await readState();
    if (!isActiveGrant(state, source, grantId)) return false;
    await write(state);
    return true;
  });

export function appendActivity(
  source: Connection,
  record: ActivityRecord,
  expectedGrantId?: string | null,
) {
  const write = async (state: ExtensionState) => {
    await chrome.storage.local.set({
      activity: [
        record,
        ...state.activity.filter((existing) => existing.key !== record.key),
      ].slice(0, MAX_ACTIVITY),
    });
  };
  return writeFor(expectedGrantId, write, source);
}

/** Revalidate after MV3 suspension without storing page content or URLs. */
export type IdleObservation = {
  run: string;
  documentId: string;
  locationHash: string;
  reportedHash: string;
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

/** An active Pi investigation or order-clip Run tracked in this browser session. */
export type ActiveRun = {
  runShortcode: string;
  runUrl: string;
  targetLabel: string;
  targetKind?: "purchase" | "vendor_account" | "product";
  targetShortcode?: string;
  seedScope?: string;
  /** Hashed order/page scope so a pending order clip matches its open page without storing URLs or order numbers. */
  clipScope?: string;
  /** Receipt fingerprint of an order clip; recorded in `passiveSent` only after the Run completes. */
  passiveFingerprint?: string;
  startedAt: number;
  /** Not started here: this browser was handed one of its pages. */
  claimed?: boolean;
  /** True once Cubby reports completed, failed, or cancelled (no longer blocks updates). */
  terminal?: boolean;
  /** Last known terminal status reported by Cubby, so a missing poll never reads as Finished. */
  terminalStatus?: "completed" | "failed" | "cancelled";
};

const MAX_ACTIVE_RUNS = 5;

export type SessionState = {
  runner: RunnerTab | null;
  activeRuns: ActiveRun[];
  /** Receipt fingerprint → when passive capture sent it. */
  passiveSent: Record<string, number> | null;
};

export async function readSession(): Promise<SessionState> {
  const stored = await chrome.storage.session.get([
    "runner",
    "activeRuns",
    "passiveSent",
  ]);
  return {
    runner: (stored["runner"] as RunnerTab | undefined) ?? null,
    activeRuns: (stored["activeRuns"] as ActiveRun[] | undefined) ?? [],
    passiveSent:
      (stored["passiveSent"] as Record<string, number> | undefined) ?? null,
  };
}

export function writeRunnerSession(
  runner: RunnerTab | null,
  expectedGrantId?: string | null,
): Promise<boolean> {
  return runner
    ? writeFor(expectedGrantId, () => chrome.storage.session.set({ runner }))
    : writeInOrder(async () => {
        await chrome.storage.session.remove("runner");
        return true;
      });
}

export function recordPassiveFingerprint(
  fingerprint: string,
  expectedGrantId: string,
  dedupeMs: number,
  maxEntries: number,
): Promise<boolean> {
  return writeFor(expectedGrantId, async () => {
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
  });
}

export function upsertActiveRun(
  run: ActiveRun,
  expectedGrantId?: string | null,
) {
  return writeFor(expectedGrantId, async () => {
    const session = await readSession();
    const same = (r: ActiveRun) => r.runShortcode === run.runShortcode;
    if (run.claimed && session.activeRuns.some((r) => same(r) && !r.terminal))
      return;
    const existing = session.activeRuns.find(same);
    const merged: ActiveRun = existing
      ? {
          ...(existing.clipScope ? { clipScope: existing.clipScope } : {}),
          ...(existing.passiveFingerprint
            ? { passiveFingerprint: existing.passiveFingerprint }
            : {}),
          ...run,
        }
      : run;
    const next = [merged, ...session.activeRuns.filter((r) => !same(r))];
    // Drops a Run the member started here and still waits for last.
    if (next.length > MAX_ACTIVE_RUNS)
      next.splice(
        next.findLastIndex((r) => r.terminal || r.claimed),
        1,
      );
    await chrome.storage.session.set({ activeRuns: next });
  });
}

export function markActiveRunTerminal(
  runShortcode: string,
  expectedGrantId?: string | null,
  status?: "completed" | "failed" | "cancelled",
) {
  return writeFor(expectedGrantId, async () => {
    const { activeRuns } = await readSession();
    const run = activeRuns.find((r) => r.runShortcode === runShortcode);
    if (!run || (run.terminal && (!status || run.terminalStatus === status)))
      return;
    run.terminal = true;
    if (status) run.terminalStatus = status;
    await chrome.storage.session.set({ activeRuns });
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

const MAX_TRACKING_ORIGINS = 20;
const TRACKING_CHOICE_PREFIX = "trackingChoice:";
const trackingChoiceKey = (origin: string) => TRACKING_CHOICE_PREFIX + origin;
const PACKAGES_PAUSED_KEY = "packagesPaused";

function parseValidTrackingOrigins(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const valid: string[] = [];
  for (const item of raw) {
    const parsed = httpsOrigin.safeParse(item);
    if (parsed.success && !seen.has(parsed.data)) {
      seen.add(parsed.data);
      valid.push(parsed.data);
    }
  }
  return valid;
}

function extractTrackingChoices(
  all: Record<string, unknown>,
): Record<string, "on" | "off"> {
  const choices: Record<string, "on" | "off"> = {};
  for (const [key, value] of Object.entries(all)) {
    if (!key.startsWith(TRACKING_CHOICE_PREFIX)) continue;
    if (value === "on" || value === "off") {
      choices[key.slice(TRACKING_CHOICE_PREFIX.length)] = value;
    }
  }
  return choices;
}

export type TrackingOriginsSnapshot = {
  enabled: string[];
  paused: boolean;
  choices: Record<string, "on" | "off">;
};

/** Every carrier Cubby sets up and each one the member turned on, without those
 * they turned off. */
export async function trackingOriginsSnapshot(
  automaticOrigins?: readonly string[],
): Promise<TrackingOriginsSnapshot> {
  const all: Record<string, unknown> = await chrome.storage.local.get(null);
  const choices = extractTrackingChoices(all);
  const chosen = Object.keys(choices).filter(
    (origin) => choices[origin] === "on",
  );
  const candidates = parseValidTrackingOrigins([
    ...(automaticOrigins ?? []),
    ...chosen,
  ]);
  return {
    enabled: candidates
      .filter((origin) => choices[origin] !== "off")
      .slice(0, MAX_TRACKING_ORIGINS),
    paused: all[PACKAGES_PAUSED_KEY] === true,
    choices,
  };
}

export async function setTrackingOriginChoice(
  origin: string,
  enabled: boolean,
) {
  const parsed = httpsOrigin.safeParse(origin);
  if (parsed.success)
    await chrome.storage.local.set({
      [trackingChoiceKey(parsed.data)]: enabled ? "on" : "off",
    });
}

export function setParcelChecksPaused(grantId: string, paused: boolean) {
  // Submit the stop immediately, even if the popup closes on the next tick.
  // Resuming requires the same grant to still be active.
  if (paused) return chrome.storage.local.set({ [PACKAGES_PAUSED_KEY]: true });
  return writeFor(grantId, () =>
    chrome.storage.local.set({ [PACKAGES_PAUSED_KEY]: false }),
  );
}
export async function effectiveTrackingOrigins(
  automaticOrigins?: readonly string[],
): Promise<string[]> {
  const snapshot = await trackingOriginsSnapshot(automaticOrigins);
  return snapshot.paused ? [] : snapshot.enabled;
}

export const RUNNER_LOCK = "cubby-runner";
export const evidenceScopeLock = (origin: string) => `cubby-evidence:${origin}`;

const CARRIER_VERIFICATION_TTL_MS = 24 * 60 * 60_000;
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
  scope?: string,
) {
  return writeFor(grantId, async () => {
    const origin = new URL(url).origin;
    if (scope && !(await evidencePaused(grantId, scope))) return;
    const entries = await verificationTabs(grantId);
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
          expires: Date.now() + CARRIER_VERIFICATION_TTL_MS,
        },
      ],
    });
  });
}

/** A sign-in or challenge pauses one carrier and keeps the member's choice. */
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
  return writeFor(grantId, async () => {
    await clearVerificationScope(grantId, origin);
    await chrome.storage.local.remove(evidencePauseKey(grantId, origin));
  });
}

export function consumeVerificationTab(target: VerificationTab) {
  return writeFor(target.grantId, async () => {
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
