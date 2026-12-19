import {
  displayCoverField,
  displayImagesField,
} from "@cubby/schemas/display-images";
import {
  type Entity,
  entityRefKey,
  entitySchema,
  type EntityRef,
} from "@cubby/schemas/entity";
import {
  ID_CHUNK_SIZE,
  type EntityDisplayImagesOutput,
} from "@cubby/schemas/entity-media";
import { fieldEnvelopeFor, fieldValueOf } from "@cubby/schemas/field-envelope";
import {
  imageUrlSummary,
  type ImageUrlSummary,
} from "@cubby/schemas/image-summary";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import {
  type QueryClient,
  type UseQueryResult,
  useQueries,
  useQueryClient,
} from "@tanstack/react-query";
import { chunk, uniqBy } from "es-toolkit";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useLayoutEffect,
  useSyncExternalStore,
  useRef,
  useState,
} from "react";

import { entityMedia } from "~/integrations/tanstack-query/generated/domains/entityMedia.gen";

export type EntityDisplayImageMap = EntityDisplayImagesOutput;
export type EntityDisplayImagesQueryOptions =
  typeof entityMedia.displayImages.queryOptions;

// Exhaustive static table kept out of `@cubby/schemas/entity-manifest` so the
// app entry bundle never pulls in `entity-kernel-facts.gen.ts`. Verified against
// `imageDisplayPolicy` + `shortcodeEntities` in `entity-display-images.unit.test.tsx`.
const DISPLAY_IMAGE_SUPPORTED = {
  product: true,
  recipe: true,
  ingredient: true,
  cookbook: true,
  location: true,
  inventory: true,
  meal: true,
  ledgerParty: true,
  ledgerTransfer: false,
  project: true,
  task: true,
  vendor: true,
  purchase: true,
  financialAccount: true,
  financialTransaction: true,
  expense: true,
  "usda-food": false,
  image: false,
  planting: true,
  gardenEntry: true,
  vendorAccount: true,
  productCategory: true,
  run: true,
  device: true,
  deviceInstall: true,
  plant: true,
  spendingCategory: false,
  email: false,
  imageJob: true,
  sourceTransactionRecord: true,
  transactionImport: false,
  shipment: true,
  shopOrder: true,
  wishlistItem: true,
  artist: false,
  place: false,
  outing: false,
} satisfies Record<Entity, boolean>;

/**
 * Whether the server display-image resolver can ever produce an image for
 * `entity`. Media-less entities resolve to `null` immediately without issuing
 * an `entityMedia.displayImages` RPC.
 */
export function entitySupportsDisplayImage(entity: Entity): boolean {
  return DISPLAY_IMAGE_SUPPORTED[entity];
}

const DISPLAY_IMAGES_OPERATION = entityMedia.displayImages.id;

const activeSeededByClient = new WeakMap<
  QueryClient,
  Set<EntityDisplayImageMap>
>();

function registerSeededMap(
  client: QueryClient,
  map: EntityDisplayImageMap,
): () => void {
  let set = activeSeededByClient.get(client);
  if (!set) {
    set = new Set();
    activeSeededByClient.set(client, set);
  }
  set.add(map);
  return () => {
    set.delete(map);
    if (set.size === 0) activeSeededByClient.delete(client);
  };
}

function sameImageSummary(
  a: ImageUrlSummary | null | undefined,
  b: ImageUrlSummary | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.url !== b.url) return false;
  if (a.representations === b.representations) return true;
  if (!a.representations || !b.representations) return false;
  const keysA = Object.keys(a.representations);
  const keysB = Object.keys(b.representations);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (
      a.representations[key as keyof typeof a.representations] !==
      b.representations[key as keyof typeof b.representations]
    ) {
      return false;
    }
  }
  return true;
}

