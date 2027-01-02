import type { R2Bucket } from "@cloudflare/workers-types";
import {
  type AiAvoidedUsage,
  aiAvoidedUsageSchema,
} from "@cubby/schemas/values/ai/pricing";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { Effect, Schedule } from "effect";
import { z } from "zod";

import type { UnparsedError } from "~/lib/error-utils";
import type { AiChatRequest } from "~/server/ai/policy/feature-identity";
import { getAiResponseCacheNamespace, getMediaBucket } from "~/server/cf-env";
import { inWorkContext, WorkDeferredError } from "~/server/errors/work-errors";
import {
  call,
  leased,
  type Rejection,
  runEffect,
  Thrown,
  Wave,
} from "~/server/lib/effect-runtime";
import { jsonWire } from "~/server/lib/json-wire";
import { createLogger } from "~/server/observability/log";

import {
  AI_RESPONSE_CACHE_BATCH_SIZE,
  type CacheClaim,
} from "./response-cache-rpc";

const log = createLogger("ai-response-cache");

const LEASE_MS = 90_000;
const WAIT_DEADLINE_MS = 5 * 60_000;
// Long enough for a held lease to publish before the page runs again.
const DEFER_MS = 15_000;
const PUBLISH_ATTEMPTS = 3;
// Below the 32 MiB Durable Object RPC message bound; the shard stores larger
// values than one SQLite row across chunk rows.
const MAX_VALUE_BYTES = 16_000_000;
const MAX_LOCAL_ENTRIES = 512;
// Holds one answer at MAX_VALUE_BYTES: UTF-8 never has fewer bytes than UTF-16 units.
const MAX_UNWRITTEN_CHARS = 16_000_000;
/**
 * With an available R2 binding, payloads above 32 KiB offload to immutable versioned R2 blobs under
 * `ai-response-cache/` (outside `cubby/` so they never trigger media R2 events
 * or AI Search; listed in `docs/runbooks/recover-r2-orphans.md`), leaving only
 * a compact `r2:<key>:<sha256>` pointer in DO SQLite.
 */
export const AI_RESPONSE_CACHE_R2_PREFIX = "ai-response-cache";
export const R2_OFFLOAD_THRESHOLD_BYTES = 32 * 1024;
const R2_POINTER_PREFIX = "r2:";
const R2_POINTER_PATTERN =
  /^r2:(ai-response-cache\/[A-Za-z0-9._/-]+):([0-9a-f]{64})$/u;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

export function parseR2CachePointer(
  value: string,
): { key: string; sha256: string } | null {
  if (!value.startsWith(R2_POINTER_PREFIX)) return null;
  const match = R2_POINTER_PATTERN.exec(value);
  if (!match) return null;
  const key = match[1]!;
  if (key.split("/").includes("..")) return null;
  return { key, sha256: match[2]! };
}

function r2ReadBucket(): R2Bucket | undefined {
  const bucket = getMediaBucket();
  return bucket && typeof bucket.get === "function" ? bucket : undefined;
}

function r2OffloadBucket(): R2Bucket | undefined {
  if (!getAiResponseCacheNamespace()) return undefined;
  const bucket = r2ReadBucket();
  return bucket &&
    typeof bucket.put === "function" &&
    typeof bucket.head === "function"
    ? bucket
    : undefined;
}

async function uploadR2CacheBlob(
  bucket: R2Bucket,
  cacheKey: string,
  bytes: Uint8Array,
): Promise<{ pointer: string; objectKey: string }> {
  const sha256 = await sha256Hex(bytes);
  const objectKey = `${AI_RESPONSE_CACHE_R2_PREFIX}/${cacheKey}/${crypto.randomUUID()}.json`;
  const uploaded = await bucket.put(objectKey, bytes, {
    httpMetadata: { contentType: "application/json; charset=utf-8" },
    sha256,
    customMetadata: { cacheKey, sha256 },
  });
  if (!uploaded || uploaded.size !== bytes.byteLength) {
    throw new Error(
      `R2 upload verification failed for AI response cache key ${objectKey}.`,
    );
  }
  const verified = await bucket.head(objectKey);
  if (!verified || verified.size !== bytes.byteLength) {
    throw new Error(
      `R2 head verification failed for AI response cache key ${objectKey}.`,
    );
  }
  return {
    pointer: `${R2_POINTER_PREFIX}${objectKey}:${sha256}`,
    objectKey,
  };
}

