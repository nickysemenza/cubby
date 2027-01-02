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

function isListItem<TValue>(value: TValue): value is TValue & ListIdentity {
  return listIdentitySchema.safeParse(value).success;
}

function removeFromList<TValue>(
  values: TValue[],
  deletedIds: ReadonlySet<string>,
  removedAcrossPages?: Set<string>,
): TValue[] {
  let changed = false;
  const next: TValue[] = [];
  for (const value of values) {
    if (isListItem(value) && deletedIds.has(value.id)) {
      removedAcrossPages?.add(value.id);
      changed = true;
      continue;
    }
    next.push(value);
  }
  return changed ? next : values;
}

/** Walk the list envelopes stored by finite and infinite entity queries. */
function walkCachedListEnvelope<TSnapshot = unknown>(
  old: TSnapshot,
  deletedIds: ReadonlySet<string>,
  removedAcrossPages?: Set<string>,
): CachedSnapshotResult<TSnapshot, ListIdentity> {
  const parsed = cachedEnvelopeSchema.safeParse(old);
  if (!parsed.success) {
    if (!Array.isArray(old)) return old;
    return removeFromList(old, deletedIds, removedAcrossPages);
  }

  const envelope = parsed.data;
  if (Array.isArray(envelope.pages)) {
    const removed = removedAcrossPages ?? new Set<string>();
    const pages = envelope.pages.map((page) =>
      walkCachedListEnvelope(page, deletedIds, removed),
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
  const next = removeFromList(current, deletedIds, removedAcrossPages);
  if (next === current) return old;

  const removed = Math.max(0, current.length - next.length);
  const result = {
    ...envelope,
    [source]: next,
  };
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
  const count = z.number().safeParse(envelope.count);
  const meta = listMetadataSchema.safeParse(envelope.meta);
  const hasCount = count.success;
  const hasTotalCount = meta.success && meta.data.totalCount !== undefined;
  if (!hasCount && !hasTotalCount) return page;
  return {
    ...envelope,
    ...(hasCount ? { count: Math.max(0, count.data - removed) } : {}),
    ...(hasTotalCount
      ? {
          meta: {
            ...meta.data,
            totalCount: Math.max(0, meta.data.totalCount! - removed),
          },
        }
      : {}),
  };
}

/** Remove rows from any supported list envelope and keep totals in sync. */
export function removeCachedListItems<TSnapshot = unknown>(
  old: TSnapshot,
  deletedIds: ReadonlySet<string>,
): CachedSnapshotResult<TSnapshot, ListIdentity> {
  return walkCachedListEnvelope(old, deletedIds);
}
