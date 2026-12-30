import { z } from "zod";

type ListIdentity = { id: string };

const cachedEnvelopeSchema = z
  .object({
    pages: z.array(z.unknown()).optional(),
    pageParams: z.array(z.unknown()).optional(),
    items: z.array(z.unknown()).optional(),
    data: z.array(z.unknown()).optional(),
    count: z.unknown().optional(),
    meta: z.unknown().optional(),
  })
  .passthrough();
const listIdentitySchema = z.object({ id: z.string() });
const listMetadataSchema = z
  .object({ totalCount: z.number().optional() })
  .passthrough();

type CachedEnvelope = z.infer<typeof cachedEnvelopeSchema>;
type CachePrimitive =
  | bigint
  | boolean
  | null
  | number
  | string
  | symbol
  | undefined;
type CachedSnapshotResult<TSnapshot, TItem extends ListIdentity> =
  | CachePrimitive
  | CachedEnvelope
  | TItem[]
  | TSnapshot;
type ListTransform<TItem extends ListIdentity> = (item: TItem) => TItem | null;

function isListItem<TItem extends ListIdentity, TValue>(
  value: TValue,
): value is TValue & TItem {
  return listIdentitySchema.safeParse(value).success;
}

function transformList<TItem extends ListIdentity, TValue>(
  values: TValue[],
  transform: ListTransform<TItem>,
  removedAcrossPages?: Set<string>,
): TValue[] | Array<TValue | TItem> {
  let changed = false;
  const next: Array<TValue | TItem> = [];
  for (const value of values) {
    if (!isListItem<TItem, TValue>(value)) {
      next.push(value);
      continue;
    }
    const replacement = transform(value);
    if (replacement === null) {
      removedAcrossPages?.add(value.id);
      changed = true;
      continue;
    }
    if (replacement !== value) changed = true;
    next.push(replacement);
  }
  return changed ? next : values;
}

/** Walk the list envelopes stored by finite and infinite entity queries. */
function walkCachedListEnvelope<
  TItem extends ListIdentity,
  TSnapshot = unknown,
>(
  old: TSnapshot,
  transform: ListTransform<TItem>,
  removedAcrossPages?: Set<string>,
): CachedSnapshotResult<TSnapshot, TItem> {
  const parsed = cachedEnvelopeSchema.safeParse(old);
  if (!parsed.success) {
    if (!Array.isArray(old)) return old;
    return transformList(old, transform, removedAcrossPages);
  }

  const envelope = parsed.data;
  if (Array.isArray(envelope.pages)) {
    const removed = removedAcrossPages ?? new Set<string>();
    const pages = envelope.pages.map((page) =>
      walkCachedListEnvelope<TItem, typeof page>(page, transform, removed),
    );
    if (pages.every((page, index) => page === envelope.pages?.[index])) {
      return old;
    }
    return {
      ...envelope,
      pages:
        removedAcrossPages || removed.size === 0
          ? pages
          : pages.map((page) => decrementRosterTotal(page, removed.size)),
    };
  }

  const selected = Array.isArray(envelope.items)
    ? { source: "items" as const, current: envelope.items }
    : Array.isArray(envelope.data)
      ? { source: "data" as const, current: envelope.data }
      : null;
  if (selected === null) return old;

  const { source, current } = selected;
  const next = transformList(current, transform, removedAcrossPages);
  if (next === current) return old;

  const removed = Math.max(0, current.length - next.length);
  const result = {
    ...envelope,
    [source]: next,
  };
  const count = z.number().safeParse(envelope.count);
  if (removed > 0 && count.success)
    result.count = Math.max(0, count.data - removed);
  return removed > 0 && !removedAcrossPages
    ? decrementRosterTotal(result, removed)
    : result;
}

function decrementRosterTotal<T>(page: T, removed: number): T | CachedEnvelope {
  const parsed = cachedEnvelopeSchema.safeParse(page);
  if (!parsed.success) return page;
  const envelope = parsed.data;
  if (envelope.pages)
    return {
      ...envelope,
      pages: envelope.pages.map((nested) =>
        decrementRosterTotal(nested, removed),
      ),
    };
  const meta = listMetadataSchema.safeParse(envelope.meta);
  if (!meta.success || meta.data.totalCount === undefined) return page;
  return {
    ...envelope,
    meta: {
      ...meta.data,
      totalCount: Math.max(0, meta.data.totalCount - removed),
    },
  };
}

/**
 * Patch one row across whatever shape a cache entry actually holds.
 *
 * A tag predicate can match plain pages, infinite pages and detail queries.
 * Rather than guessing at unrelated cache entries,
 * the shared envelope walker recurses into pages, patches `items` or `data`
 * when either is really an array, and hands anything else back untouched
 * rather than guessing.
 */
export function patchCachedListItem<
  TItem extends ListIdentity,
  TSnapshot = unknown,
>(
  old: TSnapshot,
  id: string,
  patch: (item: TItem) => TItem,
): CachedSnapshotResult<TSnapshot, TItem> {
  return walkCachedListEnvelope<TItem, TSnapshot>(old, (item) =>
    item.id === id ? patch(item) : item,
  );
}

/** Remove rows from any supported list envelope and keep totals in sync. */
export function removeCachedListItems<TSnapshot = unknown>(
  old: TSnapshot,
  deletedIds: ReadonlySet<string>,
): CachedSnapshotResult<TSnapshot, ListIdentity> {
  return walkCachedListEnvelope<ListIdentity, TSnapshot>(old, (item) =>
    deletedIds.has(item.id) ? null : item,
  );
}