async function resolveStoredValue(stored: string): Promise<string> {
  if (!stored.startsWith(R2_POINTER_PREFIX)) return stored;
  const pointer = parseR2CachePointer(stored);
  if (!pointer) {
    throw new Error("Malformed R2 pointer stored in AI response cache.");
  }
  const bucket = r2ReadBucket();
  if (!bucket) {
    throw new Error(
      `MEDIA_BUCKET is unavailable to read offloaded AI response cache blob ${pointer.key}.`,
    );
  }
  let object: Awaited<ReturnType<R2Bucket["get"]>>;
  try {
    object = await bucket.get(pointer.key);
  } catch (error) {
    throw new Error(
      `Failed to read offloaded AI response cache blob ${pointer.key}.`,
      { cause: error },
    );
  }
  if (!object) {
    throw new Error(
      `Offloaded AI response cache blob is unavailable: ${pointer.key}.`,
    );
  }
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await object.arrayBuffer());
  } catch (error) {
    throw new Error(
      `Failed to read body of offloaded AI response cache blob ${pointer.key}.`,
      { cause: error },
    );
  }
  const actualSha256 = await sha256Hex(bytes);
  if (actualSha256 !== pointer.sha256) {
    throw new Error(
      `Checksum mismatch for offloaded AI response cache blob ${pointer.key}.`,
    );
  }
  return utf8Decoder.decode(bytes);
}

async function prepareStoredPayload(
  cacheKey: string,
  value: string,
  bytes?: Uint8Array,
): Promise<{
  storedValue: string;
  uploaded?: { bucket: R2Bucket; objectKey: string };
}> {
  const encoded = bytes ?? utf8Encoder.encode(value);
  if (encoded.byteLength <= R2_OFFLOAD_THRESHOLD_BYTES) {
    return { storedValue: value };
  }
  const bucket = r2OffloadBucket();
  if (!bucket) {
    return { storedValue: value };
  }
  const { pointer, objectKey } = await uploadR2CacheBlob(
    bucket,
    cacheKey,
    encoded,
  );
  return { storedValue: pointer, uploaded: { bucket, objectKey } };
}

async function deleteUncommittedBlob(
  uploaded: { bucket: R2Bucket; objectKey: string } | undefined,
): Promise<void> {
  if (!uploaded || typeof uploaded.bucket.delete !== "function") return;
  try {
    await uploaded.bucket.delete(uploaded.objectKey);
  } catch (error) {
    log.warn("Failed to delete an uncommitted cache object", {
      key: uploaded.objectKey,
      error,
    });
  }
}

export type ApplicationCacheStatus = "hit" | "miss" | "none";
const jsonSchema = z.json();
type JsonValue = z.infer<typeof jsonSchema>;
export interface AiResponseCacheKeyInput {
  feature: string;
  model: string;
  promptVersion: string;
  input?: {
    state: string;
    questions: {
      selection: {
        type: "choice";
        instructions: string;
        criteria: Record<string, string>;
      };
    };
  };
  tier?: string;
  maxTokens?: number;
  effort?: string;
  /** The JSON Schema the provider is asked to answer with. */
  outputSchema?: object;
  embedding?: { text: string; dimensions: number };
  extraction?: {
    state: string;
    fields: Record<string, unknown>;
    images?: readonly (string | { content_type: string; base64: string })[];
  };
  request?: AiChatRequest;
}

