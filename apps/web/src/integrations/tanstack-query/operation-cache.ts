import {
  entityReportInput,
  entityReportManyInput,
} from "@cubby/schemas/entity-report";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import type { Query, QueryClient } from "@tanstack/react-query";
import { z } from "zod";

import type { DatabaseChanges } from "~/lib/doorbell";
import {
  isShellBadgeKey,
  isShellBadgeSnapshotKey,
} from "~/lib/read-consistency";

import {
  EMPTY_INVALIDATION_TAG_SET,
  combineRippleTags,
  entityRipple,
  type InvalidationTagSet,
} from "./cache-tags";
import type { OperationCacheTag } from "./operation-meta";

const tagMatches = (
  candidate: OperationCacheTag,
  invalidation: OperationCacheTag,
) =>
  invalidation.length <= candidate.length &&
  invalidation.every((part, index) => candidate[index] === part);

export const resolveInvalidationTags = (
  invalidates: InvalidationTagSet | undefined,
): InvalidationTagSet => invalidates ?? EMPTY_INVALIDATION_TAG_SET;

/**
 * The one predicate every tag-driven cache operation shares: a query matches
 * when any tag it declares is prefix-matched by any of the given tags.
 */
export const matchesTags =
  (invalidations: readonly OperationCacheTag[]) =>
  (query: Query): boolean =>
    (query.meta?.cacheTags ?? []).some((tag) =>
      invalidations.some((invalidation) => tagMatches(tag, invalidation)),
    );

export async function invalidateOperationTags(
  queryClient: QueryClient,
  invalidations: InvalidationTagSet,
  options?: { removeInactive?: boolean },
) {
  if (invalidations.length === 0) return;
  const predicate = matchesTags(invalidations);
  // Evict inactive baselines immediately; unrelated active refreshes cannot
  // hold navigation or a newly opened editor hostage.
  if (options?.removeInactive)
    queryClient.removeQueries({
      predicate: (query) =>
        predicate(query) &&
        !isShellBadgeKey(query.queryKey) &&
        !isShellBadgeSnapshotKey(query.queryKey),
      type: "inactive",
    });
  // oxlint-disable-next-line eslint/no-restricted-properties -- the operation cache implements invalidateOperationTags.
  await queryClient.invalidateQueries({ predicate });
}

/**
 * Cancel and evict all cached shell badge queries from a retained QueryClient
 * on auth sign-out or account switch so the next account never reads cached
 * counts or background work from the prior session.
 */
export function evictShellBadgeQueries(queryClient: QueryClient) {
  const predicate = (query: Query) =>
    isShellBadgeKey(query.queryKey) || isShellBadgeSnapshotKey(query.queryKey);
  void queryClient.cancelQueries({ predicate });
  queryClient.removeQueries({ predicate });
}

export const cancelQueriesByTags = (
  queryClient: QueryClient,
  tags: readonly OperationCacheTag[],
): Promise<void> =>
  tags.length === 0
    ? Promise.resolve()
    : queryClient.cancelQueries({ predicate: matchesTags(tags) });

/**
 * Retire loaded reads and refetch. A first load has nothing to fall back on, and
 * cancelling it restarts the read and re-suspends its section, so a slow read
 * under repeated rings might never land. It finishes, then rereads once.
 * Inactive queries can still own streamed markup awaiting hydration: invalidation
 * preserves that baseline, and mount and detail loaders refetch it before reuse.
 */
export async function rereadQueries(
  queryClient: QueryClient,
  predicate: (query: Query) => boolean,
) {
  const firstLoads = new Set(
    queryClient.getQueryCache().findAll({
      predicate: (query) =>
        predicate(query) &&
        query.state.data === undefined &&
        query.state.fetchStatus === "fetching",
    }),
  );
  const loaded = (query: Query) => predicate(query) && !firstLoads.has(query);
  await queryClient.cancelQueries({ predicate: loaded });
  // oxlint-disable-next-line eslint/no-restricted-properties -- the operation cache implements invalidateOperationTags.
  await queryClient.invalidateQueries({ predicate: loaded });
  if (!firstLoads.size) return;
  await Promise.allSettled(
    [...firstLoads].flatMap((query) => (query.promise ? [query.promise] : [])),
  );
  // oxlint-disable-next-line eslint/no-restricted-properties -- the operation cache implements invalidateOperationTags.
  await queryClient.invalidateQueries({
    predicate: (query) => firstLoads.has(query),
  });
}

/** Subscription establishment/resume cannot know which hints were missed. */
export const resyncOperationQueries = (queryClient: QueryClient) =>
  rereadQueries(queryClient, (query) => Boolean(query.meta?.cacheTags?.length));

const operationKeyPayload = z.object({ input: z.unknown() });
const detailRecordInput = z.object({ shortcode: z.string() });

/** Only these reads belong to a single record; list/selection reports stay broad. */
function queryRecord(query: Query) {
  const payload = operationKeyPayload.safeParse(query.queryKey[2]);
  if (!payload.success) return null;
  const input = payload.data.input;
  let id: string | undefined;
  switch (query.meta?.operation) {
    case "entity.detail": {
      const parsed = detailRecordInput.safeParse(input);
      if (parsed.success) id = parsed.data.shortcode;
      break;
    }
    case "entityReport.get": {
      const parsed = entityReportInput.safeParse(input);
      if (parsed.success && parsed.data.scope.kind === "record")
        id = parsed.data.scope.id;
      break;
    }
    case "entityReport.getMany": {
      const parsed = entityReportManyInput.safeParse(input);
      if (parsed.success) id = parsed.data.id;
      break;
    }
    default:
      break;
  }
  return id ? parseShortcode(id) : null;
}

/**
 * Narrow only the changed record's category. On an id miss, a whole-category
 * change (`null`) elsewhere in the same coalesced ring still ripples to the
 * record; id-scoped categories do not, because their ripples reach every
 * record that displays them (an `image` ring would refetch every Image job).
 */
export function matchesDatabaseChanges(changes: DatabaseChanges) {
  const categories = Object.keys(changes);
  const matches = matchesTags(
    combineRippleTags(...categories.map(entityRipple)),
  );
  const matchesWholeCategory = matchesTags(
    combineRippleTags(
      ...categories
        .filter((category) => changes[category] === null)
        .map(entityRipple),
    ),
  );
  return (query: Query): boolean => {
    const record = queryRecord(query);
    if (record) {
      const ids = changes[record.type];
      // Record reads share broad dependency tags; their own identity is authoritative.
      if (ids !== undefined)
        return (
          ids === null ||
          ids.includes(record.shortcode) ||
          matchesWholeCategory(query)
        );
    }
    return matches(query);
  };
}

export const invalidateDatabaseChanges = (
  client: QueryClient,
  changes: DatabaseChanges,
) => rereadQueries(client, matchesDatabaseChanges(changes));
