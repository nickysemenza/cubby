import type { ParseableSchema } from "@cubby/schemas/parseable-schema";
import { z } from "zod";

import { HYPERDRIVE_CACHE_POLICY } from "./hyperdrive-cache-policy";

function isShellBackgroundWorkInput(input: unknown): boolean {
  if (input === undefined || input === null) return true;
  if (typeof input !== "object") return false;
  const record = input as Record<string, unknown>;
  if (
    record.groupKey !== undefined ||
    record.itemId !== undefined ||
    record.cursor !== undefined
  ) {
    return false;
  }
  return record.limit === undefined || record.limit === 50;
}

export function isShellBadgeRead(operation: string, input: unknown) {
  return (
    operation === "dashboard.counts" ||
    operation === "workQueue.status" ||
    (operation === "machinery.needsYou" &&
      input !== null &&
      typeof input === "object" &&
      "summary" in input &&
      input.summary === true &&
      Object.keys(input).length === 1)
  );
}

function shellBadgeSnapshotKey(
  operation: string,
  input: unknown,
): string | null {
  if (operation === "dashboard.counts") return "dashboard.counts";
  if (operation === "workQueue.status") return "workQueue.status";
  if (
    operation === "machinery.backgroundWork" &&
    isShellBackgroundWorkInput(input)
  ) {
    return "machinery.backgroundWork";
  }
  return null;
}

/**
 * Client-only predicate for shell badge reads that participate in
 * `sessionStorage` snapshot reuse and doorbell catch-up without altering
 * server bounded-stale routing (`isShellBadgeRead`).
 */
export function isShellBadgeSnapshotRead(operation: string, input: unknown) {
  return shellBadgeSnapshotKey(operation, input) !== null;
}

function parseOperationKey(
  key: readonly unknown[],
): { operation: string; input: unknown } | null {
  const [kind, operation, payload] = key;
  if (kind !== "operation" || key.length !== 3 || typeof operation !== "string")
    return null;
  const input =
    payload && typeof payload === "object" && "input" in payload
      ? payload.input
      : undefined;
  return { operation, input };
}

export function isShellBadgeKey(key: readonly unknown[]) {
  const parsed = parseOperationKey(key);
  return parsed ? isShellBadgeRead(parsed.operation, parsed.input) : false;
}

export function isShellBadgeSnapshotKey(key: readonly unknown[]) {
  const parsed = parseOperationKey(key);
  return parsed
    ? isShellBadgeSnapshotRead(parsed.operation, parsed.input)
    : false;
}

/** Invalidation refetches bypass Hyperdrive without changing other members' policy. */
export const STRONG_READ_HEADER = "x-cubby-read-consistency";
export const MEMBER_WRITE_COOKIE = "cubby.last_write";

const cacheWindowMs =
  (HYPERDRIVE_CACHE_POLICY.maxAgeSeconds +
    HYPERDRIVE_CACHE_POLICY.staleWhileRevalidateSeconds) *
  1000;
let freshReadAfter = 0;
let observedWriteCookie: string | undefined;
let currentActorScope: string | null = null;
const listeners = new Set<() => void>();
const actorScopeListeners = new Set<() => void>();
const badgeReads = new WeakMap<object, number>();

const SHELL_BADGE_STORAGE_ROOT = "cubby:shell-badge:";
const SHELL_BADGE_STORAGE_PREFIX = "cubby:shell-badge:v2:";
const SHELL_BADGE_SESSION_TTL_MS = 60_000;

function actorPrefix(actorScope: string): string {
  return `${SHELL_BADGE_STORAGE_PREFIX}${encodeURIComponent(actorScope)}:`;
}

function snapshotStorageKey(actorScope: string, key: string): string {
  return `${actorPrefix(actorScope)}data:${key}`;
}

function barrierStorageKey(actorScope: string): string {
  return `${actorPrefix(actorScope)}barrier`;
}

function currentMemberWriteCookie(): string {
  if (typeof document === "undefined") return "";
  return (
    document.cookie
      ?.split(";")
      .map((part) => part.trimStart())
      .find((part) => part.startsWith(MEMBER_WRITE_COOKIE + "=")) ?? ""
  );
}

function clearShellBadgeStorage(options?: {
  keepActorPrefix?: string;
  keepBarriers?: boolean;
}) {
  if (typeof window === "undefined") return;
  try {
    const storage = window.sessionStorage;
    const keys: string[] = [];
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i);
      if (!key?.startsWith(SHELL_BADGE_STORAGE_ROOT)) continue;
      if (options?.keepActorPrefix && key.startsWith(options.keepActorPrefix)) {
        if (options.keepBarriers && key.endsWith(":barrier")) continue;
        if (!options.keepBarriers) continue;
      }
      if (options?.keepBarriers && key.endsWith(":barrier")) continue;
      keys.push(key);
    }
    for (const key of keys) storage.removeItem(key);
  } catch {
    // SILENT: private browsing or restricted storage environments ignore persistence.
  }
}