interface CacheStore {
  readOrClaim(key: string, force: boolean): Promise<CacheClaim> | CacheClaim;
  readOrClaimMany(
    requests: readonly { key: string; force: boolean }[],
  ): Promise<CacheClaim[]> | CacheClaim[];
  renew(key: string, token: string): Promise<boolean> | boolean;
  publish(
    key: string,
    token: string,
    value: string,
  ): Promise<boolean> | boolean;
  release(key: string, token: string): Promise<void> | void;
}

type LocalRow = {
  value: string | null;
  token: string | null;
  leaseUntil: number;
};

class LocalCacheStore implements CacheStore {
  private rows = new Map<string, LocalRow>();

  readOrClaim(key: string, force: boolean) {
    const row = this.rows.get(key);
    const now = Date.now();
    if (row?.token && row.leaseUntil > now) return { kind: "busy" as const };
    if (!force && row?.value) return { kind: "hit" as const, value: row.value };
    const token = crypto.randomUUID();
    this.rows.set(key, {
      value: row?.value ?? null,
      token,
      leaseUntil: now + LEASE_MS,
    });
    while (this.rows.size > MAX_LOCAL_ENTRIES)
      this.rows.delete(this.rows.keys().next().value!);
    return { kind: "claimed" as const, token };
  }

  readOrClaimMany(requests: readonly { key: string; force: boolean }[]) {
    if (requests.length > AI_RESPONSE_CACHE_BATCH_SIZE)
      throw new Error(
        `AI response cache batch supports at most ${AI_RESPONSE_CACHE_BATCH_SIZE} keys, got ${requests.length}`,
      );
    return requests.map(({ key, force }) => this.readOrClaim(key, force));
  }

  renew(key: string, token: string) {
    const row = this.rows.get(key);
    if (row?.token !== token) return false;
    row.leaseUntil = Date.now() + LEASE_MS;
    return true;
  }

  publish(key: string, token: string, value: string) {
    const row = this.rows.get(key);
    if (!row) return false;
    if (row.token !== token) return row.value === value;
    this.rows.set(key, { value, token: null, leaseUntil: 0 });
    return true;
  }

  release(key: string, token: string) {
    const row = this.rows.get(key);
    if (row?.token !== token) return;
    if (row.value) row.token = null;
    else this.rows.delete(key);
  }
}

const localStore = new LocalCacheStore();

const ignoreUsage = () => undefined;

// Entries published before usage retention hold the bare answer. Entries do
// not expire, so both shapes stay readable; the marker key cannot occur in an
// answer, and a bare entry keeps its avoided usage unknown.
const ENTRY_MARKER = "$cubbyResponseCacheEntry";
const ENTRY_VERSION = 2;
const versionedEntrySchema = z.object({
  [ENTRY_MARKER]: z.literal(ENTRY_VERSION),
  value: jsonSchema,
  usage: aiAvoidedUsageSchema.nullable(),
});

function readEntry(stored: string): {
  value: JsonValue;
  usage: AiAvoidedUsage | null;
} {
  const value = jsonSchema.parse(JSON.parse(stored));
  const entry = versionedEntrySchema.safeParse(value);
  return entry.success
    ? { value: entry.data.value, usage: entry.data.usage }
    : { value, usage: null };
}

/** Every call that produced the answer; a hit avoids all of them. */
function sumUsage(usage: readonly AiAvoidedUsage[]): AiAvoidedUsage {
  const total = (key: keyof AiAvoidedUsage) =>
    usage.every((entry) => entry[key] == null)
      ? null
      : usage.reduce((sum, entry) => sum + (entry[key] ?? 0), 0);
  return {
    inputTokens: total("inputTokens"),
    outputTokens: total("outputTokens"),
    cacheReadTokens: total("cacheReadTokens"),
    cacheWriteTokens: total("cacheWriteTokens"),
  };
}

function canonical(value: JsonValue): JsonValue {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(canonical);
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, entry]) => [key, canonical(entry)]),
  );
}