function queryRefKeys(queryKey: readonly unknown[]): string[] {
  const payload = queryKey[2];
  if (
    !payload ||
    typeof payload !== "object" ||
    !("input" in payload) ||
    !payload.input ||
    typeof payload.input !== "object" ||
    !("refs" in payload.input) ||
    !Array.isArray(payload.input.refs)
  ) {
    return [];
  }
  const keys: string[] = [];
  for (const ref of payload.input.refs) {
    if (
      ref &&
      typeof ref === "object" &&
      "entityKind" in ref &&
      "entityId" in ref &&
      typeof ref.entityKind === "string" &&
      typeof ref.entityId === "string"
    ) {
      keys.push(entityDisplayImageKey(ref as EntityRef));
    }
  }
  return keys;
}

function readRegisteredSeed(
  client: QueryClient,
  key: string,
): { found: true; value: ImageUrlSummary | null } | { found: false } {
  const seededMaps = activeSeededByClient.get(client);
  if (!seededMaps) return { found: false };
  let found = false;
  let value: ImageUrlSummary | null = null;
  for (const map of seededMaps) {
    if (!Object.hasOwn(map, key)) continue;
    const candidate = map[key] ?? null;
    if (!found || (value === null && candidate !== null)) {
      value = candidate;
      found = true;
    }
  }
  return found ? { found: true, value } : { found: false };
}

function syncSeededImagesToQueryCache(
  client: QueryClient,
  previous: EntityDisplayImageMap,
  next: EntityDisplayImageMap | undefined,
) {
  const updated = new Map<string, ImageUrlSummary | null>();
  const removed = new Set<string>();
  const nextMap = next ?? EMPTY_IMAGES;
  for (const [key, value] of Object.entries(nextMap)) {
    if (
      !Object.hasOwn(previous, key) ||
      !sameImageSummary(previous[key], value)
    ) {
      updated.set(key, value ?? null);
    }
  }
  for (const key of Object.keys(previous)) {
    if (!Object.hasOwn(nextMap, key)) removed.add(key);
  }
  if (updated.size === 0 && removed.size === 0) return;

  for (const query of client.getQueryCache().findAll({
    predicate: (candidate) =>
      candidate.meta?.operation === DISPLAY_IMAGES_OPERATION,
  })) {
    const data = query.state.data as EntityDisplayImageMap | undefined;
    const keysInQuery = new Set([
      ...(data && typeof data === "object" ? Object.keys(data) : []),
      ...queryRefKeys(query.queryKey),
    ]);
    let hasRemoved = false;
    for (const key of removed) {
      if (keysInQuery.has(key)) {
        hasRemoved = true;
        break;
      }
    }
    if (hasRemoved) {
      // oxlint-disable-next-line eslint/no-restricted-properties -- display-image seed sync invalidates only the exact sibling query whose seed vanished.
      void client.invalidateQueries({ queryKey: query.queryKey, exact: true });
      continue;
    }
    if (!data || typeof data !== "object" || query.state.isInvalidated)
      continue;
    let changed = false;
    for (const [key, value] of updated) {
      if (Object.hasOwn(data, key) && !sameImageSummary(data[key], value)) {
        changed = true;
        break;
      }
    }
    if (!changed) continue;
    client.setQueryData<EntityDisplayImageMap>(query.queryKey, (existing) => {
      if (!existing) return existing;
      let patch: EntityDisplayImageMap | undefined;
      for (const [key, value] of updated) {
        if (
          Object.hasOwn(existing, key) &&
          !sameImageSummary(existing[key], value)
        ) {
          patch ??= { ...existing };
          patch[key] = value;
        }
      }
      return patch ?? existing;
    });
  }
}

type ImageWaiter = {
  refs: readonly EntityRef[];
  strong: boolean;
  done: (images: EntityDisplayImageMap) => void;
  fail: (error: unknown) => void;
};

let imageWaiters: ImageWaiter[] = [];
let imageFlushScheduled = false;