const storedWriteBarrierSchema = z.object({
  actorScope: z.string().min(1),
  barrierMs: z.number().finite().nonnegative(),
});

function readPersistedWriteBarrier(actorScope: string): number {
  if (typeof window === "undefined") return 0;
  try {
    const raw = window.sessionStorage.getItem(barrierStorageKey(actorScope));
    if (!raw) return 0;
    const parsed = storedWriteBarrierSchema.safeParse(JSON.parse(raw));
    if (!parsed.success || parsed.data.actorScope !== actorScope) return 0;
    return parsed.data.barrierMs;
  } catch {
    return 0;
  }
}

function persistWriteBarrier(actorScope: string, barrierMs: number) {
  if (typeof window === "undefined" || barrierMs <= 0) return;
  try {
    const nextBarrier = Math.max(
      readPersistedWriteBarrier(actorScope),
      barrierMs,
    );
    window.sessionStorage.setItem(
      barrierStorageKey(actorScope),
      JSON.stringify({
        actorScope,
        barrierMs: nextBarrier,
      }),
    );
  } catch {
    // SILENT: quota or restricted storage never blocks live reads.
  }
}

function effectiveWriteBarrier(actorScope: string): number {
  return Math.max(freshReadAfter, readPersistedWriteBarrier(actorScope));
}

export const getShellBadgeActorScope = () => currentActorScope;

export const subscribeShellBadgeActorScope = (listener: () => void) => {
  actorScopeListeners.add(listener);
  return () => {
    actorScopeListeners.delete(listener);
  };
};

export function notifyShellBadgeActorScope() {
  for (const listener of actorScopeListeners) listener();
  for (const listener of listeners) listener();
}

/**
 * Scope shell badge persistence to the authenticated user identity. Fails
 * closed (`null`) until authenticated, clears cross-actor storage on sign-out
 * or account switches, and restores any unexpired persisted write barrier into
 * `freshReadAfter`. Returns `true` when an existing actor was unbound or
 * switched so callers can evict retained in-memory badge queries.
 */
export function setShellBadgeActorScope(
  actorScope: string | null | undefined,
  options?: { notify?: boolean },
): boolean {
  const shouldNotify = options?.notify !== false;
  const next =
    actorScope && actorScope.trim().length > 0 ? actorScope.trim() : null;
  if (next === null) {
    const changed = currentActorScope !== null;
    currentActorScope = null;
    clearShellBadgeStorage();
    if (changed) {
      freshReadAfter = 0;
      observedWriteCookie = undefined;
      if (shouldNotify) {
        notifyShellBadgeActorScope();
      }
    }
    return changed;
  }
  const previousActor = currentActorScope;
  const switchingActors = previousActor !== null && previousActor !== next;
  const changed = previousActor !== next;
  currentActorScope = next;
  // Purge any entries belonging to another actor (or legacy unscoped keys).
  clearShellBadgeStorage({ keepActorPrefix: actorPrefix(next) });
  if (switchingActors) {
    freshReadAfter = 0;
    observedWriteCookie = undefined;
  }
  const persistedBarrier = readPersistedWriteBarrier(next);
  let freshnessChanged = switchingActors;
  if (persistedBarrier > Date.now() && persistedBarrier > freshReadAfter) {
    freshReadAfter = persistedBarrier;
    freshnessChanged = true;
  } else if (freshReadAfter > 0) {
    persistWriteBarrier(next, freshReadAfter);
  }
  if (shouldNotify) {
    if (freshnessChanged) {
      for (const listener of listeners) listener();
    }
    if (changed) {
      for (const listener of actorScopeListeners) listener();
    }
  }
  return switchingActors;
}

const storedShellBadgeEnvelopeSchema = z.object({
  actorScope: z.string().min(1),
  writeCookie: z.string(),
  fetchedAt: z.number().finite(),
  savedAt: z.number().finite(),
  data: z.unknown(),
});

export function readShellBadgeSnapshot<T>(
  key: string,
  schema: ParseableSchema<T>,
  maxAgeMs?: number | ((data: T) => number),
): { data: T; updatedAt: number } | undefined {
  if (typeof window === "undefined" || currentActorScope === null)
    return undefined;
  const actorScope = currentActorScope;
  observeBadgeWriteCookie();
  try {
    const raw = window.sessionStorage.getItem(
      snapshotStorageKey(actorScope, key),
    );
    if (!raw) return undefined;
    const envelope = storedShellBadgeEnvelopeSchema.safeParse(JSON.parse(raw));
    if (!envelope.success) return undefined;
    const {
      actorScope: storedActor,
      writeCookie,
      fetchedAt,
      savedAt,
      data: rawData,
    } = envelope.data;
    if (storedActor !== actorScope) return undefined;
    if (writeCookie !== currentMemberWriteCookie()) return undefined;
    const barrier = effectiveWriteBarrier(actorScope);
    if (fetchedAt < barrier || savedAt < barrier) return undefined;
    const ageMs = Date.now() - savedAt;
    if (ageMs < 0 || ageMs > SHELL_BADGE_SESSION_TTL_MS) return undefined;
    const parsed = schema.safeParse(rawData);
    if (!parsed.success) return undefined;
    const limitMs =
      typeof maxAgeMs === "function"
        ? maxAgeMs(parsed.data)
        : (maxAgeMs ?? SHELL_BADGE_SESSION_TTL_MS);
    if (ageMs > limitMs) return undefined;
    return { data: parsed.data, updatedAt: savedAt };
  } catch {
    return undefined;
  }
}