export async function aiResponseCacheKey(
  input: AiResponseCacheKeyInput,
): Promise<string> {
  const payload = jsonSchema.parse(jsonWire(input));
  return sha256Hex(JSON.stringify(canonical({ version: 1, payload })));
}

const cacheShard = (key: string) =>
  `shard-${parseInt(key.slice(0, 2), 16) % 64}`;

function cacheStore(key: string): CacheStore {
  const namespace = getAiResponseCacheNamespace();
  return namespace ? namespace.getByName(cacheShard(key)) : localStore;
}

/** Collect the first lookup of each independent decision before reading bounded shard chunks. */
export class AiResponseCacheBatch {
  private owned = new Map<string, { token: string; done: Promise<void> }>();

  /** Only duplicates owned by this finite wave may wait inside a Job. */
  waitForOwned(key: string) {
    return this.owned.get(key)?.done;
  }

  own(key: string, token: string) {
    const completion = Promise.withResolvers<void>();
    this.owned.set(key, { token, done: completion.promise });
    return () => {
      if (this.owned.get(key)?.token === token) this.owned.delete(key);
      completion.resolve();
    };
  }

  /** One read per shard chunk answers every first lookup of the wave. */
  private readonly wave: Wave<{ key: string; force: boolean }, CacheClaim>;

  constructor(size: number) {
    this.wave = new Wave(
      "ai.cache.wave",
      size,
      (lookups) =>
        call(async () => {
          const claims = await cacheStore(lookups[0]!.key).readOrClaimMany(
            lookups,
          );
          if (claims.length !== lookups.length)
            throw new Error(
              `AI response cache returned ${claims.length} results for ${lookups.length} keys`,
            );
          return claims;
        }),
      {
        group: ({ key }) =>
          getAiResponseCacheNamespace() ? cacheShard(key) : "local",
        fits: (chunk) => chunk.length < AI_RESPONSE_CACHE_BATCH_SIZE,
      },
    );
  }

  ready(index: number) {
    this.wave.pass(index);
  }

  readOrClaim(index: number, key: string, force: boolean): Promise<CacheClaim> {
    return this.wave.isPreparing(index)
      ? this.wave.ask(index, { key, force })
      : Promise.resolve(cacheStore(key).readOrClaim(key, force));
  }
}

