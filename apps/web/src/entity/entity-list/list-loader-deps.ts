// `loaderDeps` stays in the eager route options (the splitter moves only the
// loader and components), so this module must import nothing at runtime.

import type { ListSearch } from "./list-slot-types";

/**
 * A list route's `loaderDeps`: validated search minus display-only keys
 * (`create`, `upload`, `worklist`, `share`) that `entityListLoader` never
 * reads. Keys hash into the match id, so at `staleTime: 0` omitting them
 * avoids redundant loader reruns when those UI states toggle.
 */
export function listLoaderDeps<TSearch extends ListSearch>({
  search,
}: {
  search: TSearch;
}) {
  const {
    create: _create,
    upload: _upload,
    worklist: _worklist,
    share: _share,
    ...rest
  } = search;
  return rest;
}
