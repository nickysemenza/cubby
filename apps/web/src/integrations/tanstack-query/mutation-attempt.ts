import { z } from "zod";

import { OperationError } from "~/lib/operation-error";
import {
  type OperationWireValue,
  operationWireValueSchema,
} from "~/lib/operation-result";

export const MUTATION_ATTEMPT_STORAGE_PREFIX = "cubby:mutation-attempt:v1:";
const STORE_LOCK_NAME = "cubby:mutation-attempt:store";
const DEFAULT_MUTATION_ATTEMPT_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_MUTATION_ATTEMPTS = 64;
const ANONYMOUS_ACTOR_SCOPE = "anonymous";

const mutationAttemptRecordSchema = z.object({
  attemptId: z.string().min(1).max(200),
  operation: z.string().min(1),
  payloadHash: z.string().min(1),
  status: z.enum(["pending", "uncertain"]),
  createdAt: z.number().finite(),
  updatedAt: z.number().finite(),
  dispatchCount: z.number().int().positive(),
});

type MutationAttemptRecord = z.infer<typeof mutationAttemptRecordSchema>;

type MutationAttemptStorage = Pick<
  Storage,
  "getItem" | "setItem" | "removeItem" | "key" | "length"
>;

type MutationAttemptHandle = {
  readonly attemptId: string;
  readonly payloadHash: string;
  readonly actorScope: string;
  readonly reused: boolean;
  /**
   * True when this handle resumed an existing unresolved record (either `"pending"`
   * left behind by a crash or `"uncertain"` from a prior lost ack).
   */
  readonly wasUncertain: boolean;
  /** Persist `"uncertain"` while this call remains in flight awaiting automatic replay. */
  pauseForRetry(): Promise<void>;
  /** Bump dispatch metadata before an automatic uncertain-ack replay. */
  noteRetry(): Promise<void>;
  /** Keep the attempt persisted as uncertain so a later retry reuses the same key. */
  markUncertain(): Promise<void>;
  /**
   * Clear the persisted attempt after a server-proven terminal outcome
   * (`ok: true` or `RUN_OPERATION_REPLAY_CONFLICT`).
   */
  confirm(): Promise<void>;
  /**
   * Clear the persisted attempt after a non-proving refusal ONLY when neither
   * this handle, any concurrent sibling sharing the same `attemptId`, nor
   * storage has marked the attempt uncertain; otherwise preserve `"uncertain"`.
   */
  clear(): Promise<void>;
  /** Release the in-flight claim without mutating storage (finally safety net). */
  release(): void;
};

type WebLocksLike = {
  request<T>(name: string, callback: () => Promise<T> | T): Promise<T>;
};

type MutationAttemptStoreOptions = {
  storage?: MutationAttemptStorage;
  now?: () => number;
  ttlMs?: number;
  maxEntries?: number;
  mintAttemptId?: () => string;
  getActorScope?: () => string;
  /** Optional Web Locks override (`null` forces the lockless settle fallback in tests). */
  locks?: WebLocksLike | null;
  /** Optional settle hook invoked after a fresh write when Web Locks are unavailable. */
  settleAfterWrite?: () => Promise<void>;
};

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const textEncoder = new TextEncoder();

const rotr = (value: number, bits: number) =>
  (value >>> bits) | (value << (32 - bits));

/**
 * Pure-JS synchronous SHA-256 (FIPS 180-4) returning lowercase hex.
 * Synchronous so client attempt identity persists to storage BEFORE `fetch`
 * begins, without awaiting `crypto.subtle.digest`.
 */
export function sha256HexSync(value: string): string {
  const bytes = textEncoder.encode(value);
  const bitLength = bytes.length * 8;
  const paddedLength = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000), false);
  view.setUint32(paddedLength - 4, bitLength >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      const s0 = rotr(w15, 7) ^ rotr(w15, 18) ^ (w15 >>> 3);
      const s1 = rotr(w2, 17) ^ rotr(w2, 19) ^ (w2 >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => (word >>> 0).toString(16).padStart(8, "0"))
    .join("");
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    for (const item of value) {
      deepFreeze(item);
    }
  } else {
    for (const item of Object.values(value)) {
      deepFreeze(item);
    }
  }
  return Object.freeze(value);
}

/**
 * Freeze an immutable JSON-wire snapshot of `value` once before hashing and
 * dispatch so mutating nested fields on the caller's input object mid-flight
 * can never cause an automatic replay to send a different body under the same
 * `Idempotency-Key`.
 */