function flushDisplayImages() {
  imageFlushScheduled = false;
  const waiters = imageWaiters;
  imageWaiters = [];
  const unique = new Map<string, EntityRef>();
  for (const waiter of waiters)
    for (const ref of waiter.refs) unique.set(entityDisplayImageKey(ref), ref);
  const strong = waiters.some((waiter) => waiter.strong);
  const readOf = new Map<string, Promise<EntityDisplayImageMap>>();
  for (const refs of chunk([...unique.values()], ID_CHUNK_SIZE)) {
    const read = entityMedia.displayImages.call(
      { refs },
      strong ? { batch: false, consistency: "strong" } : { batch: false },
    );
    for (const ref of refs) readOf.set(entityDisplayImageKey(ref), read);
  }
  for (const waiter of waiters) {
    const reads = new Set(
      waiter.refs.flatMap(
        (ref) => readOf.get(entityDisplayImageKey(ref)) ?? [],
      ),
    );
    Promise.all(reads)
      .then((maps) => {
        const merged: EntityDisplayImageMap = Object.assign({}, ...maps);
        const own: EntityDisplayImageMap = {};
        for (const ref of waiter.refs) {
          const key = entityDisplayImageKey(ref);
          if (Object.hasOwn(merged, key)) own[key] = merged[key] ?? null;
        }
        waiter.done(own);
      })
      .catch(waiter.fail);
  }
}

/**
 * Display-image reads issued in the same tick (the table, its relation
 * providers and the shell collector mount together) become one operation
 * per 50 references; each caller still receives exactly the keys it asked for.
 */
const coalescedDisplayImagesQueryOptions: EntityDisplayImagesQueryOptions = (
  input,
) => {
  const base = entityMedia.displayImages.queryOptions(input);
  return {
    ...base,
    queryFn: async ({ client, queryKey }) => {
      const currentQuery = client
        .getQueryCache()
        .get(client.defaultQueryOptions({ queryKey }).queryHash);
      const strong = currentQuery?.state.isInvalidated === true;
      const staleTime = typeof base.staleTime === "number" ? base.staleTime : 0;
      // References another provider already resolved or seeded (including
      // explicit `null` hits), and that are still fresh, are not read again.
      // Never serve a seed for any ref whose displayImages query is currently
      // invalidated or stale.
      const known: EntityDisplayImageMap = {};
      if (!strong) {
        const blockedSeedKeys = new Set<string>();
        const freshCachedQueries: EntityDisplayImageMap[] = [];
        for (const candidate of client.getQueryCache().findAll({
          predicate: (query) =>
            query.meta?.operation === base.meta?.operation &&
            query !== currentQuery,
        })) {
          if (
            candidate.state.isInvalidated ||
            candidate.isStaleByTime(staleTime)
          ) {
            const candidateData = candidate.state.data as
              | EntityDisplayImageMap
              | undefined;
            if (candidateData && typeof candidateData === "object") {
              for (const key of Object.keys(candidateData)) {
                blockedSeedKeys.add(key);
              }
            }
            for (const key of queryRefKeys(candidate.queryKey)) {
              blockedSeedKeys.add(key);
            }
          } else if (candidate.state.data !== undefined) {
            freshCachedQueries.push(
              candidate.state.data as EntityDisplayImageMap,
            );
          }
        }
        const seededMaps = activeSeededByClient.get(client);
        if (seededMaps) {
          for (const map of seededMaps) {
            for (const [key, value] of Object.entries(map)) {
              if (blockedSeedKeys.has(key)) continue;
              if (
                !Object.hasOwn(known, key) ||
                (known[key] === null && value !== null)
              ) {
                known[key] = value;
              }
            }
          }
        }
        for (const data of freshCachedQueries) {
          for (const [key, value] of Object.entries(data)) {
            if (blockedSeedKeys.has(key)) continue;
            known[key] = value;
          }
        }
      }
      const own: EntityDisplayImageMap = {};
      const preAwaitSeeds = new Map<string, ImageUrlSummary | null>();
      const missing: EntityRef[] = [];
      for (const ref of input.refs) {
        const key = entityDisplayImageKey(ref);
        if (!strong) {
          const preSeed = readRegisteredSeed(client, key);
          if (preSeed.found) preAwaitSeeds.set(key, preSeed.value);
        }
        if (!entitySupportsDisplayImage(ref.entityKind)) {
          own[key] = null;
        } else if (Object.hasOwn(known, key)) {
          own[key] = known[key] ?? null;
        } else {
          missing.push(ref);
        }
      }
      if (missing.length === 0) return own;
      const fetched = await new Promise<EntityDisplayImageMap>(
        (resolve, reject) => {
          imageWaiters.push({
            refs: missing,
            strong,
            done: resolve,
            fail: reject,
          });
          if (!imageFlushScheduled) {
            imageFlushScheduled = true;
            queueMicrotask(flushDisplayImages);
          }
        },
      );
      const result: EntityDisplayImageMap = Object.assign(own, fetched);
      // Reconcile against live provider seeds after awaiting the network fetch:
      // a ref seeded `null` (or old cover) before the await may have received
      // an updated cover while the missing refs were in flight.
      if (!strong) {
        for (const ref of input.refs) {
          if (!entitySupportsDisplayImage(ref.entityKind)) continue;
          const key = entityDisplayImageKey(ref);
          const liveSeed = readRegisteredSeed(client, key);
          if (!liveSeed.found) continue;
          if (
            !preAwaitSeeds.has(key) ||
            !sameImageSummary(preAwaitSeeds.get(key), liveSeed.value)
          ) {
            result[key] = liveSeed.value;
          }
        }
      }
      return result;
    },
  };
};