export async function withAiResponseCache<T>(args: {
  enabled: boolean;
  batch?: { batch: AiResponseCacheBatch; index: number };
  keyInput: AiResponseCacheKeyInput;
  force?: boolean;
  validate(value: JsonValue): T;
  /** `recordUsage` keeps the tokens this answer consumed with its entry. */
  compute(
    status: ApplicationCacheStatus,
    recordUsage: (usage: AiAvoidedUsage) => void,
  ): Promise<T>;
  /**
   * Runs for every answer served without `compute`, including a kept unwritten
   * one. `avoided` is null for entries published before usage was retained.
   */
  onHit?(durationMs: number, avoided: AiAvoidedUsage | null): Promise<void>;
  /** A batch may dispatch its owned misses while another request owns this key. */
  onWait?(): void;
}): Promise<T> {
  if (!args.enabled) {
    args.batch?.batch.ready(args.batch.index);
    return args.compute("none", ignoreUsage);
  }
  const key = await aiResponseCacheKey(args.keyInput);
  const store = cacheStore(key);
  const start = performance.now();
  /** Name how the answer was served; one served without `compute` is a hit. */
  const served = (outcome: string, avoided?: AiAvoidedUsage | null) =>
    Effect.annotateCurrentSpan({ outcome }).pipe(
      Effect.andThen(
        call(() =>
          avoided === undefined
            ? undefined
            : args.onHit?.(
                Math.max(0, Math.round(performance.now() - start)),
                avoided,
              ),
        ),
      ),
    );

  /**
   * The answer under this caller's claim: computed unless one was kept, then
   * written, with the lease held through both. A claim with no answer is
   * released. A claim whose answer was not written is left to expire, so
   * another isolate cannot pay for the same answer while this one can still
   * write it.
   */
  const answerUnder = (token: string) =>
    leased(
      15_000,
      call(() => store.renew(key, token)).pipe(
        Effect.tapError(({ thrown }) =>
          Effect.sync(() =>
            log.error("lease renewal failed", { error: thrown }),
          ),
        ),
      ),
      Effect.gen(function* () {
        const answer = yield* call(async () => {
          const kept = keptAnswer(key, args.validate);
          const usage: AiAvoidedUsage[] = [];
          const result = kept
            ? kept.result
            : args.validate(
                jsonSchema.parse(
                  await args.compute("miss", (recorded) =>
                    usage.push(recorded),
                  ),
                ),
              );
          const value = kept
            ? kept.value
            : JSON.stringify({
                [ENTRY_MARKER]: ENTRY_VERSION,
                value: result,
                usage: usage.length ? sumUsage(usage) : null,
              });
          const encoded = utf8Encoder.encode(value);
          const bytes = encoded.byteLength;
          if (bytes > MAX_VALUE_BYTES)
            throw new Error(
              `AI answer ${key} is ${bytes} bytes, above the ${MAX_VALUE_BYTES}-byte response cache bound; it was not stored.`,
            );
          return { result, value, encoded, kept };
        });
        const prepared = yield* call(() =>
          prepareStoredPayload(key, answer.value, answer.encoded),
        ).pipe(
          Effect.mapError(({ thrown }) => {
            log.error("r2 upload failed", { error: thrown });
            keepUnwritten(key, token, answer.value);
            return new Deferral(
              "The AI answer could not be offloaded to R2; a retry in this Worker writes it without another model call.",
              thrown,
            );
          }),
        );
        let claimExpired = false;
        yield* call(async () => {
          if (await store.publish(key, token, prepared.storedValue))
            return "published" as const;
          return confirmPublishedOrExpired(store, key, prepared.storedValue);
        }).pipe(
          Effect.retry(
            Schedule.recurs(PUBLISH_ATTEMPTS - 1).pipe(
              Schedule.addDelay(({ attempt }) => Effect.succeed(250 * attempt)),
            ),
          ),
          Effect.tap((outcome) => {
            if (outcome === "published") return Effect.void;
            claimExpired = true;
            // Never delete the R2 blob when the key is busy ("unknown"):
            // a forced claim keeps the prior committed pointer live until
            // its replacement publishes, so deleting on busy could destroy
            // a live answer.
            if (outcome !== "expired") return Effect.void;
            return Effect.promise(() =>
              deleteUncommittedBlob(prepared.uploaded),
            );
          }),
          Effect.filterOrFail(
            (outcome) => outcome === "published",
            () =>
              new Thrown(
                new Error(
                  "The cache claim expired before the answer was written.",
                ),
              ),
          ),
          Effect.mapError(({ thrown }) => {
            log.error("publish failed", { error: thrown });
            // Keep the verified pointer and token only when publish threw (the
            // blob was not deleted); on claim expiry the uncommitted blob was
            // deleted and the expired token must not be retried.
            keepUnwritten(
              key,
              claimExpired ? null : token,
              answer.value,
              claimExpired ? undefined : prepared.storedValue,
              claimExpired ? undefined : prepared.uploaded,
            );
            return new Deferral(
              "The AI answer was not written to the response cache; a retry in this Worker writes it without another model call.",
              thrown,
            );
          }),
        );
        return answer;
      }),
    ).pipe(
      Effect.tapErrorTag("Thrown", () =>
        Effect.promise(() => releaseClaim(store, key, token)),
      ),
    );

  const answered: Effect.Effect<T, Rejection> = Effect.gen(function* () {
    const recovered = yield* call(() =>
      publishUnwritten(store, key, args.validate),
    );
    if (recovered) {
      args.batch?.batch.ready(args.batch.index);
      yield* served("recovered", recovered.avoided);
      return recovered.result;
    }
    const deadline = Date.now() + WAIT_DEADLINE_MS;
    let force = !!args.force;
    while (Date.now() < deadline) {
      const claim = yield* call(() =>
        args.batch
          ? args.batch.batch.readOrClaim(args.batch.index, key, force)
          : store.readOrClaim(key, force),
      ).pipe(
        Effect.mapError(({ thrown }) => {
          log.error("lookup failed", { error: thrown });
          return new Deferral(
            "The AI response cache lookup failed; no uncached model call was placed.",
            thrown,
          );
        }),
      );
      if (claim.kind === "hit") {
        // An unavailable retained R2 blob is a retrieval failure and must NEVER
        // fall through to a forced claim or paid regeneration.
        const resolved = yield* call(() =>
          resolveStoredValue(claim.value),
        ).pipe(
          Effect.mapError(({ thrown }) => {
            log.error("r2 cache retrieval failed", { error: thrown });
            return new Deferral(
              "The retained AI response cache value is temporarily unavailable; no uncached model call was placed.",
              thrown,
            );
          }),
        );
        let result: T;
        let avoided: AiAvoidedUsage | null;
        try {
          const entry = readEntry(resolved);
          avoided = entry.usage;
          result = args.validate(entry.value);
        } catch (error) {
          // SILENT: A forced claim replaces an entry this code rejects.
          log.warn("entry rejected", { error });
          force = true;
          continue;
        }
        dropUnwritten(key);
        yield* served("hit", avoided);
        return result;
      }
      if (claim.kind === "busy") {
        args.onWait?.();
        force = false;
        // Let the owning question dispatch before awaiting a duplicate in this
        // wave. A sibling's completion is finite and needs no lease polling.
        const owned = args.batch?.batch.waitForOwned(key);
        if (owned) yield* Effect.promise(() => owned);
        else if (inWorkContext())
          return yield* Effect.fail(
            new Deferral(
              "Another request is computing this AI answer; deferring job page.",
            ),
          );
        else yield* Effect.sleep(250);
        continue;
      }
      const finish = args.batch?.batch.own(key, claim.token);
      return yield* answerUnder(claim.token).pipe(
        Effect.tap(({ kept }) => {
          dropUnwritten(key);
          return kept ? served("kept", kept.avoided) : served("miss");
        }),
        Effect.map(({ result }) => result),
        Effect.ensuring(Effect.sync(() => finish?.())),
      );
    }
    return yield* Effect.fail(
      new Deferral(
        `Another request was still computing this AI answer after ${WAIT_DEADLINE_MS / 60_000} minutes; no duplicate model call was placed.`,
      ),
    );
  });
  return runEffect(
    answered.pipe(
      Effect.withSpan("ai.cache", {
        attributes: {
          feature: args.keyInput.feature,
          model: args.keyInput.model,
        },
      }),
    ),
  );
}

