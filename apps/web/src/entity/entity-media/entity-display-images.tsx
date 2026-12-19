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
      // References another provider already resolved, and that are still
      // fresh, are not read again.
      const known: EntityDisplayImageMap = {};
      if (!strong)
        for (const query of client.getQueryCache().findAll({
          predicate: (candidate) =>
            candidate.meta?.operation === base.meta?.operation &&
            candidate !== currentQuery &&
            candidate.state.data !== undefined &&
            !candidate.state.isInvalidated &&
            !candidate.isStaleByTime(
              typeof base.staleTime === "number" ? base.staleTime : 0,
            ),
        }))
          Object.assign(known, query.state.data);
      const missing = input.refs.filter(
        (ref) => !Object.hasOwn(known, entityDisplayImageKey(ref)),
      );
      const own: EntityDisplayImageMap = {};
      for (const ref of input.refs) {
        const key = entityDisplayImageKey(ref);
        if (Object.hasOwn(known, key)) own[key] = known[key] ?? null;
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
      return Object.assign(own, fetched);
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
  const visit = (value: unknown, depth: number) => {
    if (depth > 2 || value === null || typeof value !== "object") return;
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
    if (depth === 2) return;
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
      for (const result of results) Object.assign(images, result.data);
      return images;
    },
    [seeded],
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
  useEffect(() => {
    if (!owner && seeded === undefined)
      return register?.({ entityKind, entityId });
  }, [register, owner, entityKind, entityId, seeded]);
  const store = owner ?? scope.collector?.store;
  const subscribe = useCallback(
    (notify: () => void) => store?.subscribe(key, notify) ?? noop,
    [store, key],
  );
  const snapshot = () => store?.get(key);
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