const EMPTY_IMAGES: EntityDisplayImageMap = {};
function createImageStore(initial: EntityDisplayImageMap) {
  let images = initial;
  const listeners = new Map<string, Set<() => void>>();
  return {
    get: (key: string) => images[key],
    subscribe(key: string, notify: () => void) {
      const group = listeners.get(key) ?? new Set<() => void>();
      group.add(notify);
      listeners.set(key, group);
      return () => {
        group.delete(notify);
        if (!group.size) listeners.delete(key);
      };
    },
    publish(next: EntityDisplayImageMap) {
      if (images === next) return;
      const previous = images;
      images = next;
      for (const [key, group] of listeners) {
        if (previous[key] !== next[key]) for (const notify of group) notify();
      }
    },
  };
}

type ImageStore = ReturnType<typeof createImageStore>;
interface ImageScope {
  owner: (key: string) => ImageStore | undefined;
  collector?: { store: ImageStore; register: (ref: EntityRef) => () => void };
}
const EntityDisplayImagesContext = createContext<ImageScope>({
  owner: () => undefined,
});
const noop = () => {};

export const entityDisplayImageKey = (ref: EntityRef): string =>
  entityRefKey(ref.entityKind, ref.entityId);

const SKIP_SEED_WALK_KEYS = new Set([
  "fields",
  "attachments",
  "images",
  "displayImages",
  "displayFallbacks",
  "displayCover",
]);

function toImageUrlSummary(
  image: {
    url: string;
    representations?: ImageUrlSummary["representations"];
  } | null,
): ImageUrlSummary | null {
  if (!image) return null;
  return image.representations
    ? { url: image.url, representations: image.representations }
    : { url: image.url };
}

function extractCoverFromCandidate(
  candidate: object,
): { found: true; image: ImageUrlSummary | null } | { found: false } {
  if ("displayCover" in candidate && candidate.displayCover != null) {
    const parsed = displayCoverField.safeParse(candidate.displayCover);
    if (parsed.success) {
      return { found: true, image: toImageUrlSummary(parsed.data.image) };
    }
  }
  if ("displayImage" in candidate && candidate.displayImage !== undefined) {
    if (candidate.displayImage === null) return { found: true, image: null };
    const parsed = imageUrlSummary.safeParse(candidate.displayImage);
    if (parsed.success) return { found: true, image: parsed.data };
  }
  const envelope = fieldEnvelopeFor(candidate, "displayImages");
  if (envelope && envelope.result.kind !== "missing") {
    const parsed = displayImagesField
      .nullable()
      .safeParse(fieldValueOf(envelope));
    if (parsed.success) {
      return {
        found: true,
        image: toImageUrlSummary(parsed.data?.[0] ?? null),
      };
    }
  }
  if ("displayImages" in candidate && Array.isArray(candidate.displayImages)) {
    const parsed = displayImagesField.safeParse(candidate.displayImages);
    if (parsed.success) {
      return {
        found: true,
        image: toImageUrlSummary(parsed.data[0] ?? null),
      };
    }
  }
  return { found: false };
}