/**
 * A wait whose diagnostic is fixed where its cause is known. A job
 * republishes its page after `until`; an interactive caller surfaces the
 * error. Either way the raw cause stays on its chain.
 */
class Deferral implements Rejection {
  readonly _tag = "Deferral";
  readonly thrown: WorkDeferredError;
  constructor(message: string, cause?: UnparsedError) {
    this.thrown = new WorkDeferredError(
      message,
      new Date(Date.now() + DEFER_MS),
      "provider_capacity",
    );
    if (cause !== undefined) this.thrown.cause = cause;
  }
}

/**
 * Confirm whether `storedValue` already committed before deleting an uploaded
 * R2 blob: an ambiguous RPC error after a committed DO publish makes a retried
 * `publish` return `false` because `claim_token` was already cleared. Returns
 * `"unknown"` when another caller holds an active lease (`busy`), because a
 * forced claim keeps the prior committed pointer live until its replacement
 * publishes and we must never delete a potentially live blob.
 */
async function confirmPublishedOrExpired(
  store: CacheStore,
  key: string,
  storedValue: string,
): Promise<"published" | "expired" | "unknown"> {
  const state = await store.readOrClaim(key, false);
  if (state.kind === "hit")
    return state.value === storedValue ? "published" : "expired";
  if (state.kind === "claimed") {
    await releaseClaim(store, key, state.token);
    return "expired";
  }
  return "unknown";
}

