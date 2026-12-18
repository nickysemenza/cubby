// `loaderDeps` stays in the eager route options (the splitter moves only the
// loader and components), so this module must import nothing at runtime.

/**
 * Search keys the eager list loader (`entityListLoader`) never reads:
 * - `create`, `upload`: open the capture and upload dialogs.
 * - `worklist`: the originating Problem shown above the list.
 * - `share`: the Pivot cell share, which only the mounted Pivot reads.
 *
 * Keys hash into the match id, and with `staleTime: 0` a new id reruns the
 * loader. Leaving these out keeps a dialog toggle on the same match.
 */
const LIST_LOADER_IGNORED_KEYS = [
  "create",
  "upload",
  "worklist",
  "share",
] as const;

type IgnoredKey = (typeof LIST_LOADER_IGNORED_KEYS)[number];

/** A list route's `loaderDeps`: its validated search minus display-only keys. */
export function listLoaderDeps<TSearch extends Record<string, unknown>>({
  search,
}: {
  search: TSearch;
}): Omit<TSearch, IgnoredKey> {
  const deps: Record<string, unknown> = { ...search };
  for (const key of LIST_LOADER_IGNORED_KEYS) delete deps[key];
  // SAFETY: only the `IgnoredKey` keys were removed from a copy of `search`.
  return deps as Omit<TSearch, IgnoredKey>;
}
