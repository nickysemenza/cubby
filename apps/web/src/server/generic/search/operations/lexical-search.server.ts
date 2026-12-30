import { lexicalSearchContract } from "~/domains/search/lexical-search.contract";
import { findGroupedSearchHits } from "~/server/generic/search/service/search-grouping.service";
import { findSearchHits } from "~/server/generic/search/service/search.service";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

/**
 * Often a Worker isolate's first request, so this module loads only the search
 * SQL and its shaping: no repository, writer, or semantic code.
 * `check-server-closure.ts` enforces it.
 */
export const lexicalSearchHandlers = implementOperationDomain(
  lexicalSearchContract,
  {
    find: (context, input) => findSearchHits(context.db, input),
    grouped: (context, input) => findGroupedSearchHits(context.db, input),
  },
);