/**
 * Extracts already-resolved display images from a loaded detail record and its
 * embedded shortcode-identified records (such as `inventory.product` or
 * `product.location`), so mounted pills reuse them without a redundant
 * `entityMedia.displayImages` RPC.
 */
export function extractSeededDisplayImages(
  entity: Entity,
  record: object,
): EntityDisplayImageMap {
  const seeded: EntityDisplayImageMap = {};
  if ("id" in record && typeof record.id === "string") {
    const cover = extractCoverFromCandidate(record);
    if (cover.found) {
      seeded[
        entityDisplayImageKey({ entityKind: entity, entityId: record.id })
      ] = cover.image;
    }
  }
  if ("vendorLogo" in record && record.vendorLogo !== undefined) {
    const rawVendorId =
      ("vendorId" in record && typeof record.vendorId === "string"
        ? record.vendorId
        : undefined) ??
      (() => {
        const envelope = fieldEnvelopeFor(record, "vendorId");
        const value =
          envelope && envelope.result.kind !== "missing"
            ? fieldValueOf(envelope)
            : undefined;
        return typeof value === "string" ? value : undefined;
      })();
    if (rawVendorId) {
      const parsedVendor = parseShortcode(rawVendorId);
      if (parsedVendor?.type === "vendor") {
        const key = entityDisplayImageKey({
          entityKind: "vendor",
          entityId: parsedVendor.shortcode,
        });
        if (!Object.hasOwn(seeded, key)) {
          if (record.vendorLogo === null) {
            seeded[key] = null;
          } else {
            const parsedLogo = imageUrlSummary.safeParse(record.vendorLogo);
            if (parsedLogo.success) seeded[key] = parsedLogo.data;
          }
        }
      }
    }
  }
  const visit = (value: unknown, depth: number) => {
    if (depth > 3 || value === null || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth);
      return;
    }
    if ("id" in value && typeof value.id === "string") {
      const parsed = parseShortcode(value.id);
      if (parsed) {
        const entityKind = entitySchema.safeParse(parsed.type);
        if (entityKind.success) {
          const key = entityDisplayImageKey({
            entityKind: entityKind.data,
            entityId: parsed.shortcode,
          });
          if (!Object.hasOwn(seeded, key)) {
            const cover = extractCoverFromCandidate(value);
            if (cover.found) seeded[key] = cover.image;
          }
        }
      }
    }
    if (depth === 3) return;
    for (const [prop, child] of Object.entries(value)) {
      if (SKIP_SEED_WALK_KEYS.has(prop)) continue;
      visit(child, depth + 1);
    }
  };
  for (const [prop, child] of Object.entries(record)) {
    if (SKIP_SEED_WALK_KEYS.has(prop)) continue;
    visit(child, 1);
  }
  return seeded;
}

// Keep even the last partial batch on append: changing its key would discard
// its displayed thumbnails while the larger batch loads.
function imageRefChunks(
  previous: EntityRef[][],
  refs: readonly EntityRef[],
  seeded: EntityDisplayImageMap,
) {
  const remaining = new Map<string, EntityRef>();
  for (const ref of refs) {
    if (!entitySupportsDisplayImage(ref.entityKind)) continue;
    const key = entityDisplayImageKey(ref);
    if (!Object.hasOwn(seeded, key)) remaining.set(key, ref);
  }
  const retained: EntityRef[][] = [];
  for (const batch of previous) {
    const wanted = batch.filter((ref) =>
      remaining.delete(entityDisplayImageKey(ref)),
    );
    if (wanted.length)
      retained.push(wanted.length === batch.length ? batch : wanted);
  }
  if (
    !remaining.size &&
    retained.length === previous.length &&
    retained.every((batch, i) => batch === previous[i])
  )
    return previous;
  return retained.concat(chunk([...remaining.values()], ID_CHUNK_SIZE));
}