export function snapshotWirePayload(
  value: OperationWireValue,
): OperationWireValue {
  if (value === undefined) return undefined;
  // oxlint-disable-next-line unicorn/prefer-structured-clone -- JSON wire normalization matches server jsonWire() and severs caller references
  const normalized: unknown = JSON.parse(JSON.stringify(value));
  return deepFreeze(operationWireValueSchema.parse(normalized));
}

function writeCanonicalJson(value: unknown, fragments: string[]): void {
  if (Array.isArray(value)) {
    fragments.push("[");
    for (let index = 0; index < value.length; index += 1) {
      if (index > 0) fragments.push(",");
      writeCanonicalJson(value[index], fragments);
    }
    fragments.push("]");
    return;
  }
  if (value !== null && typeof value === "object") {
    fragments.push("{");
    const entries = Object.entries(value).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    for (let index = 0; index < entries.length; index += 1) {
      if (index > 0) fragments.push(",");
      const entry = entries[index]!;
      fragments.push(JSON.stringify(entry[0]), ":");
      writeCanonicalJson(entry[1], fragments);
    }
    fragments.push("}");
    return;
  }
  fragments.push(JSON.stringify(value) ?? "null");
}

/**
 * Deterministic canonical JSON matching the server's `canonicalJson(jsonWire([operation, input]))`.
 * Normalizes `Date` via `toJSON()`, drops `undefined` object keys, and sorts keys lexicographically.
 */
export function canonicalMutationJson(
  operation: string,
  input: OperationWireValue,
): string {
  // oxlint-disable-next-line unicorn/prefer-structured-clone -- JSON wire normalization matches server jsonWire()
  const wire: unknown = JSON.parse(JSON.stringify([operation, input]));
  const fragments: string[] = [];
  writeCanonicalJson(wire, fragments);
  return fragments.join("");
}

/** Deterministic SHA-256 fingerprint for `(operation, input)`. */
export function mutationPayloadHash(
  operation: string,
  input: OperationWireValue,
): string {
  return sha256HexSync(canonicalMutationJson(operation, input));
}

/** True when an operation input explicitly requests a non-mutating dry run. */
export function isDryRunInput(input: OperationWireValue): boolean {
  return (
    typeof input === "object" &&
    input !== null &&
    !Array.isArray(input) &&
    !(input instanceof Date) &&
    "dryRun" in input &&
    input.dryRun === true
  );
}

/**
 * Meal/diary mutations accept an input-embedded `idempotencyKey` that the
 * server requires to match any supplied `Idempotency-Key` header.
 */
