import type { ParseableSchema } from "@cubby/schemas/parseable-schema";
import { z } from "zod";

function isShellBackgroundWorkInput(input: unknown): boolean {
  if (input === undefined || input === null) return true;
  if (typeof input !== "object") return false;
  const record = input as Record<string, unknown>;
  if (
    record.includeItems === true ||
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

/** Client-only predicate for shell badge reads that persist `sessionStorage` snapshots. */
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

let currentActorScope: string | null = null;
let snapshotEpoch = 0;
const actorScopeListeners = new Set<() => void>();

const SHELL_BADGE_STORAGE_ROOT = "cubby:shell-badge:";
const SHELL_BADGE_STORAGE_PREFIX = "cubby:shell-badge:v3:";
const SHELL_BADGE_SESSION_TTL_MS = 60_000;

function actorPrefix(actorScope: string): string {
  return `${SHELL_BADGE_STORAGE_PREFIX}${encodeURIComponent(actorScope)}:`;
}

function snapshotStorageKey(actorScope: string, key: string): string {
  return `${actorPrefix(actorScope)}data:${key}`;
}

function clearShellBadgeStorage(options?: { keepActorPrefix?: string }) {
  if (typeof window === "undefined") return;
  try {
    const storage = window.sessionStorage;
    const keys: string[] = [];
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i);
      if (!key?.startsWith(SHELL_BADGE_STORAGE_ROOT)) continue;
      if (options?.keepActorPrefix && key.startsWith(options.keepActorPrefix))
        continue;
      keys.push(key);
    }
    for (const key of keys) storage.removeItem(key);
  } catch {
    // SILENT: private browsing or restricted storage environments ignore persistence.
  }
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
}

/**
 * Scope shell badge persistence to the authenticated user identity. Fails
 * closed (`null`) until authenticated and clears cross-actor storage on
 * sign-out or account switches. Returns `true` when an existing actor was
 * unbound or switched so callers can evict retained in-memory badge queries.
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
    snapshotEpoch += 1;
    clearShellBadgeStorage();
    if (changed && shouldNotify) {
      notifyShellBadgeActorScope();
    }
    return changed;
  }
  const previousActor = currentActorScope;
  const switchingActors = previousActor !== null && previousActor !== next;
  const changed = previousActor !== next;
  currentActorScope = next;
  clearShellBadgeStorage({ keepActorPrefix: actorPrefix(next) });
  if (switchingActors) snapshotEpoch += 1;
  if (shouldNotify && changed) {
    for (const listener of actorScopeListeners) listener();
  }
  return switchingActors;
}

const storedShellBadgeEnvelopeSchema = z.object({
  actorScope: z.string().min(1),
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
  try {
    const raw = window.sessionStorage.getItem(
      snapshotStorageKey(actorScope, key),
    );
    if (!raw) return undefined;
    const envelope = storedShellBadgeEnvelopeSchema.safeParse(JSON.parse(raw));
    if (!envelope.success) return undefined;
    const { actorScope: storedActor, savedAt, data: rawData } = envelope.data;
    if (storedActor !== actorScope) return undefined;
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
  readonly epoch: number;
};

/** Capture actor and write epoch before a live badge read. */
export function beginShellBadgeSnapshot(
  operation: string,
  input: unknown,
): ShellBadgeSnapshotAttempt | null {
  if (typeof window === "undefined" || currentActorScope === null) return null;
  const key = shellBadgeSnapshotKey(operation, input);
  if (!key) return null;
  return {
    key,
    actorScope: currentActorScope,
    epoch: snapshotEpoch,
  };
}

/** Persist a badge snapshot only if no write or actor switch occurred since dispatch. */
export function commitShellBadgeSnapshot(
  attempt: ShellBadgeSnapshotAttempt,
  data: unknown,
) {
  if (
    typeof window === "undefined" ||
    currentActorScope === null ||
    attempt.actorScope !== currentActorScope ||
    attempt.epoch !== snapshotEpoch ||
    data === undefined
  ) {
    return;
  }
  try {
    window.sessionStorage.setItem(
      snapshotStorageKey(attempt.actorScope, attempt.key),
      JSON.stringify({
        actorScope: attempt.actorScope,
        savedAt: Date.now(),
        data,
      }),
    );
  } catch {
    // SILENT: quota or restricted storage never blocks live reads.
  }
}

/** Clear stored badge snapshots and prevent in-flight pre-write reads from re-persisting. */
export function invalidateShellBadgeSnapshots() {
  snapshotEpoch += 1;
  clearShellBadgeStorage();
}