/**
 * Resolve only absent entries. A seeded `null` is authoritative: callers that
 * already know a record has no cover must not spend another request proving it.
 */
export function useEntityDisplayImages(
  refs: readonly EntityRef[],
  seeded: EntityDisplayImageMap = EMPTY_IMAGES,
  queryOptions: EntityDisplayImagesQueryOptions = coalescedDisplayImagesQueryOptions,
): EntityDisplayImageMap {
  const lastChunks = useRef<EntityRef[][]>([]);
  const chunks = useMemo(
    () => imageRefChunks(lastChunks.current, refs, seeded),
    [refs, seeded],
  );
  useEffect(() => {
    lastChunks.current = chunks;
  }, [chunks]);
  const client = useQueryClient();
  const queryForChunk = useMemo(() => {
    const cache = new WeakMap<
      EntityRef[],
      ReturnType<typeof queryOptions> & { queryHash: string }
    >();
    return (refs: EntityRef[]) => {
      const cached = cache.get(refs);
      if (cached) return cached;
      const options = queryOptions({ refs });
      const query = {
        ...options,
        queryHash: client.defaultQueryOptions(options).queryHash,
      };
      // oxlint-disable-next-line react/immutability -- memo-owned WeakMap cache; writes are idempotent per chunk identity
      cache.set(refs, query);
      return query;
    };
  }, [client, queryOptions]);
  const queries = useMemo(
    () => uniqBy(chunks.map(queryForChunk), (query) => query.queryHash),
    [chunks, queryForChunk],
  );
  const combine = useCallback(
    (results: UseQueryResult<EntityDisplayImageMap>[]) => {
      const images: EntityDisplayImageMap = { ...seeded };
      for (const ref of refs) {
        if (!entitySupportsDisplayImage(ref.entityKind)) {
          const key = entityDisplayImageKey(ref);
          if (!Object.hasOwn(images, key)) images[key] = null;
        }
      }
      for (const result of results) Object.assign(images, result.data);
      return images;
    },
    [refs, seeded],
  );
  return useQueries({ queries, combine });
}