type ShellBadgeSnapshotAttempt = {
  readonly key: string;
  readonly actorScope: string;
  readonly writeCookie: string;
  readonly fetchedAt: number;
};

/** Capture actor, write cookie, and dispatch timestamp before a live badge read. */
export function beginShellBadgeSnapshot(
  operation: string,
  input: unknown,
  startedAt: number,
): ShellBadgeSnapshotAttempt | null {
  if (typeof window === "undefined" || currentActorScope === null) return null;
  const key = shellBadgeSnapshotKey(operation, input);
  if (!key) return null;
  return {
    key,
    actorScope: currentActorScope,
    writeCookie: currentMemberWriteCookie(),
    fetchedAt: startedAt,
  };
}

/**
 * Persist a badge snapshot only from a live fetch that started at or after the
 * active write barrier for the still-current actor and write cookie.
 */
export function commitShellBadgeSnapshot(
  attempt: ShellBadgeSnapshotAttempt,
  data: unknown,
) {
  if (
    typeof window === "undefined" ||
    currentActorScope === null ||
    attempt.actorScope !== currentActorScope ||
    data === undefined
  ) {
    return;
  }
  observeBadgeWriteCookie();
  if (attempt.writeCookie !== currentMemberWriteCookie()) return;
  const barrier = effectiveWriteBarrier(attempt.actorScope);
  if (attempt.fetchedAt < barrier) return;
  const savedAt = Date.now();
  if (savedAt < barrier) return;
  try {
    window.sessionStorage.setItem(
      snapshotStorageKey(attempt.actorScope, attempt.key),
      JSON.stringify({
        actorScope: attempt.actorScope,
        writeCookie: attempt.writeCookie,
        fetchedAt: attempt.fetchedAt,
        savedAt,
        data,
      }),
    );
  } catch {
    // SILENT: quota or restricted storage never blocks live reads.
  }
}

export function noteBadgeWrite() {
  const nextBarrier = Date.now() + cacheWindowMs;
  freshReadAfter = nextBarrier;
  clearShellBadgeStorage({ keepBarriers: true });
  if (currentActorScope !== null) {
    persistWriteBarrier(currentActorScope, nextBarrier);
  }
  for (const listener of listeners) listener();
}

/** A sibling tab can change the shared cookie while the socket is disconnected. */
export function observeBadgeWriteCookie() {
  if (typeof document === "undefined") return;
  const value = document.cookie
    ?.split(";")
    .map((part) => part.trimStart())
    .find((part) => part.startsWith(MEMBER_WRITE_COOKIE + "="));
  if (value && value !== observedWriteCookie) noteBadgeWrite();
  observedWriteCookie = value;
}

export const subscribeBadgeFreshness = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const badgeFreshReadAfter = () => freshReadAfter;

export const badgeMayBeStale = (query: object | undefined) =>
  freshReadAfter > (query ? (badgeReads.get(query) ?? 0) : 0);

/** A successful bounded read covers writes older than the cache window at dispatch. */
export function noteBadgeRead(query: object, startedAt: number) {
  observeBadgeWriteCookie();
  badgeReads.set(query, startedAt);
  for (const listener of listeners) listener();
}

function setMemberWriteCookie(cookie: string) {
  document.cookie = cookie;
  observedWriteCookie = cookie.split(";", 1)[0];
  noteBadgeWrite();
}

/** An aborted response may follow a commit. An unsigned pending claim fails closed. */
export function beginMemberWrite(): void {
  if (typeof document !== "undefined") {
    setMemberWriteCookie(
      `${MEMBER_WRITE_COOKIE}=pending; Path=/; Max-Age=${HYPERDRIVE_CACHE_POLICY.freshReadSeconds}; SameSite=Lax${location.protocol === "https:" ? "; Secure" : ""}`,
    );
  }
}

/** Signed by the server; streams deliver it after headers have already been sent. */
export function acceptMemberWriteCookie(cookie: string | undefined): void {
  if (cookie && typeof document !== "undefined") {
    setMemberWriteCookie(cookie);
  }
}
