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
} from "~/lib/shell-badge-snapshot";

import {
  EMPTY_INVALIDATION_TAG_SET,
  combineRippleTags,
  entityRipple,
  type InvalidationTagSet,
} from "./cache-tags";
import type { OperationCacheTag } from "./operation-meta";
import {
  isRankedWorkLedger,
  isWorkLedgerQuery,
  reconcileLoadedWorkLedger,
} from "./work-ledger-cache";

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
        !isWorkLedgerQuery(query) &&
        !isShellBadgeKey(query.queryKey) &&
        !isShellBadgeSnapshotKey(query.queryKey),
      type: "inactive",
    });
  // The doorbell or initiating control reconciles the affected record.
  // oxlint-disable-next-line eslint/no-restricted-properties -- the operation cache implements invalidateOperationTags.
  void queryClient.invalidateQueries({
    predicate: (query) => isWorkLedgerQuery(query) && predicate(query),
    refetchType: "none",
  });
  // oxlint-disable-next-line eslint/no-restricted-properties -- the operation cache implements invalidateOperationTags.
  await queryClient.invalidateQueries({
    predicate: (query) => !isWorkLedgerQuery(query) && predicate(query),
  });
}

// Operation keys omit the actor, including paged reads and Work details.
// Drop them on account changes even when they have no stored badge snapshot.
export function evictActorOperationQueries(queryClient: QueryClient) {
  const filters = { queryKey: ["operation"] };
  void queryClient.cancelQueries(filters);
  queryClient.removeQueries(filters);
}

export function cancelQueriesByTags(
  queryClient: QueryClient,
  tags: readonly OperationCacheTag[],
) {
  if (!tags.length) return Promise.resolve();
  const matches = matchesTags(tags);
  return queryClient.cancelQueries({
    predicate: (query) => !isWorkLedgerQuery(query) && matches(query),
  });
}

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
const recordIdInput = z.object({ id: z.string() });
const entityInput = z.object({ entity: z.string() });

function operationQueryInput(query: Query): unknown {
  const payload = operationKeyPayload.safeParse(
    query.queryKey[2] === "infinite" ? query.queryKey[3] : query.queryKey[2],
  );
  return payload.success ? payload.data.input : undefined;
}