/**
 * Answers whose write failed, by key. A later call in this isolate writes
 * one instead of paying again; another isolate or a restart cannot see it.
 */
const unwritten = new Map<
  string,
  {
    token: string | null;
    value: string;
    storedValue?: string;
    uploaded?: { bucket: R2Bucket; objectKey: string };
  }
>();
let unwrittenChars = 0;

function dropUnwritten(key: string) {
  const kept = unwritten.get(key);
  if (!kept) return;
  unwritten.delete(key);
  unwrittenChars -= kept.value.length;
}

function keepUnwritten(
  key: string,
  token: string | null,
  value: string,
  storedValue?: string,
  uploaded?: { bucket: R2Bucket; objectKey: string },
) {
  dropUnwritten(key);
  unwritten.set(key, { token, value, storedValue, uploaded });
  unwrittenChars += value.length;
  // Oldest first, within the entry bound and about 32 MB of UTF-16.
  while (
    unwritten.size > MAX_LOCAL_ENTRIES ||
    unwrittenChars > MAX_UNWRITTEN_CHARS
  )
    dropUnwritten(unwritten.keys().next().value!);
}

function keptAnswer<T>(
  key: string,
  validate: (value: JsonValue) => T,
): {
  result: T;
  value: string;
  storedValue?: string;
  uploaded?: { bucket: R2Bucket; objectKey: string };
  avoided: AiAvoidedUsage | null;
} | null {
  const kept = unwritten.get(key);
  if (!kept) return null;
  try {
    const entry = readEntry(kept.value);
    return {
      result: validate(entry.value),
      value: kept.value,
      storedValue: kept.storedValue,
      uploaded: kept.uploaded,
      avoided: entry.usage,
    };
  } catch (error) {
    // SILENT: This caller's validation rejects the kept answer; it recomputes.
    log.warn("kept answer rejected", { error });
    dropUnwritten(key);
    return null;
  }
}

/** Writes a kept answer under the claim that produced it, while that lease lasts. */
async function publishUnwritten<T>(
  store: CacheStore,
  key: string,
  validate: (value: JsonValue) => T,
): Promise<{ result: T; avoided: AiAvoidedUsage | null } | null> {
  const entry = unwritten.get(key);
  const token = entry?.token;
  const kept = token ? keptAnswer(key, validate) : null;
  if (!token || !kept) return null;
  try {
    const prepared = kept.storedValue
      ? { storedValue: kept.storedValue, uploaded: kept.uploaded }
      : await prepareStoredPayload(key, kept.value);
    if (entry && prepared.storedValue !== entry.storedValue) {
      entry.storedValue = prepared.storedValue;
      entry.uploaded = prepared.uploaded;
    }
    const outcome = (await store.publish(key, token, prepared.storedValue))
      ? ("published" as const)
      : await confirmPublishedOrExpired(store, key, prepared.storedValue);
    if (outcome !== "published") {
      if (outcome === "expired") {
        await deleteUncommittedBlob(prepared.uploaded);
      }
      if (entry && unwritten.get(key) === entry) {
        entry.token = null;
        entry.storedValue = undefined;
        entry.uploaded = undefined;
      }
      return null;
    }
  } catch (error) {
    // SILENT: The normal claim path retries the write once it reclaims the key.
    log.error("kept answer publish failed", { error });
    return null;
  }
  dropUnwritten(key);
  return { result: kept.result, avoided: kept.avoided };
}

async function releaseClaim(store: CacheStore, key: string, token: string) {
  await Promise.resolve()
    .then(() => store.release(key, token))
    .catch((error: unknown) => {
      // SILENT: Preserve the call's outcome; the lease still expires.
      log.error("claim release failed", { error });
    });
}