export function EntityDisplayImagesProvider({
  refs,
  seeded,
  queryOptions,
  children,
  collectMountedRefs = false,
}: {
  /** App-level fallback; explicit collection refs keep their own batch owner. */
  collectMountedRefs?: boolean;
  refs: readonly EntityRef[];
  seeded?: EntityDisplayImageMap;
  queryOptions?: EntityDisplayImagesQueryOptions;
  children: ReactNode;
}) {
  const parent = useContext(EntityDisplayImagesContext);
  const queryClient = useQueryClient();
  const previousSeeded = useRef<EntityDisplayImageMap | undefined>(undefined);
  useLayoutEffect(() => {
    const prev = previousSeeded.current;
    previousSeeded.current = seeded;
    if (prev !== undefined && prev !== seeded) {
      syncSeededImagesToQueryCache(queryClient, prev, seeded);
    }
    if (!seeded || Object.keys(seeded).length === 0) return;
    return registerSeededMap(queryClient, seeded);
  }, [queryClient, seeded]);
  const [mounted, setMounted] = useState<
    ReadonlyMap<string, { ref: EntityRef; count: number }>
  >(new Map());
  const register = useCallback((ref: EntityRef) => {
    const key = entityDisplayImageKey(ref);
    setMounted((current) =>
      new Map(current).set(key, {
        ref,
        count: (current.get(key)?.count ?? 0) + 1,
      }),
    );
    return () =>
      setMounted((current) => {
        const next = new Map(current);
        const entry = next.get(key);
        if (entry && entry.count > 1)
          next.set(key, { ...entry, count: entry.count - 1 });
        else next.delete(key);
        return next;
      });
  }, []);
  const previousKeys = useRef<ReadonlySet<string>>(new Set());
  const localRefs = useMemo(() => {
    const keys = new Set([
      ...refs.map(entityDisplayImageKey),
      ...Object.keys(seeded ?? EMPTY_IMAGES),
    ]);
    const previous = previousKeys.current;
    return previous.size === keys.size &&
      [...keys].every((key) => previous.has(key))
      ? previous
      : keys;
  }, [refs, seeded]);
  useLayoutEffect(() => {
    previousKeys.current = localRefs;
  }, [localRefs]);
  const requestedRefs = useMemo(
    () =>
      collectMountedRefs && mounted.size
        ? [...refs, ...Array.from(mounted.values(), (entry) => entry.ref)]
        : refs,
    [collectMountedRefs, refs, mounted],
  );
  const inherited = useEntityDisplayImageMap(requestedRefs);
  const combinedSeeded = useMemo(
    () => ({ ...inherited, ...seeded }),
    [inherited, seeded],
  );
  const images = useEntityDisplayImages(
    requestedRefs,
    combinedSeeded,
    queryOptions,
  );
  const [store] = useState(() => createImageStore(images));
  useLayoutEffect(() => store.publish(images), [store, images]);
  // A nested collection owns its declared keys. Unrelated keys keep their
  // ancestor subscription, including thumbnails registered with the root.
  const scope = useMemo<ImageScope>(
    () => ({
      owner: (key) => (localRefs.has(key) ? store : parent.owner(key)),
      collector: collectMountedRefs ? { store, register } : parent.collector,
    }),
    [collectMountedRefs, localRefs, parent, store, register],
  );
  return (
    <EntityDisplayImagesContext value={scope}>
      {children}
    </EntityDisplayImagesContext>
  );
}

export function useEntityDisplayImage(
  ref: EntityRef,
  seeded?: ImageUrlSummary | null,
): ImageUrlSummary | null {
  const scope = useContext(EntityDisplayImagesContext);
  const key = entityDisplayImageKey(ref);
  const owner = scope.owner(key);
  const register = scope.collector?.register;
  const { entityKind, entityId } = ref;
  const supported = entitySupportsDisplayImage(entityKind);
  useEffect(() => {
    if (supported && !owner && seeded === undefined)
      return register?.({ entityKind, entityId });
  }, [supported, register, owner, entityKind, entityId, seeded]);
  const store = owner ?? scope.collector?.store;
  const subscribe = useCallback(
    (notify: () => void) => store?.subscribe(key, notify) ?? noop,
    [store, key],
  );
  const snapshot = () => (supported ? store?.get(key) : null);
  const image = useSyncExternalStore(subscribe, snapshot, snapshot);
  return image === undefined ? (seeded ?? null) : image;
}

/** Subscribe only to the keys this collection actually displays. */
export function useEntityDisplayImageMap(
  refs: readonly EntityRef[],
): EntityDisplayImageMap {
  const scope = useContext(EntityDisplayImagesContext);
  const selection = useMemo(() => {
    const entries = [...new Set(refs.map(entityDisplayImageKey))].flatMap(
      (key) => {
        const store = scope.owner(key) ?? scope.collector?.store;
        return store ? [{ key, store }] : [];
      },
    );
    let previous = EMPTY_IMAGES;
    return {
      subscribe(notify: () => void) {
        const cleanups = entries.map(({ key, store }) =>
          store.subscribe(key, notify),
        );
        return () => cleanups.forEach((cleanup) => cleanup());
      },
      snapshot() {
        if (entries.every(({ key, store }) => store.get(key) === previous[key]))
          return previous;
        const next: EntityDisplayImageMap = {};
        for (const { key, store } of entries) {
          const image = store.get(key);
          if (image !== undefined) next[key] = image;
        }
        previous = next;
        return next;
      },
    };
  }, [refs, scope]);
  return useSyncExternalStore(
    selection.subscribe,
    selection.snapshot,
    selection.snapshot,
  );
}