export function embeddedInputIdempotencyKey(
  operation: string,
  input: OperationWireValue,
): string | undefined {
  if (!/^(?:meal|diary)\./u.test(operation)) return undefined;
  if (
    typeof input !== "object" ||
    input === null ||
    Array.isArray(input) ||
    input instanceof Date ||
    !("idempotencyKey" in input)
  )
    return undefined;
  const raw = input.idempotencyKey;
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function createMemoryStorage(): MutationAttemptStorage {
  const entries = new Map<string, string>();
  return {
    get length() {
      return entries.size;
    },
    key(index: number) {
      return [...entries.keys()][index] ?? null;
    },
    getItem(key: string) {
      return entries.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      entries.set(key, value);
    },
    removeItem(key: string) {
      entries.delete(key);
    },
  };
}

function isStorageLike(value: unknown): value is MutationAttemptStorage {
  if (typeof value !== "object" || value === null) return false;
  return (
    "getItem" in value &&
    typeof value.getItem === "function" &&
    "setItem" in value &&
    typeof value.setItem === "function" &&
    "removeItem" in value &&
    typeof value.removeItem === "function" &&
    "key" in value &&
    typeof value.key === "function" &&
    "length" in value &&
    typeof value.length === "number"
  );
}

function getGlobalStorage(
  name: "localStorage" | "sessionStorage",
): MutationAttemptStorage | null {
  try {
    // Avoid touching Node's built-in unconfigured localStorage getter outside
    // a browser environment while still honoring stubbed globals in Node tests.
    if (typeof window === "undefined") {
      const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
      if (!descriptor || !("value" in descriptor)) return null;
      return isStorageLike(descriptor.value) ? descriptor.value : null;
    }
    const candidate = window[name];
    return isStorageLike(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

function defaultMintAttemptId(): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (uuid) return uuid;
  return `att-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

function storageKeyFor(
  actorScope: string,
  operation: string,
  payloadHash: string,
): string {
  const normalizedScope = actorScope.trim() || ANONYMOUS_ACTOR_SCOPE;
  return `${MUTATION_ATTEMPT_STORAGE_PREFIX}${encodeURIComponent(normalizedScope)}:${operation}:${payloadHash}`;
}

function parseRecord(raw: string | null): MutationAttemptRecord | null {
  if (!raw) return null;
  try {
    const parsed = mutationAttemptRecordSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function listPrefixedKeys(storage: MutationAttemptStorage): string[] {
  const keys: string[] = [];
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (key?.startsWith(MUTATION_ATTEMPT_STORAGE_PREFIX)) {
      keys.push(key);
    }
  }
  return keys;
}

function getNavigatorLocks(): WebLocksLike | null {
  try {
    const candidate = globalThis.navigator?.locks;
    if (
      candidate &&
      typeof candidate === "object" &&
      typeof candidate.request === "function"
    ) {
      return candidate;
    }
    return null;
  } catch {
    return null;
  }
}

let activeActorScope: string | null = null;

/**
 * Bind the active browser user ID to scope persisted mutation attempt keys per
 * actor without adding any cookies. No-op during SSR so isolate memory never
 * leaks across requests.
 */
export function setMutationAttemptActorScope(userId: string | null): void {
  if (typeof window === "undefined") return;
  const trimmed = userId?.trim();
  activeActorScope = trimmed && trimmed.length > 0 ? trimmed : null;
}

export function getMutationAttemptActorScope(): string {
  return typeof window === "undefined"
    ? ANONYMOUS_ACTOR_SCOPE
    : (activeActorScope ?? ANONYMOUS_ACTOR_SCOPE);
}

export function isKnownActorScope(scope: string): boolean {
  return scope.length > 0 && scope !== ANONYMOUS_ACTOR_SCOPE;
}

interface MutationAttemptStore {
  begin(
    operation: string,
    input: OperationWireValue,
    expectedActorScope?: string,
  ): MutationAttemptHandle;
  acquire(
    operation: string,
    input: OperationWireValue,
    expectedActorScope?: string,
  ): Promise<MutationAttemptHandle>;
  get(
    operation: string,
    input: OperationWireValue,
  ): MutationAttemptRecord | null;
  clear(operation: string, input: OperationWireValue): void;
  reset(): void;
}

type SharedAttemptState = {
  count: number;
  settled: boolean;
  uncertain: boolean;
};

export function createMutationAttemptStore(
  options: MutationAttemptStoreOptions = {},
): MutationAttemptStore {
  const now = options.now ?? (() => Date.now());
  const ttlMs = options.ttlMs ?? DEFAULT_MUTATION_ATTEMPT_TTL_MS;
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_MUTATION_ATTEMPTS;
  const mintAttemptId = options.mintAttemptId ?? defaultMintAttemptId;
  const getActorScope = options.getActorScope ?? getMutationAttemptActorScope;
  const settleAfterWrite =
    options.settleAfterWrite ?? (() => Promise.resolve());
  const memoryFallback = createMemoryStorage();
  const activeAttempts = new Map<string, SharedAttemptState>();
  const deferredConfirmations = new Map<string, string>();

  const candidateStorages = (): MutationAttemptStorage[] => {
    if (options.storage) return [options.storage, memoryFallback];
    const storages: MutationAttemptStorage[] = [];
    const local = getGlobalStorage("localStorage");
    if (local) storages.push(local);
    const session = getGlobalStorage("sessionStorage");
    if (session && session !== local) storages.push(session);
    storages.push(memoryFallback);
    return storages;
  };

  const withStorageLock = async <T>(fn: () => Promise<T> | T): Promise<T> => {
    const locks =
      options.locks !== undefined ? options.locks : getNavigatorLocks();
    if (!locks) return await fn();
    return await locks.request(STORE_LOCK_NAME, fn);
  };

  const assertActorScope = (expectedActorScope: string): void => {
    if (getActorScope() !== expectedActorScope) {
      throw new OperationError({
        code: "FORBIDDEN",
        reason: "RUN_OPERATION_ACTOR_MISMATCH",
        message:
          "The active signed-in member changed before this mutation attempt could start.",
      });
    }
  };

  const isExpired = (record: MutationAttemptRecord, timestamp: number) =>
    timestamp - record.updatedAt > ttlMs;

  const readRecord = (
    storage: MutationAttemptStorage,
    storageKey: string,
    timestamp: number,
  ): MutationAttemptRecord | null => {
    const raw = storage.getItem(storageKey);
    if (raw === null) return null;
    const record = parseRecord(raw);
    if (!record || isExpired(record, timestamp)) {
      storage.removeItem(storageKey);
      return null;
    }
    return record;
  };

  const findRecordWithStorage = (
    storageKey: string,
    timestamp: number,
  ): {
    storage: MutationAttemptStorage;
    record: MutationAttemptRecord;
  } | null => {
    let found: {
      storage: MutationAttemptStorage;
      record: MutationAttemptRecord;
    } | null = null;
    for (const storage of candidateStorages()) {
      try {
        const record = readRecord(storage, storageKey, timestamp);
        if (!record) continue;
        if (!found) {
          found = { storage, record };
          continue;
        }
        // Tier priority still chooses the owner if another attempt replaced it.
        // A failed in-place write can leave several revisions of that owner.
        if (record.attemptId !== found.record.attemptId) continue;
        const previous = found.record;
        // Keep the primary tier as the write target so it can catch up when
        // writable again. Other tabs may not have access to the fallback.
        found.record = {
          ...previous,
          updatedAt: Math.max(previous.updatedAt, record.updatedAt),
          dispatchCount: Math.max(previous.dispatchCount, record.dispatchCount),
          status: record.status === "uncertain" ? "uncertain" : previous.status,
        };
      } catch {
        // SILENT: inaccessible storage falls through to the next tier (sessionStorage -> memory).
        continue;
      }
    }
    return found;
  };

  const findRecord = (
    storageKey: string,
    timestamp: number,
  ): MutationAttemptRecord | null =>
    findRecordWithStorage(storageKey, timestamp)?.record ?? null;

  /** Remove only corrupt or TTL-expired records, preserving all live attempts. */
  const pruneExpiredEntries = (
    storage: MutationAttemptStorage,
    timestamp: number,
  ): number => {
    let removed = 0;
    for (const key of listPrefixedKeys(storage)) {
      const raw = storage.getItem(key);
      if (raw === null) continue;
      const record = parseRecord(raw);
      if (!record || isExpired(record, timestamp)) {
        storage.removeItem(key);
        removed += 1;
      }
    }
    return removed;
  };

  const countLiveOtherEntries = (
    storage: MutationAttemptStorage,
    timestamp: number,
    excludeKey: string,
  ): number => {
    let count = 0;
    for (const key of listPrefixedKeys(storage)) {
      if (key === excludeKey) continue;
      if (readRecord(storage, key, timestamp)) count += 1;
    }
    return count;
  };

  /**
   * Persist `record` into the first writable storage tier. At the entry cap or
   * on `QuotaExceededError`, reclaim ONLY expired/corrupt entries and spill new
   * attempts to the next tier (`sessionStorage` -> in-memory) rather than
   * deleting live unresolved attempts of other operations.
   */
  const writeRecord = (
    storageKey: string,
    record: MutationAttemptRecord,
    timestamp: number,
    preferredStorage?: MutationAttemptStorage,
  ): void => {
    const serialized = JSON.stringify(record);
    const candidates = candidateStorages();
    const ordered = preferredStorage
      ? [
          preferredStorage,
          ...candidates.filter((storage) => storage !== preferredStorage),
        ]
      : candidates;
    for (const storage of ordered) {
      try {
        pruneExpiredEntries(storage, timestamp);
        const isInPlaceUpdate = storage.getItem(storageKey) !== null;
        if (
          storage !== memoryFallback &&
          !isInPlaceUpdate &&
          countLiveOtherEntries(storage, timestamp, storageKey) >= maxEntries
        ) {
          continue;
        }
        try {
          storage.setItem(storageKey, serialized);
          return;
        } catch {
          // SILENT: on QuotaExceededError only reclaim expired/corrupt entries; never delete live attempts of other operations, spill to next tier instead.
          const freed = pruneExpiredEntries(storage, timestamp);
          if (freed > 0) {
            storage.setItem(storageKey, serialized);
            return;
          }
        }
      } catch {
        // SILENT: storage write failure falls through to sessionStorage / in-memory fallback.
        continue;
      }
    }
  };

  /**
   * Cross-tab compare-and-swap update: derive the transition from storage
   * ONLY if our `attemptId` still owns `storageKey`. If another tab confirmed
   * (removed) it or superseded it with a newer `attemptId`, leave storage alone.
   */
  const updateOwnedRecord = (
    storageKey: string,
    expectedAttemptId: string,
    timestamp: number,
    transition: (live: MutationAttemptRecord) => MutationAttemptRecord,
  ): void => {
    const found = findRecordWithStorage(storageKey, timestamp);
    if (!found || found.record.attemptId !== expectedAttemptId) {
      return;
    }
    writeRecord(storageKey, transition(found.record), timestamp, found.storage);
  };

  const removeIfAttemptMatches = (
    storageKey: string,
    attemptId: string,
  ): { error: unknown } | undefined => {
    let removalFailure: { error: unknown } | undefined;
    for (const storage of candidateStorages()) {
      let record: MutationAttemptRecord | null;
      try {
        record = parseRecord(storage.getItem(storageKey));
      } catch {
        // SILENT: skip inaccessible storage and keep cleaning fallback tiers.
        continue;
      }
      if (record?.attemptId !== attemptId) continue;
      try {
        storage.removeItem(storageKey);
      } catch (error) {
        removalFailure ??= { error };
      }
    }
    return removalFailure;
  };

  const decrementInFlight = (attemptId: string): number => {
    const shared = activeAttempts.get(attemptId);
    if (!shared) return 0;
    shared.count = Math.max(0, shared.count - 1);
    if (shared.count === 0) {
      activeAttempts.delete(attemptId);
    }
    return shared.count;
  };

  const beginSynchronized = (
    operation: string,
    input: OperationWireValue,
    expectedActorScope?: string,
  ): MutationAttemptHandle => {
    const actorScope = expectedActorScope ?? getActorScope();
    if (expectedActorScope !== undefined) {
      assertActorScope(expectedActorScope);
    }
    const payloadHash = mutationPayloadHash(operation, input);
    const storageKey = storageKeyFor(actorScope, operation, payloadHash);
    const confirmed = deferredConfirmations.get(storageKey);
    if (confirmed) {
      const failure = removeIfAttemptMatches(storageKey, confirmed);
      if (failure) throw failure.error;
      deferredConfirmations.delete(storageKey);
    }
    const timestamp = now();
    const existingEntry = findRecordWithStorage(storageKey, timestamp);
    const existing = existingEntry?.record ?? null;
    const reused = existing !== null;
    // Any record resumed from a prior session/tab (including `"pending"` left
    // behind by a crash) or already marked `"uncertain"` is unresolved.
    const resumedFromOutsideTab =
      existing !== null && !activeAttempts.has(existing.attemptId);
    const initiallyUnresolved =
      existing?.status === "uncertain" || resumedFromOutsideTab;
    const current: MutationAttemptRecord = existing
      ? {
          ...existing,
          status: initiallyUnresolved ? "uncertain" : "pending",
          updatedAt: Math.max(timestamp, existing.updatedAt),
          dispatchCount: existing.dispatchCount + 1,
        }
      : {
          attemptId: mintAttemptId(),
          operation,
          payloadHash,
          status: "pending",
          createdAt: timestamp,
          updatedAt: timestamp,
          dispatchCount: 1,
        };

    writeRecord(storageKey, current, timestamp, existingEntry?.storage);
    let shared = activeAttempts.get(current.attemptId);
    if (!shared) {
      shared = { count: 0, settled: false, uncertain: initiallyUnresolved };
      activeAttempts.set(current.attemptId, shared);
    } else if (initiallyUnresolved) {
      shared.uncertain = true;
    }
    shared.count += 1;
    const sharedState = shared;

    let released = false;

    const persistUncertainLocked = () => {
      if (sharedState.settled) return;
      const uncertainTime = now();
      updateOwnedRecord(
        storageKey,
        current.attemptId,
        uncertainTime,
        (live) => ({
          ...live,
          status: "uncertain",
          updatedAt: Math.max(uncertainTime, live.updatedAt),
        }),
      );
    };

    return {
      attemptId: current.attemptId,
      payloadHash,
      actorScope,
      reused,
      wasUncertain: sharedState.uncertain,
      async pauseForRetry() {
        if (released) return;
        sharedState.uncertain = true;
        await withStorageLock(() => {
          persistUncertainLocked();
        });
      },
      async noteRetry() {
        if (released || sharedState.settled) return;
        await withStorageLock(() => {
          if (sharedState.settled) return;
          const retryTime = now();
          updateOwnedRecord(
            storageKey,
            current.attemptId,
            retryTime,
            (live) => ({
              ...live,
              status: sharedState.uncertain ? "uncertain" : live.status,
              updatedAt: Math.max(retryTime, live.updatedAt),
              dispatchCount: live.dispatchCount + 1,
            }),
          );
        });
      },
      async markUncertain() {
        if (released) return;
        released = true;
        sharedState.uncertain = true;
        try {
          await withStorageLock(() => {
            persistUncertainLocked();
          });
        } finally {
          decrementInFlight(current.attemptId);
        }
      },
      async confirm() {
        if (released) return;
        released = true;
        sharedState.settled = true;
        try {
          await withStorageLock(() => {
            const failure = removeIfAttemptMatches(
              storageKey,
              current.attemptId,
            );
            if (failure) throw failure.error;
          });
        } catch (error) {
          // Retry the guarded removal before reusing this storage slot.
          deferredConfirmations.set(storageKey, current.attemptId);
          throw error;
        } finally {
          decrementInFlight(current.attemptId);
        }
      },
      async clear() {
        if (released) return;
        released = true;
        let decremented = false;
        try {
          await withStorageLock(() => {
            const remaining = decrementInFlight(current.attemptId);
            decremented = true;
            if (sharedState.settled) return;
            const live = findRecord(storageKey, now());
            const storedUncertain =
              live?.attemptId === current.attemptId &&
              live.status === "uncertain";
            if (sharedState.uncertain || storedUncertain) {
              sharedState.uncertain = true;
              persistUncertainLocked();
              return;
            }
            // Leave storage untouched while a sibling handle sharing this attemptId is still in flight.
            if (remaining > 0) return;
            sharedState.settled = true;
            removeIfAttemptMatches(storageKey, current.attemptId);
          });
        } finally {
          if (!decremented) decrementInFlight(current.attemptId);
        }
      },
      release() {
        if (released) return;
        released = true;
        decrementInFlight(current.attemptId);
      },
    };
  };

  return {
    begin(operation, input, expectedActorScope) {
      return beginSynchronized(operation, input, expectedActorScope);
    },

    async acquire(operation, input, expectedActorScope) {
      const boundActorScope = expectedActorScope ?? getActorScope();
      const payloadHash = mutationPayloadHash(operation, input);
      const storageKey = storageKeyFor(boundActorScope, operation, payloadHash);
      const locks =
        options.locks !== undefined ? options.locks : getNavigatorLocks();
      if (locks) {
        return await withStorageLock(() => {
          assertActorScope(boundActorScope);
          return beginSynchronized(operation, input, boundActorScope);
        });
      }
      // Lockless fallback: write our record, yield to let a concurrent writer
      // settle, then re-read and adopt the winning attemptId if another tab won.
      assertActorScope(boundActorScope);
      const handle = beginSynchronized(operation, input, boundActorScope);
      if (!handle.reused) {
        await settleAfterWrite();
        if (getActorScope() !== boundActorScope) {
          await handle.clear();
          assertActorScope(boundActorScope);
        }
        const winner = findRecord(storageKey, now());
        if (winner && winner.attemptId !== handle.attemptId) {
          handle.release();
          assertActorScope(boundActorScope);
          return beginSynchronized(operation, input, boundActorScope);
        }
      }
      return handle;
    },

    get(operation, input) {
      const payloadHash = mutationPayloadHash(operation, input);
      const storageKey = storageKeyFor(getActorScope(), operation, payloadHash);
      const timestamp = now();
      return findRecord(storageKey, timestamp);
    },

    clear(operation, input) {
      const payloadHash = mutationPayloadHash(operation, input);
      const storageKey = storageKeyFor(getActorScope(), operation, payloadHash);
      for (const storage of candidateStorages()) {
        try {
          storage.removeItem(storageKey);
        } catch {
          // SILENT: inaccessible storage is skipped while clearing fallback tiers.
          continue;
        }
      }
    },

    reset() {
      activeAttempts.clear();
      deferredConfirmations.clear();
      for (const storage of candidateStorages()) {
        try {
          for (const key of listPrefixedKeys(storage)) {
            storage.removeItem(key);
          }
        } catch {
          // SILENT: inaccessible storage is skipped while resetting fallback tiers.
          continue;
        }
      }
    },
  };
}

const defaultStore = createMutationAttemptStore();

export const acquireMutationAttempt = (
  operation: string,
  input: OperationWireValue,
  expectedActorScope?: string,
) => defaultStore.acquire(operation, input, expectedActorScope);

export const getMutationAttempt = (
  operation: string,
  input: OperationWireValue,
) => defaultStore.get(operation, input);

export const resetMutationAttemptStore = () => {
  activeActorScope = null;
  defaultStore.reset();
};