/** Only these reads belong to a single record; list/selection reports stay broad. */
function queryRecord(query: Query) {
  const input = operationQueryInput(query);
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
    case "imageProcessing.status":
    case "imageProcessing.analyses":
    case "workQueue.ledger": {
      const parsed = recordIdInput.safeParse(input);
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
function matchesRecordChanges(changes: DatabaseChanges) {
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
      if (isWorkLedgerQuery(query)) {
        return (
          matchesWholeCategory(query) ||
          (matches(query) &&
            Object.values(changes).some((ids) =>
              ids?.includes(record.shortcode),
            ))
        );
      }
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

/** When every hint that reaches Work names records, its query only needs those IDs. */
export function workLedgerChangeScope(changes: DatabaseChanges) {
  const hints = Object.entries(changes).map(([category, values]) => ({
    ids: values?.map((id) => parseShortcode(id)?.shortcode),
    matches: databaseChangeUrgency({ [category]: values }),
  }));
  return (query: Query) => {
    if (!isWorkLedgerQuery(query)) return undefined;
    const ids = new Set<string>();
    for (const hint of hints) {
      if (!hint.matches(query)) continue;
      if (!hint.ids) return undefined;
      for (const id of hint.ids) {
        if (!id) return undefined;
        ids.add(id);
      }
    }
    return ids;
  };
}

/** Stands in for a picture whose payload names no image, so any picture change may be it. */
const UNNAMED_IMAGE = "unnamed-image";

/** Loaded data is replaced on every fetch, so each snapshot is walked once. */
const shownImages = new WeakMap<object, Set<string>>();

function collectShownImages(value: unknown, shown: Set<string>) {
  if (typeof value === "string") {
    if (parseShortcode(value)?.type === "image") shown.add(value);
    return;
  }
  if (!value || typeof value !== "object") return;
  if (
    "representations" in value &&
    value.representations &&
    !("id" in value && typeof value.id === "string")
  )
    shown.add(UNNAMED_IMAGE);
  for (const child of Object.values(value)) collectShownImages(child, shown);
}

function showsImage(query: Query, ids: readonly string[] | null) {
  if (ids === null) return true;
  const { data } = query.state;
  if (!data || typeof data !== "object") return false;
  let shown = shownImages.get(data);
  if (!shown) {
    shown = new Set<string>();
    collectShownImages(data, shown);
    shownImages.set(data, shown);
  }
  return ids.some((id) => shown.has(id));
}

const IMAGE_WORK_ENTITIES = new Set(["image", "imageJob", "run", "device"]);

/** Reads of other records: image work reaches them only through what they show. */
function readsOtherRecords(query: Query) {
  const operation = query.meta?.operation ?? "";
  if (operation === "entityMedia.displayImages") return true;
  if (!operation.startsWith("entity.")) return false;
  const input = entityInput.safeParse(operationQueryInput(query));
  const entity = query.meta?.entity ?? (input.success && input.data.entity);
  return Boolean(entity) && !IMAGE_WORK_ENTITIES.has(String(entity));
}

/**
 * `now` rereads at once; `soon` joins the next bounded pass over image work;
 * `landing` asks again once the read in flight lands, which may bring the image.
 */
type ChangeUrgency = "now" | "soon" | "landing";

function whenShown(
  query: Query,
  ids: readonly string[] | null | undefined,
): ChangeUrgency | undefined {
  if (ids === undefined) return undefined;
  if (showsImage(query, ids)) return "now";
  return query.state.fetchStatus === "fetching" ? "landing" : undefined;
}

const unionIds = (
  ...sets: readonly (readonly string[] | null | undefined)[]
): string[] | null =>
  sets.includes(null) ? null : [...new Set(sets.flatMap((ids) => ids ?? []))];

/**
 * Image work announces far more often than anything else, so it is split:
 * what shows the image rereads now, other records' reads stay quiet, and
 * everything else that can depend on it (jobs, Runs, counts, graphs) goes
 * `soon`. An unrecognized read falls to `soon`, never to nothing.
 */
export function databaseChangeUrgency(
  changes: DatabaseChanges,
): (query: Query) => ChangeUrgency | undefined {
  const { imageJob, imageStatus, imagePicture, ...ordinary } = changes;
  const matchesOrdinary = Object.keys(ordinary).length
    ? matchesRecordChanges(ordinary)
    : () => false;
  if (
    imageJob === undefined &&
    imageStatus === undefined &&
    imagePicture === undefined
  )
    return (query) => (matchesOrdinary(query) ? "now" : undefined);
  const pictures = imagePicture && [...imagePicture, UNNAMED_IMAGE];
  const images = unionIds(imageStatus, pictures);
  // A job's own identity is authoritative over the categories beside it.
  const matchesJob = matchesRecordChanges({
    ...ordinary,
    ...(imageJob === undefined ? {} : { imageJob }),
  });
  // Another job on the same image can change the picture this job's page shows.
  const sourcePicture = (query: Query) =>
    query.meta?.operation === "entity.detail"
      ? whenShown(query, pictures)
      : undefined;
  const dependsOnImageWork = matchesRecordChanges({
    relatedData: null,
    image: images,
    ...(imageJob === undefined ? {} : { imageJob }),
  });
  return (query) => {
    const record = queryRecord(query);
    if (record?.type === "imageJob" && imageJob !== undefined)
      return matchesJob(query) ? "now" : sourcePicture(query);
    if (matchesOrdinary(query)) return "now";
    if (record?.type === "image")
      return images === null || images.includes(record.shortcode)
        ? "now"
        : undefined;
    if (record?.type === "imageJob") return sourcePicture(query);
    if (!dependsOnImageWork(query)) return undefined;
    if (readsOtherRecords(query))
      // Lists show only pictures; a record's own page can also show the analysis.
      return whenShown(query, record ? images : pictures);
    const isList = query.meta?.operation?.startsWith("entity.");
    const shown = isList ? pictures : images;
    return shown && showsImage(query, shown) ? "now" : "soon";
  };
}

export const matchesDatabaseChanges = (changes: DatabaseChanges) => {
  const urgency = databaseChangeUrgency(changes);
  return (query: Query) => urgency(query) !== undefined;
};

export async function invalidateDatabaseChanges(
  client: QueryClient,
  changes: DatabaseChanges,
) {
  const matches = matchesDatabaseChanges(changes);
  const scope = workLedgerChangeScope(changes);
  const ids = new Set<string>();
  const queued = new Set<Query>();
  for (const query of client.getQueryCache().getAll()) {
    if (!matches(query)) continue;
    const exact = isRankedWorkLedger(query) ? scope(query) : undefined;
    if (exact) for (const id of exact) ids.add(id);
    else queued.add(query);
  }
  await Promise.all([
    rereadQueries(client, (query) => queued.has(query)),
    reconcileLoadedWorkLedger(client, ids),
  ]);
}
