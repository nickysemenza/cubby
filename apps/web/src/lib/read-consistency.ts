import { z } from "zod";

import { HYPERDRIVE_CACHE_POLICY } from "./hyperdrive-cache-policy";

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

export function isShellBadgeKey(key: readonly unknown[]) {
  const [kind, operation, payload] = key;
  if (kind !== "operation" || key.length !== 3 || typeof operation !== "string")
    return false;
  const input =
    payload && typeof payload === "object" && "input" in payload
      ? payload.input
      : undefined;
  return isShellBadgeRead(operation, input);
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
const listeners = new Set<() => void>();
const badgeReads = new WeakMap<object, number>();

const SHELL_BADGE_STORAGE_PREFIX = "cubby:shell-badge:v1:";
const SHELL_BADGE_SESSION_TTL_MS = 60_000;

function currentMemberWriteCookie(): string {
  if (typeof document === "undefined") return "";
  return (
    document.cookie
      ?.split(";")
      .map((part) => part.trimStart())
      .find((part) => part.startsWith(MEMBER_WRITE_COOKIE + "=")) ?? ""
  );
}

function clearShellBadgeSnapshots() {
  if (typeof window === "undefined") return;
  try {
    const storage = window.sessionStorage;
    const keys: string[] = [];
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i);
      if (key?.startsWith(SHELL_BADGE_STORAGE_PREFIX)) keys.push(key);
    }
    for (const key of keys) storage.removeItem(key);
  } catch {
    // SILENT: private browsing or restricted storage environments ignore persistence.
  }
}

const storedShellBadgeEnvelopeSchema = z.object({
  writeCookie: z.string(),
  savedAt: z.number(),
  data: z.unknown(),
});

export function readShellBadgeSnapshot<T>(
  key: string,
  schema: z.ZodType<T>,
  maxAgeMs?: number | ((data: T) => number),
): { data: T; updatedAt: number } | undefined {
  if (typeof window === "undefined") return undefined;
  observeBadgeWriteCookie();
  try {
    const raw = window.sessionStorage.getItem(
      `${SHELL_BADGE_STORAGE_PREFIX}${key}`,
    );
    if (!raw) return undefined;
    const envelope = storedShellBadgeEnvelopeSchema.safeParse(JSON.parse(raw));
    if (!envelope.success) return undefined;
    const { writeCookie, savedAt, data: rawData } = envelope.data;
    if (writeCookie !== currentMemberWriteCookie()) return undefined;
    const ageMs = Date.now() - savedAt;
    if (ageMs < 0 || ageMs > SHELL_BADGE_SESSION_TTL_MS) return undefined;
    if (freshReadAfter > savedAt) return undefined;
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

export function writeShellBadgeSnapshot(
  key: string,
  data: unknown,
  updatedAt: number,
) {
  if (typeof window === "undefined" || updatedAt <= 0 || data === undefined)
    return;
  try {
    window.sessionStorage.setItem(
      `${SHELL_BADGE_STORAGE_PREFIX}${key}`,
      JSON.stringify({
        writeCookie: currentMemberWriteCookie(),
        savedAt: updatedAt,
        data,
      }),
    );
  } catch {
    // SILENT: quota or restricted storage never blocks live reads.
  }
}

export function noteBadgeWrite() {
  freshReadAfter = Date.now() + cacheWindowMs;
  clearShellBadgeSnapshots();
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
